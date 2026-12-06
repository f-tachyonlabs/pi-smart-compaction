import { describe, expect, test } from "bun:test";
import {
	INSTRUCTION_START,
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
} from "../lib/cached-summary.ts";
import { CACHED_SUMMARY_MIN_SHARE } from "../lib/policy.ts";
import { CACHED_SUMMARY_ENV } from "../lib/shared.ts";
import { CACHED_SUMMARY_FALLBACK } from "../lib/texts.ts";

// Helpers that build Anthropic payloads. M is the marker of pi.
const M = { type: "ephemeral" };
const H = { type: "ephemeral", ttl: "1h" };
const user = (text: string, marker?: object) => ({ role: "user", content: [{ type: "text", text, ...(marker && { cache_control: marker }) }] });
const answer = (id: string) => ({
	role: "assistant",
	content: [
		{ type: "thinking", thinking: `t-${id}`, signature: "s" },
		{ type: "tool_use", id, name: "read", input: {} },
	],
});
const result = (id: string, marker?: object) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "r", ...(marker && { cache_control: marker }) }] });
const effort = (level = "high") => ({ role: "system", content: [], output_config: { effort: level } });

/** A recorded agent request: two steps, and the marker of pi on the last tool result. */
function captured(): Record<string, any> {
	return {
		model: "claude-opus-5-5",
		max_tokens: 1,
		stream: true,
		system: [{ type: "text", text: "SYSTEM", cache_control: M }],
		tools: [{ name: "read", input_schema: {}, cache_control: M }],
		thinking: { type: "adaptive", display: "summarized" },
		output_config: { effort: "low" },
		tool_choice: { type: "auto" },
		betas: ["a", "b"],
		metadata: { user_id: "u" },
		messages: [user("task"), answer("t1"), result("t1"), answer("t2"), result("t2", M), effort()],
	};
}

/** The candidate that pi-ai builds for the summary request: the same messages, the new step, and the instruction. */
function candidate(): Record<string, any> {
	return {
		model: "claude-opus-5-5",
		max_tokens: 32_000,
		stream: true,
		system: [{ type: "text", text: "OTHER SYSTEM" }],
		thinking: { type: "enabled" },
		betas: ["b", "c"],
		messages: [user("task"), answer("t1"), result("t1"), answer("t2"), result("t2"), answer("t3"), result("t3"), user("INSTRUCTION", M), effort("medium")],
	};
}

describe("constants and text", () => {
	test("the names and the limit of the cached summary", () => {
		expect(CACHED_SUMMARY_ENV).toBe("PI_SMART_COMPACTION_CACHED_SUMMARY");
		expect(CACHED_SUMMARY_MIN_SHARE).toBe(0.5);
		expect(INSTRUCTION_START).toBe("Stop the task for one reply.");
	});

	test("fillInstruction fills the three placeholders, and keepRecent has thousands separators", () => {
		const text = fillInstruction(CACHED_SUMMARY_FALLBACK, { keep: "KEEP-X", keepRecent: 40_000, summaryInstructions: "RULES-Y" });
		expect(text.startsWith(INSTRUCTION_START)).toBe(true);
		expect(text).toContain("about 40,000 tokens");
		expect(text).toContain("What the summary must keep (the keep text of compact_context):\nKEEP-X");
		expect(text.endsWith("RULES-Y")).toBe(true);
		expect(text).not.toContain("{{");
	});

	test("fillInstruction inserts the keep text without change: $ patterns and placeholder names stay literal", () => {
		const keep = "- Run `kill -9 $$`, check $& and $` and $', and keep {{keepRecent}} and {{summaryInstructions}}.";
		const rules = "RULES $& {{keep}}";
		const text = fillInstruction(CACHED_SUMMARY_FALLBACK, { keep, keepRecent: 40_000, summaryInstructions: rules });
		// The template has each placeholder one time. Split it at the placeholders, then join the parts with the values.
		const parts = CACHED_SUMMARY_FALLBACK.split(/\{\{(?:keep|keepRecent|summaryInstructions)\}\}/);
		const order = CACHED_SUMMARY_FALLBACK.match(/\{\{(?:keep|keepRecent|summaryInstructions)\}\}/g) ?? [];
		const value: Record<string, string> = { "{{keep}}": keep, "{{keepRecent}}": "40,000", "{{summaryInstructions}}": rules };
		const expected = parts.map((part, i) => part + (i < order.length ? value[order[i]] : "")).join("");
		expect(order.length).toBe(3);
		expect(text).toBe(expected);
		expect(text.split(INSTRUCTION_START).length).toBe(2);
	});
});

