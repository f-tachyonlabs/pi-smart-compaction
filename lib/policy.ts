// Compaction policy: per-model thresholds, context notes, the generated settings block, and drift warnings.
// Pure functions. Only loadPolicy reads a file.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CODES, scText } from "./codes.ts";

export interface Policy {
	/** The threshold for a window where ceilingPercent gives less, but not above maxPercent of the window. Also the largest base of the summary word limit. */
	limit: number;
	/** Free tokens for one long response with full thinking and a tool call. */
	responseReserve: number;
	/** Below this window size, the reserve is a fraction of the window. */
	smallWindow: number;
	/** The reserve fraction for a small window. */
	smallWindowReserveFraction: number;
	/** The recent tokens that compaction keeps verbatim. */
	keepRecent: number;
	/** The largest fraction of the threshold that compaction keeps verbatim. */
	keepRecentMaxFraction: number;
	/** The threshold, in percent of the window. */
	ceilingPercent: number;
	/** No threshold goes above this percent of the window. */
	maxPercent: number;
	/** The context notes, in percent of the window. */
	notePercents: readonly number[];
	/** No context note goes below this value, in tokens. */
	noteFloor: number;
	/** After a compaction, a note value counts only if it is at least this factor times the first measurement. The value 1 turns the rule off. */
	noteGrowthFactor: number;
}

export const DEFAULT_POLICY: Policy = Object.freeze({
	limit: 192_000,
	responseReserve: 32_768,
	smallWindow: 131_072,
	smallWindowReserveFraction: 0.25,
	keepRecent: 40_000,
	keepRecentMaxFraction: 0.25,
	ceilingPercent: 60,
	maxPercent: 75,
	notePercents: Object.freeze([15, 25, 40]),
	noteFloor: 90_000,
	noteGrowthFactor: 1.5,
});

export interface ModelValues {
	threshold: number;
	reserveTokens: number;
	keepRecentTokens: number;
}

/** One context note. */
export interface Note {
	/** The position in notePercents. */
	index: number;
	percent: number;
	tokens: number;
	/** The position among the notes that count for the window and the threshold. It selects the note text. */
	rank: "first" | "middle" | "last";
}

export interface ModelInfo {
	provider: string;
	id: string;
	contextWindow: number;
}

export interface CompactionOverride {
	reserveTokens: number;
	keepRecentTokens: number;
}

/** The policy part of the "compaction" value. It has no top-level reserveTokens or keepRecentTokens: these stay the values of the user. */
export interface CompactionBlock {
	enabled: true;
	modelOverrides: Record<string, CompactionOverride>;
}

/** The defaults of pi for a token field that settings.json does not set (settings-manager.js). The package reads them; it never writes them. */
export const PI_DEFAULTS = Object.freeze({ reserveTokens: 16_384, keepRecentTokens: 20_000 });

export interface EffectiveCompaction {
	enabled: boolean;
	reserveTokens: number;
	keepRecentTokens: number;
}

const INTEGER_KEYS = ["limit", "responseReserve", "smallWindow", "keepRecent", "noteFloor"] as const;

/** The lowest accepted limit. It gives a summary word limit of 2,000 words. */
export const MIN_LIMIT = 50_000;
const PERCENT_KEYS = ["ceilingPercent", "maxPercent"] as const;
/** The lowest accepted ceilingPercent and maxPercent. A lower value compacts at a very small context. */
const MIN_PERCENT = 10;

/**
 * The rules that select old tool output for a prune. They are not part of the policy: a change of a rule does not change
 * the settings that apply writes, and gives no SC_POLICY_CHANGED warning.
 */
export interface PruneRules {
	/** A tool result can get a prune only after this number of later requests. */
	pruneAfterRequests: number;
	/** A tool result can get a prune only if it has at least this number of characters. */
	pruneMinChars: number;
	/** An idle gap counts as a cold point only if it is longer than the cache lifetime plus this number of seconds. */
	pruneIdleMarginSeconds: number;
}

