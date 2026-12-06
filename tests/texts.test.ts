import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { register } from "../lib/extension.ts";
import { CACHED_SUMMARY_FALLBACK, SUMMARY_PLAIN_FALLBACK, SUMMARY_STE_FALLBACK, loadTexts } from "../lib/texts.ts";
import { fakePi } from "./fakes.ts";

const PKG = join(import.meta.dir, "..");
const read = (file: string) => readFileSync(join(PKG, file), "utf8").trim();
const STE = read("policy/summary-ste.md");
const PLAIN = read("policy/summary-plain.md");
const CACHED = read("policy/cached-summary.md");
const VERSION = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")).version;

describe("the summary texts", () => {
	test("the two style files differ by the first paragraph only", () => {
		expect(PLAIN).toBe(STE.split("\n\n").slice(1).join("\n\n"));
		expect(STE.split("\n\n")[0]).toStartWith("Write this summary in ASD-STE100 Simplified Technical English (STE)");
		expect(PLAIN).toStartWith("Size limit: write {{maxWords}} words or fewer.");
	});

	test("loadTexts gives the file of the style, and each fallback is equal to its file", () => {
		expect(loadTexts(PKG, "plain")).toEqual({ summary: PLAIN, cachedSummary: CACHED, errors: [] });
		expect(loadTexts(PKG, "ste")).toEqual({ summary: STE, cachedSummary: CACHED, errors: [] });
		expect(SUMMARY_STE_FALLBACK).toBe(STE);
		expect(SUMMARY_PLAIN_FALLBACK).toBe(PLAIN);
		expect(CACHED_SUMMARY_FALLBACK).toBe(CACHED);
	});

	test("the cached-summary text asks for an exact copy of the commands and paths of the keep text", () => {
		expect(CACHED).toContain("{{keep}}\n\nCopy each command and each path of the keep text exactly.\n\n{{summaryInstructions}}");
	});
});

describe("the smartCompaction marker", () => {
	const HAIKU = { provider: "anthropic", id: "claude-haiku-5-5", api: "anthropic-messages", contextWindow: 1_000_000, reasoning: true };
	const preparation = () => ({
		firstKeptEntryId: "e1",
		messagesToSummarize: [],
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 1,
		fileOps: { read: new Set(), written: new Set(), edited: new Set() },
		settings: {},
	});
	const setup = (env: Record<string, string> = {}, details?: Record<string, unknown>) => {
		const pi = fakePi();
		const calls: any[][] = [];
		register(pi, {
			compact: async (...args: any[]) => {
				calls.push(args);
				return { summary: "S", firstKeptEntryId: "e1", tokensBefore: 1, ...(details && { details }) };
			},
			getSupportedThinkingLevels: () => ["off"],
			SettingsManager: {
				create: () => ({ getCompactionSettings: () => ({ enabled: true, reserveTokens: 400_001, keepRecentTokens: 40_000 }), getRetrySettings: () => ({}) }),
			},
			getAgentDir: () => "/x/agent",
			pkgDir: PKG,
			entryPath: join(PKG, "extensions/smart-compaction.ts"),
			env,
		});
		const ctx: any = { hasUI: false, model: HAIKU, cwd: "/tmp", isProjectTrusted: () => false, modelRegistry: { streamSimple: () => undefined } };
		const compact = () => pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: new AbortController().signal }, ctx);
		return { calls, compact };
	};

	test("the summary hook: the default style is plain, and the marker joins the details of pi", async () => {
		const { calls, compact } = setup({}, { readFiles: ["a"], modifiedFiles: [] });
		const result = await compact();
		expect(result.compaction.details).toEqual({ readFiles: ["a"], modifiedFiles: [], smartCompaction: { version: VERSION, style: "plain" } });
		expect(calls[0][4]).toStartWith("Size limit: write 7,600 words or fewer.");
	});

	test("the STE style: the instructions start with the STE line, and the marker style is ste", async () => {
		const { calls, compact } = setup({ PI_SMART_COMPACTION_STYLE: "ste" });
		const result = await compact();
		expect(result.compaction.details).toEqual({ smartCompaction: { version: VERSION, style: "ste" } });
		expect(calls[0][4]).toStartWith("Write this summary in ASD-STE100 Simplified Technical English (STE)");
	});
});
