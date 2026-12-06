// The context notes and the compact_context tool, with the cached summary of compact_context.
import {
	addUsage,
	answerRoomReason,
	buildPayload,
	cacheRetentionOf,
	cacheShare,
	fileListBlock,
	fileLists,
	fillInstruction,
	isCharged,
	limitReason,
	prefixCheck,
	replyText,
} from "./cached-summary.ts";
import { CODES, scText } from "./codes.ts";
import type { PrepareCompaction } from "./pi-internal.ts";
import { resultLine } from "./result-line.ts";
import {
	CACHED_SUMMARY_MIN_SHARE,
	type EffectiveCompaction,
	type Note,
	type Policy,
	compactionStart,
	isValidWindow,
	noteValues,
	percentOf,
	toolMinimum,
} from "./policy.ts";
import { type CachedSummaryState, type ExtensionState, type Marker, type SettingsManagerLike, isVirtualModel } from "./shared.ts";
import { capThinking, carryFileLists, errorText, pickThinking } from "./summary.ts";
import type { TriggerTexts } from "./texts.ts";

/** The custom message type of a context note. */
export const NOTE_TYPE = "smart-compaction:context";
/** The custom message type of a message from the compact_context tool. */
export const TOOL_MESSAGE_TYPE = "smart-compaction:compact";
/** The name of the tool that compacts the context at a natural break. */
export const TOOL_NAME = "compact_context";
/** The key of the UI status line of the extension. */
export const STATUS_KEY = "smart-compaction";
/** The status bar text while the model writes the cached summary. */
const CACHE_STATUS = "compact_context: the model writes the summary from the cache.";
/** The status bar text while pi writes the summary. */
const PI_STATUS = "compact_context: pi writes the summary.";

/** Replace each {name} placeholder that has a value. A number gets en-US thousands separators. Other placeholders stay. */
export function fillText(text: string, values: Record<string, string | number>): string {
	return text.replace(/\{(\w+)\}/g, (placeholder: string, name: string) => {
		if (!Object.hasOwn(values, name)) return placeholder;
		const value = values[name];
		return typeof value === "number" ? value.toLocaleString("en-US") : value;
	});
}

/** True when a context size of `value` tokens reaches the note. */
const reaches = (value: number, note: Note) => note.tokens <= value;

/**
 * The note that the context crossed since the last measurement: the note with the highest value v where last < v <= tokens.
 * Without a last measurement, the result is undefined.
 */
export function crossedNote(notes: Note[], last: number | undefined, tokens: number): Note | undefined {
	if (last === undefined) return undefined;
	let highest: Note | undefined;
	for (const note of notes) {
		// The new value reaches the note, and the last value did not reach it.
		if (!reaches(tokens, note) || reaches(last, note)) continue;
		// On a tie, the later note wins: it has the higher rank.
		if (!highest || note.tokens >= highest.tokens) highest = note;
	}
	return highest;
}

/**
 * The text of a note with the token count, the percent of the window, and the threshold.
 * The rank selects the text: "first" the first text, "middle" the second text, "last" the last text.
 * With fewer texts, a rank uses the last text that exists.
 */
export function noteText(texts: TriggerTexts, note: Note, tokens: number, window: number, threshold: number): string {
	const last = texts.notes.length - 1;
	const position = note.rank === "first" ? 0 : note.rank === "middle" ? 1 : last;
	const text = texts.notes[Math.min(position, last)];
	return fillText(text, { tokens, percent: percentOf(tokens, window), threshold });
}

export interface TriggerOptions {
	policy: Policy;
	texts: TriggerTexts;
	state: ExtensionState;
	/** The pi settings for the working directory of a context. */
	settingsFor: (ctx: any) => SettingsManagerLike;
	/** Show a warning one time in each session. The key names the warning. */
	warnOnce: (ctx: any, key: string, text: string) => void;
	/** The marker for details.smartCompaction of each compaction entry. */
	marker: Marker;
	/** Write a summary through the shared summary path (lib/summary.ts). The details of the result have the marker. */
	summarize: (
		ctx: any,
		preparation: any,
		branchEntries: any[],
		focus: string | undefined,
		signal: AbortSignal | undefined,
		attempts?: { failed: number },
	) => Promise<any>;
	/** The estimate of the context size after a compaction (lib/result-line.ts), or undefined without pi estimateTokens. */
	sizeAfter?: (preparation: any, summary: string) => number | undefined;
	/** Load prepareCompaction from the installed pi (lib/pi-internal.ts). */
	loadPrepareCompaction?: () => Promise<PrepareCompaction>;
	/** The cached summary of compact_context. Without this key, compact_context uses only the pi summary. */
	cached?: CachedOptions;
}

