// The /smart-compaction command: status and apply.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type EffectiveCompaction,
	type ModelInfo,
	type Policy,
	compactionStart,
	isValidWindow,
	modelValues,
	noteValues,
	percentOf,
	policyWarnings,
	toolMinimum,
} from "./policy.ts";
import { newReasoningCounts } from "./reasoning.ts";
import { type Deps, type ExtensionState, PACKAGE_ID, isVirtualModel } from "./shared.ts";
import { switchReason } from "./switches.ts";

export const USAGE = "Usage: /smart-compaction [status | details | apply [--yes] | reset [--yes]]";

const fmt = (n: number) => n.toLocaleString("en-US");
const readJson = (path: string): Record<string, any> => {
	try {
		const value = JSON.parse(readFileSync(path, "utf8"));
		return value && typeof value === "object" && !Array.isArray(value) ? value : {};
	} catch {
		return {};
	}
};

/** Show a report: a notification with a UI, else text on stdout. */
export function report(ctx: any, deps: Deps, lines: string[]): void {
	if (ctx.hasUI) ctx.ui.notify(lines.join("\n"), "info");
	else (deps.print ?? ((text: string) => process.stdout.write(text)))(`${lines.join("\n")}\n`);
}

/** The models of the current scope, as provider, id, and contextWindow. */
export function listModels(ctx: any): ModelInfo[] {
	return (ctx.modelRegistry.getAll() as any[]).map((model) => ({
		provider: model.provider,
		id: model.id,
		contextWindow: model.contextWindow,
	}));
}

/** Opt in to the policy threshold. Task 6 of the plan builds it. */
export async function runApply(ctx: any, deps: Deps): Promise<string[]> {
	const lines = ["apply: not built yet."];
	report(ctx, deps, lines);
	return lines;
}

/** The status line of the summary instructions. PI_SMART_COMPACTION_SUMMARY=off turns them off. */
export function summaryStatusLine(state: ExtensionState): string {
	if (state.switches.summary === "off") {
		return `Summary instructions: off (${switchReason(state.switches, state.switchSources, "summary")}). pi writes its default summaries.`;
	}
	return "Summary instructions: on (compaction and branch summaries).";
}

/**
 * The two status lines of the context notes and the compact_context tool. The first case that applies gives the lines.
 * effective holds the compaction settings of pi for the model. The notes and the tool minimum use the threshold of pi.
 */
export function triggerStatusLines(state: ExtensionState, model: any, effective: EffectiveCompaction | undefined, policy: Policy): string[] {
	if (state.switches.trigger === "off") {
		const why = switchReason(state.switches, state.switchSources, "trigger");
		return [`Context notes: off (${why}).`, `compact_context: off (${why}).`];
	}
	if (!model || !effective || !isValidWindow(model.contextWindow)) {
		return ["Context notes: none (no model with a valid window).", "compact_context: not available (no model with a valid window)."];
	}
	if (isVirtualModel(model)) return ["Context notes: none (virtual model).", "compact_context: not available (virtual model)."];
	if (!effective.enabled) {
		return ["Context notes: off (automatic compaction is off).", "compact_context: not available (automatic compaction is off)."];
	}
	const window = model.contextWindow;
	const threshold = compactionStart(window, effective.reserveTokens);
	const notes = noteValues(window, threshold, policy);
	const notesLine =
		notes.length > 0
			? `Context notes: ${notes.map((note) => `${fmt(note.tokens)} (${note.percent}%)`).join(", ")}.`
			: `Context notes: none for this window (a note must be at least ${fmt(policy.noteFloor)} tokens and below the threshold).`;
	let toolLine = `compact_context: not available (${state.toolReason}).`;
	if (state.tool === "on") toolLine = `compact_context: on, minimum ${fmt(toolMinimum(window, threshold, policy))} tokens.`;
	else if (state.tool === "loading") toolLine = "compact_context: loading.";
	return [notesLine, toolLine];
}

/** The status line of the reasoning removal, with the counts of this session. PI_SMART_COMPACTION_REASONING=keep turns the removal off. */
export function reasoningStatusLine(state: ExtensionState): string {
	if (state.switches.reasoning === "keep") return `Reasoning removal: off (${switchReason(state.switches, state.switchSources, "reasoning")}).`;
	const counts = state.reasoning ?? newReasoningCounts();
	const reasons = Object.keys(counts.unchanged).sort();
	const unchanged = reasons.reduce((sum, reason) => sum + counts.unchanged[reason], 0);
	const detail = unchanged === 0 ? "" : ` (${reasons.map((reason) => `${reason}: ${fmt(counts.unchanged[reason])}`).join(", ")})`;
	return `Reasoning removal: on (anthropic-messages only). This session: ${fmt(counts.requests)} requests with a removal, ${fmt(counts.removedBlocks)} removed blocks, ${fmt(counts.markers)} extra markers, ${fmt(unchanged)} sent unchanged${detail}.`;
}

