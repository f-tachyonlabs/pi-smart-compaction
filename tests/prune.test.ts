import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	ARM_TYPE,
	CHARS_PER_TOKEN,
	PRUNE_TYPE,
	RECALL_TOOL,
	STUB_PREFIX,
	armOf,
	branchFacts,
	cacheTtlMs,
	describeCall,
	hasSyntheticContext,
	idleCold,
	isOwnStub,
	packageFrames,
	pruneLine,
	recallTool,
	recallUnknownText,
	registerRecallWhenPruned,
	selectItems,
	stubText,
	textChars,
} from "../lib/prune.ts";
import { DEFAULT_PRUNE_RULES } from "../lib/policy.ts";
import { PI_PKG, addRound, fakePi } from "./fakes.ts";

const SYSTEM = { role: "system", content: "SYSTEM PROMPT", timestamp: 0 };
const { SessionManager } = await import(pathToFileURL(join(PI_PKG, "dist/index.js")).href);
const newSession = () => SessionManager.inMemory("/tmp");
const messagesOf = (sm: any) => [SYSTEM, ...sm.buildSessionProjection().messages];
const select = (sm: any, rules = DEFAULT_PRUNE_RULES) => selectItems(messagesOf(sm), sm.buildSessionProjection(), rules);
/** The id of the message entry of the tool result with this toolCallId (the last one, if there are more). */
const resultEntry = (sm: any, toolCallId: string) =>
	sm.getBranch().findLast((entry: any) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === toolCallId).id;
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
/** Append one assistant message with these tool calls, then one tool result for each item of results. */
function addCalls(sm: any, calls: Array<{ id: string; name: string; arguments?: any }>, results: Array<{ id: string; name: string; content: any }>, timestamp = 1) {
	sm.appendMessage({ role: "assistant", content: calls.map((call) => ({ type: "toolCall", arguments: {}, ...call })),
		api: "anthropic-messages", provider: "anthropic", model: "claude-opus-5-5", stopReason: "toolUse", usage, timestamp });
	for (const result of results) sm.appendMessage({ role: "toolResult", toolCallId: result.id, toolName: result.name, content: result.content, isError: false, timestamp });
}
const text = (n: number, c = "y") => [{ type: "text", text: c.repeat(n) }];

