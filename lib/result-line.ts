// The result line: one info line after each compaction that this package wrote.
// It gives the context size before and after, the kind of summary, the cost, and the share of the input from the cache.
import { PACKAGE_ID } from "./shared.ts";

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const fmt = (value: number) => value.toLocaleString("en-US");

/**
 * An estimate of the context size after the compaction: the size before, less the summarized messages, plus the summary
 * at 4 characters for each token. The result is never below 0.
 */
export function estimateAfter(
	preparation: { tokensBefore: number; messagesToSummarize?: any[]; turnPrefixMessages?: any[] },
	summary: string,
	estimate: (message: any) => number,
): number {
	const removed = [...(preparation.messagesToSummarize ?? []), ...(preparation.turnPrefixMessages ?? [])].reduce((sum, m) => sum + num(estimate(m)), 0);
	return Math.max(0, num(preparation.tokensBefore) - removed + Math.ceil(summary.length / 4));
}

/** The data of one result line. after is undefined when pi gave no estimateTokens. */
export interface ResultLineData {
	before: number;
	after?: number;
	source: "cache" | "pi";
	usage?: any;
	failedAttempts: number;
}

/**
 * The text of the result line. The cost shows only when it is above 0. The cache share shows only with usage that has
 * input tokens. The failed attempts are requests that failed before the summary that pi keeps; their cost is not in the line.
 */
export function resultLine(v: ResultLineData): string {
	const size = v.after === undefined ? `${fmt(v.before)} tokens` : `${fmt(v.before)} → ~${fmt(v.after)} tokens`;
	const parts = [size, v.source === "cache" ? "cached summary" : "pi summary"];
	if (v.usage) {
		const cost = num(v.usage.cost?.total);
		if (cost > 0) parts.push(`$${cost.toFixed(2)}`);
		const input = num(v.usage.input) + num(v.usage.cacheRead) + num(v.usage.cacheWrite);
		if (input > 0) parts.push(`${Math.floor((100 * num(v.usage.cacheRead)) / input)}% from cache`);
	}
	const failed = v.failedAttempts > 0 ? ` (+${v.failedAttempts} failed attempt${v.failedAttempts === 1 ? "" : "s"} not counted)` : "";
	return `${PACKAGE_ID}: ${parts.join(", ")}${failed}`;
}
