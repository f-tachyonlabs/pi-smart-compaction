// The /smart-compaction command: status, apply, and reset.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CODES, ScError, scText } from "./codes.ts";
import {
	type EffectiveCompaction,
	type ModelInfo,
	PRUNE_RULE_KEYS,
	type Policy,
	type PruneRules,
	buildCompactionBlock,
	compactionStart,
	isValidWindow,
	modelValues,
	noteValues,
	percentOf,
	policyWarnings,
	resolveValue,
	toolMinimum,
} from "./policy.ts";
import { newReasoningCounts } from "./reasoning.ts";
import {
	type Change,
	applyChanges,
	changeLines,
	countChanges,
	jsonEqual,
	mergeCompaction,
	oldAbsent,
	parseSettings,
	reverseChange,
	stillApplied,
	withSettingsLock,
	writeChangeFile,
	writeSettingsChecked,
} from "./settings-file.ts";
import { type Deps, type ExtensionState, PACKAGE_ID, isVirtualModel } from "./shared.ts";
import { type OptInState, STATE_FILE, deleteState, mergeStateChanges, needsApplyAgain, readStateChecked, writeState } from "./state.ts";
import { type SwitchName, USER_FILE, switchReason } from "./switches.ts";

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

/**
 * Show a report. With a UI: a notification of this level. Without a UI: "info" goes to stdout; "warning" goes to stderr
 * and sets the exit code 1, so that a script sees the failure.
 */
export function report(ctx: any, deps: Deps, lines: string[], level: "info" | "warning" = "info"): void {
	const text = lines.join("\n");
	if (ctx.hasUI) return ctx.ui.notify(text, level);
	if (level === "info") return (deps.print ?? ((t: string) => process.stdout.write(t)))(`${text}\n`);
	(deps.printErr ?? ((t: string) => process.stderr.write(t)))(`${text}\n`);
	(deps.setExitCode ?? ((code: number) => (process.exitCode = code)))(1);
}

/** The models of the current scope, as provider, id, and contextWindow. */
export function listModels(ctx: any): ModelInfo[] {
	return (ctx.modelRegistry.getAll() as any[]).map((model) => ({
		provider: model.provider,
		id: model.id,
		contextWindow: model.contextWindow,
	}));
}

/** The most value lines in the confirm dialog. The change file has the full list. */
const DIALOG_LINES = 20;

/** The version in <pkgDir>/package.json. */
const packageVersion = (deps: Deps) => String(readJson(join(deps.pkgDir, "package.json")).version ?? "unknown");

/** Read <agentDir>/settings.json. A missing file gives {}. A parse error throws SC_SETTINGS_PARSE. */
function readSettings(path: string): Record<string, unknown> {
	return existsSync(path) ? parseSettings(readFileSync(path, "utf8"), path) : {};
}

/** The confirm text: the head lines, the counts, the first changed or removed values, and the path of the change file. */
function dialogText(head: string[], changes: Change[], changeFile: string): string {
	const counts = countChanges(changes);
	// The new values are a count only. The existing values that change or go away are listed.
	const listed = changeLines(changes.filter((c) => !oldAbsent(c)));
	const shown = listed.slice(0, DIALOG_LINES);
	const more = listed.length - shown.length;
	return [
		...head,
		`Changes: ${fmt(counts.added)} new, ${fmt(counts.changed)} changed, ${fmt(counts.removed)} removed.`,
		...shown,
		...(more > 0 ? [`and ${fmt(more)} more.`] : []),
		`Full list: ${changeFile}`,
	].join("\n");
}

/**
 * The shared steps of apply and reset after the change list exists: the change file, the confirm dialog (or --yes),
 * the checked write with a backup, and the result lines. The result is the result lines, or undefined when nothing changed.
 */