export const DEFAULT_PRUNE_RULES: PruneRules = Object.freeze({ pruneAfterRequests: 5, pruneMinChars: 2_200, pruneIdleMarginSeconds: 30 });

/** The names of the prune rules. */
export const PRUNE_RULE_KEYS = Object.keys(DEFAULT_PRUNE_RULES) as ReadonlyArray<keyof PruneRules>;

/** The range of each prune rule. Each value must be an integer in its range. */
const PRUNE_RULE_RANGES: Record<keyof PruneRules, readonly [number, number]> = {
	pruneAfterRequests: [1, 100],
	pruneMinChars: [200, 1_000_000],
	pruneIdleMarginSeconds: [0, 3_600],
};

/**
 * Put the prune rules of raw over base. The function checks each key alone: a bad key keeps the base value and gives
 * one error that names the key. The other keys apply. Other keys of raw have no effect.
 */
export function parsePruneRules(raw: Record<string, unknown>, base: PruneRules): { rules: PruneRules; errors: string[] } {
	const rules: PruneRules = { ...base };
	const errors: string[] = [];
	for (const key of PRUNE_RULE_KEYS) {
		const value = raw[key];
		if (value === undefined) continue;
		const [low, high] = PRUNE_RULE_RANGES[key];
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < low || value > high) {
			errors.push(`"${key}" must be an integer from ${low.toLocaleString("en-US")} to ${high.toLocaleString("en-US")}.`);
			continue;
		}
		rules[key] = value;
	}
	return { rules, errors };
}

/**
 * Read <pkgDir>/config.json: the policy and the prune rules. A missing file gives the defaults. A bad file gives the
 * defaults and an error. A bad prune rule keeps only that rule at its default.
 */
export function loadPolicy(pkgDir: string): { policy: Policy; pruneRules: PruneRules; error?: string } {
	const file = join(pkgDir, "config.json");
	const error = (reason: string, applies: string) =>
		scText("SC_POLICY_FILE", `${file}: ${reason} ${applies}`, CODES.SC_POLICY_FILE.fix.replace("{file}", file));
	const builtIn = "The built-in policy applies.";
	if (!existsSync(file)) return { policy: { ...DEFAULT_POLICY }, pruneRules: { ...DEFAULT_PRUNE_RULES } };
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(file, "utf8"));
	} catch (err) {
		return { policy: { ...DEFAULT_POLICY }, pruneRules: { ...DEFAULT_PRUNE_RULES }, error: error(`the file does not parse (${(err as Error).message}).`, builtIn) };
	}
	const parsed = parsePolicy(raw, DEFAULT_POLICY);
	const isObject = raw !== null && typeof raw === "object" && !Array.isArray(raw);
	const prune = isObject ? parsePruneRules(raw as Record<string, unknown>, DEFAULT_PRUNE_RULES) : { rules: { ...DEFAULT_PRUNE_RULES }, errors: [] };
	const result = { policy: parsed.policy, pruneRules: prune.rules };
	// A policy error that stops the read gives the built-in policy. The valid prune rules still apply.
	if (parsed.error !== undefined && !parsed.partial) return { ...result, error: error([parsed.error, ...prune.errors].join(" "), builtIn) };
	const errors = [...(parsed.error !== undefined ? [parsed.error] : []), ...prune.errors];
	return errors.length === 0 ? result : { ...result, error: error(errors.join(" "), PARTIAL_APPLIES) };
}

/** The end of a warning for a bad percent key: only that key keeps the package value. */
export const PARTIAL_APPLIES = "Each key above gets the package value. The other keys of the file apply.";

/** The names of the policy keys. */
export const POLICY_KEYS = Object.keys(DEFAULT_POLICY) as ReadonlyArray<keyof Policy>;

/**
 * Put the policy keys of raw over base, with the checks of each key. Other keys of raw have no effect.
 * A bad key gives a copy of base and an error that names the key. A bad percent key gives partial: true. Then only that key
 * keeps the base value, and the other keys apply.
 */
