import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CODES, ScError, scText } from "../lib/codes.ts";
import { TRIGGER_FALLBACK } from "../lib/texts.ts";

const ROOT = join(import.meta.dir, "..");
const filesIn = (dir: string) => readdirSync(join(ROOT, dir)).map((name) => join(dir, name));

describe("codes", () => {
	test("scText: the package prefix, the problem, then the fix and the code on the last line", () => {
		expect(scText("SC_DRIFT", "x", "y")).toBe("smart-compaction: x\ny (SC_DRIFT)");
	});

	test("ScError carries the code and the fix, and its message is the scText", () => {
		const err = new ScError("SC_SETTINGS_LOCKED", "a", "b");
		expect(err).toBeInstanceOf(Error);
		expect(err.code).toBe("SC_SETTINGS_LOCKED");
		expect(err.fix).toBe("b");
		expect(err.message).toBe(scText("SC_SETTINGS_LOCKED", "a", "b"));
	});

	test("each code has a meaning and a fix", () => {
		for (const [code, entry] of Object.entries(CODES)) {
			expect([code, /^SC_[A-Z_]+$/.test(code), entry.meaning.length > 0, entry.fix.length > 0]).toEqual([code, true, true, true]);
		}
	});

	test("each SC_ code in lib/ and policy/ is a key of CODES", () => {
		const unknown: string[] = [];
		for (const file of [...filesIn("lib"), ...filesIn("policy")]) {
			for (const match of readFileSync(join(ROOT, file), "utf8").matchAll(/\bSC_[A-Z_]+\b/g)) {
				if (!(match[0] in CODES)) unknown.push(`${file}: ${match[0]}`);
			}
		}
		expect(unknown).toEqual([]);
	});

	test("each error result of compact_context ends with its code", () => {
		const expected: Record<string, string> = {
			errorTooSmall: "SC_TOOL_TOO_SMALL",
			errorRecentCompaction: "SC_TOOL_RECENT",
			errorAlreadyPlanned: "SC_TOOL_PLANNED",
			errorNotAvailable: "SC_TOOL_NOT_AVAILABLE",
			errorNoThreshold: "SC_TOOL_NO_THRESHOLD",
			nothingToCompact: "SC_TOOL_NOTHING",
			failure: "SC_TOOL_FAILED",
		};
		const file = JSON.parse(readFileSync(join(ROOT, "policy/trigger-texts.json"), "utf8"));
		for (const [key, code] of Object.entries(expected)) {
			expect([key, file[key].endsWith(` (${code})`)]).toEqual([key, true]);
			expect(code in CODES).toBe(true);
		}
		expect(file).toEqual(TRIGGER_FALLBACK);
	});
});

describe("user-facing warnings end with a fix line and a code", () => {
	const { policyWarnings, loadPolicy } = require("../lib/policy.ts");
	const { loadTexts, loadTriggerTexts } = require("../lib/texts.ts");
	const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require("node:fs");
	const { tmpdir } = require("node:os");
	const lastLine = (text: string) => text.split("\n").at(-1) as string;

	test("policy warnings: drift, compaction off, and a small window", () => {
		const drift = policyWarnings("p/m", 1_000_000, { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }, 0);
		expect(drift).toHaveLength(1);
		expect(drift[0]).toStartWith("smart-compaction: Compaction for p/m starts at 983,617 tokens. The smart-compaction policy is 600,000.");
		expect(lastLine(drift[0])).toBe(`${CODES.SC_DRIFT.fix} (SC_DRIFT)`);
		const off = policyWarnings("p/m", 1_000_000, { enabled: false, reserveTokens: 400_001, keepRecentTokens: 40_000 }, 0);
		expect(off).toEqual([scText("SC_COMPACTION_OFF", "Automatic compaction is off in the settings. The smart-compaction policy needs it on.", CODES.SC_COMPACTION_OFF.fix)]);
		const small = policyWarnings("p/m", 128_000, { enabled: true, reserveTokens: 32_001, keepRecentTokens: 24_000 }, 80_000);
		expect(lastLine(small.at(-1) as string)).toBe(`${CODES.SC_WINDOW_SMALL.fix} (SC_WINDOW_SMALL)`);
	});

	test("a bad config.json and a missing text file give coded errors", () => {
		const d = mkdtempSync(join(tmpdir(), "sc-codes-"));
		try {
			writeFileSync(join(d, "config.json"), "{ nope");
			const policy = loadPolicy(d);
			expect(lastLine(policy.error)).toBe(`Fix ${join(d, "config.json")}. (SC_POLICY_FILE)`);
			expect(policy.error).toContain("The built-in policy applies.");
			const texts = loadTexts(d, "plain");
			expect(texts.errors.every((e: string) => e.endsWith(` (SC_TEXT_FILE)`))).toBe(true);
			const trigger = loadTriggerTexts(d);
			expect(trigger.error.endsWith(" (SC_TEXT_FILE)")).toBe(true);
		} finally {
			rmSync(d, { recursive: true, force: true });
		}
	});
});

