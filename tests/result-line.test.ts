import { describe, expect, test } from "bun:test";
import { estimateAfter, resultLine } from "../lib/result-line.ts";

const CACHED_USAGE = { input: 4, cacheRead: 232_843, cacheWrite: 1_035, cost: { total: 0.0602 } };

describe("resultLine", () => {
	test("a cached summary: the size before and after, the kind, the cost, and the cache share", () => {
		expect(resultLine({ before: 612_000, after: 41_000, source: "cache", usage: CACHED_USAGE, failedAttempts: 0 })).toBe(
			"smart-compaction: 612,000 → ~41,000 tokens, cached summary, $0.06, 99% from cache",
		);
	});

	test("failed attempts: one, then more than one", () => {
		const v = { before: 612_000, after: 41_000, source: "cache" as const, usage: CACHED_USAGE };
		expect(resultLine({ ...v, failedAttempts: 1 })).toEndWith("99% from cache (+1 failed attempt not counted)");
		expect(resultLine({ ...v, failedAttempts: 2 })).toEndWith("99% from cache (+2 failed attempts not counted)");
	});

	test("a cost of 0 gives no $ part; no usage gives no cost and no share", () => {
		const free = { input: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
		expect(resultLine({ before: 210_000, after: 9_500, source: "pi", usage: free, failedAttempts: 0 })).toBe(
			"smart-compaction: 210,000 → ~9,500 tokens, pi summary, 0% from cache",
		);
		expect(resultLine({ before: 210_000, after: 9_500, source: "pi", failedAttempts: 0 })).toBe("smart-compaction: 210,000 → ~9,500 tokens, pi summary");
	});

	test("no estimate of the size after: the line gives only the size before", () => {
		expect(resultLine({ before: 210_000, source: "pi", failedAttempts: 0 })).toBe("smart-compaction: 210,000 tokens, pi summary");
	});

	test("usage with no input tokens gives no share", () => {
		const empty = { input: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } };
		expect(resultLine({ before: 1_000, after: 10, source: "pi", usage: empty, failedAttempts: 0 })).toBe("smart-compaction: 1,000 → ~10 tokens, pi summary, $0.50");
	});
});

describe("estimateAfter", () => {
	test("the size before, less the summarized messages, plus the summary at 4 characters for each token", () => {
		const sizes = new Map<object, number>();
		const m = (n: number) => {
			const message = { role: "user" };
			sizes.set(message, n);
			return message;
		};
		const preparation = { tokensBefore: 600_000, messagesToSummarize: [m(300_000), m(250_000)], turnPrefixMessages: [m(10_000)] };
		expect(estimateAfter(preparation, "x".repeat(4_001), (message) => sizes.get(message) ?? 0)).toBe(41_001);
	});

	test("missing message lists count as empty, and the result is never below 0", () => {
		expect(estimateAfter({ tokensBefore: 100 }, "abcd", () => 1)).toBe(101);
		expect(estimateAfter({ tokensBefore: 100, messagesToSummarize: [{}] }, "", () => 500)).toBe(0);
	});
});
