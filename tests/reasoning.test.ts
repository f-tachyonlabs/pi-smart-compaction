import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { register } from "../lib/extension.ts";
import { type TrimResult, type UnchangedReason, countResult, newReasoningCounts, trimReasoning } from "../lib/reasoning.ts";
import { REASONING_ENV } from "../lib/shared.ts";
import { PI_AI, fakePi } from "./fakes.ts";

const PKG = join(import.meta.dir, "..");
// The real pi-ai function, for the dependencies of register().
const { getSupportedThinkingLevels } = await import(`${PI_AI}/dist/models.js`);

// Helpers that build Anthropic payloads. M is the marker of pi.
const M = { type: "ephemeral" };
const H = { type: "ephemeral", ttl: "1h" };
const user = (text: string, marker?: object) => ({ role: "user", content: [{ type: "text", text, ...(marker && { cache_control: marker }) }] });
const result = (id: string, marker?: object) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "r", ...(marker && { cache_control: marker }) }] });
const answer = (id: string, thinking = true) => ({ role: "assistant", content: [...(thinking ? [{ type: "thinking", thinking: `t-${id}`, signature: "s" }] : []), { type: "tool_use", id, name: "read", input: {} }] });
const sys = () => ({ role: "system", content: [] });
/** An answer with a thinking block and a text block. */
const textAnswer = (id: string) => ({ role: "assistant", content: [{ type: "thinking", thinking: `t-${id}`, signature: "s" }, { type: "text", text: `x-${id}` }] });
const toolUse = (id: string) => ({ type: "tool_use", id, name: "read", input: {} });
const block = (text: string, marker?: object) => ({ type: "text", text, ...(marker && { cache_control: marker }) });
const tool = (name: string, marker?: object) => ({ name, input_schema: {}, ...(marker && { cache_control: marker }) });
const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";
/** A held-back system message of pi 1.7.0 with the effort of the next answer. */
const effort = () => ({ role: "system", content: [], output_config: { effort: "high" } });
/** An answer with only a text block. */
const say = (id: string) => ({ role: "assistant", content: [{ type: "text", text: `x-${id}` }] });

/**
 * A request of pi 1.7.0 after a tool change in a running session (native tool changes), with the 30 messages of the Task 11 log.
 * pi puts the new tool in a held-back system message after the last user message. The marker of pi is on its tool_addition block,
 * and on the last tool before the placeholder. Reasoning is in 5, 8, 11, 14, 17, and 20. L is 26, and the target is index 24.
 */
const native = (system: object[]): Record<string, any> => {
	const messages: any[] = [user("Q"), effort(), answer("a1", false), result("a1")];
	for (const id of ["a2", "a3", "a4", "a5", "a6"]) messages.push(effort(), answer(id), result(id));
	const addition = {
		role: "system",
		content: [block("The tools changed."), { type: "tool_addition", tool: { type: "tool_definition", definition: tool("compact_context") }, cache_control: M }],
	};
	messages.push(effort(), textAnswer("a7"), user("U1"), effort(), say("a8"), user("U2"), effort(), say("a9"), user("U3"), addition, effort());
	return { system, tools: [tool("read", M), tool("__pi_deferred_placeholder__")], thinking: { type: "adaptive", display: "summarized" }, messages };
};
/** The native request after the edit: the 6 reasoning blocks before L go, and the target gets a copy of the marker of pi. */
const nativeEdited = (system: object[]) => {
	const p = native(system);
	for (const index of [5, 8, 11, 14, 17, 20]) p.messages[index].content.shift();
	p.messages[24].content[0].cache_control = M;
	return p;
};