describe("runtime warnings of the extension end with a code", () => {
	const { mkdtempSync, rmSync } = require("node:fs");
	const { tmpdir } = require("node:os");
	const { register } = require("../lib/extension.ts");
	const { fakePi } = require("./fakes.ts");
	const HAIKU = { provider: "anthropic", id: "claude-haiku-5-5", api: "anthropic-messages", contextWindow: 1_000_000, reasoning: true };
	const setup = (over: { compact?: any; settings?: any; agentDir?: string } = {}) => {
		const pi = fakePi();
		register(pi, {
			compact: over.compact ?? (async () => ({ summary: "S", firstKeptEntryId: "e1", tokensBefore: 1 })),
			getSupportedThinkingLevels: () => ["off", "low"],
			SettingsManager: {
				create:
					over.settings ??
					(() => ({ getCompactionSettings: () => ({ enabled: true, reserveTokens: 400_001, keepRecentTokens: 40_000 }), getRetrySettings: () => ({}) })),
			},
			getAgentDir: () => over.agentDir ?? "/x/agent",
			pkgDir: ROOT,
			entryPath: join(ROOT, "extensions/smart-compaction.ts"),
			env: {},
		});
		const notes: Array<[string, string]> = [];
		const ctx: any = {
			hasUI: true,
			ui: { notify: (m: string, t: string) => notes.push([m, t]), setStatus() {} },
			model: HAIKU,
			cwd: "/tmp",
			isProjectTrusted: () => false,
			getSystemPrompt: () => "",
			modelRegistry: { streamSimple: () => undefined },
		};
		return { pi, ctx, notes };
	};
	const prep = () => ({
		firstKeptEntryId: "e1",
		messagesToSummarize: [],
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 1,
		fileOps: { read: new Set(), written: new Set(), edited: new Set() },
		settings: {},
	});

	test("the summary failure", async () => {
		const { pi, ctx, notes } = setup({ compact: async () => { throw new Error("boom"); } });
		await pi.emit("session_before_compact", { preparation: prep(), branchEntries: [], signal: new AbortController().signal }, ctx);
		expect(notes).toEqual([[scText("SC_SUMMARY_FAILED", "the summary failed: boom. pi now tries its default summary.", CODES.SC_SUMMARY_FAILED.fix), "warning"]]);
	});

	test("a scheduled retry of the summary request", async () => {
		const calls: any[] = [];
		const { pi, ctx, notes } = setup({ compact: async (...args: any[]) => { calls.push(args); return { summary: "S", firstKeptEntryId: "e1", tokensBefore: 1 }; } });
		await pi.emit("session_before_compact", { preparation: prep(), branchEntries: [], signal: new AbortController().signal }, ctx);
		calls[0][10].onRetryScheduled(1, 3, 2_000, "overloaded");
		expect(notes).toEqual([[scText("SC_SUMMARY_RETRY", "summary attempt 1 of 3 failed (overloaded). pi tries again in 2 s.", CODES.SC_SUMMARY_RETRY.fix), "warning"]]);
	});

	test("the reasoning removal failure", async () => {
		const { pi, ctx, notes } = setup();
		// structuredClone cannot copy a function, so trimReasoning throws.
		const payload = {
			thinking: { type: "adaptive" },
			messages: [{ role: "user", content: "Q" }, { role: "assistant", content: [{ type: "thinking", thinking: "t" }] }],
			extra: () => 1,
		};
		await pi.emit("before_provider_request", { payload }, ctx);
		expect(notes).toHaveLength(1);
		expect(notes[0][0]).toEndWith(` (SC_REASONING_FAILED)`);
		expect(notes[0][0]).toStartWith("smart-compaction: the reasoning removal failed: ");
	});

	test("compaction settings that do not load, after the opt-in", async () => {
		const { writeState } = require("../lib/state.ts");
		const { DEFAULT_POLICY } = require("../lib/policy.ts");
		const agentDir = mkdtempSync(join(tmpdir(), "sc-codes-"));
		writeState(agentDir, { version: "0.1.0", time: "t", policy: DEFAULT_POLICY, changes: [] });
		const { pi, ctx, notes } = setup({ agentDir, settings: () => ({ getCompactionSettings: () => { throw new Error("bad json"); }, getRetrySettings: () => ({}) }) });
		await pi.emit("session_start", { reason: "startup" }, ctx);
		expect(notes).toContainEqual([scText("SC_SETTINGS_LOAD", "the compaction settings do not load: bad json", CODES.SC_SETTINGS_LOAD.fix), "warning"]);
		rmSync(agentDir, { recursive: true, force: true });
	});
});