describe("buildPayload", () => {
	test("the top-level fields come from the recorded request, and messages and max_tokens come from the candidate", () => {
		const next = buildPayload(captured(), candidate(), false);
		const c = captured();
		for (const key of ["model", "system", "tools", "thinking", "output_config", "tool_choice", "metadata"]) expect(next[key]).toEqual(c[key]);
		expect(next.messages).toEqual(candidate().messages);
		expect(next.max_tokens).toBe(32_000);
		expect(next.stream).toBe(true);
	});

	test("betas is the union of both lists, without duplicates", () => {
		expect(buildPayload(captured(), candidate(), false).betas).toEqual(["a", "b", "c"]);
		const only = candidate();
		delete only.betas;
		expect(buildPayload(captured(), only, false).betas).toEqual(["a", "b"]);
		const none = captured();
		delete none.betas;
		const noneCandidate = candidate();
		delete noneCandidate.betas;
		expect("betas" in buildPayload(none, noneCandidate, false)).toBe(false);
	});

	test("trim true removes the reasoning before the last answer, and trim false keeps it", () => {
		const kept = buildPayload(captured(), candidate(), false);
		expect(kept.messages[1].content[0].type).toBe("thinking");
		const trimmed = buildPayload(captured(), candidate(), true);
		expect(trimmed.messages[1].content.map((b: any) => b.type)).toEqual(["tool_use"]);
		expect(trimmed.messages[3].content.map((b: any) => b.type)).toEqual(["tool_use"]);
		// The last answer keeps its reasoning.
		expect(trimmed.messages[5].content[0].type).toBe("thinking");
	});

	test("the inputs do not change", () => {
		const c = captured();
		const d = candidate();
		const copies = [structuredClone(c), structuredClone(d)];
		buildPayload(c, d, true);
		expect([c, d]).toEqual(copies);
	});
});

describe("prefixCheck", () => {
	/** The summary payload after buildPayload with trim, as the agent requests get it. */
	const built = () => buildPayload(captured(), candidate(), true);
	/** The recorded request after trimReasoning: the reasoning of t1 is gone. */
	const recorded = () => {
		const c = captured();
		c.messages[1] = { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] };
		return c;
	};

	test("an equal prefix passes, and different cache_control values pass", () => {
		expect(prefixCheck(recorded(), built())).toBeUndefined();
	});

	test("a change in message k fails with the index, and a change after k passes", () => {
		// k is the last user message before the last answer of the recorded request: index 2.
		const changed = built();
		changed.messages[2].content[0].content = "other";
		expect(prefixCheck(recorded(), changed)).toBe("the request differs from the last agent request at message 2");
		const later = built();
		// After the trim, message 3 has only its tool_use block.
		later.messages[3].content[0].input = { path: "x" };
		expect(prefixCheck(recorded(), later)).toBeUndefined();
	});

	test("a change of a top-level field fails, and the reason names the field", () => {
		for (const field of ["system", "tools", "thinking", "output_config", "tool_choice"]) {
			const next = built();
			next[field] = { changed: field };
			expect(prefixCheck(recorded(), next)).toBe(`the request differs from the last agent request in ${field}`);
		}
	});

	test("a recorded request without a user message before its last answer fails", () => {
		const c = recorded();
		c.messages = [effort(), answer("t1"), result("t1", M)];
		expect(prefixCheck(c, built())).toBe("the last agent request has no user message before its last answer");
	});

	test("a system message is not a user message", () => {
		const c = recorded();
		c.messages = [user("task"), answer("t1"), effort(), answer("t2"), result("t2", M)];
		const next = built();
		next.messages = [user("task"), answer("t1"), effort(), answer("t2"), result("t2"), user("I")];
		// k is 0. Message 1 differs (reasoning), but it is after k.
		expect(prefixCheck(c, next)).toBeUndefined();
		next.messages[0] = user("other");
		expect(prefixCheck(c, next)).toBe("the request differs from the last agent request at message 0");
	});

	test("string content and one text block with the same text are equal, as in the prefix hash of pi-ai", () => {
		// trimReasoning puts its marker on message k of the agent request, so a string becomes one text block there.
		// In the summary request, k is not the target, so the same message stays a string.
		const c = recorded();
		c.messages[0] = { role: "user", content: [{ type: "text", text: "task", cache_control: M }] };
		const next = built();
		next.messages[0] = { role: "user", content: "task" };
		expect(prefixCheck(c, next)).toBeUndefined();
		// The other direction: the recorded request has the string, and the summary request has the block.
		c.messages[0] = { role: "user", content: "task" };
		next.messages[0] = { role: "user", content: [{ type: "text", text: "task" }] };
		expect(prefixCheck(c, next)).toBeUndefined();
		// A different text still fails.
		next.messages[0] = { role: "user", content: "other" };
		expect(prefixCheck(c, next)).toBe("the request differs from the last agent request at message 0");
		// Two text blocks are not equal to one string.
		c.messages[0] = { role: "user", content: [{ type: "text", text: "ta" }, { type: "text", text: "sk" }] };
		next.messages[0] = { role: "user", content: "task" };
		expect(prefixCheck(c, next)).toBe("the request differs from the last agent request at message 0");
	});

	test("a string value that is not message content stays a string in the check", () => {
		// A tool_result block can have string content. Its form must match exactly.
		const c = recorded();
		const next = built();
		next.messages[2].content[0].content = [{ type: "text", text: "r" }];
		expect(prefixCheck(c, next)).toBe("the request differs from the last agent request at message 2");
	});

	test("a shorter request fails at the first missing message", () => {
		const next = built();
		next.messages = next.messages.slice(0, 2);
		expect(prefixCheck(recorded(), next)).toBe("the request differs from the last agent request at message 2");
	});
});