/** A payload with adaptive thinking, one system block, and one tool. The marker (if any) is on the system block and on the tool. */
const payload = (messages: any[], marker?: object): Record<string, any> => ({
	system: [block("SYS", marker)],
	tools: [tool("read", marker)],
	thinking: { type: "adaptive", display: "summarized" },
	messages,
});
/** The messages of the API-key chain. L is 8, and the target is index 6. The marker (if any) is on index 9. */
const chainMessages = (marker?: object) => [user("Q"), sys(), answer("a1", false), result("a1"), sys(), answer("a2"), result("a2"), sys(), answer("a3"), result("a3", marker), sys()];
/** The API-key chain: markers on system[0], tools[0], and messages[9][0]. */
const chain = (marker: object = M) => payload(chainMessages(marker), marker);
/** The OAuth chain: markers on the identity block, the "SYS" block, the last tool, and the last user message. */
const oauth = () => ({ ...chain(), system: [block(IDENTITY, M), block("SYS", M)] });
/** A target with string content. L is 3, and the target is index 2. */
const stringTarget = () => payload([user("Q"), textAnswer("a1"), { role: "user", content: "plain" }, answer("a2"), result("a2", M)], M);
/** The API-key chain with a marker on the target too. */
const targetMarked = () => {
	const p = chain();
	p.messages[6] = result("a2", M);
	return p;
};
const same = (reason: UnchangedReason): TrimResult => ({ removed: 0, marker: false, unchanged: reason });

/** The blocks with a marker: the blocks of system (if it is an array), the entries of tools, and the blocks of each message. */
const markers = (p: any): any[] =>
	[...(Array.isArray(p.system) ? p.system : []), ...(p.tools ?? []), ...p.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))].filter(
		(b) => b?.cache_control,
	);

/** The places of the markers, in the form of the Task 11 log: system[i], tools[i], and messages[i][j]. */
const places = (p: any): string[] => [
	...(Array.isArray(p.system) ? p.system : []).flatMap((b: any, i: number) => (b?.cache_control ? [`system[${i}]`] : [])),
	...(p.tools ?? []).flatMap((t: any, i: number) => (t?.cache_control ? [`tools[${i}]`] : [])),
	...p.messages.flatMap((m: any, i: number) =>
		(Array.isArray(m.content) ? m.content : []).flatMap((b: any, j: number) => (b?.cache_control ? [`messages[${i}][${j}]`] : [])),
	),
];

/** Check a native result: no reasoning before L (26). The tool_addition block keeps the marker of pi, and the target (24) has a copy of it. */
function checkNative(p: any) {
	const blocks = p.messages.slice(0, 26).flatMap((m: any) => m.content);
	expect(blocks.filter((b: any) => b.type === "thinking" || b.type === "redacted_thinking")).toEqual([]);
	const piMarker = p.messages[28].content[1].cache_control;
	expect(piMarker).toEqual(M);
	expect(p.messages[24].content[0].cache_control).toEqual(piMarker);
	expect(p.messages[24].content[0].cache_control).not.toBe(piMarker);
}

/** Call trimReasoning, and check that the input did not change. */
function run(p: unknown): TrimResult {
	const before = JSON.stringify(p);
	const r = trimReasoning(p);
	expect(JSON.stringify(p)).toBe(before);
	return r;
}