async function confirmAndWrite(
	sub: "apply" | "reset",
	args: string[],
	ctx: any,
	deps: Deps,
	plan: {
		path: string;
		expected: unknown;
		next: Record<string, unknown>;
		changes: Change[];
		head: string[];
		/** The head for print mode, which has no cap. The default is head. */
		printHead?: string[];
		/** Lines for the change file only, before the change lines. */
		fileHead?: string[];
		title: string;
		existed: boolean;
		/** Runs after the write of settings.json, inside the lock. It must catch its own errors. */
		afterWrite?: () => void;
	},
): Promise<{ lines: string[]; written: boolean; backup?: string; level: "info" | "warning" }> {
	const now = deps.now?.() ?? new Date();
	const backupDir = join(deps.getAgentDir(), "backups");
	const all = changeLines(plan.changes);
	const changeFile = writeChangeFile(backupDir, "settings.json", [...(plan.fileHead ?? []), ...all], now);
	if (ctx.hasUI) {
		const yes = await ctx.ui.confirm(plan.title, dialogText(plan.head, plan.changes, changeFile));
		if (!yes) return { lines: ["Nothing changed."], written: false, level: "info" };
	} else {
		const listing = [...(plan.printHead ?? plan.head), ...all];
		if (!args.includes("--yes")) {
			return { lines: [...listing, `Change list: ${changeFile}`, needsYes(sub)], written: false, level: "warning" };
		}
		(deps.print ?? ((t: string) => process.stdout.write(t)))(`${listing.join("\n")}\n`);
	}
	const { backup } = writeSettingsChecked(plan.path, plan.expected, plan.next, backupDir, now, deps.duringLock, plan.afterWrite);
	const backupText = backup ?? (plan.existed ? "none" : "none (settings.json did not exist)");
	const lines = [`Changed: ${fmt(plan.changes.length)} values. Backup: ${backupText}. Change list: ${changeFile}.`];
	return { lines, written: true, level: "info", ...(backup && { backup }) };
}

/** The SC_NEEDS_YES stop of print mode. */
const needsYes = (sub: "apply" | "reset") =>
	scText("SC_NEEDS_YES", "nothing changed: print mode has no confirmation dialog.", CODES.SC_NEEDS_YES.fix.replace("{sub}", sub));

/** The SC_STATE_DELETE line: reset wrote settings.json (or had nothing to write), but the state file stays. */
const stateDeleteLine = (agentDir: string, err: unknown) => {
	const file = join(agentDir, STATE_FILE);
	return scText("SC_STATE_DELETE", `the delete of ${file} failed: ${(err as Error).message}.`, CODES.SC_STATE_DELETE.fix.replace("{file}", file));
};

/** The result of apply or reset: the lines, the report level, and true when the session must reload. */
interface Outcome {
	lines: string[];
	level?: "info" | "warning";
	reload?: boolean;
}

/**
 * The hand-off of a report across a reload. After await ctx.reload(), pi makes the old ctx stale: each getter throws.
 * Thus the old command frame puts a hand-off object on globalThis before the reload. The session_start handler of the new
 * instance of the package (takeReloadHandoff) gives it a show function that uses the new ctx.
 */
const HANDOFF = Symbol.for("pi-smart-compaction:reload-handoff");
interface Handoff {
	agentDir: string;
	show?: (lines: string[], level: "info" | "warning") => void;
}

/** For the session_start handler of a new instance: take the open hand-off of this agent directory, if there is one. */
export function takeReloadHandoff(event: any, ctx: any, deps: Deps): void {
	if (event?.reason !== "reload") return;
	const handoff = (globalThis as any)[HANDOFF] as Handoff | undefined;
	if (!handoff || handoff.show || handoff.agentDir !== deps.getAgentDir()) return;
	handoff.show = (lines, level) => report(ctx, deps, lines, level);
}

/**
 * Reload the session, then report the lines with the ctx of the new instance. Do not use ctx after the reload: pi makes it
 * stale. The report comes after the reload, so that the status line of pi ("Reloaded ...") does not replace it.
 * If no new instance took the hand-off (a host without a reload, or a reload that failed), try the old ctx.
 */
async function reloadAndReport(ctx: any, deps: Deps, lines: string[], level: "info" | "warning"): Promise<string[]> {
	// The UI object of pi stays usable after a reload (only the ctx getters check that the ctx is active). If the reload fails
	// after pi made the ctx stale, this object still shows the lines next to pi's "Reload failed".
	const ui = ctx.hasUI ? ctx.ui : undefined;
	const handoff: Handoff = { agentDir: deps.getAgentDir() };
	(globalThis as any)[HANDOFF] = handoff;
	let failure: unknown;
	try {
		await ctx.reload?.();
	} catch (err) {
		failure = err;
	}
	if ((globalThis as any)[HANDOFF] === handoff) delete (globalThis as any)[HANDOFF];
	if (handoff.show) {
		const shown = [...lines, "The session reloaded."];
		handoff.show(shown, level);
		if (failure !== undefined) throw failure;
		return shown;
	}
	const shown = [...lines, "Run /reload to use the new values."];
	try {
		if (ui) ui.notify(shown.join("\n"), level);
		else report(ctx, deps, shown, level);
	} catch {
		// No UI can show the lines. The backup and the change list stay on disk, and pi shows its own reload messages.
	}
	if (failure !== undefined) throw failure;
	return shown;
}