/** The data of the cached summary. lib/extension.ts makes it. */
export interface CachedOptions {
	/** The static reason when the path is off: a switch, or a missing dependency. Undefined means "on". */
	offReason: string | undefined;
	/** The instruction template (policy/cached-summary.md). */
	template: string;
	/** The summary instructions with {{maxWords}} filled, for a model. */
	summaryText: (model: any) => string;
	convertToLlm: ((messages: any[]) => any[]) | undefined;
	/** True when the reasoning removal is on. */
	trim: boolean;
	getSupportedThinkingLevels: (model: any) => string[];
	/** The thinking level of the session. */
	sessionLevel: () => string | undefined;
}

/** The result of a try of the cached summary. */
type CachedTry = { text: string; usage: any } | { reason: string; usage: any; silent?: boolean };

/** The start state of the cached summary in a session. */
const startState = (offReason: string | undefined): CachedSummaryState =>
	offReason === undefined ? { mode: "on", cache: 0, fallback: 0 } : { mode: "off", offReason, cache: 0, fallback: 0 };

/** True for a model of the provider anthropic that has a cache price. */
const hasCachePrice = (model: any) =>
	model?.api === "anthropic-messages" && model?.provider === "anthropic" && Number(model?.cost?.cacheRead) > 0 && !isVirtualModel(model);

/** The entries of the event and one hidden custom message. */
const withMessage = (event: any, customType: string, content: string, details?: Record<string, unknown>) => ({
	entries: [...(event.entries ?? []), { type: "custom_message", customType, content, display: false, ...(details && { details }) }],
});

