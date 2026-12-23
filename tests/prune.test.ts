import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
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
	registerPruneEarly,
	registerPruneLate,
	registerRecallWhenPruned,
	selectItems,
	stubText,
	textChars,
} from "../lib/prune.ts";
import { CODES } from "../lib/codes.ts";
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
		const share = (key: (i: number) => [string, string]) => Array.from({ length: 1000 }, (_, i) => armOf(...key(i))).filter((arm) => arm === "on").length;
		for (const on of [
			share((i) => ["s", `w${i}`]),
			// The first window of a session: its key is the session id (branchFacts).
			share((i) => [`s${i}`, `s${i}`]),
		]) {
			expect(on).toBeGreaterThanOrEqual(450);
			expect(on).toBeLessThanOrEqual(550);
		}
		// Known SHA-256 values: `printf 's\0w' | shasum -a 256` starts with 58 (even), and `printf 's\0s'` with 1f (odd).
		expect(armOf("s", "w")).toBe("on");
		expect(armOf("s", "s")).toBe("off");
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
		expect(branchFacts(sm.getBranch(), id)).toMatchObject({ armRecorded: true, arm: "on" });
		sm.appendCustomEntry(PRUNE_TYPE, { applied: false });
		expect(branchFacts(sm.getBranch(), id).applied).toBe(false);

		const c1 = sm.appendCompaction("summary", resultEntry(sm, "t3"), 1000);
		facts = branchFacts(sm.getBranch(), id);
		expect(facts).toMatchObject({ postCompaction: true, windowKey: c1, armRecorded: false, applied: false });
		expect(facts.arm).toBeUndefined();

		sm.appendCustomEntry(ARM_TYPE, { arm: "off" });
		sm.appendCustomEntry(PRUNE_TYPE, { applied: true });
		facts = branchFacts(sm.getBranch(), id);
		expect(facts).toMatchObject({ postCompaction: true, windowKey: c1, armRecorded: true, applied: true, arm: "off" });
		// An arm record with a bad arm value: the window has a record, but no known arm.
		const bad = branchFacts([...sm.getBranch(), { type: "custom", customType: ARM_TYPE, data: { arm: "both" } }], id);
		expect(bad.armRecorded).toBe(true);
		expect(bad.arm).toBeUndefined();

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
		// Paths and file URLs of this platform (on Windows, a file URL needs a drive letter).
		const pkg = resolve("/pkg");
		const err = new Error("boom");
		err.stack = [
			"Error: boom",
			`    at f (${join(pkg, "tests", "x.test.ts")}:1:1)`,
			`    at g (${join(pkg, "lib", "prune.ts")}:12:5)`,
			`    at h (${pathToFileURL(join(pkg, "lib", "trigger.ts")).href}:40:3)`,
			`    at i (${join(pkg, "lib", "a.ts")}:1:1)`,
		].join("\n");
		expect(packageFrames(err, pkg)).toEqual(["lib/prune.ts:12", "lib/trigger.ts:40"]);
		expect(packageFrames(err, pkg, 3)).toEqual(["lib/prune.ts:12", "lib/trigger.ts:40", "lib/a.ts:1"]);
		const ext = new Error("x");
		ext.stack = `Error: x\n    at ${join(pkg, "extensions", "index.ts")}:7:2\n    at ${resolve("/other/lib/a.ts")}:1:1`;
		expect(packageFrames(ext, pkg)).toEqual(["extensions/index.ts:7"]);
		expect(packageFrames("not an error", pkg)).toEqual([]);
		expect(packageFrames(undefined, pkg)).toEqual([]);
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

