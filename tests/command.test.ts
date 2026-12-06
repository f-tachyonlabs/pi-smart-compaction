import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USAGE, cachedSummaryStatusLine, reasoningStatusLine, runDetails, runStatus, triggerStatusLines } from "../lib/command.ts";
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

test("details: version, summary, reasoning, model values, notes, tool, cached summary, and registry", () => {
	const dir = agentDir();
	const lines = runDetails(context(dir).ctx, deps(dir), onState({ cachedSummary: { mode: "on", cache: 3, fallback: 0 } }));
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

test("details: old settings give the start of pi, its percent of the window, and only the notes below the threshold of pi", () => {
	// apply did not run. pi compacts at 200,000 tokens for each model.
	const compaction = { enabled: true, reserveTokens: 800_001, keepRecentTokens: 40_000, modelOverrides: {} };
	const dir = agentDir(JSON.stringify({ compaction }));
	const lines = runDetails(context(dir).ctx, deps(dir), onState());
	const at = lines.findIndex((line) => line.startsWith("Compaction:"));
	expect(lines[at]).toBe("Compaction: on, starts at 200,000 tokens (20% of the window; threshold 600,000), reserveTokens 800,001, keepRecentTokens 40,000.");
	expect(lines[at + 1]).toStartWith("Drift: smart-compaction: Compaction for anthropic/claude-haiku-5-5 starts at 200,000 tokens.");
	expect(lines.slice(at + 2, at + 4)).toEqual(["Context notes: 150,000 (15%).", "compact_context: on, minimum 150,000 tokens."]);
});

test("details: with no model, the trigger lines follow the model line", () => {
	const dir = agentDir();
	const lines = runDetails(context(dir, { model: undefined }).ctx, deps(dir), onState());
	const at = lines.indexOf("Model: none selected.");
	expect(at).toBeGreaterThan(0);
	expect(lines.slice(at + 1, at + 4)).toEqual([...NO_MODEL, cachedSummaryStatusLine(onState())]);
});

describe("short status and details", () => {
	const { writeState } = require("../lib/state.ts");
	const OPT_IN = { version: "0.1.0", time: "2026-12-05T10:00:00.000Z", policy: DEFAULT_POLICY, changes: [] };
	/** Old settings: pi compacts at 983,617 tokens for the 1M model. */
	const OLD_SETTINGS = JSON.stringify({ compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 } });

	test("no opt-in: two lines, the parts that are on, and the apply hint", () => {
		const dir = agentDir(OLD_SETTINGS);
		expect(runStatus(context(dir).ctx, deps(dir), onState())).toEqual([
			`smart-compaction ${VERSION}: on for anthropic/claude-haiku-5-5 (plain summary, context notes, compact_context, cached summary, reasoning removal).`,
			"Threshold: pi default, 983,617 tokens. Run /smart-compaction apply to opt in to the 60% threshold.",
		]);
	});

	test("a part that is off is left out; the STE style and summary off have their own words", () => {
		const dir = agentDir(OLD_SETTINGS);
		const off = envState("trigger", "off", { tool: "off", cachedSummary: { mode: "off", offReason: "x", cache: 0, fallback: 0 } });
		const ste = { ...off, switches: { ...off.switches, style: "ste" } } as ExtensionState;
		expect(runStatus(context(dir).ctx, deps(dir), ste)[0]).toBe(`smart-compaction ${VERSION}: on for anthropic/claude-haiku-5-5 (STE summary, reasoning removal).`);
		const noSummary = envState("summary", "off", { cachedSummary: { mode: "off", offReason: "x", cache: 0, fallback: 0 } });
		expect(runStatus(context(dir).ctx, deps(dir), noSummary)[0]).toBe(
			`smart-compaction ${VERSION}: on for anthropic/claude-haiku-5-5 (summary off, context notes, compact_context, reasoning removal).`,
		);
	});

	test("no model: line 1 says so", () => {
		const dir = agentDir(OLD_SETTINGS);
		const lines = runStatus(context(dir, { model: undefined }).ctx, deps(dir), onState());
		expect(lines[0]).toBe(`smart-compaction ${VERSION}: on for no model selected (plain summary, context notes, compact_context, cached summary, reasoning removal).`);
		expect(lines).toHaveLength(2);
		expect(lines[1]).toBe("Threshold: no model selected. Run /smart-compaction apply to opt in to the 60% threshold.");
	});

	test("opt-in and no drift: the threshold of the policy", () => {
		const dir = agentDir();
		writeState(dir, OPT_IN);
		expect(runStatus(context(dir).ctx, deps(dir), onState())[1]).toBe("Threshold: 600,000 tokens (60% of the window), smart-compaction policy.");
	});

	test("opt-in and drift, or a changed policy: the line says to run apply", () => {
		const dir = agentDir(OLD_SETTINGS);
		writeState(dir, OPT_IN);
		expect(runStatus(context(dir).ctx, deps(dir), onState())[1]).toBe("Threshold: 983,617 tokens. It differs from the policy: run /smart-compaction apply.");
		const same = agentDir();
		writeState(same, { ...OPT_IN, policy: { ...DEFAULT_POLICY, ceilingPercent: 55 } });
		expect(runStatus(context(same).ctx, deps(same), onState())[1]).toBe("Threshold: 600,000 tokens. It differs from the policy: run /smart-compaction apply.");
	});

	test("another package: a third line", () => {
		const dir = agentDir(OLD_SETTINGS);
		const lines = runStatus(context(dir).ctx, deps(dir), onState({ otherPackages: ["npm:pi-cached-compaction"] }));
		expect(lines).toHaveLength(3);
		expect(lines[2]).toBe("Other packages may also change compaction: npm:pi-cached-compaction.");
	});

	test("details: each switch with its source, the opt-in line, and the other packages", () => {
		const dir = agentDir();
		const state = onState({ otherPackages: ["npm:x"] });
		const fromFile = { ...state, switches: { ...state.switches, style: "ste" }, switchSources: { ...state.switchSources, style: "file" } } as ExtensionState;
		const lines = runDetails(context(dir).ctx, deps(dir), fromFile);
		expect(lines).toContain("Switches: summary: on (default), style: ste (file), trigger: on (default), reasoning: remove (default), cachedSummary: on (default).");
		expect(lines).toContain("Opt-in: no. Run /smart-compaction apply to opt in.");
		expect(lines).toContain("Other packages may also change compaction: npm:x.");
		writeState(dir, OPT_IN);
		expect(runDetails(context(dir).ctx, deps(dir), fromFile)).toContain("Opt-in: apply ran at 2026-12-05T10:00:00.000Z (version 0.1.0).");
	});

	test("the command: no argument and status give the short status; details gives the full list", async () => {
		const pi = fakePi();
		const dir = agentDir();
		register(pi, { ...deps(dir), env: {} });
		const { ctx, notes } = context(dir);
		await pi.commands["smart-compaction"].handler("", ctx);
		await pi.commands["smart-compaction"].handler("status", ctx);
		await pi.commands["smart-compaction"].handler("details", ctx);
		expect(notes[0].split("\n")).toHaveLength(2);
		expect(notes[1]).toBe(notes[0]);
		expect(notes[2]).toContain("Registry: 2 models");
	});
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
	await pi.commands["smart-compaction"].handler("details", ctx);
	expect(notes[0]).toContain("compact_context: on");
	expect(notes[0]).not.toContain("loading");
});

test("the command: the switches turn the context notes, the tool, and the reasoning removal off", async () => {
	const pi = fakePi();
	const dir = agentDir();
	const env = { PI_SMART_COMPACTION_TRIGGER: "off", PI_SMART_COMPACTION_REASONING: "keep" };
	register(pi, { ...deps(dir), env });
	const { ctx, notes } = context(dir);
	await pi.commands["smart-compaction"].handler("details", ctx);
	for (const line of [
		"Reasoning removal: off (PI_SMART_COMPACTION_REASONING=keep).",
		"Context notes: off (PI_SMART_COMPACTION_TRIGGER=off).",
		"compact_context: off (PI_SMART_COMPACTION_TRIGGER=off).",
	]) {
		expect(notes[0]).toContain(line);
	}
});

// apply and reset. The fakes use the real settings file, the real lock, and a fake confirm dialog.
describe("apply and reset", () => {
	const { runApply, runReset } = require("../lib/command.ts");
	const { readState, STATE_FILE } = require("../lib/state.ts");
	const { existsSync, readdirSync } = require("node:fs");
	const NOW = new Date(2026, 11, 3, 10, 0, 0);
	const settingsPath = (dir: string) => join(dir, "settings.json");
	const backupFiles = (dir: string) => (existsSync(join(dir, "backups")) ? (readdirSync(join(dir, "backups")) as string[]).sort() : []);

	/** A context with a UI. answer is the reply of the confirm dialog; before runs inside the dialog. */
	function uiContext(dir: string, options: { answer?: boolean; before?: () => void; models?: any[] } = {}) {
		const notes: Array<[string, string]> = [];
		const confirms: Array<[string, string]> = [];
		let reloads = 0;
		const models = options.models ?? MODELS.map((x) => ({ ...x, api: "anthropic-messages", name: x.id }));
		const ctx: any = {
			hasUI: true,
			ui: {
				notify: (message: string, type: string) => notes.push([message, type]),
				confirm: async (title: string, message: string) => {
					confirms.push([title, message]);
					options.before?.();
					return options.answer ?? true;
				},
			},
			model: { provider: "anthropic", id: "claude-haiku-5-5", api: "anthropic-messages", contextWindow: 1_000_000 },
			modelRegistry: { getAll: () => models },
			cwd: dir,
			isProjectTrusted: () => false,
			reload: async () => {
				reloads++;
			},
		};
		return { ctx, notes, confirms, reloads: () => reloads };
	}

	/** A context without a UI, as in print mode. */
	function printContext(dir: string) {
		return { ...uiContext(dir), ctx: { ...uiContext(dir).ctx, hasUI: false, ui: undefined } };
	}

	function applyDeps(dir: string) {
		const out: string[] = [];
		const err: string[] = [];
		const exitCodes: number[] = [];
		const d = {
			...deps(dir, out),
			now: () => NOW,
			printErr: (text: string) => err.push(text),
			setExitCode: (code: number) => exitCodes.push(code),
		};
		return { d, out, err, exitCodes };
	}

	/** The state of register() for an agent dir, with the merged policy. */
	const stateFor = (dir: string) => register(fakePi(), { ...deps(dir), env: {} });

	const OLD = { packages: ["x"], compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }, theme: "dark" };

	test("UI, Yes: the write, a backup, a change file, the state file, and one reload", async () => {
		const dir = agentDir(JSON.stringify(OLD, null, 2));
		const { ctx, notes, confirms, reloads } = uiContext(dir);
		const { d } = applyDeps(dir);
		const lines = await runApply([], ctx, d, stateFor(dir));
		const settings = readJson(settingsPath(dir));
		expect(settings.compaction).toEqual({ ...buildCompactionBlock(MODELS), enabled: true });
		expect(Object.keys(settings)).toEqual(["packages", "compaction", "theme"]);
		expect(backupFiles(dir)).toEqual(["settings.json.20261203-100000.smart-compaction", "settings.json.smart-compaction-changes-20261203-100000.txt"]);
		expect(confirms).toHaveLength(1);
		expect(confirms[0][0]).toBe("Apply the smart-compaction threshold?");
		const state = readState(dir).state;
		expect(state.policy).toEqual(DEFAULT_POLICY);
		expect(state.version).toBe(VERSION);
		expect(state.time).toBe(NOW.toISOString());
		expect(state.changes).toContainEqual({ model: null, field: "reserveTokens", old: 16_384, new: 32_769 });
		expect(reloads()).toBe(1);
		expect(lines.join("\n")).toContain(`Backup: ${join(dir, "backups", "settings.json.20261203-100000.smart-compaction")}.`);
		// This fake reload starts no new instance, so the old ctx shows the lines (see the tests of the stale ctx below).
		expect(lines.at(-1)).toBe("Run /reload to use the new values.");
		expect(notes.at(-1)?.[1]).toBe("info");
	});

	test("the confirm text: the threshold before and after, the counts, the changed values, and the change file", async () => {
		const dir = agentDir(JSON.stringify(OLD));
		const { ctx, confirms } = uiContext(dir);
		await runApply([], ctx, applyDeps(dir).d, stateFor(dir));
		const message = confirms[0][1];
		expect(message).toContain("anthropic/claude-haiku-5-5: compaction starts at 983,617 tokens now, and at 600,000 tokens after the change.");
		expect(message).toContain("Changes: 3 new, 2 changed, 0 removed.");
		expect(message).toContain("(all models) reserveTokens: 16,384 → 32,769");
		expect(message).toContain(`Full list: ${join(dir, "backups", "settings.json.smart-compaction-changes-20261203-100000.txt")}`);
	});

	test("UI, No: no write, no backup, no state file", async () => {
		const text = JSON.stringify(OLD);
		const dir = agentDir(text);
		const { ctx, reloads } = uiContext(dir, { answer: false });
		const lines = await runApply([], ctx, applyDeps(dir).d, stateFor(dir));
		expect(lines).toEqual(["Nothing changed."]);
		expect(readFileSync(settingsPath(dir), "utf8")).toBe(text);
		expect(existsSync(join(dir, STATE_FILE))).toBe(false);
		expect(backupFiles(dir).some((f: string) => f.endsWith(".smart-compaction"))).toBe(false);
		expect(reloads()).toBe(0);
	});

	test("1,700 models: the dialog has at most 20 value lines, the counts, and the path; the change file has each change", async () => {
		const many = Array.from({ length: 1_700 }, (_, i) => ({ provider: "p", id: `m${String(i).padStart(4, "0")}`, contextWindow: 1_000_000, api: "x", name: "x" }));
		const overrides = Object.fromEntries(many.map((m) => [`p/${m.id}`, { reserveTokens: 1_000 }]));
		const dir = agentDir(JSON.stringify({ compaction: { reserveTokens: 16_384, keepRecentTokens: 20_000, modelOverrides: overrides } }));
		const { ctx, confirms } = uiContext(dir, { models: many });
		await runApply([], ctx, applyDeps(dir).d, stateFor(dir));
		const message = confirms[0][1];
		const valueLines = message.split("\n").filter((line: string) => line.includes(" → "));
		expect(valueLines).toHaveLength(20);
		expect(message).toContain("and 1,682 more.");
		const changeFile = join(dir, "backups", "settings.json.smart-compaction-changes-20261203-100000.txt");
		expect(message).toContain(`Full list: ${changeFile}`);
		expect(readFileSync(changeFile, "utf8").trim().split("\n")).toHaveLength(1_702);
	});

	test("no UI and no --yes: no write; stdout has each change and the --yes command, and the exit code stays 0", async () => {
		const text = JSON.stringify(OLD);
		const dir = agentDir(text);
		const { d, out, err, exitCodes } = applyDeps(dir);
		await runApply([], printContext(dir).ctx, d, stateFor(dir));
		expect(readFileSync(settingsPath(dir), "utf8")).toBe(text);
		const printed = out.join("");
		expect(printed).toContain("(all models) reserveTokens: 16,384 → 32,769");
		expect(printed.trimEnd()).toEndWith("(SC_NEEDS_YES)");
		expect(printed).toContain("Run /smart-compaction apply --yes to write these changes.");
		expect([err, exitCodes]).toEqual([[], []]);
		expect(existsSync(join(dir, STATE_FILE))).toBe(false);
	});

	test("no UI and --yes: the write; stdout lists each change; no reload", async () => {
		const dir = agentDir(JSON.stringify(OLD));
		const { d, out } = applyDeps(dir);
		const p = printContext(dir);
		await runApply(["--yes"], p.ctx, d, stateFor(dir));
		expect(readJson(settingsPath(dir)).compaction.reserveTokens).toBe(32_769);
		expect(out.join("")).toContain("(all models) reserveTokens: 16,384 → 32,769");
		expect(p.reloads()).toBe(0);
	});

	test("a settings.json that does not parse: a warning with the UI; stderr and exit code 1 in print mode (X8)", async () => {
		const dir = agentDir("{ nope");
		const ui = uiContext(dir);
		await runApply([], ui.ctx, applyDeps(dir).d, stateFor(dir));
		expect(ui.notes).toHaveLength(1);
		expect(ui.notes[0][1]).toBe("warning");
		expect(ui.notes[0][0]).toContain("(SC_SETTINGS_PARSE)");
		expect(ui.notes[0][0]).toEndWith("Nothing changed.");
		const { d, out, err, exitCodes } = applyDeps(dir);
		await runApply(["--yes"], printContext(dir).ctx, d, stateFor(dir));
		expect(out).toEqual([]);
		expect(err.join("")).toContain("(SC_SETTINGS_PARSE)");
		expect(exitCodes).toEqual([1]);
		expect(readFileSync(settingsPath(dir), "utf8")).toBe("{ nope");
	});

	test("a change of the file during the dialog: SC_SETTINGS_CHANGED, the file stays, and no state file", async () => {
		const dir = agentDir(JSON.stringify(OLD));
		const edited = JSON.stringify({ ...OLD, compaction: { ...OLD.compaction, keepRecentTokens: 1 } });
		const { ctx, notes } = uiContext(dir, { before: () => writeFileSync(settingsPath(dir), edited) });
		await runApply([], ctx, applyDeps(dir).d, stateFor(dir));
		expect(readFileSync(settingsPath(dir), "utf8")).toBe(edited);
		expect(notes.at(-1)?.[0]).toContain("(SC_SETTINGS_CHANGED)");
		expect(notes.at(-1)?.[1]).toBe("warning");
		expect(existsSync(join(dir, STATE_FILE))).toBe(false);
	});

	test("a missing settings.json: apply makes it, without a backup", async () => {
		const dir = tmpDir();
		const { ctx } = uiContext(dir);
		const lines = await runApply([], ctx, applyDeps(dir).d, stateFor(dir));
		// apply never adds "enabled". pi's default is on.
		const { enabled: _, ...withoutEnabled } = buildCompactionBlock(MODELS);
		expect(readJson(settingsPath(dir)).compaction).toEqual(withoutEnabled);
		expect(lines.join("\n")).toContain("Backup: none (settings.json did not exist).");
	});

	test("no change: the up-to-date line, no dialog, and a state file", async () => {
		const dir = agentDir();
		const { ctx, confirms, reloads } = uiContext(dir);
		const lines = await runApply([], ctx, applyDeps(dir).d, stateFor(dir));
		expect(lines).toEqual(["Up to date: settings.json already has the policy values."]);
		expect(confirms).toEqual([]);
		expect(reloads()).toBe(0);
		expect(readState(dir).state.changes).toEqual([]);
	});

	test("a second apply after a policy change keeps the first old value in the state file", async () => {
		const dir = agentDir(JSON.stringify(OLD));
		await runApply([], uiContext(dir).ctx, applyDeps(dir).d, stateFor(dir));
		writeFileSync(join(dir, "smart-compaction.json"), JSON.stringify({ responseReserve: 30_000 }));
		await runApply([], uiContext(dir).ctx, applyDeps(dir).d, stateFor(dir));
		const state = readState(dir).state;
		expect(state.changes.find((c: any) => c.model === null && c.field === "reserveTokens")).toEqual({ model: null, field: "reserveTokens", old: 16_384, new: 30_001 });
		expect(state.policy.responseReserve).toBe(30_000);
	});

	test("reset after apply: the old values come back, a value that the user changed stays, and the state file goes away", async () => {
		const key = "openrouter/anthropic/claude-x.y";
		const models = [...MODELS, m("openrouter", "anthropic/claude-x.y", 1_000_000)].map((x) => ({ ...x, api: "x", name: x.id }));
		const original = { ...OLD, compaction: { ...OLD.compaction, modelOverrides: { [key]: { reserveTokens: 1_000, mine: true } } } };
		const dir = agentDir(JSON.stringify(original));
		await runApply([], uiContext(dir, { models }).ctx, applyDeps(dir).d, stateFor(dir));
		// The user changes one value after apply.
		const after = readJson(settingsPath(dir));
		after.compaction.keepRecentTokens = 12_345;
		writeFileSync(settingsPath(dir), JSON.stringify(after));
		const ui = uiContext(dir, { models });
		const lines = await runReset([], ui.ctx, applyDeps(dir).d, stateFor(dir));
		expect(ui.confirms[0][0]).toBe("Reset the smart-compaction threshold?");
		const back = readJson(settingsPath(dir)).compaction;
		expect(back).toEqual({ ...original.compaction, keepRecentTokens: 12_345 });
		expect(lines).toContain("Skipped (changed after apply): (all models) keepRecentTokens: 20,000 → 40,000");
		expect(existsSync(join(dir, STATE_FILE))).toBe(false);
		expect(ui.reloads()).toBe(1);
	});

	test("a state file that is not valid: apply and reset stop with SC_STATE_FILE, and nothing changes", async () => {
		const text = JSON.stringify(OLD);
		const dir = agentDir(text);
		writeFileSync(join(dir, STATE_FILE), "{ nope");
		for (const run of [runApply, runReset]) {
			const ui = uiContext(dir);
			await run([], ui.ctx, applyDeps(dir).d, stateFor(dir));
			expect(ui.notes[0][1]).toBe("warning");
			expect(ui.notes[0][0]).toContain("(SC_STATE_FILE)");
			expect(ui.confirms).toEqual([]);
		}
		expect(readFileSync(settingsPath(dir), "utf8")).toBe(text);
	});

	test("reset without a state file: SC_NO_STATE as info, and exit code 0", async () => {
		const dir = agentDir();
		const { d, out, exitCodes } = applyDeps(dir);
		await runReset(["--yes"], printContext(dir).ctx, d, stateFor(dir));
		expect(out.join("").trimEnd()).toEndWith("(SC_NO_STATE)");
		expect(exitCodes).toEqual([]);
	});

	test("reset puts back an old value that is not a number", async () => {
		const original = { ...OLD, compaction: { ...OLD.compaction, reserveTokens: "16k" } };
		const dir = agentDir(JSON.stringify(original));
		const first = uiContext(dir);
		await runApply([], first.ctx, applyDeps(dir).d, stateFor(dir));
		expect(readJson(settingsPath(dir)).compaction.reserveTokens).toBe(32_769);
		// pi stops with an error on a value that is not a whole number. The threshold line says so, and shows no NaN.
		expect(first.confirms[0][1]).toContain('anthropic/claude-haiku-5-5: pi cannot read reserveTokens "16k" now, and compaction starts at 600,000 tokens after the change.');
		await runApply([], uiContext(dir).ctx, applyDeps(dir).d, stateFor(dir));
		const ui = uiContext(dir);
		await runReset([], ui.ctx, applyDeps(dir).d, stateFor(dir));
		expect(ui.confirms).toHaveLength(1);
		expect(ui.confirms[0][1]).toContain('(all models) reserveTokens: 32,769 → "16k"');
		expect(ui.confirms[0][1]).toContain('compaction starts at 600,000 tokens now, and pi cannot read reserveTokens "16k" after the change.');
		expect(first.confirms[0][1] + ui.confirms[0][1]).not.toContain("NaN");
		expect(readJson(settingsPath(dir)).compaction).toEqual(original.compaction);
	});

	test("an explicit null: apply lists it as null and replaces it; reset puts back null, not an absent field", async () => {
		// pi stops with an error on an explicit null, as on "16k" (settings-manager.js). Thus null is a value, not an absent field.
		const haiku = "anthropic/claude-haiku-5-5";
		const original = { ...OLD, compaction: { ...OLD.compaction, reserveTokens: null, modelOverrides: { [haiku]: { keepRecentTokens: null } } } };
		const dir = agentDir(JSON.stringify(original));
		const first = uiContext(dir);
		await runApply([], first.ctx, applyDeps(dir).d, stateFor(dir));
		const applied = readJson(settingsPath(dir)).compaction;
		expect(applied.reserveTokens).toBe(32_769);
		// The policy wants no keepRecentTokens override for this model, so apply deletes the null.
		expect(applied.modelOverrides[haiku]).toEqual({ reserveTokens: 400_001 });
		const message = first.confirms[0][1];
		expect(message).toContain("(all models) reserveTokens: null → 32,769");
		expect(message).toContain(`${haiku} keepRecentTokens: null → absent`);
		expect(message).toContain("Changes: 3 new, 2 changed, 1 removed.");
		expect(message).toContain("pi cannot read reserveTokens null now, and compaction starts at 600,000 tokens after the change.");
		const ui = uiContext(dir);
		await runReset([], ui.ctx, applyDeps(dir).d, stateFor(dir));
		expect(ui.confirms[0][1]).toContain("(all models) reserveTokens: 32,769 → null");
		// The dialog counts a new value (absent → null) and lists only existing values. The change file has each line.
		expect(ui.confirms[0][1]).toContain("Changes: 1 new, 2 changed, 3 removed.");
		const changeFile = join(dir, "backups", "settings.json.smart-compaction-changes-20261203-100000-2.txt");
		expect(readFileSync(changeFile, "utf8")).toContain(`${haiku} keepRecentTokens: absent → null`);
		expect(ui.confirms[0][1]).toContain("pi cannot read reserveTokens null after the change.");
		expect(readJson(settingsPath(dir)).compaction).toEqual(original.compaction);
	});

	test("a state file of 0.1.1 (no null marks): old null still means an absent field, so reset deletes the field", async () => {
		const dir = agentDir(JSON.stringify({ compaction: { reserveTokens: 32_769 } }));
		const change = { model: null, field: "reserveTokens", old: null, new: 32_769 };
		writeFileSync(join(dir, STATE_FILE), JSON.stringify({ version: "0.1.1", time: "t", policy: DEFAULT_POLICY, changes: [change] }));
		await runReset([], uiContext(dir).ctx, applyDeps(dir).d, stateFor(dir));
		expect(readJson(settingsPath(dir)).compaction).toEqual({});
	});

	test("reset skips a value that the user set to null after apply", async () => {
		const dir = agentDir(JSON.stringify(OLD));
		const models = [m("p", "small", 100_000)].map((x) => ({ ...x, api: "x", name: x.id }));
		await runApply([], uiContext(dir, { models }).ctx, applyDeps(dir).d, stateFor(dir));
		const after = readJson(settingsPath(dir));
		// apply removed nothing here; the user then writes null where apply wrote a number.
		after.compaction.keepRecentTokens = null;
		writeFileSync(settingsPath(dir), JSON.stringify(after));
		const lines = await runReset([], uiContext(dir, { models }).ctx, applyDeps(dir).d, stateFor(dir));
		expect(lines).toContain("Skipped (changed after apply): (all models) keepRecentTokens: 20,000 → 40,000");
		expect(readJson(settingsPath(dir)).compaction.keepRecentTokens).toBeNull();
	});

	test("print mode, reset --yes: stdout lists each skipped value one time, with no cap", async () => {
		const { dir, apply } = skippedSetup(manyModels);
		await apply();
		const after = readJson(settingsPath(dir));
		for (const key of Object.keys(after.compaction.modelOverrides)) after.compaction.modelOverrides[key] = { reserveTokens: 1, keepRecentTokens: 2 };
		writeFileSync(settingsPath(dir), JSON.stringify(after));
		const { d, out } = applyDeps(dir);
		const p = printContext(dir);
		p.ctx.modelRegistry = { getAll: () => manyModels };
		await runReset(["--yes"], p.ctx, d, stateFor(dir));
		const printed = out.join("").split("\n");
		expect(printed.filter((line: string) => line.startsWith("Skipped"))).toHaveLength(30);
		expect(new Set(printed.filter((line: string) => line.startsWith("Skipped"))).size).toBe(30);
		expect(printed.some((line: string) => line.startsWith("and ") && line.endsWith(" more."))).toBe(false);
		expect(readJson(settingsPath(dir)).compaction.reserveTokens).toBe(16_384);
	});

	test("print mode, reset with nothing to put back: stdout lists each skipped value, with no cap", async () => {
		const { dir, apply } = skippedSetup(manyModels);
		await apply();
		const after = readJson(settingsPath(dir));
		after.compaction = { reserveTokens: 7, keepRecentTokens: 8 };
		writeFileSync(settingsPath(dir), JSON.stringify(after));
		const { d, out } = applyDeps(dir);
		await runReset(["--yes"], printContext(dir).ctx, d, stateFor(dir));
		const printed = out.join("").split("\n");
		expect(printed.filter((line: string) => line.startsWith("Skipped"))).toHaveLength(32);
		expect(printed.some((line: string) => line.startsWith("and ") && line.endsWith(" more."))).toBe(false);
	});

	/** settings.json after apply, with each value that apply wrote changed by hand: reset skips each one. */
	function skippedSetup(models: any[]) {
		const dir = agentDir(JSON.stringify(OLD));
		return { dir, apply: () => runApply([], uiContext(dir, { models }).ctx, applyDeps(dir).d, stateFor(dir)) };
	}
	const manyModels = Array.from({ length: 30 }, (_, i) => ({ provider: "p", id: `m${String(i).padStart(2, "0")}`, contextWindow: 1_000_000, api: "x", name: "x" }));

	test("reset with 30 skipped values and two values to put back: at most 20 skipped lines, and the change file has each one", async () => {
		const { dir, apply } = skippedSetup(manyModels);
		await apply();
		const after = readJson(settingsPath(dir));
		for (const key of Object.keys(after.compaction.modelOverrides)) after.compaction.modelOverrides[key] = { reserveTokens: 1, keepRecentTokens: 2 };
		writeFileSync(settingsPath(dir), JSON.stringify(after));
		const ui = uiContext(dir, { models: manyModels });
		const lines = await runReset([], ui.ctx, applyDeps(dir).d, stateFor(dir));
		const message = ui.confirms[0][1];
		expect(message.split("\n").filter((line: string) => line.startsWith("Skipped"))).toHaveLength(20);
		expect(message).toContain("and 10 more.");
		expect(lines.filter((line: string) => line.startsWith("Skipped"))).toHaveLength(20);
		// The change file of reset is the second one of the same second.
		const changeFile = "settings.json.smart-compaction-changes-20261203-100000-2.txt";
		expect(message).toContain(join(dir, "backups", changeFile));
		const fileLines = readFileSync(join(dir, "backups", changeFile), "utf8").trim().split("\n");
		expect(fileLines.filter((line: string) => line.startsWith("Skipped"))).toHaveLength(30);
	});

	test("reset with 32 skipped values and nothing to put back: at most 20 skipped lines, the path of the full list, and no state file", async () => {
		const { dir, apply } = skippedSetup(manyModels);
		await apply();
		const after = readJson(settingsPath(dir));
		after.compaction = { reserveTokens: 7, keepRecentTokens: 8 };
		writeFileSync(settingsPath(dir), JSON.stringify(after));
		const ui = uiContext(dir, { models: manyModels });
		const lines = await runReset([], ui.ctx, applyDeps(dir).d, stateFor(dir));
		expect(ui.confirms).toEqual([]);
		expect(lines.filter((line: string) => line.startsWith("Skipped"))).toHaveLength(20);
		expect(lines).toContain("and 12 more.");
		const full = lines.find((line: string) => line.startsWith("Full list: ")) as string;
		expect(readFileSync(full.slice("Full list: ".length), "utf8").trim().split("\n")).toHaveLength(32);
		expect(existsSync(join(dir, STATE_FILE))).toBe(false);
	});

	test("reset when no record applies: no write, and the state file goes away", async () => {
		const dir = agentDir(JSON.stringify(OLD));
		await runApply([], uiContext(dir).ctx, applyDeps(dir).d, stateFor(dir));
		writeFileSync(settingsPath(dir), JSON.stringify(OLD));
		const ui = uiContext(dir);
		await runReset([], ui.ctx, applyDeps(dir).d, stateFor(dir));
		expect(ui.confirms).toEqual([]);
		expect(readJson(settingsPath(dir))).toEqual(OLD);
		expect(existsSync(join(dir, STATE_FILE))).toBe(false);
	});

	/**
	 * A context with a UI whose reload() acts as pi does: the old ctx becomes stale (each getter throws), and a new instance of
	 * the package gets session_start with reason "reload" and a new ctx. The result has the notes of the new ctx.
	 */
	function reloadingContext(dir: string, options: { answer?: boolean } = {}) {
		const old = uiContext(dir, options);
		let stale = false;
		const after = uiContext(dir);
		const ctx: any = new Proxy(old.ctx, {
			get(target, name) {
				if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
				return target[name];
			},
		});
		old.ctx.reload = async () => {
			stale = true;
			const pi = fakePi();
			register(pi, { ...deps(dir), env: {} });
			await pi.emit("session_start", { type: "session_start", reason: "reload" }, after.ctx);
		};
		return { ctx, old, after, makeStale: () => (stale = true) };
	}

	for (const sub of ["apply", "reset"] as const) {
		test(`${sub} with a UI: no use of the stale ctx after the reload; the new ctx shows the result`, async () => {
			const dir = agentDir(JSON.stringify(OLD));
			if (sub === "reset") await runApply([], uiContext(dir).ctx, applyDeps(dir).d, stateFor(dir));
			const r = reloadingContext(dir);
			const run = sub === "apply" ? runApply : runReset;
			const lines = await run([], r.ctx, applyDeps(dir).d, stateFor(dir));
			expect(readJson(settingsPath(dir)).compaction.reserveTokens).toBe(sub === "apply" ? 32_769 : 16_384);
			expect(r.old.notes).toEqual([]);
			const shown = r.after.notes.filter(([text]) => text.includes("Changed: "));
			expect(shown).toHaveLength(1);
			expect(shown[0][1]).toBe("info");
			expect(shown[0][0]).toEndWith("The session reloaded.");
			expect(lines.at(-1)).toBe("The session reloaded.");
		});
	}

	test("a reload that fails after pi made the ctx stale (pi shows 'Reload failed'): the UI object from before the reload shows the result", async () => {
		const dir = agentDir(JSON.stringify(OLD));
		const r = reloadingContext(dir);
		// As in interactive mode: pi makes the old ctx stale, the reload fails before a new instance starts, and pi catches the error.
		r.old.ctx.reload = async () => {
			r.makeStale();
		};
		const lines = await runApply([], r.ctx, applyDeps(dir).d, stateFor(dir));
		expect(readJson(settingsPath(dir)).compaction.reserveTokens).toBe(32_769);
		const shown = r.old.notes.filter(([text]) => text.includes("Changed: "));
		expect(shown).toHaveLength(1);
		expect(shown[0][1]).toBe("info");
		expect(shown[0][0]).toContain(`Backup: ${join(dir, "backups", "settings.json.20261203-100000.smart-compaction")}.`);
		expect(shown[0][0]).toEndWith("Run /reload to use the new values.");
		expect(lines.at(-1)).toBe("Run /reload to use the new values.");
	});

	test("a reload that does not start a new instance (an SDK host without command actions): the old ctx shows the result", async () => {
		const dir = agentDir(JSON.stringify(OLD));
		const ui = uiContext(dir);
		const lines = await runApply([], ui.ctx, applyDeps(dir).d, stateFor(dir));
		expect(ui.reloads()).toBe(1);
		expect(ui.notes).toHaveLength(1);
		expect(ui.notes[0][0]).toContain("Changed: ");
		expect(lines.at(-1)).toBe("Run /reload to use the new values.");
	});

	test("a failed write of the state file after the write of settings.json: SC_STATE_WRITE names the backup, and the session reloads", async () => {
		const dir = agentDir(JSON.stringify(OLD));
		// A folder in place of the temporary file makes the write of the state file fail.
		mkdirSync(join(dir, `.${STATE_FILE}.tmp-${process.pid}`));
		const r = reloadingContext(dir);
		const lines = await runApply([], r.ctx, applyDeps(dir).d, stateFor(dir));
		expect(readJson(settingsPath(dir)).compaction.reserveTokens).toBe(32_769);
		expect(existsSync(join(dir, STATE_FILE))).toBe(false);
		const text = lines.join("\n");
		expect(text).toContain(`Backup: ${join(dir, "backups", "settings.json.20261203-100000.smart-compaction")}.`);
		expect(text).toContain("reset cannot undo this apply");
		expect(text).toContain("(SC_STATE_WRITE)");
		const shown = r.after.notes.filter(([note]) => note.includes("(SC_STATE_WRITE)"));
		expect(shown.map(([, level]) => level)).toEqual(["warning"]);
		const dir2 = agentDir(JSON.stringify(OLD));
		const p = applyDeps(dir2);
		mkdirSync(join(dir2, `.${STATE_FILE}.tmp-${process.pid}`));
		await runApply(["--yes"], printContext(dir2).ctx, p.d, stateFor(dir2));
		expect(p.err.join("")).toContain("(SC_STATE_WRITE)");
		expect(p.exitCodes).toEqual([1]);
	});

	test("the command: apply and reset take --yes, and another argument gives the usage line", async () => {
		const pi = fakePi();
		const dir = agentDir(JSON.stringify(OLD));
		const { d, out } = applyDeps(dir);
		register(pi, { ...d, env: {} });
		await pi.commands["smart-compaction"].handler("apply --yes", printContext(dir).ctx);
		expect(readJson(settingsPath(dir)).compaction.reserveTokens).toBe(32_769);
		await pi.commands["smart-compaction"].handler("reset --yes", printContext(dir).ctx);
		expect(readJson(settingsPath(dir)).compaction.reserveTokens).toBe(16_384);
		await pi.commands["smart-compaction"].handler("apply --force", printContext(dir).ctx);
		expect(out.at(-1)).toBe(`${USAGE}\n`);
	});
});