export function parsePolicy(raw: unknown, base: Policy): { policy: Policy; error?: string; partial?: true } {
	const fail = (reason: string) => ({ policy: { ...base }, error: reason });
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("the file must contain a JSON object.");
	const given = raw as Record<string, unknown>;
	const policy: Policy = { ...base };
	for (const key of INTEGER_KEYS) {
		const value = given[key];
		if (value === undefined) continue;
		if (!isValidWindow(value)) return fail(`"${key}" must be a positive integer.`);
		// A small limit gives a tiny summary word limit and a compaction at each check.
		if (key === "limit" && value < MIN_LIMIT) return fail(`"limit" must be at least ${MIN_LIMIT.toLocaleString("en-US")}.`);
		policy[key] = value;
	}
	const reserveFraction = given.smallWindowReserveFraction;
	if (reserveFraction !== undefined) {
		if (typeof reserveFraction !== "number" || !(reserveFraction > 0 && reserveFraction < 1)) {
			return fail('"smallWindowReserveFraction" must be a number above 0 and below 1.');
		}
		policy.smallWindowReserveFraction = reserveFraction;
	}
	const keepFraction = given.keepRecentMaxFraction;
	if (keepFraction !== undefined) {
		if (typeof keepFraction !== "number" || !(keepFraction > 0 && keepFraction <= 1)) {
			return fail('"keepRecentMaxFraction" must be a number above 0 and not above 1.');
		}
		policy.keepRecentMaxFraction = keepFraction;
	}
	// A bad percent key does not stop the read: the key keeps the base value, and the other keys apply. 0.1.2 accepted
	// some of these values, so a file that worked before keeps its other keys.
	const percentErrors: string[] = [];
	for (const key of PERCENT_KEYS) {
		const value = given[key];
		if (value === undefined) continue;
		if (typeof value !== "number" || !(value >= MIN_PERCENT && value <= 100)) {
			percentErrors.push(`"${key}" must be a number from ${MIN_PERCENT} to 100.`);
			continue;
		}
		policy[key] = value;
	}
	// A ceiling of the file above the maximum has no effect, so it is a mistake in the file: the ceiling gets the base value.
	// A maximum below the ceiling of the base is valid. It caps the threshold (modelValues takes the minimum), as in 0.1.2.
	if (given.ceilingPercent !== undefined && policy.ceilingPercent > policy.maxPercent) {
		percentErrors.push('"ceilingPercent" must not be above "maxPercent".');
		policy.ceilingPercent = base.ceilingPercent;
	}
	const notePercents = given.notePercents;
	if (notePercents !== undefined) {
		// Each item is above 0, below 100, and above the item before it.
		const isNotePercent = (v: unknown, i: number, list: unknown[]) =>
			typeof v === "number" && v > 0 && v < 100 && (i === 0 || v > (list[i - 1] as number));
		if (!Array.isArray(notePercents) || !notePercents.every(isNotePercent)) {
			return fail('"notePercents" must be a list of numbers above 0 and below 100, in ascending order.');
		}
		policy.notePercents = notePercents;
	}
	const growthFactor = given.noteGrowthFactor;
	if (growthFactor !== undefined) {
		if (typeof growthFactor !== "number" || !(growthFactor >= 1)) {
			return fail('"noteGrowthFactor" must be a number that is 1 or more.');
		}
		policy.noteGrowthFactor = growthFactor;
	}
	// A reserve that is not below smallWindow can make the threshold 0 or less for a large window.
	if (policy.responseReserve >= policy.smallWindow) return fail('"responseReserve" must be less than "smallWindow".');
	if (percentErrors.length > 0) return { policy, error: percentErrors.join(" "), partial: true };
	return { policy };
}

/** A context window must be a positive safe integer. */
export function isValidWindow(w: unknown): w is number {
	return typeof w === "number" && Number.isSafeInteger(w) && w > 0;
}