describe("trimReasoning", () => {
	test("API-key chain: the old reasoning goes, and the target gets a copy of the marker of pi", () => {
		const r = run(chain());
		const expected = chain();
		expected.messages[5].content.shift();
		expected.messages[6].content[0].cache_control = M;
		expect(r).toEqual({ payload: expected, removed: 1, marker: true });
		const p = r.payload!;
		expect(markers(p)).toEqual([p.system[0], p.tools[0], p.messages[6].content[0], p.messages[9].content[0]]);
		expect(p.messages[5].content).toEqual([toolUse("a2")]);
		expect(p.messages[8].content[0]).toEqual({ type: "thinking", thinking: "t-a3", signature: "s" });
		const added = p.messages[6].content[0].cache_control;
		expect(added).toEqual(M);
		expect(added).not.toBe(M);
		expect(added).not.toBe(p.messages[9].content[0].cache_control);
	});

	test("OAuth: the marker of the identity block moves to the target, and the count stays at 4", () => {
		const r = run(oauth());
		expect(r).toMatchObject({ removed: 1, marker: true });
		const p = r.payload!;
		expect(p.system[0]).toStrictEqual(block(IDENTITY));
		expect(p.system[1]).toEqual(block("SYS", M));
		expect(p.messages[6].content[0].cache_control).toEqual(M);
		expect(markers(p)).toHaveLength(4);
	});

	// The places before and after the edit are the places in the Task 11 logs of pi 1.7.0.
	test("a tool change in pi 1.7.0 (API key): the target is the last user message before L, and the marker of pi on tool_addition stays", () => {
		const input = native([block("SYS", M)]);
		expect(places(input)).toEqual(["system[0]", "tools[0]", "messages[28][1]"]);
		const r = run(input);
		expect(r).toEqual({ payload: nativeEdited([block("SYS", M)]), removed: 6, marker: true });
		expect(places(r.payload)).toEqual(["system[0]", "tools[0]", "messages[24][0]", "messages[28][1]"]);
		checkNative(r.payload);
	});

	test("a tool change in pi 1.7.0 (OAuth): the marker of the identity block moves to the last user message before L", () => {
		const input = native([block(IDENTITY, M), block("SYS", M)]);
		expect(places(input)).toEqual(["system[0]", "system[1]", "tools[0]", "messages[28][1]"]);
		const r = run(input);
		expect(r).toEqual({ payload: nativeEdited([block(IDENTITY), block("SYS", M)]), removed: 6, marker: true });
		expect(places(r.payload)).toEqual(["system[1]", "tools[0]", "messages[24][0]", "messages[28][1]"]);
		checkNative(r.payload);
	});

	test("4 markers without a removable system marker: unchanged, marker limit", () => {
		const tools = [tool("read", M), tool("write", M)];
		expect(run({ ...chain(), tools })).toEqual(same("marker limit"));
		expect(run({ ...chain(), system: [block(IDENTITY), block("SYS", M)], tools })).toEqual(same("marker limit"));
		expect(run({ ...chain(), system: "SYS", tools: [...tools, tool("edit", M)] })).toEqual(same("marker limit"));
	});

	test("a marker with ttl 1h: the new marker keeps the ttl", () => {
		const r = run(chain(H));
		expect(r).toMatchObject({ removed: 1, marker: true });
		expect(r.payload!.messages[6].content[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
	});

	test("no marker anywhere (cache retention none): the old reasoning goes, and the result has no marker", () => {
		const r = run(payload(chainMessages()));
		expect(r).toMatchObject({ removed: 1, marker: false });
		expect(r.unchanged).toBeUndefined();
		expect(r.payload!.messages[5].content).toEqual([toolUse("a2")]);
		expect(markers(r.payload)).toEqual([]);
	});

	test("markers in system and tools only: unchanged, no marker in messages", () => {
		expect(run(payload(chainMessages(), M))).toEqual(same("no marker in messages"));
	});

	test("a target with string content becomes one text block with the marker", () => {
		const r = run(stringTarget());
		expect(r).toMatchObject({ removed: 1, marker: true });
		expect(r.payload!.messages[2].content).toEqual([{ type: "text", text: "plain", cache_control: M }]);
		expect(r.payload!.messages[1].content).toEqual([{ type: "text", text: "x-a1" }]);
	});

	test("the target already has a marker: no new marker, and the old reasoning goes", () => {
		const r = run(targetMarked());
		expect(r).toMatchObject({ removed: 1, marker: false });
		expect(r.payload!.messages[5].content).toEqual([toolUse("a2")]);
		expect(markers(r.payload)).toHaveLength(4);
	});

	test("an assistant message with only reasoning does not change, and the other reasoning goes", () => {
		const only = { role: "assistant", content: [{ type: "thinking", thinking: "t-only", signature: "s" }] };
		const r = run(payload([user("Q"), only, user("Go on."), answer("a2"), result("a2"), answer("a3"), result("a3", M)], M));
		expect(r).toMatchObject({ removed: 1, marker: true });
		expect(r.payload!.messages[1]).toEqual(only);
		expect(r.payload!.messages[3].content).toEqual([toolUse("a2")]);
	});

	test("a redacted_thinking block before the last answer goes", () => {
		const redacted = { role: "assistant", content: [{ type: "redacted_thinking", data: "x" }, toolUse("a1")] };
		const r = run(payload([user("Q"), redacted, result("a1"), answer("a2"), result("a2", M)], M));
		expect(r).toMatchObject({ removed: 1, marker: true });
		expect(r.payload!.messages[1].content).toEqual([toolUse("a1")]);
	});

	test("a target block that cannot have a marker (document or empty content): unchanged", () => {
		const doc = { role: "user", content: [{ type: "document", source: { type: "text", media_type: "text/plain", data: "d" } }] };
		for (const target of [doc, { role: "user", content: "" }, { role: "user", content: [] }]) {
			expect(run(payload([user("Q"), answer("a1"), target, answer("a2"), result("a2", M)], M))).toEqual(same("the target block cannot have a marker"));
		}
	});

	test("no user message before the last answer: unchanged", () => {
		expect(run(payload([answer("a1"), result("a1", M)], M))).toEqual(same("no user message before the last answer"));
		expect(run(payload([sys(), answer("a1"), result("a1", M)], M))).toEqual(same("no user message before the last answer"));
	});

	test("no assistant message: unchanged", () => {
		expect(run(payload([user("Q", M)], M))).toEqual(same("no assistant message"));
		expect(run({ thinking: { type: "adaptive" } })).toEqual(same("no assistant message"));
	});

	test("no adaptive thinking: unchanged", () => {
		const missing = chain();
		delete missing.thinking;
		for (const p of [missing, { ...chain(), thinking: { type: "enabled", budget_tokens: 1024 } }, null, "text", undefined]) {
			expect(run(p)).toEqual(same("no adaptive thinking"));
		}
	});

	test("no reasoning to remove and no new marker: unchanged, nothing to change", () => {
		// The target already has a marker.
		expect(run(payload([user("Q"), answer("a1", false), result("a1", M), answer("a2", false), result("a2", M)], M))).toEqual(same("nothing to change"));
		// No marker anywhere.
		expect(run(payload([user("Q"), answer("a1", false), result("a1"), answer("a2")]))).toEqual(same("nothing to change"));
	});

	/** The payloads of the tests above that give a new payload. */
	const changing = () => [
		chain(),
		oauth(),
		chain(H),
		payload(chainMessages()),
		stringTarget(),
		targetMarked(),
		native([block("SYS", M)]),
		native([block(IDENTITY, M), block("SYS", M)]),
	];

	test("deterministic: two calls on the same payload give equal results", () => {
		for (const p of changing()) {
			const first = run(p);
			const second = run(p);
			expect(first.payload).toBeDefined();
			expect(second).toEqual(first);
			expect(JSON.stringify(second.payload)).toBe(JSON.stringify(first.payload));
		}
	});

	test("each result has 4 markers or less", () => {
		for (const p of changing()) {
			const r = run(p);
			expect(r.payload).toBeDefined();
			expect(markers(r.payload).length).toBeLessThanOrEqual(4);
		}
	});

	test("countResult adds the requests with a removal, the removed blocks, the extra markers, and the unchanged reasons", () => {
		const counts = newReasoningCounts();
		expect(counts).toEqual({ requests: 0, removedBlocks: 0, markers: 0, unchanged: {} });
		const results: TrimResult[] = [
			{ payload: {}, removed: 2, marker: true },
			{ payload: {}, removed: 0, marker: true },
			{ payload: {}, removed: 3, marker: false },
			same("marker limit"),
			same("marker limit"),
			same("no adaptive thinking"),
		];
		for (const r of results) countResult(counts, r);
		expect(counts).toEqual({ requests: 2, removedBlocks: 5, markers: 2, unchanged: { "marker limit": 2, "no adaptive thinking": 1 } });
	});
});

describe("the before_provider_request handler", () => {
	const MODEL = { provider: "anthropic", id: "claude-haiku-5-5", api: "anthropic-messages", contextWindow: 1_000_000, reasoning: true };
	const FAILED = "smart-compaction: the reasoning removal failed:";

	/** register() with fakePi. The compaction settings have the policy values, so the drift check gives no warning. */
	function setup(env: Record<string, string> = {}) {
		const pi = fakePi();
		const effective = { enabled: true, reserveTokens: 400_001, keepRecentTokens: 40_000 };
		const state = register(pi, {
			compact: async () => ({}),
			getSupportedThinkingLevels,
			SettingsManager: { create: () => ({ getCompactionSettings: () => effective, getRetrySettings: () => ({}) }) },
			getAgentDir: () => "/x/agent",
			pkgDir: PKG,
			entryPath: join(PKG, "extensions/smart-compaction.ts"),
			env,
		});
		return { pi, state };
	}

	function fakeCtx(over: Record<string, unknown> = {}) {
		const notes: Array<[string, string]> = [];
		const ctx = { hasUI: true, ui: { notify: (message: string, type: string) => notes.push([message, type]) }, model: MODEL, cwd: "/tmp", isProjectTrusted: () => false, ...over };
		/** The warnings of the reasoning removal. */
		const failures = () => notes.filter(([message, type]) => type === "warning" && message.startsWith(FAILED));
		return { ctx, notes, failures };
	}

	/** The API-key chain with a function in it. structuredClone cannot copy a function, so trimReasoning throws. */
	const bad = () => ({ ...chain(), extra: () => 1 });

	test("an Anthropic request: the handler gives the new payload, and the state counts it", async () => {
		const { pi, state } = setup();
		const { ctx, notes } = fakeCtx();
		const input = chain();
		const out = await pi.emit("before_provider_request", { type: "before_provider_request", payload: input }, ctx);
		expect(out).not.toBe(input);
		expect(out).toEqual(trimReasoning(chain()).payload);
		expect(out.messages[6].content[0].cache_control).toEqual(M);
		expect(state.switches.reasoning).toBe("remove");
		expect(state.reasoning).toEqual({ requests: 1, removedBlocks: 1, markers: 1, unchanged: {} });
		expect(await pi.emit("before_provider_request", { payload: payload([user("Q", M)], M) }, ctx)).toBeUndefined();
		expect(state.reasoning?.unchanged).toEqual({ "no assistant message": 1 });
		expect(notes).toEqual([]);
	});

	test("another API or no model: the handler gives undefined, and the counts do not change", async () => {
		const { pi, state } = setup();
		for (const over of [{ model: { ...MODEL, api: "openai-responses" } }, { model: undefined }]) {
			expect(await pi.emit("before_provider_request", { payload: chain() }, fakeCtx(over).ctx)).toBeUndefined();
		}
		expect(state.reasoning).toEqual(newReasoningCounts());
	});

	test("PI_SMART_COMPACTION_REASONING=keep registers no handler, and another value keeps the handler", () => {
		const keep = setup({ [REASONING_ENV]: "keep" });
		expect(keep.pi.handlers.before_provider_request).toBeUndefined();
		expect(keep.state.switches.reasoning).toBe("keep");
		const other = setup({ [REASONING_ENV]: "1" });
		expect(other.pi.handlers.before_provider_request).toHaveLength(1);
		expect(other.state.switches.reasoning).toBe("remove");
	});

	test("a failure: the payload goes out unchanged, with one warning in each session", async () => {
		const { pi, state } = setup();
		const { ctx, failures } = fakeCtx();
		expect(await pi.emit("before_provider_request", { payload: bad() }, ctx)).toBeUndefined();
		expect(state.reasoning).toEqual({ requests: 0, removedBlocks: 0, markers: 0, unchanged: { error: 1 } });
		expect(failures()).toHaveLength(1);
		expect(failures()[0][0]).toEndWith("\nNo action needed: pi sent the request unchanged. Report the error if it repeats. (SC_REASONING_FAILED)");
		expect(await pi.emit("before_provider_request", { payload: bad() }, ctx)).toBeUndefined();
		expect(state.reasoning?.unchanged).toEqual({ error: 2 });
		expect(failures()).toHaveLength(1);
		await pi.emit("session_start", { reason: "new" }, ctx);
		expect(state.reasoning).toEqual(newReasoningCounts());
		expect(await pi.emit("before_provider_request", { payload: bad() }, ctx)).toBeUndefined();
		expect(state.reasoning?.unchanged).toEqual({ error: 1 });
		expect(failures()).toHaveLength(2);
	});

	test("a failure without UI: no notify call", async () => {
		const { pi, state } = setup();
		const { ctx, notes } = fakeCtx({ hasUI: false });
		expect(await pi.emit("before_provider_request", { payload: bad() }, ctx)).toBeUndefined();
		expect(state.reasoning?.unchanged).toEqual({ error: 1 });
		expect(notes).toEqual([]);
	});
});