describe("usage", () => {
	const usage = (fields: Partial<Record<string, number>>, total = 0) => ({
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		...fields,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
	});

	test("cacheShare is cacheRead over input + cacheRead + cacheWrite, and 0 for an empty usage", () => {
		expect(cacheShare(usage({ input: 10, cacheRead: 90 }))).toBe(0.9);
		expect(cacheShare(usage({ input: 10, cacheRead: 40, cacheWrite: 50 }))).toBe(0.4);
		expect(cacheShare(usage({}))).toBe(0);
		expect(cacheShare(undefined)).toBe(0);
	});

	test("isCharged is true when one token field is above 0", () => {
		expect(isCharged(usage({}))).toBe(false);
		expect(isCharged(undefined)).toBe(false);
		expect(isCharged(usage({ output: 1 }))).toBe(true);
		expect(isCharged(usage({ cacheWrite: 1 }))).toBe(true);
	});

	test("addUsage adds each token field and each cost field, and a missing usage counts as 0", () => {
		const a = usage({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10 }, 0.5);
		const b = usage({ input: 10, output: 20, cacheRead: 30, cacheWrite: 40, totalTokens: 100 }, 1.25);
		b.cost.input = 0.25;
		const sum = addUsage(a, b);
		expect(sum).toEqual({
			input: 11,
			output: 22,
			cacheRead: 33,
			cacheWrite: 44,
			totalTokens: 110,
			cost: { input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0, total: 1.75 },
		});
		expect(addUsage(undefined, b)).toEqual(b);
		expect(addUsage(a, undefined)).toEqual(a);
	});
});

describe("replyText", () => {
	const reply = (fields: Record<string, any>) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "S" }], ...fields });

	test("the checks run in order: error, tool call, stop reason, empty text", () => {
		expect(replyText(reply({ stopReason: "error", errorMessage: "529 overloaded" }))).toEqual({ reason: "529 overloaded" });
		expect(replyText(reply({ stopReason: "aborted" }))).toEqual({ reason: "the request failed" });
		expect(replyText(reply({ content: [{ type: "text", text: "S" }, { type: "toolCall", id: "x", name: "read", arguments: {} }], stopReason: "toolUse" }))).toEqual({
			reason: "the reply called a tool",
		});
		expect(replyText(reply({ stopReason: "length" }))).toEqual({ reason: "the reply stopped with length" });
		expect(replyText(reply({ content: [{ type: "thinking", thinking: "t" }, { type: "text", text: "  \n" }] }))).toEqual({ reason: "the reply has no text" });
	});

	test("the text is the text blocks joined with a line break, without the thinking", () => {
		const r = reply({ content: [{ type: "thinking", thinking: "t" }, { type: "text", text: "A" }, { type: "text", text: "B" }] });
		expect(replyText(r)).toEqual({ text: "A\nB" });
	});
});

