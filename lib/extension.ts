// The extension logic of pi-smart-compaction. The entry file (extensions/smart-compaction.ts) gives the pi functions
// as dependencies, so that bun can test this file without pi.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CODES, scText } from "./codes.ts";
import { USAGE, applyAgainLine, runCommand, takeReloadHandoff } from "./command.ts";
import {
	type EffectiveCompaction,
	isValidWindow,
	loadPolicy,
	policyWarnings,
	summaryWordLimit,
} from "./policy.ts";
import { otherCompactionPackages, otherPruningPackages, toolOwner } from "./guard.ts";
import { type ResultLineData, estimateAfter, resultLine } from "./result-line.ts";
import { countResult, newReasoningCounts, trimReasoning } from "./reasoning.ts";
import { type Deps, type ExtensionState, type Marker, PACKAGE_ID, isVirtualModel } from "./shared.ts";
import { carryFileLists, errorText, mergeInstructions, writeSummary } from "./summary.ts";
import { jsonEqual } from "./settings-file.ts";
import { readStateChecked } from "./state.ts";
import { loadUserConfig, switchReason } from "./switches.ts";
import { loadTexts, loadTriggerTexts } from "./texts.ts";
import { type PruneRuntime, registerPruneEarly, registerPruneLate, registerRecallWhenPruned } from "./prune.ts";
import { registerTrigger } from "./trigger.ts";

export { isVirtualModel };
export type { Deps, ExtensionState, SettingsManagerLike } from "./shared.ts";
export { RETRY_NOTE, capThinking, carryFileLists, mergeInstructions, pickThinking } from "./summary.ts";

/** The version in <pkgDir>/package.json, or "unknown". */
function packageVersion(pkgDir: string): string {
	try {
		const version = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).version;
		return typeof version === "string" ? version : "unknown";
	} catch {
		return "unknown";
	}
}