/**
 * The pi settings for one window. pi compacts when the context is more than
 * `window - reserveTokens`, so `reserveTokens = window - threshold + 1` starts
 * compaction when the context reaches the threshold.
 */
export function modelValues(window: number, p: Policy = DEFAULT_POLICY): ModelValues {
	const reserve = window >= p.smallWindow ? p.responseReserve : Math.floor(window * p.smallWindowReserveFraction);
	const threshold = Math.min(
		window - reserve,
		Math.floor((window * p.maxPercent) / 100),
		Math.max(Math.floor((window * p.ceilingPercent) / 100), p.limit),
	);
	return {
		threshold,
		reserveTokens: window - threshold + 1,
		keepRecentTokens: Math.min(p.keepRecent, Math.floor(threshold * p.keepRecentMaxFraction)),
	};
}

/**
 * The summary word limit, in percent of min(threshold, limit) in tokens. Dense technical text uses about
 * 2.5 tokens for each word. Thus the limit is about 10% of min(threshold, limit) in tokens: 7,600 words at 192,000 tokens.
 */
export const SUMMARY_WORD_PERCENT = 4;

/**
 * The cached summary turns off for the rest of the session when a reply reads less than this share of its input from the cache
 * A safety limit, not a key of config.json.
 */
export const CACHED_SUMMARY_MIN_SHARE = 0.5;

/** The highest thinking level for a summary. A higher level uses the shared output token cap for reasoning. */
export const SUMMARY_THINKING_CAP = "medium";

/**
 * The word limit for one summary: SUMMARY_WORD_PERCENT of min(threshold, limit), in steps of 100,
 * and at least 100. An invalid window uses the policy limit.
 */
export function summaryWordLimit(window: unknown, p: Policy = DEFAULT_POLICY): number {
	const base = isValidWindow(window) ? Math.min(modelValues(window, p).threshold, p.limit) : p.limit;
	return Math.max(100, Math.floor((base * SUMMARY_WORD_PERCENT) / 10_000) * 100);
}

/**
 * The context notes for one window and one threshold, in the sequence of notePercents.
 * A note counts only if it is at least noteFloor and less than the threshold.
 * The rank comes from the position in the result: the last note is "last", also when it is the only note.
 */
export function noteValues(window: number, threshold: number, p: Policy = DEFAULT_POLICY): Note[] {
	const counted = p.notePercents
		.map((percent, index) => ({ index, percent, tokens: Math.floor((window * percent) / 100) }))
		.filter((note) => note.tokens >= p.noteFloor && note.tokens < threshold);
	return counted.map((note, position) => ({
		...note,
		rank: position === counted.length - 1 ? "last" : position === 0 ? "first" : "middle",
	}));
}

/** The tool minimum, in tokens: the first note that counts. If no note counts, half the threshold. */
export function toolMinimum(window: number, threshold: number, p: Policy = DEFAULT_POLICY): number {
	return noteValues(window, threshold, p)[0]?.tokens ?? Math.floor(threshold / 2);
}

/** A token count in whole percent of the window, rounded down. */
export function percentOf(tokens: number, window: number): number {
	return Math.floor((tokens * 100) / window);
}

const modelKey = (m: ModelInfo) => `${m.provider}/${m.id}`;

/** Union of model lists by "provider/id". A key with different windows keeps the smallest window and is reported. */
export function mergeModelLists(lists: ModelInfo[][]): {
	models: ModelInfo[];
	conflicts: Array<{ key: string; windows: number[] }>;
} {
	const byKey = new Map<string, ModelInfo>();
	const windows = new Map<string, Set<number>>();
	for (const list of lists) {
		for (const model of list) {
			if (!model || typeof model.provider !== "string" || typeof model.id !== "string") continue;
			if (!isValidWindow(model.contextWindow)) continue;
			const key = modelKey(model);
			let seen = windows.get(key);
			if (!seen) windows.set(key, (seen = new Set()));
			seen.add(model.contextWindow);
			const previous = byKey.get(key);
			if (!previous || model.contextWindow < previous.contextWindow) {
				byKey.set(key, { provider: model.provider, id: model.id, contextWindow: model.contextWindow });
			}
		}
	}
	const keys = [...byKey.keys()].sort();
	return {
		models: keys.map((key) => byKey.get(key) as ModelInfo),
		conflicts: keys
			.filter((key) => (windows.get(key)?.size ?? 0) > 1)
			.map((key) => ({ key, windows: [...(windows.get(key) as Set<number>)].sort((a, b) => a - b) })),
	};
}

