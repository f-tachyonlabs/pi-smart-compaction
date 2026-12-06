import { describe, expect, test } from "bun:test";
import { RETRY_NOTE, type SummaryRequest, errorText, writeSummary } from "../lib/summary.ts";
import { PI_AI } from "./fakes.ts";

// The real pi-ai function. The tests check the thinking levels against real pi semantics.
const { getSupportedThinkingLevels } = await import(`${PI_AI}/dist/models.js`);
/** The pi error text when a summary hits the output token cap (compaction.js, getSummarizationFailure). */
const CAP = "Summarization failed: generation hit the token cap and the summary is incomplete";

const HAIKU = { provider: "anthropic", id: "claude-haiku-5-5", api: "anthropic-messages", contextWindow: 1_000_000, reasoning: true };
// claude-opus-5-5 cannot turn thinking off: "off" and "minimal" map to null. Without a level, pi sends effort "high".
const OPUS = {
	...HAIKU,
	id: "claude-opus-5-5",
	thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
};
const RETRY = { enabled: false, maxRetries: 0, baseDelayMs: 1, maxAgentDelayMs: 1 };
const streamFn = (_model: unknown, _context: unknown, _options: unknown) => undefined;

/** A request with the policy text "P", no focus, HAIKU, and the session level "high". */
function request(over: Partial<SummaryRequest> = {}): SummaryRequest {
	return {
		preparation: { fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() } },
		branchEntries: [],
		focus: undefined,
		policyText: "P",
		model: HAIKU,
		signal: new AbortController().signal,
		sessionLevel: "high",
		streamFn,
		retrySettings: RETRY,
		...over,
	};
}

/** A fake compact that records its arguments. Each call uses the next outcome. An Error throws. Another value is the result. */
function fakeCompact(...outcomes: unknown[]) {
	const calls: any[][] = [];
	const compact = async (...args: any[]) => {
		calls.push(args);
		const outcome = outcomes[calls.length - 1];
		if (outcome instanceof Error) throw outcome;
		return outcome;
	};
	return { calls, deps: { compact, getSupportedThinkingLevels } };
}

describe("writeSummary", () => {
	test("focus and policy text: compact gets the merged instructions, the capped session level, and the request values", async () => {
		const first = { summary: "S" };
		const { calls, deps } = fakeCompact(first);
		const req = request({ focus: " F " });
		expect(await writeSummary(req, deps)).toBe(first);
		expect(calls).toHaveLength(1);
		// pi compact(preparation, model, apiKey, headers, customInstructions, signal, thinkingLevel, streamFn, env, retry, callbacks).
		const args = calls[0];
		expect(args).toHaveLength(11);
		expect(args[10]).toBeUndefined();
		expect(args[0]).toBe(req.preparation);
		expect(args[1]).toBe(HAIKU);
		expect([args[2], args[3], args[8]]).toEqual([undefined, undefined, undefined]);
		expect(args[4]).toBe("F\n\nP");
		expect(args[5]).toBe(req.signal);
		// The session level is "high". Summaries use "medium" or lower.
		expect(args[6]).toBe("medium");
		expect(args[7]).toBe(streamFn);
		expect(args[9]).toBe(RETRY);
	});

	test("no policy text (PI_SMART_COMPACTION_SUMMARY=off): the focus alone, or no instructions", async () => {
		const { calls, deps } = fakeCompact({}, {}, {});
		await writeSummary(request({ policyText: undefined, focus: "KEEP" }), deps);
		await writeSummary(request({ policyText: undefined, focus: undefined }), deps);
		await writeSummary(request({ policyText: undefined, focus: "  " }), deps);
		expect(calls[0][4]).toBe("KEEP");
		expect(calls[1][4]).toBeUndefined();
		expect(calls[2][4]).toBeUndefined();
	});

	test("token cap, then a success: one retry at the lowest supported level and with the retry note, and onRetry gets the level", async () => {
		const second = { summary: "S2" };
		const { calls, deps } = fakeCompact(new Error(CAP), second);
		const levels: string[] = [];
		const result = await writeSummary(request({ model: OPUS, focus: "F" }), deps, (level) => levels.push(level));
		expect(result).toBe(second);
		expect(calls).toHaveLength(2);
		expect(calls[0][6]).toBe("medium");
		expect(calls[1][4]).toBe(`F\n\nP\n\n${RETRY_NOTE}`);
		// "off" gives effort "high" on this model. "low" is the lowest level that it supports.
		expect(calls[1][6]).toBe("low");
		expect(levels).toEqual(["low"]);
		// The retry changes only the instructions (index 4) and the thinking level (index 6).
		for (const i of [0, 1, 2, 3, 5, 7, 8, 9]) expect(calls[1][i]).toBe(calls[0][i]);
	});

	test("token cap without instructions: the retry uses the retry note alone", async () => {
		const { calls, deps } = fakeCompact(new Error(CAP), {});
		await writeSummary(request({ policyText: undefined }), deps);
		expect(calls[0][4]).toBeUndefined();
		expect(calls[1][4]).toBe(RETRY_NOTE);
		// HAIKU can turn thinking off.
		expect(calls[1][6]).toBe("off");
	});

	test("token cap two times: the second error goes to the caller, and onRetry gets no call", async () => {
		const second = new Error(`${CAP} (second attempt)`);
		const { calls, deps } = fakeCompact(new Error(CAP), second);
		const levels: string[] = [];
		const caught = await writeSummary(request(), deps, (level) => levels.push(level)).catch((err) => err);
		expect(caught).toBe(second);
		expect(calls).toHaveLength(2);
		expect(levels).toEqual([]);
	});

	test("another error: no retry, and the error goes to the caller", async () => {
		const boom = new Error("boom");
		const { calls, deps } = fakeCompact(boom, {});
		expect(await writeSummary(request(), deps).catch((err) => err)).toBe(boom);
		expect(calls).toHaveLength(1);
	});

	test("token cap with an aborted signal: no retry, and the error goes to the caller", async () => {
		const abort = new AbortController();
		abort.abort();
		const cap = new Error(CAP);
		const { calls, deps } = fakeCompact(cap, {});
		expect(await writeSummary(request({ signal: abort.signal }), deps).catch((err) => err)).toBe(cap);
		expect(calls).toHaveLength(1);
	});

	test("the file lists of an earlier extension compaction are in the preparation at the time of the compact call", async () => {
		let read: string[] = [];
		let edited: string[] = [];
		const compact = async (preparation: any) => {
			read = [...preparation.fileOps.read];
			edited = [...preparation.fileOps.edited];
			return {};
		};
		const branchEntries = [{ type: "compaction", fromHook: true, details: { readFiles: ["a.ts"], modifiedFiles: ["b.ts"] } }];
		await writeSummary(request({ branchEntries }), { compact, getSupportedThinkingLevels });
		expect(read).toEqual(["a.ts"]);
		expect(edited).toEqual(["b.ts"]);
	});

	test("errorText: the message of an Error, or the string form of another value", () => {
		expect(errorText(new Error("boom"))).toBe("boom");
		expect(errorText("text")).toBe("text");
	});

	test("errorText removes one final period, because each site adds its own period", () => {
		expect(errorText(new Error("Boom."))).toBe("Boom");
		expect(errorText(new Error("Boom"))).toBe("Boom");
		expect(errorText(new Error("Wait.."))).toBe("Wait.");
		expect(errorText("text.")).toBe("text");
		expect(errorText(42)).toBe("42");
	});
});