/**
 * Run apply or reset, and report the lines. An ScError stops the command before the write of settings.json (or the
 * write itself fails), so it gives a warning report with its message and "Nothing changed.". Other errors go to pi.
 * After a reload, the report uses the ctx of the new instance (reloadAndReport).
 */
async function guarded(ctx: any, deps: Deps, run: () => Promise<Outcome>): Promise<string[]> {
	let outcome: Outcome;
	try {
		outcome = await run();
	} catch (err) {
		if (!(err instanceof ScError)) throw err;
		outcome = { lines: [err.message, "Nothing changed."], level: "warning" };
	}
	const level = outcome.level ?? "info";
	if (outcome.reload) return reloadAndReport(ctx, deps, outcome.lines, level);
	report(ctx, deps, outcome.lines, level);
	return outcome.lines;
}

/** At most DIALOG_LINES of the lines, then "and N more." when there are more. */
const capped = (lines: string[]) => (lines.length > DIALOG_LINES ? [...lines.slice(0, DIALOG_LINES), `and ${fmt(lines.length - DIALOG_LINES)} more.`] : lines);

/** The threshold line of the current model, before and after. */
function thresholdLine(ctx: any, before: unknown, after: Record<string, unknown>): string[] {
	const model = ctx.model;
	if (!model || !isValidWindow(model.contextWindow)) return [];
	const key = `${model.provider}/${model.id}`;
	/** The threshold at one time, or the value that pi cannot read. pi stops with an error on a value that is not a whole number of 0 or more. */
	const startOf = (compaction: unknown, when: string) => {
		// The order and the checks of pi. pi's defaults apply to a missing field: reserveTokens 16,384.
		const reserve = resolveValue(compaction, key, "reserveTokens");
		if ("error" in reserve) return `pi cannot read ${reserve.error} ${when}`;
		return `compaction starts at ${fmt(compactionStart(model.contextWindow, reserve.value))} tokens ${when}`;
	};
	const now = startOf(before, "now");
	const later = startOf(after, "after the change");
	// Two thresholds share one subject: "compaction starts at A tokens now, and at B tokens after the change".
	const both = now.startsWith("compaction") && later.startsWith("compaction");
	return [`${key}: ${now}, and ${both ? later.replace(/^compaction starts at/, "at") : later}.`];
}

/**
 * Opt in to the policy threshold. Write the policy values of each registry model into <agentDir>/settings.json,
 * and record each change in the state file. args can hold "--yes" for print mode.
 */