/**
 * The "compaction" value for settings.json: an override with both fields for each model of the registry.
 * The block has no top-level values. A model that is not in the registry uses the top-level value of the user or pi's default.
 */
export function buildCompactionBlock(models: ModelInfo[], p: Policy = DEFAULT_POLICY): CompactionBlock {
	const modelOverrides: Record<string, CompactionOverride> = {};
	for (const model of mergeModelLists([models]).models) {
		const { reserveTokens, keepRecentTokens } = modelValues(model.contextWindow, p);
		modelOverrides[modelKey(model)] = { reserveTokens, keepRecentTokens };
	}
	return { enabled: true, modelOverrides };
}

const isTokenValue = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The value of one token field for one model key, with the order and the checks of pi (getCompactionTokenSetting):
 * pi checks the top-level field and the override entry first, so an invalid top-level value is an error also when the
 * override is valid. Then an override field wins, else the top-level field, else PI_DEFAULTS. pi stops on an error.
 */
export function resolveValue(compaction: unknown, key: string, field: "reserveTokens" | "keepRecentTokens"): { value: number } | { error: string } {
	const block = compaction as any;
	const ordinary = block?.[field];
	if (ordinary !== undefined && !isTokenValue(ordinary)) return { error: `${field} ${JSON.stringify(ordinary)}` };
	const entry = block?.modelOverrides?.[key];
	if (entry !== undefined && !isPlainObject(entry)) return { error: `modelOverrides[${JSON.stringify(key)}] ${JSON.stringify(entry)}` };
	const override = entry?.[field];
	if (override !== undefined && !isTokenValue(override)) return { error: `${field} ${JSON.stringify(override)}` };
	return { value: override ?? ordinary ?? PI_DEFAULTS[field] };
}

/** The context size at which pi starts compaction: pi compacts when the context is more than window - reserveTokens. */
export function compactionStart(window: number, reserveTokens: number): number {
	return window - reserveTokens + 1;
}

const fmt = (n: number) => n.toLocaleString("en-US");

/** Warnings for one model. Empty when the effective settings match the policy. */
export function policyWarnings(
	key: string,
	window: number,
	eff: EffectiveCompaction,
	systemPromptTokens: number,
	p: Policy = DEFAULT_POLICY,
): string[] {
	if (!eff.enabled) {
		return [scText("SC_COMPACTION_OFF", "Automatic compaction is off in the settings. The smart-compaction policy needs it on.", CODES.SC_COMPACTION_OFF.fix)];
	}
	const wanted = modelValues(window, p);
	const start = compactionStart(window, eff.reserveTokens);
	const warnings: string[] = [];
	if (start !== wanted.threshold) {
		warnings.push(
			scText("SC_DRIFT", `Compaction for ${key} starts at ${fmt(start)} tokens. The smart-compaction policy is ${fmt(wanted.threshold)}.`, CODES.SC_DRIFT.fix),
		);
	}
	if (wanted.threshold < systemPromptTokens + eff.keepRecentTokens + 8_192) {
		warnings.push(
			scText(
				"SC_WINDOW_SMALL",
				`${key} has a ${fmt(window)}-token window. The system prompt uses about ${fmt(systemPromptTokens)} tokens. Compaction cannot keep the context below ${fmt(wanted.threshold)} tokens.`,
				CODES.SC_WINDOW_SMALL.fix,
			),
		);
	}
	return warnings;
}