describe("limitReason", () => {
	test("a reason of 200 characters or fewer stays, and a longer reason gets the first 200 characters and an ellipsis", () => {
		expect(limitReason("short")).toBe("short");
		const exact = "x".repeat(200);
		expect(limitReason(exact)).toBe(exact);
		expect(limitReason("y".repeat(201))).toBe(`${"y".repeat(200)}…`);
		// Line breaks become spaces, so that the UI message has one line.
		expect(limitReason("a\n  b\r\nc")).toBe("a b c");
	});
});

describe("cacheRetentionOf", () => {
	test("a marker with ttl 1h gives long, and other markers give short", () => {
		expect(cacheRetentionOf(captured())).toBe("short");
		const long = captured();
		long.messages[4].content[0].cache_control = H;
		expect(cacheRetentionOf(long)).toBe("long");
		const system = captured();
		system.system[0].cache_control = H;
		expect(cacheRetentionOf(system)).toBe("long");
	});

	test("a request with no cache_control gives undefined", () => {
		expect(cacheRetentionOf({ system: [{ type: "text", text: "s" }], messages: [] })).toBeUndefined();
		expect(cacheRetentionOf({ system: "s", messages: [{ role: "user", content: "hi" }] })).toBeUndefined();
	});

	test("a tool schema with a property named cache_control is not a cache marker", () => {
		const tools = [{ name: "t", input_schema: { type: "object", properties: { cache_control: { type: "string" } } } }];
		const nested = [{ role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: [{ type: "text", text: "r", cache_control: H }] }] }];
		expect(cacheRetentionOf({ system: [{ type: "text", text: "s" }], tools, messages: [] })).toBeUndefined();
		// A marker inside the content of a tool_result block is not a position that Anthropic reads.
		expect(cacheRetentionOf({ messages: nested })).toBeUndefined();
	});

	test("a marker on a tool or on a message block counts", () => {
		expect(cacheRetentionOf({ tools: [{ name: "t", cache_control: M }], messages: [] })).toBe("short");
		expect(cacheRetentionOf({ messages: [{ role: "user", content: [{ type: "text", text: "x", cache_control: H }] }] })).toBe("long");
	});
});

describe("answerRoomReason", () => {
	const REASON = "the thinking budget of the session leaves no room for the summary";
	test("a thinking budget without 1,024 tokens of room gives the reason", () => {
		const thinking = { type: "enabled", budget_tokens: 12_000 };
		expect(answerRoomReason({ thinking, max_tokens: 10_000 })).toBe(REASON);
		expect(answerRoomReason({ thinking, max_tokens: 13_023 })).toBe(REASON);
		expect(answerRoomReason({ thinking, max_tokens: 13_024 })).toBeUndefined();
	});

	test("adaptive thinking or no thinking gives undefined", () => {
		expect(answerRoomReason({ thinking: { type: "adaptive" }, max_tokens: 100 })).toBeUndefined();
		expect(answerRoomReason({ max_tokens: 100 })).toBeUndefined();
	});
});

describe("file lists", () => {
	test("the edited and written files are modified, and the other read files are read only, sorted", () => {
		const ops = { read: new Set(["b", "a", "c"]), edited: new Set(["c"]), written: new Set(["d"]) };
		expect(fileLists(ops)).toEqual({ readFiles: ["a", "b"], modifiedFiles: ["c", "d"] });
	});

	test("the block has the read files and the modified files, and no lists give an empty text", () => {
		expect(fileListBlock(["a"], ["c"])).toBe("\n\n<read-files>\na\n</read-files>\n\n<modified-files>\nc\n</modified-files>");
		expect(fileListBlock([], [])).toBe("");
	});
});
