import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USAGE, cachedSummaryStatusLine, reasoningStatusLine, runStatus, triggerStatusLines } from "../lib/command.ts";
import { register } from "../lib/extension.ts";
import { DEFAULT_POLICY, type ModelInfo, blockValues, buildCompactionBlock } from "../lib/policy.ts";
import { newReasoningCounts } from "../lib/reasoning.ts";
import type { ExtensionState } from "../lib/shared.ts";
import { DEFAULT_SWITCHES, type SwitchName } from "../lib/switches.ts";
import { fakePi } from "./fakes.ts";

const PKG = join(import.meta.dir, "..");
const VERSION = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")).version;

// Each temp dir is under TMP. The run removes TMP at the end.
const TMP = mkdtempSync(join(tmpdir(), "sc-cmd-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));
let count = 0;
const tmpDir = () => {
	const d = join(TMP, String(++count));
	mkdirSync(d);
	return d;
};
const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const m = (provider: string, id: string, contextWindow: number): ModelInfo => ({ provider, id, contextWindow });

const MODELS = [m("anthropic", "claude-haiku-5-5", 1_000_000), m("a", "w200k", 200_000)];

/** An agent dir with a settings.json. The default text holds the policy block for MODELS. */
function agentDir(text = JSON.stringify({ compaction: buildCompactionBlock(MODELS) })) {
	const d = tmpDir();
	writeFileSync(join(d, "settings.json"), text);
	return d;
}

/** A fake SettingsManager that reads the compaction block of the settings file in the agent dir. */
const fileSettings = (dir: string) => ({
	create: () => ({
		getCompactionSettings: (model: any) => {
			let block: any;
			try {
				block = readJson(join(dir, "settings.json")).compaction;
			} catch {
				block = undefined;
			}
			if (!block) return { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };
			return { enabled: block.enabled !== false, ...blockValues(block, `${model.provider}/${model.id}`) };
		},
		getRetrySettings: () => ({}),
	}),
});

function context(dir: string, over: Record<string, unknown> = {}) {
	const notes: string[] = [];
	let reloads = 0;
	const ctx: any = {
		hasUI: true,
		ui: { notify: (message: string) => notes.push(message) },
		model: { provider: "anthropic", id: "claude-haiku-5-5", api: "anthropic-messages", contextWindow: 1_000_000 },
		modelRegistry: { getAll: () => MODELS.map((x) => ({ ...x, api: "anthropic-messages", name: x.id })) },
		cwd: dir,
		isProjectTrusted: () => false,
		getSystemPrompt: () => "x".repeat(88_000),
		reload: async () => {
			reloads++;
		},
		...over,
	};
	return { ctx, notes, reloads: () => reloads };
}

function deps(dir: string, printed: string[] = []) {
	return {
		compact: async () => ({}),
		getSupportedThinkingLevels: () => ["off"],
		SettingsManager: fileSettings(dir),
		getAgentDir: () => dir,
		pkgDir: PKG,
		entryPath: join(PKG, "extensions/smart-compaction.ts"),
		now: () => new Date(2026, 11, 3, 10, 0, 0),
		print: (text: string) => printed.push(text),
	};
}

/** A state with each part on, as register() gives it after a successful load. */
const onState = (over: Partial<ExtensionState> = {}): ExtensionState => ({
	switches: { ...DEFAULT_SWITCHES },
	switchSources: { summary: "default", style: "default", trigger: "default", reasoning: "default", cachedSummary: "default" },
	policy: DEFAULT_POLICY,
	tool: "on",
	reasoning: newReasoningCounts(),
	cachedSummary: { mode: "on", cache: 0, fallback: 0 },
	...over,
});
/** A state where a variable sets one switch. */
const envState = (name: SwitchName, value: string, over: Partial<ExtensionState> = {}) => {
	const state = onState(over);
	return { ...state, switches: { ...state.switches, [name]: value }, switchSources: { ...state.switchSources, [name]: "env" } } as ExtensionState;
};
/** The trigger lines when no model has a valid window. */
const NO_MODEL = ["Context notes: none (no model with a valid window).", "compact_context: not available (no model with a valid window)."];

describe("status lines", () => {
	test("the line of the cached summary: on with counts, on without a fallback, and each reason when off", () => {
		const line = (cachedSummary: any) => cachedSummaryStatusLine(onState({ cachedSummary }));
		expect(line({ mode: "on", cache: 2, fallback: 1, lastReason: "the reply called a tool" })).toBe(
			"Cached summary: on (anthropic models with a cache price only). This session: 2 from the cache, 1 fallback to the pi summary. Last fallback: the reply called a tool.",
		);
		expect(line({ mode: "on", cache: 1, fallback: 2, lastReason: "blockImages is on" })).toBe(
			"Cached summary: on (anthropic models with a cache price only). This session: 1 from the cache, 2 fallbacks to the pi summary. Last fallback: blockImages is on.",
		);
		expect(line({ mode: "on", cache: 0, fallback: 0 })).toBe(
			"Cached summary: on (anthropic models with a cache price only). This session: 0 from the cache, 0 fallbacks to the pi summary.",
		);
		for (const reason of [
			"PI_SMART_COMPACTION_TRIGGER=off",
			"PI_SMART_COMPACTION_CACHED_SUMMARY=off",
			"PI_SMART_COMPACTION_SUMMARY=off",
			"the entry file gave no convertToLlm",
			"the cache share was below 50%",
			"a charged request failed (the reply called a tool)",
		]) {
			expect(line({ mode: "off", offReason: reason, cache: 1, fallback: 1, lastReason: "x" })).toBe(`Cached summary: off (${reason}).`);
		}
		// A state without the key: the counts are zero, as for the reasoning line.
		expect(line(undefined)).toBe(line({ mode: "on", cache: 0, fallback: 0 }));
	});

	const HAIKU = { provider: "anthropic", id: "claude-haiku-5-5", api: "anthropic-messages", contextWindow: 1_000_000 };
	/** The policy settings for HAIKU. pi compacts at 600,000 tokens. */
	const EFF = { enabled: true, reserveTokens: 400_001, keepRecentTokens: 40_000 };
	// No default values: an explicit undefined must stay undefined.
	const lines = (over: Partial<ExtensionState>, model: any, effective: any) => triggerStatusLines(onState(over), model, effective, DEFAULT_POLICY);

	test("trigger lines: the switch, no model, a window that is not valid, a virtual model, and compaction off", () => {
		const off = ["Context notes: off (PI_SMART_COMPACTION_TRIGGER=off).", "compact_context: off (PI_SMART_COMPACTION_TRIGGER=off)."];
		const offState = envState("trigger", "off", { tool: "off" });
		expect(triggerStatusLines(offState, HAIKU, EFF, DEFAULT_POLICY)).toEqual(off);
		// The first case that applies gives the lines.
		expect(triggerStatusLines(offState, undefined, undefined, DEFAULT_POLICY)).toEqual(off);
		// The file can set the switch too. The line names the file key.
		const fileState = { ...offState, switchSources: { ...offState.switchSources, trigger: "file" } } as ExtensionState;
		expect(triggerStatusLines(fileState, HAIKU, EFF, DEFAULT_POLICY)[0]).toBe('Context notes: off ("trigger": "off" in smart-compaction.json).');
		expect(lines({}, undefined, undefined)).toEqual(NO_MODEL);
		expect(lines({}, HAIKU, undefined)).toEqual(NO_MODEL);
		for (const contextWindow of [0, -1, 1.5, Number.NaN]) expect(lines({}, { ...HAIKU, contextWindow }, EFF)).toEqual(NO_MODEL);
		const virtual = { ...HAIKU, api: "pi-virtual" };
		expect(lines({}, { ...virtual, contextWindow: 0 }, EFF)).toEqual(NO_MODEL);
		expect(lines({}, virtual, EFF)).toEqual(["Context notes: none (virtual model).", "compact_context: not available (virtual model)."]);
		expect(lines({}, virtual, { ...EFF, enabled: false })).toEqual(lines({}, virtual, EFF));
		expect(lines({}, HAIKU, { ...EFF, enabled: false })).toEqual([
			"Context notes: off (automatic compaction is off).",
			"compact_context: not available (automatic compaction is off).",
		]);
	});

	test("trigger lines: the notes and the tool state at the threshold of pi", () => {
		expect(lines({}, HAIKU, EFF)).toEqual([
			"Context notes: 150,000 (15%), 250,000 (25%), 400,000 (40%).",
			"compact_context: on, minimum 150,000 tokens.",
		]);
		// Old settings: pi compacts at 200,000 tokens. Only the 150,000 note is below this threshold.
		expect(lines({}, HAIKU, { ...EFF, reserveTokens: 800_001 })).toEqual(["Context notes: 150,000 (15%).", "compact_context: on, minimum 150,000 tokens."]);
		// A 200,000 window: pi compacts at 150,000 tokens. Each note is below the floor. The minimum is half the threshold.
		const small = { ...HAIKU, contextWindow: 200_000 };
		const smallEff = { ...EFF, reserveTokens: 50_001 };
		expect(lines({}, small, smallEff)).toEqual([
			"Context notes: none for this window (a note must be at least 90,000 tokens and below the threshold).",
			"compact_context: on, minimum 75,000 tokens.",
		]);
		// The line gives the floor of the policy.
		expect(triggerStatusLines(onState(), small, smallEff, { ...DEFAULT_POLICY, noteFloor: 100_000 })[0]).toBe(
			"Context notes: none for this window (a note must be at least 100,000 tokens and below the threshold).",
		);
		expect(lines({ tool: "loading" }, HAIKU, EFF)[1]).toBe("compact_context: loading.");
		expect(lines({ tool: "not available", toolReason: "the compaction module of pi did not load: gone" }, HAIKU, EFF)[1]).toBe(
			"compact_context: not available (the compaction module of pi did not load: gone).",
		);
	});

	test("reasoning line: keep, zero counts, and counts with the reasons", () => {
		expect(reasoningStatusLine(envState("reasoning", "keep"))).toBe("Reasoning removal: off (PI_SMART_COMPACTION_REASONING=keep).");
		const zero =
			"Reasoning removal: on (anthropic-messages only). This session: 0 requests with a removal, 0 removed blocks, 0 extra markers, 0 sent unchanged.";
		expect(reasoningStatusLine(onState())).toBe(zero);
		// Without counts in the state, the counts are 0.
		expect(reasoningStatusLine(onState({ reasoning: undefined }))).toBe(zero);
		const reasoning = { requests: 2, removedBlocks: 7, markers: 2, unchanged: { "no assistant message": 2, error: 1 } };
		expect(reasoningStatusLine(onState({ reasoning }))).toBe(
			"Reasoning removal: on (anthropic-messages only). This session: 2 requests with a removal, 7 removed blocks, 2 extra markers, 3 sent unchanged (error: 1, no assistant message: 2).",
		);
		// Large counts get en-US separators.
		const large = { requests: 1_500, removedBlocks: 12_345, markers: 1_000, unchanged: { "marker limit": 2_000 } };
		expect(reasoningStatusLine(onState({ reasoning: large }))).toBe(
			"Reasoning removal: on (anthropic-messages only). This session: 1,500 requests with a removal, 12,345 removed blocks, 1,000 extra markers, 2,000 sent unchanged (marker limit: 2,000).",
		);
	});
});

test("status: version, summary, reasoning, model values, notes, tool, cached summary, and registry", () => {
	const dir = agentDir();
	const lines = runStatus(context(dir).ctx, deps(dir), onState({ cachedSummary: { mode: "on", cache: 3, fallback: 0 } }));
	const text = lines.join("\n");
	expect(lines[0]).toBe(`smart-compaction ${VERSION}`);
	for (const s of [
		"Summary instructions: on",
		"Reasoning removal: on",
		"anthropic/claude-haiku-5-5",
		"Compaction: on, starts at 600,000 tokens (60% of the window; threshold 600,000), reserveTokens 400,001, keepRecentTokens 40,000.",
		"Drift: none.",
		"Context notes: 150,000 (15%), 250,000 (25%), 400,000 (40%).",
		"compact_context: on, minimum 150,000 tokens.",
		"Cached summary: on (anthropic models with a cache price only). This session: 3 from the cache, 0 fallbacks to the pi summary.",
		"Registry: 2 models, 0 with drift",
	]) {
		expect(text).toContain(s);
	}
	// The two trigger lines and the cached-summary line follow the Drift line.
	const at = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
	expect([at("Context notes:"), at("compact_context:"), at("Cached summary:")]).toEqual([at("Drift:") + 1, at("Drift:") + 2, at("Drift:") + 3]);
});

test("status: old settings give the start of pi, its percent of the window, and only the notes below the threshold of pi", () => {
	// apply did not run. pi compacts at 200,000 tokens for each model.
	const compaction = { enabled: true, reserveTokens: 800_001, keepRecentTokens: 40_000, modelOverrides: {} };
	const dir = agentDir(JSON.stringify({ compaction }));
	const lines = runStatus(context(dir).ctx, deps(dir), onState());
	const at = lines.findIndex((line) => line.startsWith("Compaction:"));
	expect(lines[at]).toBe("Compaction: on, starts at 200,000 tokens (20% of the window; threshold 600,000), reserveTokens 800,001, keepRecentTokens 40,000.");
	expect(lines[at + 1]).toStartWith("Drift: smart-compaction: Compaction for anthropic/claude-haiku-5-5 starts at 200,000 tokens.");
	expect(lines.slice(at + 2, at + 4)).toEqual(["Context notes: 150,000 (15%).", "compact_context: on, minimum 150,000 tokens."]);
});

test("status: with no model, the trigger lines follow the model line", () => {
	const dir = agentDir();
	const lines = runStatus(context(dir, { model: undefined }).ctx, deps(dir), onState());
	const at = lines.indexOf("Model: none selected.");
	expect(at).toBeGreaterThan(0);
	expect(lines.slice(at + 1, at + 4)).toEqual([...NO_MODEL, cachedSummaryStatusLine(onState())]);
});

test("the command: registered, and a bad argument gives the usage line", async () => {
	const pi = fakePi();
	const dir = agentDir();
	register(pi, { ...deps(dir), env: {} });
	const command = pi.commands["smart-compaction"];
	expect(typeof command.description).toBe("string");
	const { ctx, notes } = context(dir);
	await command.handler("bogus", ctx);
	expect(notes[0]).toContain(USAGE);
	expect(USAGE).toBe("Usage: /smart-compaction [status | details | apply [--yes] | reset [--yes]]");
});

test("the command waits for the load of the tool, so that the status never shows loading", async () => {
	const pi = fakePi();
	const dir = agentDir();
	// The loader resolves after a timer. Thus the load did not end when the command starts.
	const loadPrepareCompaction = () => new Promise<any>((resolve) => setTimeout(() => resolve(() => undefined), 20));
	const state = register(pi, { ...deps(dir), env: {}, loadPrepareCompaction });
	expect(state.tool).toBe("loading");
	const { ctx, notes } = context(dir);
	await pi.commands["smart-compaction"].handler("status", ctx);
	expect(notes[0]).toContain("compact_context: on");
	expect(notes[0]).not.toContain("loading");
});

test("the command: the switches turn the context notes, the tool, and the reasoning removal off", async () => {
	const pi = fakePi();
	const dir = agentDir();
	const env = { PI_SMART_COMPACTION_TRIGGER: "off", PI_SMART_COMPACTION_REASONING: "keep" };
	register(pi, { ...deps(dir), env });
	const { ctx, notes } = context(dir);
	await pi.commands["smart-compaction"].handler("status", ctx);
	for (const line of [
		"Reasoning removal: off (PI_SMART_COMPACTION_REASONING=keep).",
		"Context notes: off (PI_SMART_COMPACTION_TRIGGER=off).",
		"compact_context: off (PI_SMART_COMPACTION_TRIGGER=off).",
	]) {
		expect(notes[0]).toContain(line);
	}
});
