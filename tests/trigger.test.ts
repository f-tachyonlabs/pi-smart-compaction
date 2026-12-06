import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "../lib/extension.ts";
import { type PrepareCompaction, importPrepareCompaction } from "../lib/pi-internal.ts";
import { DEFAULT_POLICY, type EffectiveCompaction, noteValues } from "../lib/policy.ts";
import { CACHED_SUMMARY_ENV, REASONING_ENV, SUMMARY_ENV, TRIGGER_ENV } from "../lib/shared.ts";
import { addUsage } from "../lib/cached-summary.ts";
import { TRIGGER_FALLBACK } from "../lib/texts.ts";
import { NOTE_TYPE, STATUS_KEY, TOOL_MESSAGE_TYPE, TOOL_NAME, crossedNote, fillText, noteText } from "../lib/trigger.ts";
import { PI_AI, PI_PKG, addRound, branchFixture, fakePi } from "./fakes.ts";

const PKG = join(import.meta.dir, "..");
/** The marker of each compaction entry that the package writes. The default style is plain. */
const MARKER = { version: JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")).version, style: "plain" };
// The real pi-ai function, for the dependencies of register().
const { getSupportedThinkingLevels } = await import(`${PI_AI}/dist/models.js`);
// The real pi function, for the dependencies of register().
const { convertToLlm } = await import(`${PI_PKG}/dist/core/messages.js`);

// Each temp dir is under TMP. The run removes TMP at the end.
const TMP = mkdtempSync(join(tmpdir(), "sc-trigger-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const HAIKU = { provider: "anthropic", id: "claude-haiku-5-5", api: "anthropic-messages", contextWindow: 1_000_000, reasoning: true };
const RETRY = { enabled: false, maxRetries: 0, baseDelayMs: 1, maxAgentDelayMs: 1 };
/** The policy settings for HAIKU. pi compacts at 600,000 tokens. */
const EFF: EffectiveCompaction = { enabled: true, reserveTokens: 400_001, keepRecentTokens: 1_500 };

// The note texts at the threshold 600,000.
const NOTE_160K =
	"Context note: the context has 160,000 tokens, 16% of the window. pi compacts automatically at 600,000 tokens. Do not compact only because of this note. If a task is done and you do not need its details, you can call compact_context.";
const NOTE_260K =
	"Context note: the context has 260,000 tokens, 26% of the window. pi compacts automatically at 600,000 tokens. At the next natural break, decide whether to call compact_context. A natural break is the end of a task or of a step.";
const NOTE_420K =
	"Context note: the context has 420,000 tokens, 42% of the window. pi compacts automatically at 600,000 tokens. Call compact_context at the next natural break. If the task ends soon, call it at the end of the task.";

/** A hidden note entry with the given text. */
const noteEntry = (content: string) => ({ type: "custom_message", customType: "smart-compaction:context", content, display: false });
/** The start of a result line: the package name and a token count. */
const RESULT_LINE = /^smart-compaction: [\d,]+ (tokens|→)/;
/** The event of a compaction of pi at the threshold. */
const COMPACT_EVENT = { type: "session_compact", reason: "threshold", willRetry: false };

interface Options {
	/** The effective compaction settings, or a function that gives them. The function can throw. */
	eff?: EffectiveCompaction | (() => EffectiveCompaction);
	env?: Record<string, string>;
	pkgDir?: string;
	/** Fields that replace the fields of the fake ctx. */
	ctx?: Record<string, unknown>;
	/** The fake pi compact(). The default gives an empty result. */
	compact?: (...args: any[]) => Promise<any>;
	/** The loader of prepareCompaction. The default is no loader. */
	load?: () => Promise<PrepareCompaction>;
	/** The thinking level of the session. The default is "high". */
	level?: string;
	/** The value of the pi setting blockImages. The default is false. */
	blockImages?: boolean;
	/** convertToLlm of pi. The default is the real function. A key with the value undefined gives no function. */
	convertToLlm?: ((messages: any[]) => any[]) | undefined;
	/** estimateTokens of pi. The default is no function: the result line has no size after. */
	estimateTokens?: (message: any) => number;
}

/** register() with fakePi and a fake ctx. step() sets the context size and emits turn_end. */
function setup(options: Options = {}) {
	const pi = fakePi(options.level);
	const eff = options.eff ?? EFF;
	const getCompactionSettings = typeof eff === "function" ? eff : () => eff;
	const state = register(pi, {
		compact: options.compact ?? (async () => ({})),
		loadPrepareCompaction: options.load,
		getSupportedThinkingLevels,
		convertToLlm: "convertToLlm" in options ? options.convertToLlm : convertToLlm,
		estimateTokens: options.estimateTokens,
		SettingsManager: {
			create: () => ({ getCompactionSettings, getRetrySettings: () => RETRY, getBlockImages: () => options.blockImages === true }),
		},
		getAgentDir: () => "/x/agent",
		pkgDir: options.pkgDir ?? PKG,
		entryPath: join(PKG, "extensions/smart-compaction.ts"),
		env: options.env ?? {},
	});
	const notes: Array<[string, string]> = [];
	/** The result lines (lib/result-line.ts). They do not go into notes, so that each test of notes checks only the other messages. */
	const results: string[] = [];
	const statuses: Array<[string, unknown]> = [];
	/** The context size that getContextUsage gives. */
	let tokens: number | null = null;
	const ctx: any = {
		hasUI: true,
		ui: {
			notify: (message: string, type: string) => (type === "info" && RESULT_LINE.test(message) ? results.push(message) : notes.push([message, type])),
			setStatus: (key: string, text: unknown) => statuses.push([key, text]),
		},
		model: HAIKU,
		cwd: "/tmp",
		isProjectTrusted: () => false,
		signal: new AbortController().signal,
		getContextUsage: () => {
			const contextWindow = ctx.model?.contextWindow;
			return { tokens, contextWindow, percent: tokens === null ? null : (tokens * 100) / contextWindow };
		},
		...options.ctx,
	};
	/** Set the context size that getContextUsage gives. */
	const size = (value: number | null) => {
		tokens = value;
	};
	/** Set the context size and emit turn_end. The result is the result of the handlers. */
	const step = (value: number | null, outcome = "completed", entries: unknown[] = []) => {
		size(value);
		return pi.emit("turn_end", { entries, toolResults: [], outcome }, ctx);
	};
	return { pi, state, ctx, notes, results, statuses, size, step };
}

describe("notes", () => {
	test("the names of the trigger and the switch variable", () => {
		expect([NOTE_TYPE, TOOL_MESSAGE_TYPE, TOOL_NAME, STATUS_KEY, TRIGGER_ENV]).toEqual([
			"smart-compaction:context",
			"smart-compaction:compact",
			"compact_context",
			"smart-compaction",
			"PI_SMART_COMPACTION_TRIGGER",
		]);
	});

	test("fillText replaces each placeholder that has a value, and a number gets en-US separators", () => {
		expect(fillText("{tokens} at {percent}% of {x}", { tokens: 160_000, percent: 16 })).toBe("160,000 at 16% of {x}");
		expect(fillText("{error}: {error}", { error: "boom" })).toBe("boom: boom");
	});

	test("crossedNote gives the highest note above the last value and not above the new value", () => {
		const notes = noteValues(1_000_000, 600_000);
		expect(notes.map((note) => note.tokens)).toEqual([150_000, 250_000, 400_000]);
		expect(crossedNote(notes, undefined, 500_000)).toBeUndefined();
		// The upper bound is inclusive. The lower bound is exclusive.
		expect(crossedNote(notes, 100_000, 150_000)).toBe(notes[0]);
		expect(crossedNote(notes, 150_000, 160_000)).toBeUndefined();
		expect(crossedNote(notes, 100_000, 420_000)).toBe(notes[2]);
		expect(crossedNote(notes, 420_000, 100_000)).toBeUndefined();
	});

	test("noteText: the rank selects the text, and a short text list gives its last text to the middle note", () => {
		const note = (rank: "first" | "middle" | "last") => ({ index: 5, percent: 90, tokens: 900_000, rank });
		expect(noteText(TRIGGER_FALLBACK, note("last"), 910_000, 1_000_000, 600_000)).toBe(
			"Context note: the context has 910,000 tokens, 91% of the window. pi compacts automatically at 600,000 tokens. Call compact_context at the next natural break. If the task ends soon, call it at the end of the task.",
		);
		expect(noteText(TRIGGER_FALLBACK, note("first"), 910_000, 1_000_000, 600_000)).toContain("Do not compact only because of this note.");
		expect(noteText(TRIGGER_FALLBACK, note("middle"), 910_000, 1_000_000, 600_000)).toContain("decide whether to call compact_context");
		const one = { ...TRIGGER_FALLBACK, notes: ["ONLY {tokens}"] };
		expect(noteText(one, note("middle"), 910_000, 1_000_000, 600_000)).toBe("ONLY 910,000");
		expect(noteText(one, note("first"), 910_000, 1_000_000, 600_000)).toBe("ONLY 910,000");
	});

	test("crossedNote: two notes with the same token count give the later note", () => {
		const notes = noteValues(100_000, 60_000, { ...DEFAULT_POLICY, notePercents: [20, 20.0001], noteFloor: 1_000 });
		expect(notes.map((note) => [note.tokens, note.rank])).toEqual([
			[20_000, "first"],
			[20_000, "last"],
		]);
		expect(crossedNote(notes, 10_000, 30_000)).toBe(notes[1]);
	});

	test("notes: with notePercents [20, 35], the note at 35% says to call compact_context", async () => {
		const d = join(TMP, "notes-20-35");
		cpSync(join(PKG, "policy"), join(d, "policy"), { recursive: true });
		writeFileSync(join(d, "config.json"), JSON.stringify({ notePercents: [20, 35] }));
		const { step } = setup({ pkgDir: d });
		await step(300_000);
		const result: any = await step(360_000);
		expect(result.entries[0].content).toContain("Call compact_context at the next natural break");
	});

	test("notes: the growth rule does not change the rank", async () => {
		const { pi, ctx, step } = setup();
		await pi.emit("session_compact", COMPACT_EVENT, ctx);
		// The base 200,000 times 1.5 is 300,000. Only the 400,000 note counts, and it keeps its rank "last".
		await step(200_000);
		expect(await step(420_000)).toEqual({ entries: [noteEntry(NOTE_420K)] });
		const other = setup();
		await other.pi.emit("session_compact", COMPACT_EVENT, other.ctx);
		// The base 110,000 gives 165,000, so the 150,000 note does not count. The 250,000 note keeps its rank "middle".
		await other.step(110_000);
		expect(await other.step(260_000)).toEqual({ entries: [noteEntry(NOTE_260K)] });
	});

	test("a token count that is not a finite number does not change the last measurement", async () => {
		const { step } = setup();
		await step(100_000);
		expect(await step(Number.NaN)).toBeUndefined();
		expect(await step(160_000)).toEqual({ entries: [noteEntry(NOTE_160K)] });
		expect(await step(170_000)).toBeUndefined();
		expect(await step(180_000)).toBeUndefined();
	});

	test("the first measurement sets the base and gives no note", async () => {
		const { step, notes } = setup();
		expect(await step(160_000)).toBeUndefined();
		expect(notes).toEqual([]);
	});

	test("a crossing gives one hidden note, and the UI shows the same text", async () => {
		const { step, notes } = setup();
		expect(await step(100_000)).toBeUndefined();
		expect(await step(160_000)).toEqual({ entries: [noteEntry(NOTE_160K)] });
		expect(notes).toEqual([[NOTE_160K, "info"]]);
	});

	test("two or more values in one step give one note with the text of the highest value", async () => {
		const { step } = setup();
		await step(100_000);
		expect(await step(420_000)).toEqual({ entries: [noteEntry(NOTE_420K)] });
	});

	test("the 250,000 value gives the second text", async () => {
		const { step } = setup();
		await step(200_000);
		expect(await step(260_000)).toEqual({ entries: [noteEntry(NOTE_260K)] });
	});

	test("the same value gives no second note, and a drop without a compaction does not give the note again", async () => {
		const { step } = setup();
		expect(await step(100_000)).toBeUndefined();
		expect(await step(160_000)).toEqual({ entries: [noteEntry(NOTE_160K)] });
		expect(await step(160_000)).toBeUndefined();
		// The reasoning removal can make the context smaller without a compaction (in one measured session: 161,702, then 146,942 and 157,882).
		expect(await step(146_942)).toBeUndefined();
		expect(await step(157_882)).toBeUndefined();
		expect(await step(100_000)).toBeUndefined();
		expect(await step(160_000)).toBeUndefined();
		// A higher note value still gives its note.
		expect(await step(260_000)).toEqual({ entries: [noteEntry(NOTE_260K)] });
	});

	test("after a compaction of pi (session_compact), the next measurement sets a new base, and the notes can come again", async () => {
		const { pi, ctx, step } = setup();
		await step(100_000);
		expect(await step(160_000)).toEqual({ entries: [noteEntry(NOTE_160K)] });
		await pi.emit("session_compact", { type: "session_compact", reason: "threshold", willRetry: false }, ctx);
		// The first measurement after the compaction sets the base and gives no note.
		expect(await step(100_000)).toBeUndefined();
		expect(await step(160_000)).toEqual({ entries: [noteEntry(NOTE_160K)] });
	});

	test("after a move in the session tree (session_tree), the next measurement sets a new base", async () => {
		const { pi, ctx, step } = setup();
		await step(100_000);
		expect(await step(160_000)).toEqual({ entries: [noteEntry(NOTE_160K)] });
		await pi.emit("session_tree", { type: "session_tree" }, ctx);
		expect(await step(100_000)).toBeUndefined();
		expect(await step(160_000)).toEqual({ entries: [noteEntry(NOTE_160K)] });
	});

	test("after a compaction of pi, a note value below 1.5 times the first measurement gives no note (a measured session)", async () => {
		const { pi, ctx, step } = setup();
		await step(100_000);
		await pi.emit("session_compact", COMPACT_EVENT, ctx);
		expect(await step(null)).toBeUndefined();
		// The first measurement after the compaction sets the base. 1.5 times 114,505 is 171,757.5.
		expect(await step(114_505)).toBeUndefined();
		expect(await step(151_041)).toBeUndefined();
		expect(await step(171_757)).toBeUndefined();
		// The 250,000 value is above 171,757.5, so its note goes out.
		expect(await step(260_000)).toEqual({ entries: [noteEntry(NOTE_260K)] });
	});

	test("after a compaction, a note value equal to 1.5 times the base counts, and a lower value does not", async () => {
		const note150K = NOTE_160K.replace("160,000 tokens, 16%", "150,000 tokens, 15%");
		expect(note150K).toContain("the context has 150,000 tokens, 15% of the window.");
		const equal = setup();
		await equal.pi.emit("session_compact", COMPACT_EVENT, equal.ctx);
		await equal.step(100_000);
		expect(await equal.step(150_000)).toEqual({ entries: [noteEntry(note150K)] });
		const above = setup();
		await above.pi.emit("session_compact", COMPACT_EVENT, above.ctx);
		await above.step(100_001);
		expect(await above.step(160_000)).toBeUndefined();
	});

	test("each compaction sets a new base for the factor", async () => {
		const { pi, ctx, step } = setup();
		await pi.emit("session_compact", COMPACT_EVENT, ctx);
		await step(110_000);
		await pi.emit("session_compact", COMPACT_EVENT, ctx);
		// 1.5 times 90,000 is 135,000. The old base 110,000 gives 165,000.
		await step(90_000);
		expect(await step(160_000)).toEqual({ entries: [noteEntry(NOTE_160K)] });
	});

	test("the first measurement of the extension, a session start, or a move in the session tree sets a base without the factor", async () => {
		const first = setup();
		await first.step(110_000);
		expect(await first.step(160_000)).toEqual({ entries: [noteEntry(NOTE_160K)] });
		for (const event of ["session_start", "session_tree"]) {
			// The event comes after a compaction and before the first measurement.
			const before = setup();
			await before.pi.emit("session_compact", COMPACT_EVENT, before.ctx);
			await before.pi.emit(event, { type: event, reason: "reload" }, before.ctx);
			await before.step(110_000);
			expect([event, await before.step(160_000)]).toEqual([event, { entries: [noteEntry(NOTE_160K)] }]);
			// The event comes after the base of a compaction.
			const after = setup();
			await after.pi.emit("session_compact", COMPACT_EVENT, after.ctx);
			await after.step(110_000);
			await after.pi.emit(event, { type: event, reason: "reload" }, after.ctx);
			await after.step(110_000);
			expect([event, await after.step(160_000)]).toEqual([event, { entries: [noteEntry(NOTE_160K)] }]);
		}
	});

	test("the factor comes from noteGrowthFactor in config.json", async () => {
		/** A package dir with the policy texts and a config.json with the given factor. */
		const pkgWith = (factor: number) => {
			const d = join(TMP, `growth-${factor}`);
			cpSync(join(PKG, "policy"), join(d, "policy"), { recursive: true });
			writeFileSync(join(d, "config.json"), JSON.stringify({ noteGrowthFactor: factor }));
			return d;
		};
		// The factor 1 turns the rule off.
		const one = setup({ pkgDir: pkgWith(1) });
		await one.pi.emit("session_compact", COMPACT_EVENT, one.ctx);
		await one.step(110_000);
		expect(await one.step(160_000)).toEqual({ entries: [noteEntry(NOTE_160K)] });
		// With the factor 3, the base 100,000 gives 300,000. Only the 400,000 value counts.
		const three = setup({ pkgDir: pkgWith(3) });
		await three.pi.emit("session_compact", COMPACT_EVENT, three.ctx);
		await three.step(100_000);
		expect(await three.step(260_000)).toBeUndefined();
		expect(await three.step(420_000)).toEqual({ entries: [noteEntry(NOTE_420K)] });
	});

	test("a null value (right after a compaction) gives no note and keeps the base", async () => {
		const { step } = setup();
		expect(await step(160_000)).toBeUndefined();
		expect(await step(null)).toBeUndefined();
		expect(await step(170_000)).toBeUndefined();
	});

	test("an outcome other than completed gives no note and keeps the base", async () => {
		const { step } = setup();
		await step(100_000);
		expect(await step(160_000, "aborted")).toBeUndefined();
		expect(await step(160_000, "error")).toBeUndefined();
		expect(await step(160_000)).toEqual({ entries: [noteEntry(NOTE_160K)] });
	});

	test("the entries of an earlier handler stay before the note", async () => {
		const { step } = setup();
		const earlier = { type: "custom", customType: "other", data: 1 };
		await step(100_000);
		expect(await step(160_000, "completed", [earlier])).toEqual({ entries: [earlier, noteEntry(NOTE_160K)] });
	});

	test("old settings (threshold 200,000): only the 150,000 note counts, it is the last note, and the text has the threshold of pi", async () => {
		const { step } = setup({ eff: { ...EFF, reserveTokens: 800_001 } });
		await step(100_000);
		const text = NOTE_420K.replace("420,000 tokens, 42%", "160,000 tokens, 16%").replace("at 600,000 tokens", "at 200,000 tokens");
		expect(text).toContain("pi compacts automatically at 200,000 tokens.");
		expect(await step(160_000)).toEqual({ entries: [noteEntry(text)] });
		expect(await step(260_000)).toBeUndefined();
		expect(await step(420_000)).toBeUndefined();
	});

	test("a 200,000 window with reserveTokens 50,001 gives no note at any value", async () => {
		const { step } = setup({ eff: { ...EFF, reserveTokens: 50_001 }, ctx: { model: { ...HAIKU, contextWindow: 200_000 } } });
		for (const value of [0, 30_000, 50_000, 80_000, 90_000, 149_999, 150_000, 200_000]) expect([value, await step(value)]).toEqual([value, undefined]);
	});

	test("automatic compaction off in the settings gives no note", async () => {
		const { step, notes } = setup({ eff: { ...EFF, enabled: false } });
		await step(100_000);
		expect(await step(160_000)).toBeUndefined();
		expect(await step(420_000)).toBeUndefined();
		expect(notes).toEqual([]);
	});

	test("no model, a virtual model, a window that is not valid, or no context usage: no note and no warning", async () => {
		const cases: Array<Record<string, unknown>> = [
			{ model: undefined },
			{ model: { ...HAIKU, api: "pi-virtual" } },
			...[0, -1, 1_000_000.5, Number.NaN].map((contextWindow) => ({ model: { ...HAIKU, contextWindow } })),
			{ getContextUsage: () => undefined },
			{ getContextUsage: undefined },
		];
		for (const over of cases) {
			const { step, notes } = setup({ ctx: over });
			for (const value of [100_000, 160_000, 420_000]) expect([over, await step(value)]).toEqual([over, undefined]);
			expect([over, notes]).toEqual([over, []]);
		}
	});

	test("without UI: the note entry comes, and no notify or setStatus call occurs", async () => {
		const { step, notes, statuses } = setup({ ctx: { hasUI: false } });
		await step(100_000);
		expect(await step(160_000)).toEqual({ entries: [noteEntry(NOTE_160K)] });
		expect(notes).toEqual([]);
		expect(statuses).toEqual([]);
	});

	test("session_start sets a new base", async () => {
		const { pi, ctx, step } = setup();
		await step(100_000);
		await pi.emit("session_start", { reason: "new" }, ctx);
		expect(await step(160_000)).toBeUndefined();
		expect(await step(260_000)).toEqual({ entries: [noteEntry(NOTE_260K)] });
	});

	test("PI_SMART_COMPACTION_TRIGGER=off registers no turn_end handler and no tool, and starts no import. Another value keeps the handler and the import", async () => {
		/** The names of the loader spies that pi called. */
		const loads: string[] = [];
		const spy = (name: string) => async () => {
			loads.push(name);
			return (() => undefined) as PrepareCompaction;
		};
		const off = setup({ env: { [TRIGGER_ENV]: "off" }, load: spy("off") });
		expect(off.pi.handlers.turn_end).toBeUndefined();
		expect(off.pi.tools.compact_context).toBeUndefined();
		expect(off.state.switches.trigger).toBe("off");
		expect(off.state.tool).toBe("off");
		const other = setup({ env: { [TRIGGER_ENV]: "1" }, load: spy("on") });
		expect(other.pi.handlers.turn_end).toHaveLength(1);
		expect(other.state.switches.trigger).toBe("on");
		// The load starts after a microtask. After the wait, a load of the first setup would be in the list too.
		await other.state.toolLoad;
		expect(loads).toEqual(["on"]);
	});

	test("a settings error gives no note and one warning", async () => {
		const { step, notes } = setup({
			eff: () => {
				throw new Error("boom");
			},
		});
		expect(await step(100_000)).toBeUndefined();
		expect(await step(160_000)).toBeUndefined();
		expect(notes).toEqual([["smart-compaction: a context note failed: boom.\nNo action needed. Report the error if it repeats. (SC_NOTE_FAILED)", "warning"]]);
	});

	test("a bad trigger file gives one load error in each session, and the notes use the built-in texts. With the trigger off, the file does not load", async () => {
		const d = join(TMP, "bad-texts");
		cpSync(join(PKG, "policy"), join(d, "policy"), { recursive: true });
		const file = join(d, "policy/trigger-texts.json");
		writeFileSync(file, "{ bad json");
		const { pi, ctx, notes, step } = setup({ pkgDir: d });
		await pi.emit("session_start", { reason: "startup" }, ctx);
		await pi.emit("model_select", { model: ctx.model }, ctx);
		expect(notes).toHaveLength(1);
		expect(notes[0][0]).toStartWith(`smart-compaction: ${file}: the file does not parse (`);
		expect(notes[0][1]).toBe("warning");
		await step(100_000);
		expect(await step(160_000)).toEqual({ entries: [noteEntry(NOTE_160K)] });
		const off = setup({ pkgDir: d, env: { [TRIGGER_ENV]: "off" } });
		await off.pi.emit("session_start", { reason: "startup" }, off.ctx);
		expect(off.notes).toEqual([]);
	});
});

// The summary text with the word limit of a 1,000,000 window.
/** The summary text of the default style (plain) for a 1M window. */
const SUMMARY_7600 = readFileSync(join(PKG, "policy/summary-plain.md"), "utf8").trim().replaceAll("{{maxWords}}", "7,600");
/** The pi error text when a summary hits the output token cap (compaction.js, getSummarizationFailure). */
const CAP = "Summarization failed: generation hit the token cap and the summary is incomplete";
// claude-opus-5-5 cannot turn thinking off. Its lowest supported level is "low".
const OPUS = {
	...HAIKU,
	id: "claude-opus-5-5",
	thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
};
/** The usage of the fake summary request. */
const U = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
/** The result of a successful call of the tool. */
const PLANNED = { content: [{ type: "text", text: TRIGGER_FALLBACK.toolResult }], details: {} };
const ALREADY = "compact_context did not run: this step already has a planned compaction. (SC_TOOL_PLANNED)";
const NO_MEASURE = "compact_context did not run: pi cannot measure the context for this model. (SC_TOOL_NO_THRESHOLD)";
const NOT_LOADED = "compact_context did not run: the compaction function of pi did not load. pi compacts automatically at 600,000 tokens. (SC_TOOL_NOT_AVAILABLE)";
const FAILED = "compact_context failed: boom. The context did not change. pi compacts automatically at 600,000 tokens. (SC_TOOL_FAILED)";
const WRITES = "compact_context: pi writes the summary.";

/** The real loader of prepareCompaction from the installed pi. */
const realLoad = () => importPrepareCompaction(PI_PKG);
/** A hidden message entry of the tool. */
const toolEntry = (content: string) => ({ type: "custom_message", customType: "smart-compaction:compact", content, display: false });
/** The compaction entry for the result of the fake compact(). */
const compactionEntry = (firstKeptEntryId: string) => ({
	type: "compaction",
	summary: "S",
	firstKeptEntryId,
	details: { readFiles: [], modifiedFiles: [], smartCompaction: MARKER },
	usage: U,
});
/** The message of the error of a call that must fail. */
const errorOf = (call: Promise<unknown>) =>
	call.then(
		() => "no error",
		(err: Error) => err.message,
	);

interface ToolOptions extends Omit<Options, "compact"> {
	/** This function runs in each call of the fake compact(), after the record. It gets the call number and the arguments, and it can throw. */
	before?: (call: number, args: any[]) => void;
}

/**
 * setup() for the tool. It adds the real loader (if the options have no load key) and a fake compact() that records its arguments.
 * ctx.sessionManager is a real pi session with 4 rounds. execute() calls the tool with the keep text "KEEP-X".
 */
async function toolSetup(options: ToolOptions = {}) {
	const calls: any[][] = [];
	const compact = async (...args: any[]) => {
		calls.push(args);
		options.before?.(calls.length, args);
		return { summary: "S", firstKeptEntryId: args[0].firstKeptEntryId, tokensBefore: 0, details: { readFiles: [], modifiedFiles: [] }, usage: U };
	};
	const sm = await branchFixture();
	const t = setup({ ...options, compact, load: "load" in options ? options.load : realLoad, ctx: { sessionManager: sm, ...options.ctx } });
	const execute = (toolCallId = "call-1") => t.pi.tools.compact_context.execute(toolCallId, { keep: "KEEP-X" }, undefined, undefined, t.ctx);
	return { ...t, calls, sm, execute };
}

describe("tool", () => {
	test("the definition: name, label, description, and the keep parameter, and no prompt texts", async () => {
		const { pi } = await toolSetup();
		const tool = pi.tools.compact_context;
		expect(tool.name).toBe("compact_context");
		expect(tool.label).toBe("Compact context");
		expect(tool.description).toBe(TRIGGER_FALLBACK.toolDescription);
		expect(tool.parameters).toEqual({
			type: "object",
			properties: { keep: { type: "string", description: TRIGGER_FALLBACK.keepDescription } },
			required: ["keep"],
		});
		expect(Object.keys(tool)).not.toContain("promptSnippet");
		expect(Object.keys(tool)).not.toContain("promptGuidelines");
	});

	test("the real loader: the state is loading, and after the load it is on", async () => {
		const { state } = setup({ load: realLoad });
		expect(state.tool).toBe("loading");
		await state.toolLoad;
		expect(state.tool).toBe("on");
		expect(state.toolReason).toBeUndefined();
	});

	test("the plan and the compaction: execute records the plan, and the next turn_end adds one compaction entry and no note", async () => {
		const { calls, ctx, execute, notes, size, sm, statuses, step } = await toolSetup();
		const branch = sm.getBranch();
		// The base is below the 150,000 note. The tool step crosses it, but the plan wins.
		expect(await step(100_000)).toBeUndefined();
		size(200_000);
		expect(await execute()).toEqual(PLANNED);
		expect(await step(200_000)).toEqual({ entries: [compactionEntry(branch[9].id)] });
		expect(calls).toHaveLength(1);
		const args = calls[0];
		expect(args[4]).toBe(`KEEP-X\n\n${SUMMARY_7600}`);
		expect(args[5]).toBe(ctx.signal);
		// The session level of the fake is "high". Summaries use "medium" or lower.
		expect(args[6]).toBe("medium");
		expect(args[9]).toEqual(RETRY);
		expect(statuses).toEqual([
			["smart-compaction", WRITES],
			["smart-compaction", undefined],
		]);
		expect(notes).toEqual([]);
	});

	test("the plan clears: a second turn_end makes no compaction", async () => {
		const { calls, execute, size, step } = await toolSetup();
		size(200_000);
		await execute();
		expect((await step(200_000)).entries).toHaveLength(1);
		expect(await step(210_000)).toBeUndefined();
		expect(calls).toHaveLength(1);
	});

	test("after a compaction of the tool, the next measurement sets a new base, and the notes can come again", async () => {
		const { execute, step } = await toolSetup();
		await step(100_000);
		expect((await step(260_000)).entries).toHaveLength(1);
		await execute();
		expect((await step(260_000)).entries[0].type).toBe("compaction");
		// The next measurement after the compaction sets the base. Then the 250,000 note can come again.
		expect(await step(120_000)).toBeUndefined();
		expect(await step(260_000)).toEqual({ entries: [noteEntry(NOTE_260K)] });
	});

	test("after a compaction of the tool, a note value below 1.5 times the first measurement gives no note", async () => {
		const { execute, size, step } = await toolSetup();
		await step(100_000);
		size(200_000);
		await execute();
		expect((await step(200_000)).entries[0].type).toBe("compaction");
		expect(await step(null)).toBeUndefined();
		expect(await step(114_505)).toBeUndefined();
		expect(await step(151_041)).toBeUndefined();
		expect(await step(260_000)).toEqual({ entries: [noteEntry(NOTE_260K)] });
	});

	test("a failed compaction of the tool does not set the base of the growth rule", async () => {
		const { execute, size, step } = await toolSetup({ before: () => {
			throw new Error("boom");
		} });
		await step(100_000);
		expect((await step(200_000)).entries).toHaveLength(1);
		size(200_000);
		await execute();
		expect((await step(200_000)).entries[0].customType).toBe("smart-compaction:compact");
		// A base of 200,000 gives 300,000, and the 250,000 note then gives no note.
		expect(await step(200_000)).toBeUndefined();
		expect(await step(260_000)).toEqual({ entries: [noteEntry(NOTE_260K)] });
	});

	test("a failed compaction of the tool keeps the notes that came before", async () => {
		const { execute, step } = await toolSetup({ before: () => {
			throw new Error("boom");
		} });
		await step(100_000);
		expect((await step(260_000)).entries).toHaveLength(1);
		await execute();
		expect((await step(260_000)).entries[0].customType).toBe("smart-compaction:compact");
		expect(await step(240_000)).toBeUndefined();
		expect(await step(265_000)).toBeUndefined();
	});

	test("the entries of an earlier handler stay before the compaction entry", async () => {
		const { execute, size, sm, step } = await toolSetup();
		const earlier = { type: "custom", customType: "other", data: 1 };
		size(200_000);
		await execute();
		expect(await step(200_000, "completed", [earlier])).toEqual({ entries: [earlier, compactionEntry(sm.getBranch()[9].id)] });
	});

	test("a second call before turn_end gives the already planned error", async () => {
		const { execute, size } = await toolSetup();
		size(200_000);
		expect(await execute()).toEqual(PLANNED);
		expect(await errorOf(execute("call-2"))).toBe(ALREADY);
	});

	test("two parallel calls during the load: one plan and one already planned error", async () => {
		const prepare = await realLoad();
		const { execute, size, state } = await toolSetup({ load: () => new Promise((resolve) => setTimeout(() => resolve(prepare), 20)) });
		expect(state.tool).toBe("loading");
		size(200_000);
		const results = await Promise.allSettled([execute("call-1"), execute("call-2")]);
		expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
		expect((results[1] as PromiseRejectedResult).reason.message).toBe(ALREADY);
	});

	test("no model, a virtual model, a window that is not valid, or no context usage: the error that pi cannot measure the context", async () => {
		const cases: Array<Record<string, unknown>> = [
			{ model: undefined },
			{ model: { ...HAIKU, api: "pi-virtual" } },
			...[0, -1, 0.5, Number.NaN].map((contextWindow) => ({ model: { ...HAIKU, contextWindow } })),
			{ getContextUsage: () => undefined },
			{ getContextUsage: undefined },
		];
		for (const over of cases) {
			const { execute, size } = await toolSetup({ ctx: over });
			size(200_000);
			expect([over, await errorOf(execute())]).toEqual([over, NO_MEASURE]);
		}
	});

	test("automatic compaction off in the settings, and settings that throw", async () => {
		const off = await toolSetup({ eff: { ...EFF, enabled: false } });
		off.size(200_000);
		expect(await errorOf(off.execute())).toBe("compact_context did not run: automatic compaction is off in the settings. (SC_TOOL_NO_THRESHOLD)");
		const bad = await toolSetup({
			eff: () => {
				throw new Error("boom");
			},
		});
		bad.size(200_000);
		expect(await errorOf(bad.execute())).toBe("compact_context did not run: the compaction settings did not load. (SC_TOOL_NO_THRESHOLD)");
	});

	test("a failed load: the error with the threshold of pi, the state with the reason, and the notes still work", async () => {
		const gone = await toolSetup({ load: () => Promise.reject(new Error("gone")) });
		gone.size(200_000);
		expect(await errorOf(gone.execute())).toBe(NOT_LOADED);
		expect(gone.state.tool).toBe("not available");
		expect(gone.state.toolReason).toContain("gone");
		expect(await gone.step(100_000)).toBeUndefined();
		expect(await gone.step(160_000)).toEqual({ entries: [noteEntry(NOTE_160K)] });
		// A loader that throws at once gives the same state, and register() does not throw.
		const sync = await toolSetup({
			load: () => {
				throw new Error("sync");
			},
		});
		await sync.state.toolLoad;
		expect(sync.state.tool).toBe("not available");
		expect(sync.state.toolReason).toBe("the compaction module of pi did not load: sync");
	});

	test("without a loader in the deps: the tool is not available", async () => {
		const { execute, size, state } = await toolSetup({ load: undefined });
		expect(state.tool).toBe("not available");
		expect(state.toolReason).toBe("the entry file gave no loader");
		size(200_000);
		expect(await errorOf(execute())).toBe(NOT_LOADED);
	});

	test("a null value (right after a compaction): the recent compaction error", async () => {
		const { execute, size } = await toolSetup();
		size(null);
		expect(await errorOf(execute())).toBe("compact_context did not run: pi compacted the context a short time ago. (SC_TOOL_RECENT)");
	});

	test("149,999 tokens give the too small error, and 150,000 tokens give a plan", async () => {
		const { execute, size } = await toolSetup();
		size(149_999);
		expect(await errorOf(execute())).toBe("compact_context did not run: the context has 149,999 tokens. A compaction is useful only above 150,000 tokens. (SC_TOOL_TOO_SMALL)");
		size(150_000);
		expect(await execute()).toEqual(PLANNED);
	});

	test("old settings: the minimum is 150,000. A 200,000 window with reserveTokens 50,001: the minimum is 75,000", async () => {
		const old = await toolSetup({ eff: { ...EFF, reserveTokens: 800_001 } });
		old.size(149_999);
		expect(await errorOf(old.execute())).toBe("compact_context did not run: the context has 149,999 tokens. A compaction is useful only above 150,000 tokens. (SC_TOOL_TOO_SMALL)");
		old.size(150_000);
		expect(await old.execute()).toEqual(PLANNED);
		const small = await toolSetup({ eff: { ...EFF, reserveTokens: 50_001 }, ctx: { model: { ...HAIKU, contextWindow: 200_000 } } });
		small.size(74_999);
		expect(await errorOf(small.execute())).toBe("compact_context did not run: the context has 74,999 tokens. A compaction is useful only above 75,000 tokens. (SC_TOOL_TOO_SMALL)");
		small.size(75_000);
		expect(await small.execute()).toEqual(PLANNED);
	});

	test("the outcome aborted at turn_end: no compaction, and the plan clears", async () => {
		const { calls, execute, size, step } = await toolSetup();
		size(200_000);
		await execute();
		expect(await step(200_000, "aborted")).toBeUndefined();
		expect(await step(200_000)).toBeUndefined();
		expect(calls).toHaveLength(0);
	});

	test("agent_settled and session_start clear the plan, so the next turn_end makes no compaction", async () => {
		for (const name of ["agent_settled", "session_start"]) {
			const { calls, ctx, execute, pi, size, step } = await toolSetup();
			size(200_000);
			await execute();
			await pi.emit(name, { type: name }, ctx);
			expect([name, await step(200_000)]).toEqual([name, undefined]);
			expect([name, calls.length]).toEqual([name, 0]);
		}
	});

	test("an abort during the summary: no entries, no warning, and the status line clears", async () => {
		const abort = new AbortController();
		const { execute, notes, size, statuses, step } = await toolSetup({
			ctx: { signal: abort.signal },
			before: () => {
				abort.abort();
				throw new Error("aborted");
			},
		});
		size(200_000);
		await execute();
		expect(await step(200_000)).toBeUndefined();
		expect(notes).toEqual([]);
		expect(statuses.at(-1)).toEqual(["smart-compaction", undefined]);
	});

	test("a failure: one hidden message, and the UI shows the same text as a warning", async () => {
		const { execute, notes, size, statuses, step } = await toolSetup({
			before: () => {
				throw new Error("boom");
			},
		});
		size(200_000);
		await execute();
		expect(await step(200_000)).toEqual({ entries: [toolEntry(FAILED)] });
		expect(notes).toEqual([[FAILED, "warning"]]);
		expect(statuses.at(-1)).toEqual(["smart-compaction", undefined]);
	});

	test("settings that work at execute and throw at turn_end: the failure text has the threshold of execute", async () => {
		// With reserveTokens 800,001, the threshold at execute is 200,000. After the plan, the settings throw.
		let broken = false;
		const { calls, execute, notes, size, step } = await toolSetup({
			eff: () => {
				if (broken) throw new Error("boom");
				return { ...EFF, reserveTokens: 800_001 };
			},
		});
		size(200_000);
		expect(await execute()).toEqual(PLANNED);
		broken = true;
		const text = "compact_context failed: boom. The context did not change. pi compacts automatically at 200,000 tokens. (SC_TOOL_FAILED)";
		expect(await step(200_000)).toEqual({ entries: [toolEntry(text)] });
		expect(notes).toEqual([[text, "warning"]]);
		expect(calls).toHaveLength(0);
	});

	test("an error message with a final period: the failure text has one period after the error", async () => {
		const { execute, notes, size, step } = await toolSetup({
			before: () => {
				throw new Error("Boom.");
			},
		});
		size(200_000);
		await execute();
		const text = "compact_context failed: Boom. The context did not change. pi compacts automatically at 600,000 tokens. (SC_TOOL_FAILED)";
		expect(await step(200_000)).toEqual({ entries: [toolEntry(text)] });
		expect(notes).toEqual([[text, "warning"]]);
	});

	test("the retry after a token-cap error: the compaction entry and the info text", async () => {
		const { calls, execute, notes, results, size, sm, step } = await toolSetup({
			ctx: { model: OPUS },
			before: (call) => {
				if (call === 1) throw new Error(CAP);
			},
		});
		size(200_000);
		await execute();
		expect(await step(200_000)).toEqual({ entries: [compactionEntry(sm.getBranch()[9].id)] });
		expect(calls.map((args) => args[6])).toEqual(["medium", "low"]);
		expect(notes).toEqual([["smart-compaction: the summary hit the token cap. A second attempt at thinking level low succeeded.", "info"]]);
		expect(results).toEqual(["smart-compaction: 5,050 tokens, pi summary, 0% from cache (+1 failed attempt not counted)"]);
	});

	test("nothing to compact: a hidden message, and no summary request", async () => {
		const { calls, execute, size, step } = await toolSetup({ eff: { ...EFF, keepRecentTokens: 1_000_000 } });
		size(200_000);
		expect(await execute()).toEqual(PLANNED);
		expect(await step(200_000)).toEqual({ entries: [toolEntry("compact_context did not run: there is nothing to compact. (SC_TOOL_NOTHING)")] });
		expect(calls).toHaveLength(0);
	});

	test("PI_SMART_COMPACTION_SUMMARY=off: the tool exists, and the summary request has only the keep text", async () => {
		const { calls, execute, pi, size, step } = await toolSetup({ env: { [SUMMARY_ENV]: "off" } });
		expect(pi.tools.compact_context).toBeDefined();
		size(200_000);
		await execute();
		expect((await step(200_000)).entries[0].type).toBe("compaction");
		expect(calls[0][4]).toBe("KEEP-X");
	});

	test("PI_SMART_COMPACTION_SUMMARY=off: the marker of the tool compaction has no style (pi wrote its default summary)", async () => {
		const { execute, size, step } = await toolSetup({ env: { [SUMMARY_ENV]: "off", PI_SMART_COMPACTION_STYLE: "ste" } });
		size(200_000);
		await execute();
		expect((await step(200_000)).entries[0].details.smartCompaction).toEqual({ version: MARKER.version });
	});

	test("the STE style: the compaction entry of the tool has the ste marker", async () => {
		const { execute, size, step } = await toolSetup({ env: { PI_SMART_COMPACTION_STYLE: "ste" } });
		size(200_000);
		await execute();
		expect((await step(200_000)).entries[0].details.smartCompaction).toEqual({ ...MARKER, style: "ste" });
	});

	test("the file lists of an earlier compaction of the tool reach the summary request", async () => {
		const { calls, execute, size, sm, step } = await toolSetup();
		sm.appendCompaction("S0", sm.getBranch()[9].id, 5000, { readFiles: ["a.ts"], modifiedFiles: ["b.ts"] }, true, undefined);
		addRound(sm, 5);
		addRound(sm, 6);
		size(200_000);
		await execute();
		expect((await step(200_000)).entries[0].type).toBe("compaction");
		expect(calls).toHaveLength(1);
		expect(calls[0][0].fileOps.read.has("a.ts")).toBe(true);
		expect(calls[0][0].fileOps.edited.has("b.ts")).toBe(true);
	});

	test("without UI: no setStatus and no notify calls, and a failure still gives the hidden message", async () => {
		const ok = await toolSetup({ ctx: { hasUI: false } });
		ok.size(200_000);
		await ok.execute();
		expect(await ok.step(200_000)).toEqual({ entries: [compactionEntry(ok.sm.getBranch()[9].id)] });
		const bad = await toolSetup({
			ctx: { hasUI: false },
			before: () => {
				throw new Error("boom");
			},
		});
		bad.size(200_000);
		await bad.execute();
		expect(await bad.step(200_000)).toEqual({ entries: [toolEntry(FAILED)] });
		for (const t of [ok, bad]) {
			expect(t.notes).toEqual([]);
			expect(t.statuses).toEqual([]);
		}
	});
});

// The cached summary of compact_context. The fake streamSimple builds an Anthropic payload as pi-ai does,
// and calls onPayload with it. The reply of the fake is the reply of the summary request.

/** OPUS with the prices of Anthropic. The cached summary runs only for a model with a cache price. */
const OPUS_CACHE = { ...OPUS, compat: { supportsMidConvoEffort: true }, cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } };
/** The status bar text during the cached request. */
const CACHE_WRITES = "compact_context: the model writes the summary from the cache.";
const SUMMARY_TEXT = "## Goal\nCACHED SUMMARY";
/** The file-list block of the 4-round fixture: the rounds 1 to 3 read f1, f2, and f3. */
const FILE_BLOCK = "\n\n<read-files>\nf1\nf2\nf3\n</read-files>";
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: zeroCost };
/** A usage with a cache share of 200,000 / 205,100. */
const CACHED_USAGE = { input: 100, output: 2_000, cacheRead: 200_000, cacheWrite: 5_000, totalTokens: 207_100, cost: { input: 0.0004, output: 0.04, cacheRead: 0.04, cacheWrite: 0.025, total: 0.1054 } };
/** A usage with the given input and cacheRead tokens. */
const shareUsage = (input: number, cacheRead: number) => ({ ...ZERO, input, cacheRead, output: 10, totalTokens: input + cacheRead + 10 });
/** A reply of the summary request. */
const reply = (fields: Record<string, any> = {}) => ({
	role: "assistant",
	content: [{ type: "thinking", thinking: "t" }, { type: "text", text: SUMMARY_TEXT }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-opus-5-5",
	stopReason: "stop",
	usage: CACHED_USAGE,
	timestamp: 20,
	...fields,
});
/** The leading system message of an agent request: the system prompt and the tools. */
const SYSTEM = { role: "system", content: "SYSTEM PROMPT", toolsAdded: [{ name: "read" }, { name: "compact_context" }], timestamp: 0 };
/** The answer of the tool step: a call of compact_context. */
const A5 = {
	role: "assistant",
	content: [{ type: "thinking", thinking: "t5", thinkingSignature: "s" }, { type: "toolCall", id: "call-1", name: "compact_context", arguments: { keep: "KEEP-X" } }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-opus-5-5",
	stopReason: "toolUse",
	usage: ZERO,
	timestamp: 13,
};
const R5 = { role: "toolResult", toolCallId: "call-1", toolName: "compact_context", content: [{ type: "text", text: "planned" }], isError: false, timestamp: 14 };

/**
 * A fake of the payload that pi-ai builds from LLM messages. The leading system message gives system and tools.
 * Each other message gives one Anthropic message. The marker of pi is on the last block of the last user message.
 */
function toPayload(messages: any[]): Record<string, any> {
	const head = messages[0]?.role === "system" ? messages[0] : undefined;
	const rest = head ? messages.slice(1) : messages;
	const block = (b: any) =>
		b.type === "toolCall"
			? { type: "tool_use", id: b.id, name: b.name, input: b.arguments }
			: b.type === "thinking"
				? { type: "thinking", thinking: b.thinking, signature: b.thinkingSignature }
				: { type: "text", text: b.text };
	const content = (c: any) => (typeof c === "string" ? [{ type: "text", text: c }] : c.map(block));
	const out = rest.map((m: any) =>
		m.role === "toolResult"
			? { role: "user", content: [{ type: "tool_result", tool_use_id: m.toolCallId, content: content(m.content) }] }
			: m.role === "system"
				? { role: "system", content: [] }
				: { role: m.role, content: content(m.content) },
	);
	const lastUser = out.findLast((m: any) => m.role === "user");
	if (lastUser) lastUser.content.at(-1).cache_control = { type: "ephemeral" };
	return {
		model: "claude-opus-5-5",
		max_tokens: 32_000,
		stream: true,
		system: [{ type: "text", text: head?.content ?? "", cache_control: { type: "ephemeral" } }],
		tools: (head?.toolsAdded ?? []).map((t: any) => ({ name: t.name })),
		thinking: { type: "adaptive" },
		output_config: { effort: "low" },
		messages: out,
	};
}

interface CachedTestOptions extends ToolOptions {
	/** The reply of the fake streamSimple. It gets the call and the abort controller of ctx.signal. */
	answer?: (call: any, controller: AbortController) => any;
	/** If set, streamSimple throws this error. */
	throws?: Error;
}

/**
 * toolSetup() with a fake ctx.modelRegistry.streamSimple and the model OPUS_CACHE. capture() emits context_with_system and
 * before_provider_request as pi does for an agent request. run() calls the tool and emits the turn_end of the tool step.
 */
async function cachedSetup(options: CachedTestOptions = {}) {
	const requests: any[] = [];
	const controller = new AbortController();
	const streamSimple = (model: any, context: any, opts: any) => {
		if (options.throws) throw options.throws;
		const call: any = { model, context, options: opts };
		requests.push(call);
		return {
			result: async () => {
				const candidate = toPayload(context.messages);
				try {
					call.payload = (await opts.onPayload?.(candidate, model)) ?? candidate;
				} catch (err) {
					// pi-ai gives an error reply when onPayload throws.
					return reply({ content: [], stopReason: "error", errorMessage: (err as Error).message, usage: ZERO });
				}
				return options.answer ? options.answer(call, controller) : reply();
			},
		};
	};
	const t = await toolSetup({
		...options,
		ctx: { model: OPUS_CACHE, modelRegistry: { streamSimple }, signal: controller.signal, ...options.ctx },
	});
	const branch = t.sm.getBranch();
	/** The final message list of the last agent request: the system message and the session messages. */
	const agentMessages = [SYSTEM, ...branch.map((entry: any) => entry.message)];
	const capture = async (messages: any[] = agentMessages, payload: Record<string, any> = toPayload(convertToLlm(messages)), ctx: any = t.ctx) => {
		await t.pi.emit("context_with_system", { type: "context_with_system", messages }, ctx);
		return t.pi.emit("before_provider_request", { type: "before_provider_request", payload }, ctx);
	};
	const run = async (message: any = A5, toolResults: any[] = [R5]) => {
		t.size(200_000);
		await t.execute();
		return t.pi.emit("turn_end", { type: "turn_end", entries: [], message, toolResults, outcome: "completed" }, t.ctx);
	};
	return { ...t, requests, controller, branch, agentMessages, capture, run };
}

/** The UI text of a fallback. */
const fallbackText = (reason: string) => `smart-compaction: the cached summary failed: ${reason}. pi writes the summary.`;

describe("the result line of compact_context", () => {
	test("a cached summary with a UI: one info line with the size, the kind, the cost, and the cache share", async () => {
		const c = await cachedSetup({ estimateTokens: () => 1_000 });
		await c.capture();
		await c.run();
		expect(c.results).toHaveLength(1);
		expect(c.results[0]).toMatch(/^smart-compaction: 5,050 → ~[\d,]+ tokens, cached summary, \$0\.11, 97% from cache$/);
	});

	test("no UI: no line", async () => {
		const c = await cachedSetup({ estimateTokens: () => 1_000, ctx: { hasUI: false } });
		await c.capture();
		await c.run();
		expect(c.results).toEqual([]);
		expect(c.notes).toEqual([]);
	});

	test("the pi summary: the line says pi summary", async () => {
		const t = await toolSetup({ estimateTokens: () => 1_000 });
		t.size(200_000);
		await t.execute();
		await t.pi.emit("turn_end", { type: "turn_end", entries: [], toolResults: [], outcome: "completed" }, t.ctx);
		expect(t.results).toHaveLength(1);
		expect(t.results[0]).toMatch(/^smart-compaction: 5,050 → ~[\d,]+ tokens, pi summary, 0% from cache$/);
	});
});

describe("cached summary", () => {
	test("success: one cached request, no pi summary, and the entry has the reply text, the file lists, and the usage of the reply", async () => {
		const c = await cachedSetup();
		await c.capture();
		const result = await c.run();
		expect(c.requests).toHaveLength(1);
		expect(c.calls).toHaveLength(0);
		expect(result).toEqual({
			entries: [
				{
					type: "compaction",
					summary: SUMMARY_TEXT + FILE_BLOCK,
					firstKeptEntryId: c.branch[9].id,
					details: { readFiles: ["f1", "f2", "f3"], modifiedFiles: [], summarySource: "cache", smartCompaction: MARKER },
					usage: CACHED_USAGE,
				},
			],
		});
		expect(c.state.cachedSummary).toEqual({ mode: "on", cache: 1, fallback: 0 });
		expect(c.statuses).toEqual([
			[STATUS_KEY, CACHE_WRITES],
			[STATUS_KEY, undefined],
		]);
		expect(c.notes).toEqual([]);
		// A successful compaction clears the recorded request. The next try has no recorded request.
		await c.run();
		expect(c.requests).toHaveLength(1);
		expect(c.state.cachedSummary).toEqual({ mode: "on", cache: 1, fallback: 1, lastReason: "no recorded agent request" });
	});

	test("request content: the recorded messages, the tool step, the instruction, and the options", async () => {
		const c = await cachedSetup({ level: "max" });
		const recorded = { ...toPayload(convertToLlm(c.agentMessages)), metadata: { user_id: "u" } };
		await c.capture(c.agentMessages, recorded);
		await c.run();
		const call = c.requests[0];
		expect(call.model).toBe(OPUS_CACHE);
		const messages = call.context.messages;
		expect(messages.slice(0, -1)).toEqual(convertToLlm([...c.agentMessages, A5, R5]));
		const instruction = messages.at(-1);
		expect(instruction.role).toBe("user");
		const text = instruction.content[0].text;
		expect(text.startsWith("Stop the task for one reply.")).toBe(true);
		expect(text).toContain("about 1,500 tokens");
		expect(text).toContain("(the keep text of compact_context):\nKEEP-X\n\n");
		expect(text.endsWith(SUMMARY_7600)).toBe(true);
		const { onPayload, ...rest } = call.options;
		expect(typeof onPayload).toBe("function");
		// The session level "max" gives "medium", as for the pi summary.
		expect(rest).toEqual({
			reasoning: "medium",
			cacheRetention: "short",
			sessionId: c.sm.getSessionId(),
			disableContinuation: true,
			maxRetries: 0,
			signal: c.ctx.signal,
		});
		// The top-level fields come from the recorded request.
		expect(call.payload.metadata).toEqual({ user_id: "u" });
	});

	test("a marker with a ttl of 1 hour in the recorded request gives cacheRetention long", async () => {
		const c = await cachedSetup();
		const recorded = toPayload(convertToLlm(c.agentMessages));
		recorded.system[0].cache_control = { type: "ephemeral", ttl: "1h" };
		await c.capture(c.agentMessages, recorded);
		await c.run();
		expect(c.requests[0].options.cacheRetention).toBe("long");
	});

	test("superpowers: a context handler that adds a user message at index 1 gives a prefix that passes the check", async () => {
		const c = await cachedSetup();
		const boot = { role: "user", content: [{ type: "text", text: "BOOTSTRAP" }], timestamp: 0 };
		const messages = [SYSTEM, boot, ...c.branch.map((entry: any) => entry.message)];
		await c.capture(messages);
		const result = await c.run();
		expect(c.requests[0].context.messages[1]).toEqual(boot);
		expect(result.entries[0].details.summarySource).toBe("cache");
		expect(c.calls).toHaveLength(0);
	});

	test("two tool results: the request has both results in order", async () => {
		const c = await cachedSetup();
		const message = { ...A5, content: [...A5.content, { type: "toolCall", id: "call-0", name: "read", arguments: { path: "g" } }] };
		const read = { role: "toolResult", toolCallId: "call-0", toolName: "read", content: [{ type: "text", text: "G" }], isError: false, timestamp: 14 };
		await c.capture();
		const result = await c.run(message, [read, R5]);
		expect(c.requests[0].context.messages.slice(-4, -1)).toEqual([message, read, R5]);
		expect(result.entries[0].details.summarySource).toBe("cache");
	});

	test("a cache-warm request after the agent request: the summary request has max_tokens of the candidate", async () => {
		const c = await cachedSetup();
		await c.capture();
		const warm = { ...toPayload(convertToLlm(c.agentMessages)), max_tokens: 1 };
		await c.pi.emit("before_provider_request", { type: "before_provider_request", payload: warm }, c.ctx);
		const result = await c.run();
		expect(c.requests[0].payload.max_tokens).toBe(32_000);
		expect(result.entries[0].details.summarySource).toBe("cache");
	});

	const failures: Array<[string, CachedTestOptions, string]> = [
		["an error reply", { answer: () => reply({ content: [], stopReason: "error", errorMessage: "529 overloaded", usage: ZERO }) }, "529 overloaded"],
		["a thrown error", { throws: new Error("no API key.") }, "no API key"],
		["a tool call", { answer: () => reply({ content: [{ type: "toolCall", id: "x", name: "read", arguments: {} }], stopReason: "toolUse", usage: ZERO }) }, "the reply called a tool"],
		["an empty text", { answer: () => reply({ content: [{ type: "text", text: " " }], usage: ZERO }) }, "the reply has no text"],
		["stopReason length", { answer: () => reply({ stopReason: "length", usage: ZERO }) }, "the reply stopped with length"],
	];
	for (const [name, options, reason] of failures) {
		test(`failure (${name}): one pi summary, one fallback count, and one info message with the reason`, async () => {
			const c = await cachedSetup(options);
			await c.capture();
			const result = await c.run();
			expect(c.calls).toHaveLength(1);
			expect(result).toEqual({ entries: [compactionEntry(c.branch[9].id)] });
			expect(c.state.cachedSummary).toEqual({ mode: "on", cache: 0, fallback: 1, lastReason: reason });
			expect(c.notes).toEqual([[fallbackText(reason), "info"]]);
			expect(c.statuses).toEqual([
				[STATUS_KEY, CACHE_WRITES],
				[STATUS_KEY, WRITES],
				[STATUS_KEY, undefined],
			]);
		});
	}

	test("failure (the prefix check): a recorded request with other messages gives the pi summary", async () => {
		const c = await cachedSetup();
		const recorded = toPayload(convertToLlm(c.agentMessages));
		recorded.messages[0].content[0].text = "other";
		await c.capture(c.agentMessages, recorded);
		const result = await c.run();
		const reason = "the request differs from the last agent request at message 0";
		expect(c.requests).toHaveLength(1);
		expect(c.calls).toHaveLength(1);
		expect(result).toEqual({ entries: [compactionEntry(c.branch[9].id)] });
		expect(c.state.cachedSummary).toEqual({ mode: "on", cache: 0, fallback: 1, lastReason: reason });
		expect(c.notes).toEqual([[fallbackText(reason), "info"]]);
	});

	test("a recorded request with no cache marker: no cached request, a silent reason, and pi writes the summary", async () => {
		const c = await cachedSetup();
		const recorded = JSON.parse(JSON.stringify(toPayload(convertToLlm(c.agentMessages)), (key, value) => (key === "cache_control" ? undefined : value)));
		await c.capture(c.agentMessages, recorded);
		const result = await c.run();
		expect(c.requests).toHaveLength(0);
		expect(c.calls).toHaveLength(1);
		expect(result).toEqual({ entries: [compactionEntry(c.branch[9].id)] });
		expect(c.state.cachedSummary).toEqual({ mode: "on", cache: 0, fallback: 1, lastReason: "the last agent request used no prompt cache" });
		expect(c.notes).toEqual([]);
		expect(c.statuses).toEqual([
			[STATUS_KEY, WRITES],
			[STATUS_KEY, undefined],
		]);
	});

	test("a thinking budget that leaves no room under the model maximum: the cached path fails with a reason before a request", async () => {
		const c = await cachedSetup();
		const recorded = { ...toPayload(convertToLlm(c.agentMessages)), thinking: { type: "enabled", budget_tokens: 40_000 } };
		await c.capture(c.agentMessages, recorded);
		const result = await c.run();
		const reason = "the thinking budget of the session leaves no room for the summary";
		// The fake request records the call, but onPayload throws, so no payload goes out.
		expect(c.requests).toHaveLength(1);
		expect(c.requests[0].payload).toBeUndefined();
		expect(c.calls).toHaveLength(1);
		expect(result).toEqual({ entries: [compactionEntry(c.branch[9].id)] });
		expect(c.state.cachedSummary).toEqual({ mode: "on", cache: 0, fallback: 1, lastReason: reason });
		expect(c.notes).toEqual([[fallbackText(reason), "info"]]);
	});

	test("an error in the result line after a cached summary keeps the summary", async () => {
		const c = await cachedSetup({
			estimateTokens: () => {
				throw new Error("estimate failed");
			},
		});
		await c.capture();
		const result = await c.run();
		expect(result.entries).toHaveLength(1);
		expect(result.entries[0].type).toBe("compaction");
		expect(result.entries[0].details.summarySource).toBe("cache");
		expect(c.notes).toEqual([]);
		expect(c.state.cachedSummary).toEqual({ mode: "on", cache: 1, fallback: 0 });
	});

	test("charged failure: the entry records both requests, and the cached summary turns off for the session", async () => {
		const charged = shareUsage(10, 1_000);
		charged.cost = { ...zeroCost, cacheRead: 0.0002, total: 0.0002 };
		const c = await cachedSetup({ answer: () => reply({ content: [{ type: "toolCall", id: "x", name: "read", arguments: {} }], stopReason: "toolUse", usage: charged }) });
		await c.capture();
		const result = await c.run();
		expect(result).toEqual({
			entries: [
				{
					type: "compaction",
					summary: "S",
					firstKeptEntryId: c.branch[9].id,
					details: {
						readFiles: [],
						modifiedFiles: [],
						summarySource: "pi",
						cachedAttempt: { reason: "the reply called a tool", usage: charged },
						smartCompaction: MARKER,
					},
					usage: addUsage(U, charged),
				},
			],
		});
		expect(addUsage(U, charged).input).toBe(20);
		expect(c.state.cachedSummary).toEqual({ mode: "off", offReason: "a charged request failed (the reply called a tool)", cache: 0, fallback: 1, lastReason: "the reply called a tool" });
		// The next compact_context uses the pi summary at once, without a count.
		await c.capture();
		await c.run();
		expect(c.requests).toHaveLength(1);
		expect(c.calls).toHaveLength(2);
		expect(c.state.cachedSummary?.fallback).toBe(1);
	});

	test("charged failure and a failed pi summary: the hidden failure message records the cached attempt and its usage", async () => {
		const charged = shareUsage(10, 1_000);
		charged.cost = { ...zeroCost, cacheRead: 0.0002, total: 0.0002 };
		const c = await cachedSetup({
			answer: () => reply({ content: [{ type: "toolCall", id: "x", name: "read", arguments: {} }], stopReason: "toolUse", usage: charged }),
			before: () => {
				throw new Error("boom");
			},
		});
		await c.capture();
		const result = await c.run();
		expect(result).toEqual({
			entries: [{ ...toolEntry(FAILED), details: { cachedAttempt: { reason: "the reply called a tool", usage: charged } } }],
		});
		expect(c.state.cachedSummary?.mode).toBe("off");
	});

	test("a long error text: the UI message, lastReason, and offReason get at most 200 characters of it", async () => {
		const long = `${"e".repeat(300)}`;
		const charged = shareUsage(10, 1_000);
		const c = await cachedSetup({ answer: () => reply({ content: [], stopReason: "error", errorMessage: long, usage: charged }) });
		await c.capture();
		await c.run();
		const reason = `${"e".repeat(200)}…`;
		expect(c.notes).toEqual([[fallbackText(reason), "info"]]);
		expect(c.state.cachedSummary).toEqual({ mode: "off", offReason: `a charged request failed (${reason})`, cache: 0, fallback: 1, lastReason: reason });
	});

	test("uncharged failure and a failed pi summary: the hidden failure message has no details", async () => {
		const c = await cachedSetup({
			answer: () => reply({ content: [], stopReason: "error", errorMessage: "x", usage: ZERO }),
			before: () => {
				throw new Error("boom");
			},
		});
		await c.capture();
		expect(await c.run()).toEqual({ entries: [toolEntry(FAILED)] });
	});

	test("uncharged failure: the entry of the pi summary has no summarySource, and the cached summary stays on", async () => {
		const c = await cachedSetup({ answer: () => reply({ content: [], stopReason: "error", errorMessage: "boom", usage: ZERO }) });
		await c.capture();
		const result = await c.run();
		expect(result.entries[0].details).toEqual({ readFiles: [], modifiedFiles: [], smartCompaction: MARKER });
		expect(c.state.cachedSummary?.mode).toBe("on");
	});

	test("abort during the cached request: no pi summary, no entry, no count, and the plan clears", async () => {
		const c = await cachedSetup({
			answer: (_call, controller) => {
				controller.abort();
				return reply({ content: [], stopReason: "aborted", usage: ZERO });
			},
		});
		await c.capture();
		expect(await c.run()).toBeUndefined();
		expect(c.calls).toHaveLength(0);
		expect(c.state.cachedSummary).toEqual({ mode: "on", cache: 0, fallback: 0 });
		expect(c.notes).toEqual([]);
		expect(await c.step(200_000)).toBeUndefined();
	});

	const conditions: Array<[string, (c: Awaited<ReturnType<typeof cachedSetup>>) => Promise<void>, CachedTestOptions, string]> = [
		["provider openrouter", (c) => c.capture().then(() => undefined), { ctx: { model: { ...OPUS_CACHE, provider: "openrouter" } } }, "the model is not an anthropic model with a cache price"],
		["no cache price", (c) => c.capture().then(() => undefined), { ctx: { model: { ...OPUS_CACHE, cost: { ...OPUS_CACHE.cost, cacheRead: 0 } } } }, "the model is not an anthropic model with a cache price"],
		["no recorded request", async () => {}, {}, "no recorded agent request"],
		[
			"model_select after the capture",
			async (c) => {
				await c.capture();
				await c.pi.emit("model_select", { type: "model_select", model: OPUS_CACHE }, c.ctx);
			},
			{},
			"no recorded agent request",
		],
		[
			"a recorded request of another model",
			async (c) => {
				await c.capture(undefined, undefined, { ...c.ctx, model: { ...OPUS_CACHE, id: "claude-sonnet-5-5" } });
			},
			{},
			"the recorded request is for another model",
		],
		["blockImages", (c) => c.capture().then(() => undefined), { blockImages: true }, "blockImages is on"],
	];
	for (const [name, prepare, options, reason] of conditions) {
		test(`condition (${name}): the pi summary, no cached request, one fallback count, and no UI message`, async () => {
			const c = await cachedSetup(options);
			await prepare(c);
			const result = await c.run();
			expect(c.requests).toHaveLength(0);
			expect(c.calls).toHaveLength(1);
			expect(result).toEqual({ entries: [compactionEntry(c.branch[9].id)] });
			expect(c.state.cachedSummary).toEqual({ mode: "on", cache: 0, fallback: 1, lastReason: reason });
			expect(c.notes).toEqual([]);
			// No cached request goes out, so the status bar never shows the cache text.
			expect(c.statuses).toEqual([
				[STATUS_KEY, WRITES],
				[STATUS_KEY, undefined],
			]);
		});
	}

	const switches: Array<[string, Options, string]> = [
		["PI_SMART_COMPACTION_CACHED_SUMMARY=off", { env: { [CACHED_SUMMARY_ENV]: "off", [SUMMARY_ENV]: "off" } }, "PI_SMART_COMPACTION_CACHED_SUMMARY=off"],
		["PI_SMART_COMPACTION_SUMMARY=off", { env: { [SUMMARY_ENV]: "off" } }, "PI_SMART_COMPACTION_SUMMARY=off"],
		["no convertToLlm", { convertToLlm: undefined }, "the entry file gave no convertToLlm"],
	];
	for (const [name, options, offReason] of switches) {
		test(`switch (${name}): the cached summary is off, and compact_context uses the pi summary without a count`, async () => {
			const c = await cachedSetup(options);
			expect(c.state.cachedSummary).toEqual({ mode: "off", offReason, cache: 0, fallback: 0 });
			await c.capture();
			await c.run();
			expect(c.requests).toHaveLength(0);
			expect(c.calls).toHaveLength(1);
			expect(c.state.cachedSummary).toEqual({ mode: "off", offReason, cache: 0, fallback: 0 });
			expect(c.statuses).toEqual([
				[STATUS_KEY, WRITES],
				[STATUS_KEY, undefined],
			]);
			// A new session keeps a static reason.
			await c.pi.emit("session_start", { type: "session_start" }, c.ctx);
			expect(c.state.cachedSummary?.mode).toBe("off");
		});
	}

	test("switch (PI_SMART_COMPACTION_TRIGGER=off): the state names the trigger switch", () => {
		const t = setup({ env: { [TRIGGER_ENV]: "off" } });
		expect(t.state.cachedSummary).toEqual({ mode: "off", offReason: "PI_SMART_COMPACTION_TRIGGER=off", cache: 0, fallback: 0 });
	});

	test("guard: a cache share of 0.49 keeps the summary and turns the cached summary off, and a new session turns it on again", async () => {
		const c = await cachedSetup({ answer: () => reply({ usage: shareUsage(51, 49) }) });
		await c.capture();
		const result = await c.run();
		expect(result.entries[0].details.summarySource).toBe("cache");
		expect(c.notes).toEqual([
			["smart-compaction: the cached summary read only 49% of its input from the cache.\nNo action needed: compact_context uses the pi summary until the next session. (SC_CACHED_LOW_SHARE)", "warning"],
		]);
		expect(c.state.cachedSummary).toEqual({ mode: "off", offReason: "the cache share was below 50%", cache: 1, fallback: 0 });
		await c.capture();
		await c.run();
		expect(c.requests).toHaveLength(1);
		await c.pi.emit("session_start", { type: "session_start" }, c.ctx);
		expect(c.state.cachedSummary).toEqual({ mode: "on", cache: 0, fallback: 0 });
	});

	test("after the cached summary turns off, the capture handlers do not read or keep the next agent requests", async () => {
		// Without the reasoning removal, only the capture handlers read the request of the two events.
		const c = await cachedSetup({ env: { [REASONING_ENV]: "keep" }, answer: () => reply({ usage: shareUsage(51, 49) }) });
		let reads = 0;
		const watched = async () => {
			const messages = c.agentMessages;
			const payload = toPayload(convertToLlm(messages));
			const context = { type: "context_with_system", get messages() { reads++; return messages; } };
			const request = { type: "before_provider_request", get payload() { reads++; return payload; } };
			await c.pi.emit("context_with_system", context, c.ctx);
			await c.pi.emit("before_provider_request", request, c.ctx);
		};
		await watched();
		expect(reads).toBeGreaterThan(0);
		await c.run();
		expect(c.state.cachedSummary?.mode).toBe("off");
		reads = 0;
		await watched();
		expect(reads).toBe(0);
		// A new session turns the cached summary on again, and the capture starts again.
		await c.pi.emit("session_start", { type: "session_start" }, c.ctx);
		await watched();
		expect(reads).toBeGreaterThan(0);
	});

	test("guard: a cache share of 0.5 keeps the cached summary on", async () => {
		const c = await cachedSetup({ answer: () => reply({ usage: shareUsage(50, 50) }) });
		await c.capture();
		await c.run();
		expect(c.state.cachedSummary).toEqual({ mode: "on", cache: 1, fallback: 0 });
		expect(c.notes).toEqual([]);
	});

	for (const event of ["session_compact", "session_tree", "session_start"]) {
		test(`${event} clears the recorded request`, async () => {
			const c = await cachedSetup();
			await c.capture();
			await c.pi.emit(event, { type: event }, c.ctx);
			await c.run();
			expect(c.requests).toHaveLength(0);
			expect(c.state.cachedSummary?.lastReason).toBe("no recorded agent request");
		});
	}

	test("the reasoning removal: on by default, and PI_SMART_COMPACTION_REASONING=keep keeps the reasoning before the last answer", async () => {
		const on = await cachedSetup();
		await on.capture();
		await on.run();
		const trimmed = on.requests[0].payload.messages;
		expect(trimmed[1].content.map((b: any) => b.type)).toEqual(["tool_use"]);
		expect(trimmed.at(-3).content.map((b: any) => b.type)).toEqual(["thinking", "tool_use"]);
		const keep = await cachedSetup({ env: { [REASONING_ENV]: "keep" } });
		await keep.capture();
		const result = await keep.run();
		expect(keep.requests[0].payload.messages[1].content.map((b: any) => b.type)).toEqual(["thinking", "tool_use"]);
		expect(result.entries[0].details.summarySource).toBe("cache");
	});

	test("a request of another api records nothing", async () => {
		const c = await cachedSetup();
		await c.capture(undefined, undefined, { ...c.ctx, model: { ...OPUS_CACHE, api: "openai-responses" } });
		await c.run();
		expect(c.requests).toHaveLength(0);
		expect(c.state.cachedSummary?.lastReason).toBe("no recorded agent request");
	});
});