describe("pure", () => {
	test("constants", () => {
		expect([PRUNE_TYPE, ARM_TYPE, RECALL_TOOL, CHARS_PER_TOKEN, STUB_PREFIX]).toEqual([
			"smart-compaction:prune",
			"smart-compaction:prune-arm",
			"recall_output",
			2.2,
			"[smart-compaction: tool output removed",
		]);
	});

	test("stubText: the full form", () => {
		const description = describeCall({ name: "bash", arguments: { command: "npm test -- --run src/parser.test.ts" } });
		expect(stubText("bash", description, 12_345, "a1b2c3d4")).toBe(
			'[smart-compaction: tool output removed to save context. Tool: bash. Command: npm test -- --run src/parser.test.ts. Size: 12,345 characters. To see it again, call recall_output with id "a1b2c3d4".]',
		);
		const bare = stubText("grep", "", 3_000, "x");
		expect(bare).toContain("Tool: grep. Size: 3,000 characters.");
		expect(bare.startsWith(STUB_PREFIX)).toBe(true);
		expect(isOwnStub(bare)).toBe(true);
		expect(isOwnStub([{ type: "text", text: bare }])).toBe(true);
		expect(isOwnStub([{ type: "text", text: "other" }])).toBe(false);
		expect(isOwnStub(null)).toBe(false);
	});

	test("describeCall: one line, 80 characters, read parts", () => {
		const long = "a".repeat(100);
		expect(describeCall({ name: "bash", arguments: { command: long } })).toBe(`Command: ${"a".repeat(80)}…`);
		expect(describeCall({ name: "bash", arguments: { command: "a".repeat(80) } })).toBe(`Command: ${"a".repeat(80)}.`);
		expect(describeCall({ name: "bash", arguments: { command: "cd x &&\n  make" } })).toBe("Command: cd x && make.");
		expect(describeCall({ name: "read", arguments: { path: "src/a.ts", offset: 10, limit: 50 } })).toBe("Path: src/a.ts (offset 10, limit 50).");
		expect(describeCall({ name: "read", arguments: { path: "src/a.ts", limit: 50 } })).toBe("Path: src/a.ts (limit 50).");
		expect(describeCall({ name: "read", arguments: { path: "src/a.ts" } })).toBe("Path: src/a.ts.");
		expect(describeCall({ name: "grep", arguments: { pattern: "x" } })).toBe("");
		expect(describeCall({ name: "bash" })).toBe("");
		expect(describeCall(undefined)).toBe("");
	});

	test("textChars: string, list, null and image", () => {
		expect(textChars("abc")).toBe(3);
		expect(textChars([{ type: "text", text: "ab" }, { type: "text", text: "cde" }])).toBe(5);
		expect(textChars(null)).toBe(0);
		expect(textChars(undefined)).toBe(0);
		expect(textChars([{ type: "text", text: "ab" }, { type: "image", data: "x", mimeType: "image/png" }])).toBeUndefined();
	});

	test("selectItems: a result older than 5 requests with 4,000 characters is selected, newer results are not", () => {
		const sm = newSession();
		for (let i = 1; i <= 7; i++) addRound(sm, i);
		const items = select(sm);
		expect(items.length).toBe(1);
		const [item] = items;
		expect(item.entryId).toBe(resultEntry(sm, "t1"));
		expect(item).toMatchObject({ toolCallId: "t1", tool: "read", chars: 4000 });
		expect(item.stub).toBe(stubText("read", "Path: f1.", 4000, item.entryId));
		expect(select(sm, { ...DEFAULT_PRUNE_RULES, pruneMinChars: 5000 })).toEqual([]);
		expect(select(sm, { ...DEFAULT_PRUNE_RULES, pruneAfterRequests: 6 })).toEqual([]);
	});

	test("selectItems: string, null and image content", () => {
		const sm = newSession();
		addCalls(sm, [{ id: "s1", name: "read", arguments: { path: "s" } }], [{ id: "s1", name: "read", content: "y".repeat(4000) }]);
		addCalls(sm, [{ id: "n1", name: "read", arguments: { path: "n" } }], [{ id: "n1", name: "read", content: null }]);
		addCalls(sm, [{ id: "i1", name: "read", arguments: { path: "i" } }], [
			{ id: "i1", name: "read", content: [...text(4000), { type: "image", data: "AAAA", mimeType: "image/png" }] },
		]);
		for (let i = 1; i <= 6; i++) addRound(sm, i);
		const items = select(sm);
		expect(items.map((item) => item.toolCallId)).toEqual(["s1"]);
		expect(items[0].chars).toBe(4000);
		expect(items[0].entryId).toBe(resultEntry(sm, "s1"));
	});

	test("selectItems: parallel tool calls give one item each", () => {
		const sm = newSession();
		addCalls(
			sm,
			[
				{ id: "b1", name: "bash", arguments: { command: "make all" } },
				{ id: "r1", name: "read", arguments: { path: "a.ts" } },
			],
			[
				{ id: "b1", name: "bash", content: text(3000) },
				{ id: "r1", name: "read", content: text(3000) },
			],
		);
		for (let i = 1; i <= 6; i++) addRound(sm, i);
		const items = select(sm);
		expect(items.map((item) => [item.toolCallId, item.tool, item.chars])).toEqual([
			["b1", "bash", 3000],
			["r1", "read", 3000],
		]);
		expect(items[0].stub).toContain("Tool: bash. Command: make all.");
		expect(items[1].stub).toContain("Tool: read. Path: a.ts.");
		expect(items[0].entryId).toBe(resultEntry(sm, "b1"));
		expect(items[1].entryId).toBe(resultEntry(sm, "r1"));
	});

	test("selectItems: an empty or repeated toolCallId, an edited entry, and an own stub are skipped", () => {
		const sm = newSession();
		addCalls(sm, [{ id: "", name: "read", arguments: { path: "e" } }], [{ id: "", name: "read", content: text(4000) }]);
		addCalls(sm, [{ id: "dup", name: "read", arguments: { path: "d1" } }], [{ id: "dup", name: "read", content: text(4000) }]);
		addCalls(sm, [{ id: "dup", name: "read", arguments: { path: "d2" } }], [{ id: "dup", name: "read", content: text(4000) }]);
		addCalls(sm, [{ id: "ed", name: "read", arguments: { path: "ed" } }], [{ id: "ed", name: "read", content: text(4000) }]);
		sm.appendContextEdit(resultEntry(sm, "ed"), { content: "redacted" });
		// Another extension's edit with long text: the size rule alone does not skip it.
		addCalls(sm, [{ id: "ed2", name: "read", arguments: { path: "ed2" } }], [{ id: "ed2", name: "read", content: text(4000) }]);
		sm.appendContextEdit(resultEntry(sm, "ed2"), { content: "r".repeat(4000) });
		// An own stub, padded above the size rule: as stored content, and as the text of an edit.
		const stub = `${stubText("read", "Path: o.", 4000, "abcd1234")}${"z".repeat(4000)}`;
		addCalls(sm, [{ id: "own", name: "read", arguments: { path: "o" } }], [{ id: "own", name: "read", content: [{ type: "text", text: stub }] }]);
		addCalls(sm, [{ id: "own2", name: "read", arguments: { path: "o2" } }], [{ id: "own2", name: "read", content: text(4000) }]);
		sm.appendContextEdit(resultEntry(sm, "own2"), { content: stub });
		// A control item that qualifies, so the test is not empty by accident.
		addCalls(sm, [{ id: "ok", name: "read", arguments: { path: "ok" } }], [{ id: "ok", name: "read", content: text(4000) }]);
		for (let i = 1; i <= 6; i++) addRound(sm, i);
		expect(select(sm).map((item) => item.toolCallId)).toEqual(["ok"]);
	});

	test("selectItems: the tool name falls back to the call, then to unknown", () => {
		const sm = newSession();
		sm.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }], usage, stopReason: "toolUse", timestamp: 1 });
		sm.appendMessage({ role: "toolResult", toolCallId: "c1", content: text(3000), isError: false, timestamp: 1 });
		sm.appendMessage({ role: "toolResult", toolCallId: "c2", content: text(3000), isError: true, timestamp: 1 });
		for (let i = 1; i <= 6; i++) addRound(sm, i);
		const items = select(sm);
		expect(items.map((item) => [item.toolCallId, item.tool])).toEqual([
			["c1", "bash"],
			["c2", "unknown"],
		]);
		expect(items[0].stub).toContain("Tool: bash. Command: ls. Size: 3,000 characters.");
		expect(items[1].stub).toContain("Tool: unknown. Size: 3,000 characters.");
	});

	test("armOf: the same window gives the same arm, and about half are on", () => {
		expect(armOf("s", "w")).toBe(armOf("s", "w"));
		let on = 0;
		for (let i = 0; i < 1000; i++) if (armOf("s", `w${i}`) === "on") on++;
		expect(on).toBeGreaterThanOrEqual(450);
		expect(on).toBeLessThanOrEqual(550);
		// Known FNV-1a 32-bit values: "\u0000" gives 0x050c5d1f (odd), "a\u0000" gives 0x2b24d044 (even).
		expect(armOf("", "")).toBe("off");
		expect(armOf("a", "")).toBe("on");
	});

	test("branchFacts: window, post-compaction flag, last touch, arm and applied records", () => {
		const sm = newSession();
		const id = sm.getSessionId();
		for (let i = 1; i <= 3; i++) addRound(sm, i);
		let facts = branchFacts(sm.getBranch(), id);
		expect(facts).toEqual({ postCompaction: false, windowKey: id, lastTouchMs: 8, armRecorded: false, applied: false });

		sm.appendUsage("compaction", "anthropic", "m", usage);
		expect(branchFacts(sm.getBranch(), id).lastTouchMs).toBe(8);
		const warm = sm.appendUsage("cache_warm", "anthropic", "m", usage);
		expect(branchFacts(sm.getBranch(), id).lastTouchMs).toBe(Date.parse(warm.timestamp));

		sm.appendCustomEntry(ARM_TYPE, { arm: "on" });
		expect(branchFacts(sm.getBranch(), id).armRecorded).toBe(true);
		sm.appendCustomEntry(PRUNE_TYPE, { applied: false });
		expect(branchFacts(sm.getBranch(), id).applied).toBe(false);

		const c1 = sm.appendCompaction("summary", resultEntry(sm, "t3"), 1000);
		facts = branchFacts(sm.getBranch(), id);
		expect(facts).toMatchObject({ postCompaction: true, windowKey: c1, armRecorded: false, applied: false });

		sm.appendCustomEntry(ARM_TYPE, { arm: "off" });
		sm.appendCustomEntry(PRUNE_TYPE, { applied: true });
		facts = branchFacts(sm.getBranch(), id);
		expect(facts).toMatchObject({ postCompaction: true, windowKey: c1, armRecorded: true, applied: true });

		const later = Date.parse(warm.timestamp) + 60_000;
		sm.appendMessage({ role: "user", content: [{ type: "text", text: "go" }], timestamp: later });
		expect(branchFacts(sm.getBranch(), id).postCompaction).toBe(true);
		sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "ok" }], usage, stopReason: "stop", timestamp: later });
		facts = branchFacts(sm.getBranch(), id);
		expect(facts).toMatchObject({ postCompaction: false, windowKey: c1, lastTouchMs: later });
		expect(branchFacts([], id)).toEqual({ postCompaction: false, windowKey: id, lastTouchMs: undefined, armRecorded: false, applied: false });
	});

	test("cacheTtlMs and idleCold", () => {
		const model = { promptCache: { short: 300, long: 3600 } };
		expect(cacheTtlMs(model, undefined, {})).toBe(300_000);
		expect(cacheTtlMs(model, undefined, { PI_CACHE_RETENTION: "long" })).toBe(3_600_000);
		expect(cacheTtlMs({}, undefined, {})).toBeUndefined();
		expect(cacheTtlMs(undefined, undefined, {})).toBeUndefined();
		expect(cacheTtlMs(model, () => 42, {})).toBe(42);
		expect(cacheTtlMs(model, () => undefined, {})).toBeUndefined();
		expect(
			cacheTtlMs(model, () => {
				throw new Error("x");
			}, {}),
		).toBeUndefined();

		const t = 1_000_000;
		expect(idleCold(t + 330_000, t, 300_000, 30)).toBe(false);
		expect(idleCold(t + 330_001, t, 300_000, 30)).toBe(true);
		expect(idleCold(t + 999_999, undefined, 300_000, 30)).toBe(false);
		expect(idleCold(t + 999_999, t, undefined, 30)).toBe(false);
		expect(idleCold(Number.NaN, t, 300_000, 30)).toBe(false);
		expect(idleCold(t + 999_999, Number.NaN, 300_000, 30)).toBe(false);
		expect(idleCold(t + 999_999, t, Number.NaN, 30)).toBe(false);
		expect(idleCold(t + 999_999, t, 300_000, Number.NaN)).toBe(false);
	});

	test("hasSyntheticContext: a compaction summary or a custom message", () => {
		expect(hasSyntheticContext([SYSTEM, { role: "user" }, { role: "assistant" }])).toBe(false);
		expect(hasSyntheticContext([SYSTEM, { role: "compactionSummary" }])).toBe(true);
		expect(hasSyntheticContext([SYSTEM, { role: "custom" }])).toBe(true);
		expect(hasSyntheticContext([])).toBe(false);
	});

	test("packageFrames: the first 2 frames in lib/ or extensions/, relative", () => {
		const err = new Error("boom");
		err.stack = [
			"Error: boom",
			"    at f (/pkg/tests/x.test.ts:1:1)",
			"    at g (/pkg/lib/prune.ts:12:5)",
			"    at h (file:///pkg/lib/trigger.ts:40:3)",
			"    at i (/pkg/lib/a.ts:1:1)",
		].join("\n");
		expect(packageFrames(err, "/pkg")).toEqual(["lib/prune.ts:12", "lib/trigger.ts:40"]);
		expect(packageFrames(err, "/pkg", 3)).toEqual(["lib/prune.ts:12", "lib/trigger.ts:40", "lib/a.ts:1"]);
		const ext = new Error("x");
		ext.stack = "Error: x\n    at /pkg/extensions/index.ts:7:2\n    at /other/lib/a.ts:1:1";
		expect(packageFrames(ext, "/pkg")).toEqual(["extensions/index.ts:7"]);
		expect(packageFrames("not an error", "/pkg")).toEqual([]);
		expect(packageFrames(undefined, "/pkg")).toEqual([]);
	});

	test("pruneLine", () => {
		expect(pruneLine(14, 52_000, "compaction", null)).toBe(
			"smart-compaction: pruned 14 old tool outputs, 52,000 characters (~23,636 tokens), at a cold cache (after compaction).",
		);
		expect(pruneLine(1, 2_200, "idle", 754)).toBe(
			"smart-compaction: pruned 1 old tool output, 2,200 characters (~1,000 tokens), at a cold cache (after 13 min idle).",
		);
	});
});