export async function runApply(args: string[], ctx: any, deps: Deps, state: ExtensionState): Promise<string[]> {
	return guarded(ctx, deps, async () => {
		const agentDir = deps.getAgentDir();
		const previous = readStateChecked(agentDir);
		if (previous.error) throw previous.error;
		const path = join(agentDir, "settings.json");
		const existed = existsSync(path);
		const settings = readSettings(path);
		const models = listModels(ctx).filter((m) => typeof m.provider === "string" && typeof m.id === "string" && isValidWindow(m.contextWindow));
		const block = buildCompactionBlock(models, state.policy);
		const earlier = previous.state?.changes ?? [];
		const { compaction, changes } = mergeCompaction(settings.compaction, block, models.map((m) => `${m.provider}/${m.id}`), earlier);
		const version = packageVersion(deps);
		/** True when the state file is missing, or has another version or policy. */
		const stale = (record: OptInState | undefined) => !record || record.version !== version || !jsonEqual(record.policy, state.policy);
		/**
		 * Write the state file. Call it only inside the lock of settings.json: it reads the state file again, so that the
		 * records of another apply that wrote the file after the first read stay.
		 */
		const record = (written: Change[]) => {
			const now = readStateChecked(agentDir);
			if (now.error) throw now.error;
			writeState(agentDir, {
				version,
				time: (deps.now?.() ?? new Date()).toISOString(),
				policy: state.policy,
				changes: mergeStateChanges(now.state?.changes ?? [], written),
			});
		};
		if (changes.length === 0) {
			const upToDate = "Up to date: settings.json already has the policy values.";
			if (!stale(previous.state)) return { lines: [upToDate] };
			// Only the state file changes. Print mode needs --yes for this write too.
			if (!ctx.hasUI && !args.includes("--yes")) {
				return { lines: [upToDate, `The opt-in record ${join(agentDir, STATE_FILE)} needs the version and the policy of this run.`, needsYes("apply")], level: "warning" };
			}
			withSettingsLock(path, () => {
				deps.duringLock?.();
				// Read settings.json and the state file again under the lock.
				if (!jsonEqual(readSettings(path).compaction, settings.compaction)) {
					throw new ScError("SC_SETTINGS_CHANGED", `the compaction settings in ${path} changed after the preview.`, CODES.SC_SETTINGS_CHANGED.fix);
				}
				const now = readStateChecked(agentDir);
				if (now.error) throw now.error;
				if (stale(now.state)) record([]);
			});
			return { lines: [upToDate] };
		}
		let stateError: unknown;
		const result = await confirmAndWrite("apply", args, ctx, deps, {
			path,
			expected: settings.compaction,
			next: compaction,
			changes,
			head: thresholdLine(ctx, settings.compaction, compaction),
			title: "Apply the smart-compaction threshold?",
			existed,
			// Inside the lock: the state file and settings.json change together.
			afterWrite: () => {
				try {
					record(changes);
				} catch (err) {
					stateError = err;
				}
			},
		});
		if (!result.written) return { lines: result.lines, level: result.level };
		// settings.json has the new values now. A failure of the state file must not hide that: report it, and reload.
		const lines = [...result.lines];
		let level: "info" | "warning" = "info";
		if (stateError !== undefined) {
			const err = stateError;
			const file = join(agentDir, STATE_FILE);
			const backup = result.backup ? `Backup: ${result.backup}.` : "settings.json did not exist before this apply.";
			const what = `the write of ${file} failed: ${(err as Error).message}. settings.json has the new values, but reset cannot undo this apply. ${backup}`;
			lines.push(scText("SC_STATE_WRITE", what, CODES.SC_STATE_WRITE.fix));
			level = "warning";
		}
		return { lines, level, reload: ctx.hasUI };
	});
}

/**
 * Undo apply. For each value in the state file that settings.json still holds, put back the old value (or delete the field).
 * List each value that changed after apply, and keep it. Then delete the state file.
 */