/**
 * The status line of the cached summary of compact_context, with the counts of this session.
 * When the cached summary is off, the line gives the reason.
 */
export function cachedSummaryStatusLine(state: ExtensionState): string {
	const cs = state.cachedSummary ?? { mode: "on", cache: 0, fallback: 0 };
	if (cs.mode === "off") return `Cached summary: off (${cs.offReason}).`;
	const last = cs.fallback > 0 && cs.lastReason ? ` Last fallback: ${cs.lastReason}.` : "";
	return `Cached summary: on (anthropic models with a cache price only). This session: ${fmt(cs.cache)} from the cache, ${fmt(cs.fallback)} ${cs.fallback === 1 ? "fallback" : "fallbacks"} to the pi summary.${last}`;
}

/**
 * The status lines: version, summary instructions, reasoning removal, the active model, context notes,
 * the compact_context tool, the cached summary, and registry drift.
 */
export function runStatus(ctx: any, deps: Deps, state: ExtensionState): string[] {
	const policy = state.policy;
	const version = readJson(join(deps.pkgDir, "package.json")).version ?? "?";
	const lines = [`${PACKAGE_ID} ${version}`, summaryStatusLine(state), reasoningStatusLine(state)];
	let settings: ReturnType<Deps["SettingsManager"]["create"]>;
	try {
		settings = deps.SettingsManager.create(ctx.cwd, deps.getAgentDir(), { projectTrusted: ctx.isProjectTrusted?.() === true });
	} catch (err) {
		lines.push(`Compaction settings: do not load (${(err as Error).message}).`);
		return lines;
	}
	const model = ctx.model;
	if (model && isValidWindow(model.contextWindow)) {
		const key = `${model.provider}/${model.id}`;
		const effective = settings.getCompactionSettings(model);
		const wanted = modelValues(model.contextWindow, policy);
		const start = compactionStart(model.contextWindow, effective.reserveTokens);
		lines.push(`Model: ${key}, window ${fmt(model.contextWindow)}.`);
		lines.push(
			`Compaction: ${effective.enabled ? "on" : "off"}, starts at ${fmt(start)} tokens (${percentOf(start, model.contextWindow)}% of the window; threshold ${fmt(wanted.threshold)}), reserveTokens ${fmt(effective.reserveTokens)}, keepRecentTokens ${fmt(effective.keepRecentTokens)}.`,
		);
		const promptTokens = Math.round((ctx.getSystemPrompt?.() ?? "").length / 4);
		const warnings = policyWarnings(key, model.contextWindow, effective, promptTokens, policy);
		lines.push(warnings.length > 0 ? `Drift: ${warnings.join(" ")}` : "Drift: none.");
		lines.push(...triggerStatusLines(state, model, effective, policy), cachedSummaryStatusLine(state));
	} else {
		lines.push("Model: none selected.", ...triggerStatusLines(state, undefined, undefined, policy), cachedSummaryStatusLine(state));
	}
	const models = listModels(ctx).filter((m) => isValidWindow(m.contextWindow));
	let drift = 0;
	for (const m of models) {
		const effective = settings.getCompactionSettings(m);
		if (!effective.enabled || compactionStart(m.contextWindow, effective.reserveTokens) !== modelValues(m.contextWindow, policy).threshold) drift++;
	}
	lines.push(`Registry: ${fmt(models.length)} models, ${fmt(drift)} with drift.`);
	return lines;
}

/** The handler of /smart-compaction. */
export async function runCommand(args: string, ctx: any, deps: Deps, state: ExtensionState): Promise<void> {
	const [sub = ""] = args.trim().split(/\s+/).filter(Boolean);
	if (sub === "" || sub === "status") {
		// Wait for the load of the tool, so that the status never shows "loading". The load never rejects.
		await state.toolLoad;
		return report(ctx, deps, runStatus(ctx, deps, state));
	}
	if (sub === "apply") {
		await runApply(ctx, deps);
		return;
	}
	report(ctx, deps, [USAGE]);
}