describe("recall_output", () => {
	const newState = (): any => ({ switches: {}, switchSources: {}, policy: {}, pruneRules: DEFAULT_PRUNE_RULES, pruneRuleSources: {} });
	const ctxOf = (sm: any) => ({ sessionManager: sm });
	/** A session with 7 rounds. Each tool result has 4,000 characters. */
	const sevenRounds = () => {
		const sm = newSession();
		for (let i = 1; i <= 7; i++) addRound(sm, i);
		return sm;
	};
	const record = (sm: any, entryId: string, applied = true) =>
		sm.appendCustomEntry(PRUNE_TYPE, { version: "0.2.0", applied, trigger: "compaction", idleSeconds: null, arm: "on", items: [{ entryId, toolCallId: "t1", tool: "read", chars: 4000 }], charsPerToken: 2.2 });
	const stubEdit = (sm: any, entryId: string) => sm.appendContextEdit(entryId, { content: stubText("read", "Path: f1.", 4000, entryId) });
	const original = (sm: any, entryId: string) => sm.getBranch().find((entry: any) => entry.id === entryId).message.content;
	const run = (tool: any, sm: any, id: string) => tool.execute("call-1", { id }, undefined, undefined, ctxOf(sm));

	test("recall_output: the tool definition", () => {
		const tool = recallTool({ state: newState(), pendingIds: () => new Set() });
		expect(tool.name).toBe(RECALL_TOOL);
		expect(tool.label).toBe("Recall output");
		expect(tool.description).toBe(
			"Return the full output of an old tool call that smart-compaction replaced with a placeholder. Use the id from the placeholder. Call this tool only when you need that output again.",
		);
		expect(tool.parameters).toMatchObject({ type: "object", properties: { id: { type: "string" } }, required: ["id"] });
		expect("promptSnippet" in tool).toBe(false);
		expect("promptGuidelines" in tool).toBe(false);
		expect(recallUnknownText("abc")).toBe(
			'No pruned output has the id "abc" on this branch. Use the id from a placeholder, or run the tool call again. (SC_RECALL_UNKNOWN)',
		);
	});

	test("recall_output: an id in an applied prune record gives the original text blocks", async () => {
		const sm = sevenRounds();
		const t1 = resultEntry(sm, "t1");
		record(sm, t1);
		stubEdit(sm, t1);
		const state = newState();
		const result = await run(recallTool({ state, pendingIds: () => new Set() }), sm, t1);
		expect(result).toEqual({ content: original(sm, t1), details: {} });
		expect(result.content[0].text.length).toBe(4000);
		expect(isOwnStub(result.content)).toBe(false);
		expect(state.prune).toEqual({ coldPoints: 0, items: 0, chars: 0, recalls: 1 });
	});

	test("recall_output: a pending id works before the record is written", async () => {
		const sm = sevenRounds();
		const t1 = resultEntry(sm, "t1");
		const result = await run(recallTool({ state: newState(), pendingIds: () => new Set([t1]) }), sm, t1);
		expect(result.content).toEqual(original(sm, t1));
	});

	test("recall_output: a stub edit without a record still works", async () => {
		const sm = sevenRounds();
		const t1 = resultEntry(sm, "t1");
		stubEdit(sm, t1);
		const result = await run(recallTool({ state: newState(), pendingIds: () => new Set() }), sm, t1);
		expect(result.content).toEqual(original(sm, t1));
	});

	test("recall_output: string content gives one text block, image blocks are left out", async () => {
		const sm = newSession();
		addCalls(sm, [{ id: "s", name: "bash" }, { id: "i", name: "read" }], [
			{ id: "s", name: "bash", content: "plain output" },
			{ id: "i", name: "read", content: [{ type: "text", text: "a" }, { type: "image", data: "AAAA", mimeType: "image/png" }, { type: "text", text: "b" }] },
		]);
		const ids = new Set([resultEntry(sm, "s"), resultEntry(sm, "i")]);
		const tool = recallTool({ state: newState(), pendingIds: () => ids });
		expect((await run(tool, sm, resultEntry(sm, "s"))).content).toEqual([{ type: "text", text: "plain output" }]);
		expect((await run(tool, sm, resultEntry(sm, "i"))).content).toEqual([{ type: "text", text: "a" }, { type: "text", text: "b" }]);
	});

	test("recall_output: an id that was not pruned is unknown", async () => {
		const sm = sevenRounds();
		const state = newState();
		const tool = recallTool({ state, pendingIds: () => new Set() });
		const t2 = resultEntry(sm, "t2");
		await expect(run(tool, sm, t2)).rejects.toThrow(recallUnknownText(t2));
		const t1 = resultEntry(sm, "t1");
		record(sm, t1, false);
		await expect(run(tool, sm, t1)).rejects.toThrow(recallUnknownText(t1));
		await expect(run(tool, sm, "no-such-id")).rejects.toThrow(recallUnknownText("no-such-id"));
		expect(state.prune?.recalls ?? 0).toBe(0);
	});

	test("recall_output: an id off the branch or of another entry type is unknown", async () => {
		const sm = sevenRounds();
		const t1 = resultEntry(sm, "t1");
		record(sm, t1);
		stubEdit(sm, t1);
		const tool = recallTool({ state: newState(), pendingIds: () => new Set([t1]) });
		// The entry before t1 is the assistant message of round 1. A new round after it makes a new branch without t1.
		const before = sm.getBranch().find((entry: any) => entry.id === t1).parentId;
		sm.branch(before);
		addRound(sm, 8);
		let message = "";
		await run(tool, sm, t1).catch((err: Error) => (message = err.message));
		expect(message).toBe(recallUnknownText(t1));
		expect(message).not.toContain("xxxx");

		const user = sm.getBranch().findLast((entry: any) => entry.type === "message" && entry.message.role === "user").id;
		const userTool = recallTool({ state: newState(), pendingIds: () => new Set([user]) });
		message = "";
		await run(userTool, sm, user).catch((err: Error) => (message = err.message));
		expect(message).toBe(recallUnknownText(user));
		expect(message).not.toContain("xxxx");
	});

	test("registerRecallWhenPruned: the tool comes at session_start or session_tree only in a pruned session, one time", async () => {
		const pi = fakePi();
		let calls = 0;
		const register = pi.registerTool.bind(pi);
		pi.registerTool = (def: any) => {
			calls++;
			register(def);
		};
		registerRecallWhenPruned(pi, newState());
		expect(Object.keys(pi.handlers).sort()).toEqual(["session_start", "session_tree"]);
		const plain = sevenRounds();
		await pi.emit("session_start", { reason: "startup" }, ctxOf(plain));
		expect(pi.tools[RECALL_TOOL]).toBeUndefined();

		const pruned = sevenRounds();
		const t1 = resultEntry(pruned, "t1");
		record(pruned, t1);
		stubEdit(pruned, t1);
		await pi.emit("session_tree", {}, ctxOf(pruned));
		expect(pi.tools[RECALL_TOOL]).toBeDefined();
		await pi.emit("session_tree", {}, ctxOf(pruned));
		await pi.emit("session_start", { reason: "resume" }, ctxOf(pruned));
		expect(calls).toBe(1);
		// The tool of a session with prune off has no pending ids: the stub edit and the record still work.
		expect((await run(pi.tools[RECALL_TOOL], pruned, t1)).content).toEqual(original(pruned, t1));

		// A bad context does not throw.
		const other = fakePi();
		registerRecallWhenPruned(other, newState());
		await other.emit("session_start", {}, {});
		await other.emit("session_tree", {}, { sessionManager: { getBranch: () => { throw new Error("x"); } } });
		expect(other.tools[RECALL_TOOL]).toBeUndefined();
	});
});