export async function runReset(args: string[], ctx: any, deps: Deps, _state: ExtensionState): Promise<string[]> {
	return guarded(ctx, deps, async () => {
		const agentDir = deps.getAgentDir();
		const stateFile = readStateChecked(agentDir);
		if (stateFile.error) throw stateFile.error;
		if (!stateFile.state) return { lines: [scText("SC_NO_STATE", "reset found no earlier apply in this agent directory.", CODES.SC_NO_STATE.fix)] };
		const path = join(agentDir, "settings.json");
		const existed = existsSync(path);
		const settings = readSettings(path);
		const current = (settings.compaction ?? {}) as Record<string, any>;
		const back: Change[] = [];
		const skipped: string[] = [];
		for (const c of stateFile.state.changes) {
			// settings.json still holds the value that apply wrote: the same value, or the same absent field.
			if (stillApplied(current, c)) back.push(reverseChange(c));
			else skipped.push(`Skipped (changed after apply): ${changeLines([c])[0]}`);
		}
		// Print mode has no dialog and no cap: stdout lists each skipped value. The UI shows at most DIALOG_LINES.
		const shownSkipped = ctx.hasUI ? capped(skipped) : skipped;
		if (back.length === 0) {
			const nothing = "Nothing to reset: settings.json has none of the values that apply wrote.";
			// Only the state file changes. Print mode needs --yes for this delete too.
			if (!ctx.hasUI && !args.includes("--yes")) return { lines: [...shownSkipped, nothing, needsYes("reset")], level: "warning" };
			// The state file goes away. Thus a long list of skipped values goes to a change file first.
			const listed = skipped.length > DIALOG_LINES ? [`Full list: ${writeChangeFile(join(agentDir, "backups"), "settings.json", skipped, deps.now?.() ?? new Date())}`] : [];
			try {
				deleteState(agentDir);
			} catch (err) {
				return { lines: [...shownSkipped, ...listed, nothing, stateDeleteLine(agentDir, err)], level: "warning" };
			}
			return { lines: [...shownSkipped, ...listed, `${nothing} The opt-in record is deleted.`] };
		}
		const next = applyChanges(settings.compaction, back);
		let deleteError: unknown;
		const result = await confirmAndWrite("reset", args, ctx, deps, {
			path,
			expected: settings.compaction,
			next,
			changes: back,
			head: [...capped(skipped), ...thresholdLine(ctx, settings.compaction, next)],
			printHead: [...skipped, ...thresholdLine(ctx, settings.compaction, next)],
			fileHead: skipped,
			title: "Reset the smart-compaction threshold?",
			existed,
			// Inside the lock: the state file goes away together with the write of settings.json.
			afterWrite: () => {
				try {
					deleteState(agentDir);
				} catch (err) {
					deleteError = err;
				}
			},
		});
		if (!result.written) return { lines: result.lines, level: result.level };
		// In print mode, stdout already lists each skipped value before the write. The result does not list them again.
		const lines = [...(ctx.hasUI ? capped(skipped) : []), ...result.lines];
		if (deleteError !== undefined) return { lines: [...lines, stateDeleteLine(agentDir, deleteError)], level: "warning", reload: ctx.hasUI };
		return { lines, reload: ctx.hasUI };
	});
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

/** The word for a count: the singular for 1, else the plural. */
const counted = (n: number, one: string, many: string) => `${fmt(n)} ${n === 1 ? one : many}`;

/**
 * The status line of the prune, with the counts of this session. In test mode, the line also gives the arm of this window.
 * Before the first session_start, the counts are 0.
 */
export function pruneStatusLine(state: ExtensionState): string {
	const mode = state.switches.prune;
	if (mode === "off") return "Prune: off.";
	const reason = switchReason(state.switches, state.switchSources, "prune");
	const p = state.prune ?? { coldPoints: 0, items: 0, chars: 0, recalls: 0 };
	const window = mode === "test" ? `, this window: ${p.arm ?? "not known yet"}` : "";
	const counts = [
		counted(p.coldPoints, "cold point", "cold points"),
		counted(p.items, "item pruned", "items pruned"),
		`${fmt(p.chars)} characters removed`,
		counted(p.recalls, "recall", "recalls"),
	];
	return `Prune: ${mode} (${reason})${window}. This session: ${counts.join(", ")}.`;
}

/** The line of the prune rules, each with its source. */
function pruneRulesLine(state: ExtensionState): string {
	const source = (name: keyof PruneRules) => (state.pruneRuleSources[name] === "file" ? USER_FILE : "package");
	return `Prune rules: ${PRUNE_RULE_KEYS.map((name) => `${name} ${fmt(state.pruneRules[name])} (${source(name)})`).join(", ")}.`;
}

/** The status line of passive mode. */
const passiveLine = (deps: Deps, owner: string) => `${PACKAGE_ID} ${packageVersion(deps)}: passive (another package owns compact_context: ${owner}).`;

/** The words of the parts that are on, for line 1 of the short status. */
function partsOn(state: ExtensionState): string[] {
	const s = state.switches;
	const parts = [s.summary === "off" ? "summary off" : s.style === "ste" ? "STE summary" : "plain summary"];
	if (s.trigger !== "off") parts.push("context notes");
	// The cached summary works only through compact_context.
	const tool = s.trigger !== "off" && state.tool !== "off" && state.tool !== "not available";
	if (tool) parts.push("compact_context");
	if (tool && state.cachedSummary?.mode !== "off") parts.push("cached summary");
	if (s.reasoning !== "keep") parts.push("reasoning removal");
	return parts;
}

/**
 * The short status: what is on for the current model; the threshold and the opt-in state; the prune; and the other
 * packages that may also change compaction or prune tool output. In passive mode: the passive line and the other packages.
 */
export function runStatus(ctx: any, deps: Deps, state: ExtensionState): string[] {
	if (state.passive) return [passiveLine(deps, state.passive.owner), ...otherPackagesLines(state)];
	const model = ctx.model;
	const hasModel = model && isValidWindow(model.contextWindow);
	const key = hasModel ? `${model.provider}/${model.id}` : "no model selected";
	const lines = [`${PACKAGE_ID} ${packageVersion(deps)}: on for ${key} (${partsOn(state).join(", ")}).`];
	const record = readStateChecked(deps.getAgentDir());
	const optInHint = `Run /smart-compaction apply to opt in to the ${state.policy.ceilingPercent}% threshold.`;
	let start: number | undefined;
	let enabled = true;
	if (hasModel) {
		try {
			const effective = deps.SettingsManager.create(ctx.cwd, deps.getAgentDir(), { projectTrusted: ctx.isProjectTrusted?.() === true }).getCompactionSettings(model);
			start = compactionStart(model.contextWindow, effective.reserveTokens);
			enabled = effective.enabled;
		} catch (err) {
			lines.push(`Threshold: unknown, the compaction settings do not load (${(err as Error).message}).`);
			return [...lines, pruneStatusLine(state), ...otherPackagesLines(state)];
		}
	}
	if (record.error) lines.push(`Threshold: unknown opt-in, the state file is not valid. Run /smart-compaction details.`);
	else if (start !== undefined && !enabled) lines.push(`Threshold: none, automatic compaction is off.\n${CODES.SC_COMPACTION_OFF.fix} (SC_COMPACTION_OFF)`);
	else if (start === undefined) lines.push(`Threshold: no model selected.${record.state ? "" : ` ${optInHint}`}`);
	else if (!record.state) lines.push(`Threshold: pi default, ${fmt(start)} tokens. ${optInHint}`);
	else {
		const wanted = modelValues(model.contextWindow, state.policy).threshold;
		const same = enabled && start === wanted && jsonEqual(record.state.policy, state.policy);
		lines.push(
			same
				? `Threshold: ${fmt(start)} tokens (${percentOf(start, model.contextWindow)}% of the window), smart-compaction policy.`
				: `Threshold: ${fmt(start)} tokens. It differs from the policy: run /smart-compaction apply.`,
		);
	}
	const again = record.state ? applyAgainLine(deps.getAgentDir(), record.state) : undefined;
	return [...lines, pruneStatusLine(state), ...(again ? [again] : []), ...otherPackagesLines(state)];
}

/** The SC_APPLY_AGAIN text, or undefined. A settings.json that does not parse gives undefined: other lines report it. */
export function applyAgainLine(agentDir: string, record: OptInState): string | undefined {
	let settings: Record<string, unknown>;
	try {
		settings = readSettings(join(agentDir, "settings.json"));
	} catch {
		return undefined;
	}
	if (!needsApplyAgain(record, settings.compaction)) return undefined;
	return scText("SC_APPLY_AGAIN", lowerFirst(CODES.SC_APPLY_AGAIN.meaning), CODES.SC_APPLY_AGAIN.fix);
}

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/** The hint lines about other packages: compaction, then the prune (only with prune test or on). Or nothing. */
const otherPackagesLines = (state: ExtensionState) => {
	const lines = state.otherPackages && state.otherPackages.length > 0 ? [`Other packages may also change compaction: ${state.otherPackages.join(", ")}.`] : [];
	// In passive mode, this package removes no tool output, so no other package can conflict with it.
	const pruning = !state.passive && (state.switches.prune === "test" || state.switches.prune === "on");
	if (pruning && state.otherPruners && state.otherPruners.length > 0) lines.push(`Other packages may also prune tool output: ${state.otherPruners.join(", ")}.`);
	return lines;
};

/** The line of the switches, each with its source. */
function switchesLine(state: ExtensionState): string {
	const names: SwitchName[] = ["summary", "style", "trigger", "reasoning", "cachedSummary", "prune"];
	return `Switches: ${names.map((name) => `${name}: ${state.switches[name]} (${state.switchSources[name]})`).join(", ")}.`;
}

/** The opt-in line of details. */
function optInLine(record: { state?: OptInState; error?: { message: string } }): string {
	if (record.error) return `Opt-in: the state file is not valid. ${record.error.message}`;
	if (!record.state) return "Opt-in: no. Run /smart-compaction apply to opt in.";
	return `Opt-in: apply ran at ${record.state.time} (version ${record.state.version}).`;
}

/**
 * The full status lines: version, switches, prune rules, opt-in, summary instructions, reasoning removal, the active model,
 * context notes, the compact_context tool, the cached summary, the prune, registry drift, and the other packages.
 */
export function runDetails(ctx: any, deps: Deps, state: ExtensionState): string[] {
	const policy = state.policy;
	const lines = [
		state.passive ? passiveLine(deps, state.passive.owner) : `${PACKAGE_ID} ${packageVersion(deps)}`,
		switchesLine(state),
		pruneRulesLine(state),
		optInLine(readStateChecked(deps.getAgentDir())),
		summaryStatusLine(state),
		reasoningStatusLine(state),
	];
	let settings: ReturnType<Deps["SettingsManager"]["create"]>;
	try {
		settings = deps.SettingsManager.create(ctx.cwd, deps.getAgentDir(), { projectTrusted: ctx.isProjectTrusted?.() === true });
	} catch (err) {
		lines.push(`Compaction settings: do not load (${(err as Error).message}).`);
		return lines;
	}
	const model = ctx.model;
	let effective: EffectiveCompaction | undefined;
	let loadError: string | undefined;
	if (model && isValidWindow(model.contextWindow)) {
		try {
			effective = settings.getCompactionSettings(model);
		} catch (err) {
			loadError = (err as Error).message;
		}
	}
	if (model && isValidWindow(model.contextWindow) && loadError !== undefined) {
		const key = `${model.provider}/${model.id}`;
		lines.push(`Model: ${key}, window ${fmt(model.contextWindow)}.`);
		lines.push(`Compaction settings: do not load for ${key} (${loadError}). (SC_SETTINGS_LOAD)`, cachedSummaryStatusLine(state), pruneStatusLine(state));
	} else if (model && isValidWindow(model.contextWindow) && effective) {
		const key = `${model.provider}/${model.id}`;
		const wanted = modelValues(model.contextWindow, policy);
		const start = compactionStart(model.contextWindow, effective.reserveTokens);
		lines.push(`Model: ${key}, window ${fmt(model.contextWindow)}.`);
		lines.push(
			`Compaction: ${effective.enabled ? "on" : "off"}, starts at ${fmt(start)} tokens (${percentOf(start, model.contextWindow)}% of the window; threshold ${fmt(wanted.threshold)}), reserveTokens ${fmt(effective.reserveTokens)}, keepRecentTokens ${fmt(effective.keepRecentTokens)}.`,
		);
		const promptTokens = Math.round((ctx.getSystemPrompt?.() ?? "").length / 4);
		const warnings = policyWarnings(key, model.contextWindow, effective, promptTokens, policy);
		lines.push(warnings.length > 0 ? `Drift: ${warnings.join(" ")}` : "Drift: none.");
		lines.push(...triggerStatusLines(state, model, effective, policy), cachedSummaryStatusLine(state), pruneStatusLine(state));
	} else {
		lines.push("Model: none selected.", ...triggerStatusLines(state, undefined, undefined, policy), cachedSummaryStatusLine(state), pruneStatusLine(state));
	}
	const models = listModels(ctx).filter((m) => isValidWindow(m.contextWindow));
	let drift = 0;
	let failed = 0;
	for (const m of models) {
		let values: EffectiveCompaction;
		try {
			values = settings.getCompactionSettings(m);
		} catch {
			failed++;
			continue;
		}
		if (!values.enabled || compactionStart(m.contextWindow, values.reserveTokens) !== modelValues(m.contextWindow, policy).threshold) drift++;
	}
	const notLoaded = failed > 0 ? `, ${fmt(failed)} with settings that do not load` : "";
	lines.push(`Registry: ${fmt(models.length)} models, ${fmt(drift)} with drift${notLoaded}.`, ...otherPackagesLines(state));
	return lines;
}

/** The handler of /smart-compaction. */
export async function runCommand(args: string, ctx: any, deps: Deps, state: ExtensionState): Promise<void> {
	const [sub = ""] = args.trim().split(/\s+/).filter(Boolean);
	if (sub === "" || sub === "status" || sub === "details") {
		// Wait for the load of the tool, so that the status never shows "loading". The load never rejects.
		await state.toolLoad;
		return report(ctx, deps, sub === "details" ? runDetails(ctx, deps, state) : runStatus(ctx, deps, state));
	}
	const rest = args.trim().split(/\s+/).filter(Boolean).slice(1);
	const flagsOk = rest.every((arg) => arg === "--yes");
	if (sub === "apply" && flagsOk) {
		await runApply(rest, ctx, deps, state);
		return;
	}
	if (sub === "reset" && flagsOk) {
		await runReset(rest, ctx, deps, state);
		return;
	}
	report(ctx, deps, [USAGE]);
}