describe("runtime", () => {
	const PKG = join(import.meta.dir, "..");
	const VERSION = "0.2.0";
	const MODEL = { provider: "anthropic", id: "claude-opus-5-5", api: "anthropic-messages", contextWindow: 1_000_000, reasoning: true, promptCache: { short: 300, long: 3600 } };
	/** The time of the final assistant message. */
	const T = 1_000_000_000;
	const RULE = { pruneAfterRequests: 5, pruneMinChars: 2200, pruneIdleMarginSeconds: 30 };
	const newState = (): any => ({ switches: {}, switchSources: {}, policy: {}, pruneRules: DEFAULT_PRUNE_RULES, pruneRuleSources: {} });
	/** A session manager with some methods changed. The other methods run on the real object. */
	const wrap = (sm: any, over: Record<string, any>) =>
		new Proxy(sm, { get: (target, key) => (key in over ? over[key as string] : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
	const finalAssistant = (sm: any, timestamp: number) =>
		sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "done" }], api: "anthropic-messages", provider: "anthropic", model: "claude-opus-5-5", stopReason: "stop", usage, timestamp });

	interface Setup {
		rounds?: number;
		compaction?: boolean;
		note?: boolean;
		mode?: "on" | "test";
		/** In test mode: the arm of the window. The setup selects the first session id s0…s99 with this arm. The key of a first window is the session id. */
		arm?: "on" | "off";
		rules?: any;
		start?: boolean;
	}
	function setup(opts: Setup = {}) {
		const sm = newSession();
		for (let i = 1; i <= (opts.rounds ?? 6); i++) addRound(sm, i);
		finalAssistant(sm, T);
		const compactionId = (opts.compaction ?? true) ? sm.appendCompaction("summary", sm.getBranch()[0].id, 50_000) : undefined;
		if (opts.note) sm.appendCustomMessageEntry("smart-compaction:context", "a note", false);
		const clock = { now: T + 1000 };
		const notes: Array<[string, string]> = [];
		const warnings: Array<[string, string]> = [];
		const warned = new Set<string>();
		const state = newState();
		const ctx: any = { sessionManager: sm, model: MODEL, hasUI: true, ui: { notify: (text: string, level: string) => notes.push([text, level]) } };
		let sessionId: string | undefined;
		if (opts.arm) {
			sessionId = Array.from({ length: 100 }, (_, i) => `s${i}`).find((id) => armOf(id, compactionId ?? id) === opts.arm);
			if (sessionId === undefined) throw new Error(`no session id has the arm ${opts.arm}`);
			ctx.sessionManager = wrap(sm, { getSessionId: () => sessionId });
		}
		const pi = fakePi();
		const runtime = registerPruneEarly(pi, {
			mode: opts.mode ?? "on",
			rules: opts.rules ?? DEFAULT_PRUNE_RULES,
			state,
			version: VERSION,
			trigger: "on",
			pkgDir: PKG,
			warnOnce: (_ctx: any, key: string, text: string) => {
				if (warned.has(key)) return;
				warned.add(key);
				warnings.push([key, text]);
			},
			now: () => clock.now,
			env: {},
		});
		registerPruneLate(pi, runtime);
		const env = { sm, ctx, pi, state, clock, notes, warnings, compactionId, sessionId, t1: resultEntry(sm, "t1") };
		return env;
	}
	type Env = ReturnType<typeof setup>;
	const start = (env: Env, ctx = env.ctx) => env.pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
	async function request(env: Env, ctx = env.ctx) {
		const input = structuredClone(messagesOf(env.sm));
		const messages = structuredClone(input);
		const result = await env.pi.emit("context_with_system", { type: "context_with_system", messages }, ctx);
		return { input, result };
	}
	const turnEnd = (env: Env, entries: any[] = [], outcome = "completed", ctx = env.ctx) =>
		env.pi.emit("turn_end", { type: "turn_end", entries, outcome, message: {}, toolResults: [] }, ctx);
	const settled = (env: Env, ctx = env.ctx) => env.pi.emit("agent_settled", { type: "agent_settled" }, ctx);
	const stub1 = (env: Env) => stubText("read", "Path: f1.", 4000, env.t1);
	const armDraft = (arm = "on", mode = "on") => ({ type: "custom", customType: ARM_TYPE, data: { version: VERSION, arm, mode, trigger: "on", rule: RULE } });
	const item = (sm: any, id: string) => ({ entryId: resultEntry(sm, id), toolCallId: id, tool: "read", chars: 4000 });
	const pruneDraft = (items: any[], over: Record<string, unknown> = {}) => ({
		type: "custom",
		customType: PRUNE_TYPE,
		data: { version: VERSION, applied: true, trigger: "compaction", idleSeconds: null, arm: "on", items, charsPerToken: 2.2, ...over },
	});
	const editDraft = (targetId: string, stub: string) => ({ type: "context_edit", targetId, replacement: { content: stub } });
	/** Check that result stubs the t1 result and keeps the other messages equal to the input. */
	function expectStubbed(env: Env, input: any[], result: any) {
		expect(result?.messages.length).toBe(input.length);
		expect(result.messages[0]).toEqual(SYSTEM);
		const at = input.findIndex((message: any) => message.role === "toolResult" && message.toolCallId === "t1");
		expect(result.messages[at]).toEqual({ ...input[at], content: [{ type: "text", text: stub1(env) }] });
		result.messages.forEach((message: any, i: number) => {
			if (i !== at) expect(message).toEqual(input[i]);
		});
	}
	/** Apply the drafts to the session, as pi does after a valid proposal. */
	function applyDrafts(sm: any, drafts: any[]) {
		for (const draft of drafts) {
			if (draft.type === "custom") sm.appendCustomEntry(draft.customType, draft.data);
			else if (draft.type === "context_edit") sm.appendContextEdit(draft.targetId, draft.replacement);
		}
	}

	test("resume after a compaction: the first request is a cold point", async () => {
		const env = setup();
		await start(env);
		const { input, result } = await request(env);
		expect(input[1].role).toBe("compactionSummary");
		expectStubbed(env, input, result);
		expect(env.state.prune).toMatchObject({ coldPoints: 1, arm: "on" });
	});

	test("the next completed turn_end writes the arm record, the prune record, then the edit", async () => {
		const env = setup();
		await start(env);
		await request(env);
		finalAssistant(env.sm, T + 2000);
		const result = await turnEnd(env, []);
		expect(result).toEqual({ entries: [armDraft(), pruneDraft([item(env.sm, "t1")]), editDraft(env.t1, stub1(env))] });
		// The next turn_end has nothing more to write.
		expect(await turnEnd(env, [])).toBeUndefined();
	});

	test("a failed request keeps the pending stubs: the retry gets the same string", async () => {
		const env = setup();
		await start(env);
		const first = await request(env);
		expect(await turnEnd(env, [], "error")).toBeUndefined();
		const retry = await request(env);
		expect(retry.result).toEqual(first.result);
		expectStubbed(env, retry.input, retry.result);
		expect((await turnEnd(env, []))?.entries.length).toBe(3);
		expect(await turnEnd(env, [])).toBeUndefined();
		expect(env.state.prune.coldPoints).toBe(1);
	});

	test("an aborted cold request keeps its stubs for the next prompt", async () => {
		const env = setup();
		await start(env);
		const first = await request(env);
		expect(await turnEnd(env, [], "aborted")).toBeUndefined();
		await settled(env);
		env.clock.now += 10 * 60_000;
		const next = await request(env);
		expect(next.result).toEqual(first.result);
		expectStubbed(env, next.input, next.result);
		expect(env.state.prune.coldPoints).toBe(1);
		expect(await turnEnd(env, [])).toEqual({ entries: [armDraft(), pruneDraft([item(env.sm, "t1")]), editDraft(env.t1, stub1(env))] });
	});

	test("a pending stub applies only to a toolCallId that is unique in the request", async () => {
		const env = setup();
		await start(env);
		await request(env);
		expect(await turnEnd(env, [], "aborted")).toBeUndefined();
		// A provider that reuses ids gives a new result with the id t1.
		addCalls(env.sm, [{ id: "t1", name: "read", arguments: { path: "f9" } }], [{ id: "t1", name: "read", content: text(4000) }], T + 3000);
		const { input, result } = await request(env);
		expect(input.filter((message: any) => message.role === "toolResult" && message.toolCallId === "t1").length).toBe(2);
		expect(result?.messages ?? input).toEqual(input);
	});

	test("a turn_end with a compaction draft: no prune drafts and no arm record", async () => {
		const env = setup();
		await start(env);
		await request(env);
		const compactionDraft = { type: "compaction", summary: "s", firstKeptEntryId: env.sm.getBranch()[0].id, tokensBefore: 1 };
		const result = await turnEnd(env, [compactionDraft]);
		expect(result === undefined || (result.entries.length === 1 && result.entries[0] === compactionDraft)).toBe(true);
		// pi applies the compaction. The next request reads the branch facts again: a new cold point.
		env.sm.appendCompaction("summary 2", env.sm.getBranch()[0].id, 50_000);
		const { input, result: next } = await request(env);
		expectStubbed(env, input, next);
		expect(env.state.prune.coldPoints).toBe(2);
	});

	test("a note draft and the prune drafts are both kept", async () => {
		const env = setup();
		await start(env);
		await request(env);
		const noteDraft = { type: "custom_message", customType: "smart-compaction:context", content: "note", display: false };
		expect(await turnEnd(env, [noteDraft])).toEqual({ entries: [noteDraft, armDraft(), pruneDraft([item(env.sm, "t1")]), editDraft(env.t1, stub1(env))] });
	});

	test("a target that left the branch is dropped; the others stay", async () => {
		const env = setup({ rounds: 7 });
		await start(env);
		const { result } = await request(env);
		expect(result.messages.filter((message: any) => isOwnStub(message.content)).length).toBe(2);
		const t2 = resultEntry(env.sm, "t2");
		const without = (ids: string[]) => wrap(env.sm, { getBranch: () => env.sm.getBranch().filter((entry: any) => !ids.includes(entry.id)) });
		const stub2 = stubText("read", "Path: f2.", 4000, t2);
		expect(await turnEnd(env, [], "completed", { ...env.ctx, sessionManager: without([env.t1]) })).toEqual({
			entries: [armDraft(), pruneDraft([item(env.sm, "t2")]), editDraft(t2, stub2)],
		});

		const both = setup({ rounds: 7 });
		await start(both);
		await request(both);
		expect(await turnEnd(both, [], "completed", { ...both.ctx, sessionManager: without([both.t1, resultEntry(both.sm, "t2")]) })).toEqual({
			entries: [armDraft()],
		});
	});

	test("idle: 331 s after the last touch in a context with a note prunes; 329 s does not; no note: no prune", async () => {
		const idle = setup({ compaction: false, note: true });
		await start(idle);
		idle.clock.now = T + 331_000;
		const { input, result } = await request(idle);
		expectStubbed(idle, input, result);
		expect(await turnEnd(idle, [])).toEqual({
			entries: [armDraft(), pruneDraft([item(idle.sm, "t1")], { trigger: "idle", idleSeconds: 331 }), editDraft(idle.t1, stub1(idle))],
		});

		const early = setup({ compaction: false, note: true });
		await start(early);
		early.clock.now = T + 329_000;
		expect((await request(early)).result).toBeUndefined();
		expect(early.state.prune.coldPoints).toBe(0);

		const plain = setup({ compaction: false });
		await start(plain);
		plain.clock.now = T + 331_000;
		expect((await request(plain)).result).toBeUndefined();
		expect(plain.state.prune.coldPoints).toBe(0);
	});

	test("a warm ping moves the last touch", async () => {
		const env = setup({ compaction: false, note: true });
		await start(env);
		env.clock.now = T + 200_000;
		expect(await env.pi.emit("before_provider_request", { type: "before_provider_request", payload: {} }, env.ctx)).toBeUndefined();
		env.clock.now = T + 331_000;
		expect((await request(env)).result).toBeUndefined();
	});

	test("session_compact sets a cold point; session_start, session_tree and model_select clear pending", async () => {
		const env = setup({ compaction: false });
		await start(env);
		expect((await request(env)).result).toBeUndefined();
		const compactionId = env.sm.appendCompaction("summary", env.sm.getBranch()[0].id, 50_000);
		const entry = env.sm.getBranch().find((e: any) => e.id === compactionId);
		await env.pi.emit("session_compact", { type: "session_compact", compactionEntry: entry, fromExtension: false }, env.ctx);
		const { input, result } = await request(env);
		expectStubbed(env, input, result);
		expect(await turnEnd(env, [])).toEqual({ entries: [armDraft(), pruneDraft([item(env.sm, "t1")]), editDraft(env.t1, stub1(env))] });

		for (const [name, event] of [
			["session_start", { type: "session_start", reason: "resume" }],
			["session_tree", { type: "session_tree" }],
			["model_select", { type: "model_select", model: MODEL, source: "set" }],
		] as const) {
			const other = setup();
			await start(other);
			expect((await request(other)).result).toBeDefined();
			await other.pi.emit(name, event, other.ctx);
			const drafts = (await turnEnd(other, []))?.entries ?? [];
			expect(drafts.some((draft: any) => draft.customType === PRUNE_TYPE || draft.type === "context_edit")).toBe(false);
		}
	});

	test("test mode, an off window: the request does not change and the shadow selection is recorded", async () => {
		const env = setup({ mode: "test", arm: "off" });
		await start(env);
		expect((await request(env)).result).toBeUndefined();
		expect(env.state.prune).toMatchObject({ coldPoints: 1, arm: "off" });
		const drafts = await turnEnd(env, []);
		expect(drafts).toEqual({ entries: [armDraft("off", "test"), pruneDraft([item(env.sm, "t1")], { applied: false, arm: "off" })] });
		applyDrafts(env.sm, drafts.entries);
		await settled(env);
		expect(env.notes).toEqual([]);
		expect(env.state.prune).toMatchObject({ items: 0, chars: 0 });
	});

	test("test mode, an on window: stubs as in on mode, arm \"on\", mode \"test\"", async () => {
		const env = setup({ mode: "test", arm: "on" });
		await start(env);
		const { input, result } = await request(env);
		expectStubbed(env, input, result);
		expect(await turnEnd(env, [])).toEqual({ entries: [armDraft("on", "test"), pruneDraft([item(env.sm, "t1")]), editDraft(env.t1, stub1(env))] });
	});

	test("test mode: session_compact clears the arm of the earlier window", async () => {
		const env = setup({ mode: "test", arm: "off" });
		await start(env);
		await request(env);
		expect(env.state.prune.arm).toBe("off");
		const compactionId = env.sm.appendCompaction("summary 2", env.sm.getBranch()[0].id, 50_000);
		const entry = env.sm.getBranch().find((e: any) => e.id === compactionId);
		await env.pi.emit("session_compact", { type: "session_compact", compactionEntry: entry, fromExtension: false }, env.ctx);
		expect(env.state.prune.arm).toBeUndefined();
		expect(env.state.prune.coldPoints).toBe(1);
	});

	test("test mode: session_tree clears the arm of the earlier window", async () => {
		const env = setup({ mode: "test", arm: "on" });
		await start(env);
		await request(env);
		expect(env.state.prune.arm).toBe("on");
		await env.pi.emit("session_tree", { type: "session_tree" }, env.ctx);
		expect(env.state.prune.arm).toBeUndefined();
		expect(env.state.prune.coldPoints).toBe(1);
	});

	test("test mode, the first window with no cold point: the arm record at turn_end sets the arm, on or off", async () => {
		for (const arm of ["on", "off"] as const) {
			const env = setup({ mode: "test", arm, compaction: false });
			await start(env);
			expect((await request(env)).result).toBeUndefined();
			expect(env.state.prune).toMatchObject({ coldPoints: 0 });
			expect(env.state.prune.arm).toBeUndefined();
			expect(await turnEnd(env, [])).toEqual({ entries: [armDraft(arm, "test")] });
			expect(env.state.prune.arm).toBe(arm);
		}
	});

	test("test mode, a fork or clone: the window keeps the arm of its copied arm record", async () => {
		// A fork copies the arm record with the same entry ids into a new session id. The hash of the new id can give the other arm.
		for (const [hash, recorded] of [
			["on", "off"],
			["off", "on"],
		] as const) {
			const env = setup({ mode: "test", arm: hash });
			expect(armOf(env.sessionId as string, env.compactionId as string)).toBe(hash);
			env.sm.appendCustomEntry(ARM_TYPE, armDraft(recorded, "test").data);
			await start(env);
			const { input, result } = await request(env);
			expect(env.state.prune).toMatchObject({ coldPoints: 1, arm: recorded });
			if (recorded === "on") {
				expectStubbed(env, input, result);
				expect(await turnEnd(env, [])).toEqual({ entries: [pruneDraft([item(env.sm, "t1")]), editDraft(env.t1, stub1(env))] });
			} else {
				expect(result).toBeUndefined();
				expect(await turnEnd(env, [])).toEqual({ entries: [pruneDraft([item(env.sm, "t1")], { applied: false, arm: "off" })] });
			}
		}
	});

	test("test mode: session_start and session_tree on a branch with an arm record show the recorded arm", async () => {
		const resumed = setup({ mode: "test", arm: "on" });
		resumed.sm.appendCustomEntry(ARM_TYPE, armDraft("off", "test").data);
		await start(resumed);
		expect(resumed.state.prune.arm).toBe("off");

		const env = setup({ mode: "test", arm: "on" });
		const leaf = env.sm.getBranch().at(-1).id;
		env.sm.appendCustomEntry(ARM_TYPE, armDraft("off", "test").data);
		env.sm.branch(leaf);
		await start(env);
		expect(env.state.prune.arm).toBeUndefined();
		env.sm.branch(env.sm.getEntries().at(-1).id);
		await env.pi.emit("session_tree", { type: "session_tree" }, env.ctx);
		expect(env.state.prune.arm).toBe("off");
	});

	test("test mode, a window without an arm record: the hash selects the arm", async () => {
		const env = setup({ mode: "test", arm: "off" });
		await start(env);
		expect(env.state.prune.arm).toBeUndefined();
		expect((await request(env)).result).toBeUndefined();
		expect(env.state.prune).toMatchObject({ coldPoints: 1, arm: "off" });
		expect(await turnEnd(env, [])).toEqual({ entries: [armDraft("off", "test"), pruneDraft([item(env.sm, "t1")], { applied: false, arm: "off" })] });
	});

	test("session_tree keeps the last touch of this process: an old branch 20 s after a request is not idle", async () => {
		const env = setup({ compaction: false, note: true });
		// Branch 2 ends at the note. Its last assistant message is at T. Branch 1 continues with a newer answer.
		const branch2 = env.sm.getBranch().at(-1).id;
		finalAssistant(env.sm, T + 400_000);
		await start(env);
		env.clock.now = T + 410_000;
		expect((await request(env)).result).toBeUndefined();
		await env.pi.emit("before_provider_request", { type: "before_provider_request", payload: {} }, env.ctx);
		await turnEnd(env, []);
		env.sm.branch(branch2);
		await env.pi.emit("session_tree", { type: "session_tree" }, env.ctx);
		env.clock.now = T + 430_000;
		expect((await request(env)).result).toBeUndefined();
		expect(env.state.prune.coldPoints).toBe(0);
	});

	test("a cold point with no qualifying item: no change and no prune record", async () => {
		const env = setup({ rules: { ...DEFAULT_PRUNE_RULES, pruneMinChars: 5000 } });
		await start(env);
		expect((await request(env)).result).toBeUndefined();
		expect(env.state.prune.coldPoints).toBe(1);
		const arm = armDraft();
		expect(await turnEnd(env, [])).toEqual({ entries: [{ ...arm, data: { ...arm.data, rule: { ...RULE, pruneMinChars: 5000 } } }] });
	});

	test("the prune line shows after the edits are on the branch", async () => {
		const env = setup();
		await start(env);
		await request(env);
		applyDrafts(env.sm, (await turnEnd(env, [])).entries);
		await settled(env);
		expect(env.notes).toEqual([[pruneLine(1, 4000, "compaction", null), "info"]]);
		expect(env.state.prune).toMatchObject({ coldPoints: 1, items: 1, chars: 4000 });
		await settled(env);
		expect(env.notes.length).toBe(1);

		// A rejected proposal: pi did not append the drafts.
		const rejected = setup();
		await start(rejected);
		await request(rejected);
		await turnEnd(rejected, []);
		await settled(rejected);
		expect(rejected.notes).toEqual([]);
		expect(rejected.state.prune).toMatchObject({ items: 0, chars: 0 });

		// No UI: no line, but the counts change. The line can also come at the start of the next request.
		const quiet = setup();
		quiet.ctx.hasUI = false;
		await start(quiet);
		await request(quiet);
		applyDrafts(quiet.sm, (await turnEnd(quiet, [])).entries);
		await request(quiet);
		expect(quiet.notes).toEqual([]);
		expect(quiet.state.prune).toMatchObject({ items: 1, chars: 4000 });
	});

	test("an error gives no change and one SC_PRUNE_FAILED warning with 2 package frames", async () => {
		const env = setup();
		await start(env);
		const broken = {
			...env.ctx,
			sessionManager: wrap(env.sm, {
				buildSessionProjection: () => {
					throw new Error("projection broke");
				},
			}),
		};
		expect((await request(env, broken)).result).toBeUndefined();
		expect(env.warnings.length).toBe(1);
		const [key, text] = env.warnings[0];
		expect(key).toBe("prune");
		expect(text).toMatch(/^smart-compaction: a prune failed: .+ \(at lib\/prune\.ts:\d+, lib\/prune\.ts:\d+\)\.\n.+\(SC_PRUNE_FAILED\)$/s);
		expect(text).toContain("a prune failed: projection broke (at ");
		expect(text.endsWith(`${CODES.SC_PRUNE_FAILED.fix} (SC_PRUNE_FAILED)`)).toBe(true);
		expect((await request(env, broken)).result).toBeUndefined();
		expect(env.warnings.length).toBe(1);

		// An error in turn_end: no result. The drafts of the other handlers stay in event.entries.
		const late = setup();
		await start(late);
		await request(late);
		const noBranch = {
			...late.ctx,
			sessionManager: wrap(late.sm, {
				getBranch: () => {
					throw new Error("branch broke");
				},
			}),
		};
		const noteDraft = { type: "custom_message", customType: "smart-compaction:context", content: "note", display: false };
		const event = { type: "turn_end", entries: [noteDraft], outcome: "completed" };
		expect(await late.pi.emit("turn_end", event, noBranch)).toBeUndefined();
		expect(event.entries).toEqual([noteDraft]);
		expect(late.warnings.map(([warning]) => warning)).toEqual(["prune"]);
	});

	test("on mode registers recall_output at load", () => {
		const env = setup();
		expect(env.pi.tools[RECALL_TOOL]).toBeDefined();
		expect(Object.keys(env.pi.handlers).sort()).toEqual(
			["agent_settled", "before_provider_request", "context_with_system", "model_select", "session_compact", "session_start", "session_tree", "turn_end"].sort(),
		);
	});

	test("recall_output accepts the ids of an applied pending selection", async () => {
		const env = setup();
		await start(env);
		await request(env);
		const result = await env.pi.tools[RECALL_TOOL].execute("c", { id: env.t1 }, undefined, undefined, env.ctx);
		expect(result.content[0].text.length).toBe(4000);
	});
});
