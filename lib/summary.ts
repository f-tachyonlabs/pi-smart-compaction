// The summary request that the summary hook (session_before_compact) and the compact_context tool share.
import { SUMMARY_THINKING_CAP } from "./policy.ts";
import type { Deps } from "./shared.ts";

/** The extension adds this text to the summary instructions for the retry after a token-cap failure. */
export const RETRY_NOTE =
	"An earlier attempt to write this summary hit the output token limit and failed. Obey the size limit strictly. Make older content shorter first, as the rules above tell you.";

/** pi throws an error that contains this text when a summary stops at the output token cap (compaction.js). */
export const TOKEN_CAP_TEXT = "hit the token cap";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** The thinking level for a summary: the session level, but not above the cap. An unknown level gives the cap. */
export function capThinking(level: string | undefined, cap: string = SUMMARY_THINKING_CAP): string | undefined {
	if (level === undefined) return undefined;
	const index = THINKING_LEVELS.indexOf(level);
	if (index < 0) return cap;
	return index > THINKING_LEVELS.indexOf(cap) ? cap : level;
}

/**
 * The thinking level to send: the highest supported level at or below the target. If no such level exists,
 * the lowest supported level. Some models cannot turn thinking off. For example, pi sends effort "high"
 * to claude-opus-5-5 when the level is "off".
 */
export function pickThinking(supported: string[], target: string): string {
	const order = (level: string) => THINKING_LEVELS.indexOf(level);
	const known = supported.filter((level) => order(level) >= 0).sort((a, b) => order(a) - order(b));
	return known.filter((level) => order(level) <= order(target)).at(-1) ?? known[0] ?? "off";
}

/**
 * The message of an Error. Another value gives its string form. One final period goes, because each site
 * puts its own period after the text.
 */
export function errorText(err: unknown): string {
	const text = err instanceof Error ? err.message : String(err);
	return text.endsWith(".") ? text.slice(0, -1) : text;
}

/** The user focus first (if any), then the policy text. */
export function mergeInstructions(user: string | undefined, policyText: string): string {
	const focus = user?.trim();
	return focus ? `${focus}\n\n${policyText}` : policyText;
}

/**
 * pi does not copy the file lists of an extension compaction (fromHook: true) into the next summary.
 * Add them to the preparation, so that the lists stay cumulative. Returns the number of added paths.
 */
export function carryFileLists(
	preparation: { fileOps: { read: Set<string>; edited: Set<string> } },
	branchEntries: any[],
): number {
	let previous: any;
	for (let i = branchEntries.length - 1; i >= 0; i--) {
		if (branchEntries[i]?.type === "compaction") {
			previous = branchEntries[i];
			break;
		}
	}
	if (!previous?.fromHook) return 0;
	let added = 0;
	const add = (set: Set<string>, files: unknown) => {
		if (!Array.isArray(files)) return;
		for (const file of files) {
			if (typeof file === "string" && !set.has(file)) {
				set.add(file);
				added++;
			}
		}
	};
	add(preparation.fileOps.read, previous.details?.readFiles);
	add(preparation.fileOps.edited, previous.details?.modifiedFiles);
	return added;
}

/** The data for one summary. */
export interface SummaryRequest {
	preparation: any;
	branchEntries: any[];
	/** The user focus, or the keep text of the compact_context tool. */
	focus: string | undefined;
	/** The summary instructions, or undefined when PI_SMART_COMPACTION_SUMMARY=off. */
	policyText: string | undefined;
	model: any;
	signal: AbortSignal | undefined;
	/** The thinking level of the session. */
	sessionLevel: string | undefined;
	streamFn: (model: unknown, context: unknown, options: unknown) => unknown;
	/** The retry settings of pi (getRetrySettings). */
	retrySettings: unknown;
}

/**
 * Write a summary with pi compact(). First, add the carried file lists to the preparation.
 * If the summary hits the token cap, make one retry with RETRY_NOTE at the lowest supported level.
 * After a successful retry, onRetry gets that level. An abort, another error, or a second error goes to the caller.
 * callbacks are the retry callbacks of pi compact(): pi calls them when a request fails and pi tries it again.
 */
export async function writeSummary(
	req: SummaryRequest,
	deps: Pick<Deps, "compact" | "getSupportedThinkingLevels">,
	onRetry?: (level: string) => void,
	callbacks?: unknown,
	onFailedAttempt?: () => void,
): Promise<any> {
	carryFileLists(req.preparation, req.branchEntries);
	const instructions = req.policyText === undefined ? req.focus?.trim() || undefined : mergeInstructions(req.focus, req.policyText);
	const supported = deps.getSupportedThinkingLevels(req.model);
	const run = (text: string | undefined, level: string) =>
		deps.compact(req.preparation, req.model, undefined, undefined, text, req.signal, level, req.streamFn, undefined, req.retrySettings, callbacks);
	try {
		return await run(instructions, pickThinking(supported, capThinking(req.sessionLevel) ?? "off"));
	} catch (err) {
		if (req.signal?.aborted || !errorText(err).includes(TOKEN_CAP_TEXT)) throw err;
		// The first request cost money and gave no summary. The result line counts it.
		onFailedAttempt?.();
	}
	// The reasoning and the text use the same output token cap. The retry uses the lowest level of the model,
	// so the text gets most of the cap. The pi default summary does not help here: it uses the session level
	// and the same previous summary.
	const level = pickThinking(supported, "off");
	const result = await run([instructions, RETRY_NOTE].filter(Boolean).join("\n\n"), level);
	onRetry?.(level);
	return result;
}