/** Register the handlers of the context notes and the compact_context tool. */
export function registerTrigger(pi: any, options: TriggerOptions): void {
	const { policy, texts, state, settingsFor, warnOnce, summarize, loadPrepareCompaction, cached, marker } = options;
	/**
	 * The highest context size since the base, in tokens. The value is undefined before the first measurement of a session and after a compaction.
	 * The value does not decrease. The reasoning removal can make the context smaller without a compaction, and then the same note must not come again.
	 */
	let last: number | undefined;
	/** True after a compaction, until the next measurement. That measurement sets growthBase. */
	let compacted = false;
	/**
	 * The first measurement after the last compaction, in tokens. A note value below noteGrowthFactor times this value gives no note,
	 * because a compaction at that size removes only a small part of the context. Undefined before the first compaction,
	 * and after a session start or a move in the session tree.
	 */
	let growthBase: number | undefined;
	/** The compaction that the tool planned for this step, with the threshold of pi at execute. The next turn_end runs it. */
	let plan: { keep: string; toolCallId: string; threshold: number } | undefined;
	/** prepareCompaction of pi, after a successful load. */
	let prepare: PrepareCompaction | undefined;
	/** The final message list of the last agent request (context_with_system). The code does not change it. */
	let recordedMessages: any[] | undefined;
	/** The payload of the last Anthropic agent request, after the reasoning removal, and the key provider/id of its model. */
	let recorded: { payload: Record<string, any>; modelKey: string } | undefined;
	const clearRecord = () => {
		recordedMessages = undefined;
		recorded = undefined;
	};
	state.cachedSummary = startState(cached ? cached.offReason : "the entry file gave no convertToLlm");

	// Start the load at once. Promise.resolve() also makes a synchronous error of the loader into a rejection.
	if (loadPrepareCompaction) {
		state.tool = "loading";
		state.toolLoad = Promise.resolve()
			.then(() => loadPrepareCompaction())
			.then(
				(loaded) => {
					prepare = loaded;
					state.tool = "on";
				},
				(err) => {
					state.tool = "not available";
					state.toolReason = `the compaction module of pi did not load: ${errorText(err)}`;
				},
			);
	} else {
		state.tool = "not available";
		state.toolReason = "the entry file gave no loader";
	}

	/** Measure the context. If the context crossed a note value, give the entries of the event and one hidden note. */
	const addNote = (event: any, ctx: any) => {
		const model = ctx.model;
		if (!model || isVirtualModel(model) || !isValidWindow(model.contextWindow)) return;
		const tokens = ctx.getContextUsage?.()?.tokens;
		// Right after a compaction, pi does not know the size (null). Then the base stays. A value that is not finite also keeps the base.
		if (typeof tokens !== "number" || !Number.isFinite(tokens)) return;
		const previous = last;
		last = previous === undefined ? tokens : Math.max(previous, tokens);
		if (compacted) {
			compacted = false;
			growthBase = tokens;
		}
		const effective = settingsFor(ctx).getCompactionSettings(model);
		if (!effective.enabled) return;
		const window = model.contextWindow;
		const threshold = compactionStart(window, effective.reserveTokens);
		const minimum = growthBase === undefined ? 0 : growthBase * policy.noteGrowthFactor;
		const notes = noteValues(window, threshold, policy).filter((value) => value.tokens >= minimum);
		const note = crossedNote(notes, previous, tokens);
		if (!note) return;
		const text = noteText(texts, note, tokens, window, threshold);
		if (ctx.hasUI) ctx.ui.notify(text, "info");
		return withMessage(event, NOTE_TYPE, text);
	};

	/** The compact_context tool: check the context and record the plan. For an error, throw. pi then gives the model an error result. */
	const execute = async (toolCallId: string, params: any, _signal: unknown, _onUpdate: unknown, ctx: any) => {
		const noThreshold = (reason: string) => new Error(fillText(texts.errorNoThreshold, { reason }));
		if (plan) throw new Error(texts.errorAlreadyPlanned);
		const model = ctx.model;
		if (!model || isVirtualModel(model) || !isValidWindow(model.contextWindow)) throw noThreshold(texts.reasonModel);
		let effective: EffectiveCompaction;
		try {
			effective = settingsFor(ctx).getCompactionSettings(model);
		} catch {
			throw noThreshold(texts.reasonSettings);
		}
		if (!effective.enabled) throw noThreshold(texts.reasonOff);
		const window = model.contextWindow;
		const threshold = compactionStart(window, effective.reserveTokens);
		await state.toolLoad;
		if (!prepare) throw new Error(fillText(texts.errorNotAvailable, { reason: texts.reasonLoad, threshold }));
		const usage = ctx.getContextUsage?.();
		if (!usage) throw noThreshold(texts.reasonModel);
		// Right after a compaction, pi does not know the size (null).
		if (usage.tokens === null || usage.tokens === undefined) throw new Error(texts.errorRecentCompaction);
		const minimum = toolMinimum(window, threshold, policy);
		if (usage.tokens < minimum) throw new Error(fillText(texts.errorTooSmall, { tokens: usage.tokens, minimum }));
		// The load above can wait. A parallel call can record its plan during the wait.
		if (plan) throw new Error(texts.errorAlreadyPlanned);
		plan = { keep: String(params?.keep ?? ""), toolCallId, threshold };
		return { content: [{ type: "text", text: texts.toolResult }], details: {} };
	};

	/**
	 * Try the cached summary. The request repeats the last agent request with the tool step and one instruction.
	 * The result is undefined when the path is off. Else it is the summary text, or the reason of the failure. The function does not throw.
	 */
	const tryCached = async (event: any, ctx: any, keep: string, effective: EffectiveCompaction): Promise<CachedTry | undefined> => {
		const cs = state.cachedSummary as CachedSummaryState;
		if (!cached || cs.mode === "off") return undefined;
		const model = ctx.model;
		// These conditions give no UI message.
		if (!hasCachePrice(model)) return { reason: "the model is not an anthropic model with a cache price", usage: undefined, silent: true };
		const messages = recordedMessages;
		const record = recorded;
		if (!messages || !record) return { reason: "no recorded agent request", usage: undefined, silent: true };
		if (record.modelKey !== `${model.provider}/${model.id}`) return { reason: "the recorded request is for another model", usage: undefined, silent: true };
		if (settingsFor(ctx).getBlockImages?.() === true) return { reason: "blockImages is on", usage: undefined, silent: true };
		// Without a marker, the agent request wrote nothing to the cache. A summary request would pay the full input price.
		const cacheRetention = cacheRetentionOf(record.payload);
		if (!cacheRetention) return { reason: "the last agent request used no prompt cache", usage: undefined, silent: true };
		// All conditions are true, so the request starts. Only now does the status bar show the cache text.
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, CACHE_STATUS);
		let prefixReason: string | undefined;
		try {
			const convert = cached.convertToLlm as (messages: any[]) => any[];
			const step = [...(event.message ? [event.message] : []), ...(Array.isArray(event.toolResults) ? event.toolResults : [])];
			const text = fillInstruction(cached.template, { keep, keepRecent: effective.keepRecentTokens, summaryInstructions: cached.summaryText(model) });
			const instruction = { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
			// The level sets only max_tokens of the candidate. The payload keeps the thinking settings of the agent request,
			// because they are part of the cache key.
			const level = pickThinking(cached.getSupportedThinkingLevels(model), capThinking(cached.sessionLevel()) ?? "off");
			const onPayload = (candidate: any) => {
				const next = buildPayload(record.payload, candidate, cached.trim);
				prefixReason = prefixCheck(record.payload, next) ?? answerRoomReason(next);
				if (prefixReason) throw new Error(prefixReason);
				return next;
			};
			const requestOptions = {
				...(model.reasoning && level !== "off" ? { reasoning: level } : {}),
				cacheRetention,
				// The cache warmer of pi uses the same two options. pi-ai then sends no thread field, and the thread state of the agent does not change.
				sessionId: ctx.sessionManager.getSessionId(),
				disableContinuation: true,
				maxRetries: 0,
				signal: ctx.signal,
				onPayload,
			};
			const stream = await ctx.modelRegistry.streamSimple(model, { messages: [...convert([...messages, ...step]), instruction] }, requestOptions);
			const reply = await stream.result();
			const checked = replyText(reply);
			if ("text" in checked) return { text: checked.text, usage: reply.usage };
			return { reason: limitReason(errorText(prefixReason ?? checked.reason)), usage: reply.usage };
		} catch (err) {
			return { reason: limitReason(errorText(prefixReason ?? err)), usage: undefined };
		}
	};

	/**
	 * Run the planned compaction: give the entries of the event and one compaction entry. pi computes tokensBefore and records fromHook: true.
	 * The cached summary goes first. If it fails, pi writes the summary. An abort gives undefined.
	 * Another error gives one hidden message and one UI warning, and the context does not change.
	 */
	const compactNow = async (event: any, ctx: any, planned: { keep: string; threshold: number }) => {
		const model = ctx.model;
		if (!model) return;
		// The start value is the threshold of execute. A successful settings read below replaces it.
		let threshold = planned.threshold;
		// A charged failure of the cached summary. If the pi summary then fails, the failure message records its cost.
		let chargedAttempt: { reason: string; usage: any } | undefined;
		try {
			await state.toolLoad;
			// execute records a plan only after a successful load.
			const prepareFn = prepare as PrepareCompaction;
			const effective = settingsFor(ctx).getCompactionSettings(model);
			threshold = compactionStart(model.contextWindow, effective.reserveTokens);
			const branch = ctx.sessionManager.getBranch();
			const preparation = prepareFn(branch, effective);
			if (!preparation) return withMessage(event, TOOL_MESSAGE_TYPE, texts.nothingToCompact);
			carryFileLists(preparation, branch);
			const cs = state.cachedSummary as CachedSummaryState;
			let entry: any;
			/** The requests that failed before the summary of the entry. */
			const attempts = { failed: 0 };
			try {
				const attempt = await tryCached(event, ctx, planned.keep, effective);
				if (ctx.signal?.aborted) return;
				if (attempt && "text" in attempt) {
					cs.cache++;
					const { readFiles, modifiedFiles } = fileLists(preparation.fileOps);
					entry = {
						type: "compaction",
						summary: attempt.text + fileListBlock(readFiles, modifiedFiles),
						firstKeptEntryId: preparation.firstKeptEntryId,
						details: { readFiles, modifiedFiles, summarySource: "cache", smartCompaction: marker },
						usage: attempt.usage,
					};
					const share = cacheShare(attempt.usage);
					if (share < CACHED_SUMMARY_MIN_SHARE) {
						cs.mode = "off";
						cs.offReason = "the cache share was below 50%";
						const percent = Math.floor(share * 100);
						if (ctx.hasUI) {
							ctx.ui.notify(
								scText("SC_CACHED_LOW_SHARE", `the cached summary read only ${percent}% of its input from the cache.`, CODES.SC_CACHED_LOW_SHARE.fix),
								"warning",
							);
						}
					}
				} else {
					const charged = attempt !== undefined && isCharged(attempt.usage);
					if (attempt) {
						cs.fallback++;
						cs.lastReason = attempt.reason;
						if (!attempt.silent && ctx.hasUI) ctx.ui.notify(`smart-compaction: the cached summary failed: ${attempt.reason}. pi writes the summary.`, "info");
						// A charged failure costs two summaries. The cached summary turns off for the rest of the session.
						if (charged) {
							chargedAttempt = { reason: attempt.reason, usage: attempt.usage };
							cs.mode = "off";
							cs.offReason = `a charged request failed (${attempt.reason})`;
						}
					}
					if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, PI_STATUS);
					const result = await summarize(ctx, preparation, branch, planned.keep, ctx.signal, attempts);
					const { summary, firstKeptEntryId, details, usage } = result;
					entry = charged
						? {
								type: "compaction",
								summary,
								firstKeptEntryId,
								details: { ...details, summarySource: "pi", cachedAttempt: { reason: attempt.reason, usage: attempt.usage } },
								usage: addUsage(usage, attempt.usage),
							}
						: { type: "compaction", summary, firstKeptEntryId, details, usage };
				}
			} finally {
				if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
			}
			// The result line is best-effort. An error in it does not discard the summary.
			if (ctx.hasUI) {
				try {
					const line = resultLine({
						before: preparation.tokensBefore,
						after: options.sizeAfter?.(preparation, entry.summary),
						source: entry.details?.summarySource === "cache" ? "cache" : "pi",
						usage: entry.usage,
						failedAttempts: attempts.failed,
					});
					ctx.ui.notify(line, "info");
				} catch {}
			}
			// After the compaction, the next measurement sets a new base and the base of the growth rule.
			last = undefined;
			compacted = true;
			clearRecord();
			return { entries: [...(event.entries ?? []), entry] };
		} catch (err) {
			if (ctx.signal?.aborted) return;
			// If the settings failed above, the text has the threshold of execute.
			const text = fillText(texts.failure, { error: errorText(err), threshold });
			if (ctx.hasUI) ctx.ui.notify(text, "warning");
			return withMessage(event, TOOL_MESSAGE_TYPE, text, chargedAttempt && { cachedAttempt: chargedAttempt });
		}
	};

	// The tool has no promptSnippet and no promptGuidelines, so the system prompt does not change.
	pi.registerTool({
		name: TOOL_NAME,
		label: texts.toolLabel,
		description: texts.toolDescription,
		parameters: { type: "object", properties: { keep: { type: "string", description: texts.keepDescription } }, required: ["keep"] },
		execute,
	});

	// A new session has no base and no plan. The first measurement sets the base and gives no note. The growth rule does not apply.
	// The cached summary starts again with zero counts. The guard and a charged failure do not stay.
	pi.on("session_start", () => {
		last = undefined;
		plan = undefined;
		compacted = false;
		growthBase = undefined;
		clearRecord();
		state.cachedSummary = startState(cached ? cached.offReason : "the entry file gave no convertToLlm");
	});

	// A compaction of pi or a move in the session tree changes the context. The next measurement sets a new base.
	// After a compaction, that measurement also sets the base of the growth rule. The recorded agent request is not valid after these events.
	pi.on("session_compact", () => {
		last = undefined;
		compacted = true;
		clearRecord();
	});
	pi.on("session_tree", () => {
		last = undefined;
		compacted = false;
		growthBase = undefined;
		clearRecord();
	});
	pi.on("model_select", () => {
		clearRecord();
	});

	// The capture of the last agent request. Both handlers return undefined, so the request does not change.
	// pi runs context_with_system only for agent requests. A cache-warm request of pi runs only before_provider_request,
	// with the payload of the last agent request and max_tokens 1. The summary request does not copy max_tokens.
	// After the guard or a charged failure, the cached summary stays off until the next session start. Then the handlers keep no copy.
	if (cached && cached.offReason === undefined) {
		const capturing = () => state.cachedSummary?.mode === "on";
		pi.on("context_with_system", (event: any) => {
			if (!capturing()) return undefined;
			recordedMessages = Array.isArray(event?.messages) ? event.messages : undefined;
			return undefined;
		});
		pi.on("before_provider_request", (event: any, ctx: any) => {
			if (!capturing()) return undefined;
			const model = ctx?.model;
			if (model?.api !== "anthropic-messages" || typeof event?.payload !== "object" || event.payload === null) return undefined;
			recorded = { payload: event.payload, modelKey: `${model.provider}/${model.id}` };
			return undefined;
		});
	}

	// An abort can stop the step before turn_end. Then the plan must not stay for a later step.
	pi.on("agent_settled", () => {
		plan = undefined;
	});

	// At the end of a turn, run the plan of the tool. Without a plan, add a hidden note when the context crossed a note value.
	pi.on("turn_end", async (event: any, ctx: any) => {
		const planned = plan;
		if (planned) {
			// The plan clears in all cases. In this step, the plan has priority, and no note goes out.
			plan = undefined;
			if (event?.outcome !== "completed") return;
			return compactNow(event, ctx, planned);
		}
		if (event?.outcome !== "completed") return;
		try {
			return addNote(event, ctx);
		} catch (err) {
			warnOnce(ctx, "notes", scText("SC_NOTE_FAILED", `a context note failed: ${errorText(err)}.`, CODES.SC_NOTE_FAILED.fix));
			return;
		}
	});
}