/** Register the handlers and the /smart-compaction command (lib/command.ts). */
export function register(realPi: any, deps: Deps): ExtensionState {
	const loaded = loadPolicy(deps.pkgDir);
	const user = loadUserConfig(deps.getAgentDir(), deps.env ?? process.env, loaded.policy, loaded.pruneRules);
	const { switches, sources, policy } = user;
	const texts = loadTexts(deps.pkgDir, switches.style);
	const summaryOff = switches.summary === "off";
	// With the summary switch off, pi writes its default summary. Thus the marker names no style.
	const marker: Marker = summaryOff ? { version: packageVersion(deps.pkgDir) } : { version: packageVersion(deps.pkgDir), style: switches.style };
	const reasoningKeep = switches.reasoning === "keep";
	const reason = (name: Parameters<typeof switchReason>[2]) => switchReason(switches, sources, name);
	const loadErrors = [...texts.errors, ...(loaded.error ? [loaded.error] : []), ...user.warnings];
	const state: ExtensionState = {
		switches,
		switchSources: sources,
		policy,
		pruneRules: user.pruneRules,
		pruneRuleSources: user.pruneRuleSources,
		reasoning: newReasoningCounts(),
	};
	const warnedModels = new Set<string>();
	let errorsShown = false;
	/** The opt-in state of this session: read at the first model check. "none" means no state file. */
	let optIn: "none" | "policy-changed" | "on" | undefined;
	/** The keys of the warnings that warnOnce showed in this session. */
	const warnedKeys = new Set<string>();

	/**
	 * The pi API for the handlers of this package. Its on() wraps each handler: while the package is passive, the handler
	 * returns undefined at once. The first session_start handler sets the passive state, so it uses realPi.on.
	 */
	const pi = Object.create(realPi);
	pi.on = (event: string, handler: (...args: any[]) => any) => realPi.on(event, (...args: any[]) => (state.passive ? undefined : handler(...args)));

	/** Show a warning one time in each session. The key names the warning. Without UI, show nothing. */
	const warnOnce = (ctx: any, key: string, text: string) => {
		if (!ctx?.hasUI || warnedKeys.has(key)) return;
		warnedKeys.add(key);
		ctx.ui.notify(text, "warning");
	};

	// This handler comes first, so that a new session starts with new warnings and new counts.
	// The lists of pi are complete after the load of all extensions, so the guard runs here and not in register().
	realPi.on("session_start", (_event: any, ctx: any) => {
		warnedKeys.clear();
		warnedModels.clear();
		errorsShown = false;
		optIn = undefined;
		state.reasoning = newReasoningCounts();
		let tools: any[] = [];
		let commands: any[] = [];
		try {
			tools = realPi.getAllTools?.() ?? [];
			commands = realPi.getCommands?.() ?? [];
		} catch {
			// No lists: no guard and no hint.
		}
		// The conflict guard (D2). pi gives the first extension that registered compact_context. With the trigger off, this
		// package registers no tool, so no conflict is possible: the other tool goes to the hint of other packages.
		const owner = switches.trigger === "off" ? undefined : toolOwner(tools, deps.entryPath);
		state.passive = owner === undefined ? undefined : { owner };
		if (owner !== undefined) {
			const what = `another package owns compact_context: ${owner}. This package does nothing in this session.`;
			warnOnce(ctx, "conflict", scText("SC_CONFLICT", what, CODES.SC_CONFLICT.fix));
		}
		// The other extensions that may also change compaction. In passive mode, the warning already names the owner.
		state.otherPackages = otherCompactionPackages(commands, tools, deps.entryPath).filter((name) => name !== owner);
		// The other extensions that may also remove tool output. Only with prune test or on: the hint is not necessary with prune off.
		if (switches.prune === "test" || switches.prune === "on") state.otherPruners = otherPruningPackages(commands, tools, deps.entryPath);
	});

	// After /smart-compaction apply or reset, the old instance reloads the session and shows its result with the ctx of this
	// instance. Also in passive mode: the command works in each mode.
	realPi.on("session_start", (event: any, ctx: any) => takeReloadHandoff(event, ctx, deps));

	// Remove the old reasoning from each Anthropic request. The reasoning switch "keep" turns it off.
	if (!reasoningKeep) {
		pi.on("before_provider_request", (event: any, ctx: any) => {
			if (ctx?.model?.api !== "anthropic-messages") return;
			try {
				const result = trimReasoning(event?.payload);
				countResult(state.reasoning, result);
				return result.payload;
			} catch (err) {
				state.reasoning.unchanged.error = (state.reasoning.unchanged.error ?? 0) + 1;
				warnOnce(ctx, "reasoning", scText("SC_REASONING_FAILED", `the reasoning removal failed: ${errorText(err)}.`, CODES.SC_REASONING_FAILED.fix));
				return undefined;
			}
		});
	}

	const settingsFor = (ctx: any) =>
		deps.SettingsManager.create(ctx.cwd, deps.getAgentDir(), { projectTrusted: ctx.isProjectTrusted?.() === true });

	/** The summary instructions, with the word limit for the window of the model. */
	const summaryText = (model: any) =>
		texts.summary.replaceAll("{{maxWords}}", summaryWordLimit(model?.contextWindow, policy).toLocaleString("en-US"));

	/**
	 * Write a summary through writeSummary. The policy text is the summary text, or undefined when the summary switch is off.
	 * The summary hook and the compact_context tool use this closure. An error goes to the caller.
	 * attempts.failed counts the requests that failed before the result: a token-cap failure and each retry of pi compact().
	 */
	const summarize = async (
		ctx: any,
		preparation: any,
		branchEntries: any[],
		focus: string | undefined,
		signal: AbortSignal | undefined,
		attempts: { failed: number } = { failed: 0 },
	) => {
		const result = await writeSummary(
			{
				preparation,
				branchEntries,
				focus,
				policyText: summaryOff ? undefined : summaryText(ctx.model),
				model: ctx.model,
				signal,
				sessionLevel: pi.getThinkingLevel(),
				streamFn: (m, c, o) => ctx.modelRegistry.streamSimple(m, c, o),
				retrySettings: settingsFor(ctx).getRetrySettings(),
			},
			deps,
			(level) => {
				if (ctx.hasUI) ctx.ui.notify(`${PACKAGE_ID}: the summary hit the token cap. A second attempt at thinking level ${level} succeeded.`, "info");
			},
			// The retry callbacks of pi compact(). pi shows a retry of its own summary; this note does the same for the package summary.
			{
				onRetryScheduled: (attempt: number, maxAttempts: number, delayMs: number, errorMessage: string) => {
					attempts.failed++;
					if (!ctx.hasUI) return;
					const what = `summary attempt ${attempt} of ${maxAttempts} failed (${errorText(errorMessage)}). pi tries again in ${Math.round(delayMs / 1000)} s.`;
					ctx.ui.notify(scText("SC_SUMMARY_RETRY", what, CODES.SC_SUMMARY_RETRY.fix), "warning");
				},
			},
			() => {
				attempts.failed++;
			},
		);
		// pi keeps the details of an extension compaction. The marker tells pi-compaction-measure the package and the style.
		return { ...result, details: { ...(result.details ?? {}), smartCompaction: marker } };
	};

	/** The estimate of the context size after a compaction, or undefined when the entry file gave no estimateTokens. */
	const sizeAfter = (preparation: any, summary: string) => (deps.estimateTokens ? estimateAfter(preparation, summary, deps.estimateTokens) : undefined);

	// The prune of old tool output. With the prune switch off, only a check for recall_output in a pruned session.
	// The prune context_with_system handler must come before the context_with_system handler of the trigger (registerTrigger):
	// the trigger records the messages for the cached summary, and these messages must have the stubs of the request.
	let pruneRuntime: PruneRuntime | undefined;
	if (switches.prune === "off") registerRecallWhenPruned(pi, state);
	else {
		pruneRuntime = registerPruneEarly(pi, {
			mode: switches.prune,
			rules: state.pruneRules,
			state,
			version: marker.version,
			trigger: switches.trigger,
			pkgDir: deps.pkgDir,
			warnOnce,
			getPromptCacheTtlMs: deps.getPromptCacheTtlMs,
			env: deps.env ?? process.env,
		});
	}

	// The context notes and the compact_context tool. The trigger switch "off" turns them off.
	if (switches.trigger === "off") {
		state.tool = "off";
		state.cachedSummary = { mode: "off", offReason: reason("trigger"), cache: 0, fallback: 0 };
	} else {
		const trigger = loadTriggerTexts(deps.pkgDir);
		if (trigger.error) loadErrors.push(trigger.error);
		registerTrigger(pi, {
			policy,
			texts: trigger.texts,
			state,
			settingsFor,
			warnOnce,
			summarize,
			sizeAfter,
			marker,
			loadPrepareCompaction: deps.loadPrepareCompaction,
			// The cached summary of compact_context. The first reason that applies turns it off.
			cached: {
				offReason:
					switches.cachedSummary === "off"
						? reason("cachedSummary")
						: summaryOff
							? reason("summary")
							: deps.convertToLlm === undefined
								? "the entry file gave no convertToLlm"
								: undefined,
				template: texts.cachedSummary,
				summaryText,
				convertToLlm: deps.convertToLlm,
				trim: !reasoningKeep,
				getSupportedThinkingLevels: deps.getSupportedThinkingLevels,
				sessionLevel: () => pi.getThinkingLevel(),
			},
		});
	}

	// The prune turn_end handler must come after the turn_end handler of the trigger (registerTrigger): it must see the
	// compaction draft or the note of the trigger in event.entries. A compaction draft cancels the prune drafts; a note comes
	// before them. With the trigger off, the prune also needs this handler.
	if (pruneRuntime) registerPruneLate(pi, pruneRuntime);

	/**
	 * The result line of the last summary of the threshold path. session_compact shows it only when pi kept this summary:
	 * the hook of another package that runs later can replace it.
	 */
	let pendingLine: { summary: string; data: ResultLineData } | undefined;
	realPi.on("session_start", () => {
		pendingLine = undefined;
	});

	pi.on("session_before_compact", async (event: any, ctx: any) => {
		pendingLine = undefined;
		// pi makes its own summary from the same preparation when this hook returns nothing. pi does not carry the
		// file lists of an earlier extension compaction, so add them in each case.
		if (event.preparation?.fileOps) carryFileLists(event.preparation, event.branchEntries ?? []);
		if (summaryOff) return;
		const model = ctx.model;
		if (!model || isVirtualModel(model)) return;
		// All steps stay in the try block. Any error gives one warning, and then pi tries its default summary.
		try {
			const attempts = { failed: 0 };
			const compaction = await summarize(ctx, event.preparation, event.branchEntries ?? [], event.customInstructions, event.signal, attempts);
			// The result line is best-effort. An error in the size estimate does not discard the summary.
			try {
				pendingLine = {
					summary: compaction.summary,
					data: {
						before: event.preparation.tokensBefore,
						after: sizeAfter(event.preparation, compaction.summary),
						source: "pi",
						usage: compaction.usage,
						failedAttempts: attempts.failed,
					},
				};
			} catch {}
			return { compaction };
		} catch (err) {
			if (event.signal?.aborted) return;
			const what = `the summary failed: ${errorText(err)}. pi now tries its default summary.`;
			if (ctx.hasUI) ctx.ui.notify(scText("SC_SUMMARY_FAILED", what, CODES.SC_SUMMARY_FAILED.fix), "warning");
		}
	});

	pi.on("session_compact", (event: any, ctx: any) => {
		const pending = pendingLine;
		pendingLine = undefined;
		if (!pending || !event?.fromExtension || event.compactionEntry?.summary !== pending.summary) return;
		if (ctx?.hasUI) ctx.ui.notify(resultLine(pending.data), "info");
	});

	pi.on("session_before_tree", (event: any, ctx: any) => {
		if (summaryOff) return;
		const preparation = event.preparation;
		if (!preparation?.userWantsSummary) return;
		return {
			customInstructions: mergeInstructions(preparation.customInstructions, summaryText(ctx?.model)),
			replaceInstructions: preparation.replaceInstructions,
		};
	});

	/**
	 * Read the opt-in state one time in each session. Without a state file, there are no drift warnings (the user did not opt in).
	 * A state file that is not valid, or a policy that changed after apply, gives one warning and no drift warnings.
	 */
	const readOptIn = (ctx: any) => {
		if (optIn) return optIn;
		const record = readStateChecked(deps.getAgentDir());
		if (record.error) {
			warnOnce(ctx, "state-file", record.error.message);
			optIn = "none";
		} else if (!record.state) optIn = "none";
		else if (!jsonEqual(record.state.policy, policy)) {
			warnOnce(ctx, "policy-changed", scText("SC_POLICY_CHANGED", "the policy changed after the last apply.", CODES.SC_POLICY_CHANGED.fix));
			optIn = "policy-changed";
		} else optIn = "on";
		return optIn;
	};

	const checkModel = (model: any, ctx: any) => {
		if (!ctx.hasUI) return;
		if (!errorsShown) {
			errorsShown = true;
			for (const error of loadErrors) ctx.ui.notify(error, "warning");
		}
		if (readOptIn(ctx) === "none") return;
		// An apply of 0.1.2 or earlier wrote top-level values. Ask for apply again, one time in a session.
		if (!warnedKeys.has("apply-again")) {
			const record = readStateChecked(deps.getAgentDir()).state;
			const again = record ? applyAgainLine(deps.getAgentDir(), record) : undefined;
			if (again) warnOnce(ctx, "apply-again", again);
		}
		if (optIn !== "on") return;
		if (!model || isVirtualModel(model) || !isValidWindow(model.contextWindow)) return;
		const key = `${model.provider}/${model.id}`;
		if (warnedModels.has(key)) return;
		warnedModels.add(key);
		let effective: EffectiveCompaction;
		try {
			effective = settingsFor(ctx).getCompactionSettings(model);
		} catch (err) {
			ctx.ui.notify(scText("SC_SETTINGS_LOAD", `the compaction settings do not load: ${(err as Error).message}`, CODES.SC_SETTINGS_LOAD.fix), "warning");
			return;
		}
		const promptTokens = Math.round((ctx.getSystemPrompt?.() ?? "").length / 4);
		for (const warning of policyWarnings(key, model.contextWindow, effective, promptTokens, policy)) {
			ctx.ui.notify(warning, "warning");
		}
	};
	pi.on("session_start", (_event: any, ctx: any) => checkModel(ctx.model, ctx));
	pi.on("model_select", (event: any, ctx: any) => checkModel(event?.model ?? ctx.model, ctx));

	pi.registerCommand?.(PACKAGE_ID, {
		description: `Show the smart-compaction state, or opt in to its compaction threshold. ${USAGE.replace("Usage: ", "")}`,
		handler: (args: string, ctx: any) => runCommand(args ?? "", ctx, deps, state),
	});

	return state;
}
