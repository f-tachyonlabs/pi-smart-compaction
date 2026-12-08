import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	RETRY_NOTE,
	capThinking,
	carryFileLists,
	pickThinking,
	isVirtualModel,
	mergeInstructions,
	register,
} from "../lib/extension.ts";
import { summaryStatusLine } from "../lib/command.ts";
import { DEFAULT_POLICY } from "../lib/policy.ts";
import { SUMMARY_ENV } from "../lib/shared.ts";
import { writeState } from "../lib/state.ts";
import { CACHED_SUMMARY_FALLBACK, SUMMARY_PLAIN_FALLBACK, TRIGGER_FALLBACK, loadTexts, loadTriggerTexts } from "../lib/texts.ts";
import { PI_AI, PI_PKG, fakePi } from "./fakes.ts";

const PKG = join(import.meta.dir, "..");
const PI_DIST = `${PI_PKG}/dist`;
// The real pi-ai function. The tests check the thinking levels against real pi semantics.
const { getSupportedThinkingLevels } = await import(`${PI_AI}/dist/models.js`);
/** The marker of each compaction entry that the package writes. */
const MARKER = { version: JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")).version, style: "plain" };
/** The summary text of the default style (plain). */
const SUMMARY = readFileSync(join(PKG, "policy/summary-plain.md"), "utf8").trim();
const CACHED = readFileSync(join(PKG, "policy/cached-summary.md"), "utf8").trim();
/** The summary text with the word limit filled in. */
const filled = (words: string) => SUMMARY.replaceAll("{{maxWords}}", words);
/** The pi error text when a summary hits the output token cap (compaction.js, getSummarizationFailure). */
const CAP = "Summarization failed: generation hit the token cap and the summary is incomplete";

// Each temp dir is under TMP. The run removes TMP at the end.
const TMP = mkdtempSync(join(tmpdir(), "sc-ext-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));
let count = 0;
const tmpDir = () => {
	const d = join(TMP, String(++count));
	mkdirSync(d);
	return d;
};
/** A temp pkgDir with the given content in policy/trigger-texts.json. */
const triggerFile = (content: string) => {
	const d = tmpDir();
	mkdirSync(join(d, "policy"));
	const file = join(d, "policy/trigger-texts.json");
	writeFileSync(file, content);
	return { d, file };
};

const HAIKU = { provider: "anthropic", id: "claude-haiku-5-5", api: "anthropic-messages", contextWindow: 1_000_000, reasoning: true };
// claude-opus-5-5 cannot turn thinking off: "off" and "minimal" map to null. Without a level, pi sends effort "high".
const OPUS = {
	...HAIKU,
	id: "claude-opus-5-5",
	thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
};
const RETRY = { enabled: false, maxRetries: 0, baseDelayMs: 1, maxAgentDelayMs: 1 };

function fakeCtx(over: Record<string, unknown> = {}) {
	const notes: Array<[string, string]> = [];
	const streamCalls: any[] = [];
	const ctx: any = {
		hasUI: true,
		ui: { notify: (message: string, type: string) => notes.push([message, type]) },
		model: HAIKU,
		modelRegistry: {
			streamSimple: (model: any, context: any, options: any) => {
				streamCalls.push({ model, context, options });
				return { result: async () => assistant("## Goal\nX") };
			},
		},
		cwd: "/tmp",
		isProjectTrusted: () => false,
		getSystemPrompt: () => "x".repeat(88_000),
		...over,
	};
	return { ctx, notes, streamCalls };
}

function assistant(text: string) {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-haiku-5-5",
		stopReason: "stop",
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		timestamp: 2,
	};
}

function preparation() {
	return {
		firstKeptEntryId: "e5",
		messagesToSummarize: [
			{ role: "user", content: [{ type: "text", text: "Please read a.ts." }], timestamp: 1 },
			assistant("I read a.ts."),
		],
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 210_000,
		previousSummary: undefined,
		fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
		settings: { enabled: true, reserveTokens: 400_001, keepRecentTokens: 40_000 },
	};
}

const fakeSettings = (eff = { enabled: true, reserveTokens: 400_001, keepRecentTokens: 40_000 }) => ({
	create: (_cwd: string, _agentDir: string, _options?: unknown) => ({
		getCompactionSettings: () => eff,
		getRetrySettings: () => RETRY,
	}),
});

function setup(
	options: {
		compact?: (...args: any[]) => any;
		levels?: (model: any) => string[];
		eff?: any;
		pkgDir?: string;
		env?: Record<string, string | undefined>;
		agentDir?: string;
		estimateTokens?: (message: any) => number;
	} = {},
) {
	const pi = fakePi();
	const calls: any[][] = [];
	const compact =
		options.compact ??
		(async (...args: any[]) => {
			calls.push(args);
			return { summary: "S", firstKeptEntryId: "e5", tokensBefore: 210_000 };
		});
	const state = register(pi, {
		compact,
		getSupportedThinkingLevels: options.levels ?? getSupportedThinkingLevels,
		SettingsManager: fakeSettings(options.eff),
		getAgentDir: () => options.agentDir ?? "/x/agent",
		pkgDir: options.pkgDir ?? PKG,
		entryPath: join(PKG, "extensions/smart-compaction.ts"),
		env: options.env ?? {},
		estimateTokens: options.estimateTokens,
	});
	return { pi, calls, state };
}

describe("texts", () => {
	test("the instruction text of the cached summary", () => {
		expect(CACHED).toBe(
			'Stop the task for one reply. The compact_context tool asked for a compaction of this conversation. Write the summary for that compaction now.\n\nThe summary replaces the conversation up to an earlier point. The newest messages, about {{keepRecent}} tokens, stay unchanged after the summary. Give their details only when the summary needs them.\n\nDo not call tools in this reply. Do not continue the task in this reply. Write only the summary. After the compaction, you continue the task.\n\nUse these headings in this order: "## Goal", "## Constraints & Preferences", "## Progress" with "### Done", "### In Progress", and "### Blocked", "## Key Decisions", "## Next Steps", and "## Critical Context". These are the headings of the pi summary.\n\nWhat the summary must keep (the keep text of compact_context):\n{{keep}}\n\nCopy each command and each path of the keep text exactly.\n\n{{summaryInstructions}}',
		);
	});

	test("a missing instruction file of the cached summary gives the built-in copy and one error that names the file", () => {
		const d = tmpDir();
		mkdirSync(join(d, "policy"));
		writeFileSync(join(d, "policy/summary-plain.md"), "Custom summary.\n");
		const t = loadTexts(d, "plain");
		expect(t.summary).toBe("Custom summary.");
		expect(t.cachedSummary).toBe(CACHED_SUMMARY_FALLBACK);
		expect(t.errors).toHaveLength(1);
		expect(t.errors[0]).toContain("cached-summary.md");
	});

	test("a missing summary file gives the built-in copy and one error that names the file", () => {
		const d = tmpDir();
		mkdirSync(join(d, "policy"));
		const t = loadTexts(d, "plain");
		expect(t.summary).toBe(SUMMARY_PLAIN_FALLBACK);
		expect(t.errors).toHaveLength(2);
		expect(t.errors[0]).toContain("summary-plain.md");
		// The STE style reads only its own file.
		expect(loadTexts(d, "ste").errors[0]).toContain("summary-ste.md");
		expect(t.errors[1]).toContain("cached-summary.md");
	});

	test("the keep text asks for a short list, and the keep text and the summary text name the open promises", () => {
		expect(TRIGGER_FALLBACK.keepDescription).toBe(
			"What the summary must keep: the current task, decisions, open promises, open issues, file paths, and the next steps. Write a short list of 300 words or fewer.",
		);
		expect(SUMMARY).toContain(
			"- The state of each task: done, in progress, blocked, and the next steps.\n- Open promises: the actions that the assistant told the user it will do, and did not do yet.\n- Open issues, risks, and questions that have no answer yet.",
		);
		expect(SUMMARY).toContain("- Do not shorten the current task, the open promises, the open issues, or the user's instructions.");
	});

	test("the summary text has one {{maxWords}} placeholder and no rule against shortening", () => {
		expect(SUMMARY.split("{{maxWords}}")).toHaveLength(2);
		expect(SUMMARY).not.toContain("do not remove information");
	});

	test("the built-in trigger texts are equal to policy/trigger-texts.json and cannot change", () => {
		expect(JSON.parse(readFileSync(join(PKG, "policy/trigger-texts.json"), "utf8"))).toEqual(TRIGGER_FALLBACK);
		expect(Object.isFrozen(TRIGGER_FALLBACK)).toBe(true);
		expect(Object.isFrozen(TRIGGER_FALLBACK.notes)).toBe(true);
	});

	test("loadTriggerTexts gives the texts of the policy file and no error", () => {
		const t = loadTriggerTexts(PKG);
		expect(t.texts).toEqual(TRIGGER_FALLBACK);
		expect(t.error).toBeUndefined();
	});

	test("a valid trigger file in another package dir gives its texts", () => {
		const custom = { ...TRIGGER_FALLBACK, toolLabel: "Custom label" };
		const t = loadTriggerTexts(triggerFile(JSON.stringify(custom)).d);
		expect(t.texts).toEqual(custom);
		expect(t.error).toBeUndefined();
	});

	test("each trigger text has exactly the {name} placeholders of its key", () => {
		// The placeholders of each key, in the order of the keys in the file.
		const expected: Record<string, string[]> = {
			toolLabel: [],
			toolDescription: [],
			keepDescription: [],
			toolResult: [],
			errorTooSmall: ["minimum", "tokens"],
			errorRecentCompaction: [],
			errorAlreadyPlanned: [],
			errorNotAvailable: ["reason", "threshold"],
			errorNoThreshold: ["reason"],
			reasonModel: [],
			reasonOff: [],
			reasonSettings: [],
			reasonLoad: [],
			nothingToCompact: [],
			failure: ["error", "threshold"],
			notes: ["percent", "threshold", "tokens"],
		};
		// The sorted set of {name} placeholders in a text.
		const names = (text: string) => [...new Set(Array.from(text.matchAll(/\{(\w+)\}/g), (m) => m[1]))].sort();
		expect(Object.keys(TRIGGER_FALLBACK)).toEqual(Object.keys(expected));
		expect(TRIGGER_FALLBACK.notes).toHaveLength(3);
		for (const [key, value] of Object.entries(TRIGGER_FALLBACK)) {
			for (const text of typeof value === "string" ? [value] : value) expect([key, names(text)]).toEqual([key, expected[key]]);
		}
	});

	test("a missing trigger file gives the built-in texts and an error that names the file", () => {
		const d = tmpDir();
		const t = loadTriggerTexts(d);
		expect(t.texts).toBe(TRIGGER_FALLBACK);
		expect(t.error).toBe(`smart-compaction: ${join(d, "policy/trigger-texts.json")}: the file is missing.\nInstall the package again. The built-in text applies. (SC_TEXT_FILE)`);
	});

	test("a trigger file that does not parse gives the built-in texts and an error", () => {
		const { d, file } = triggerFile("{ bad json");
		const t = loadTriggerTexts(d);
		expect(t.texts).toBe(TRIGGER_FALLBACK);
		expect(t.error).toStartWith(`smart-compaction: ${file}: the file does not parse (`);
		expect(t.error).toEndWith(").\nInstall the package again. The built-in text applies. (SC_TEXT_FILE)");
	});

	test("a missing key, a wrong type, or an empty value gives the built-in texts and an error that names the key", () => {
		const cases: Array<[string, unknown]> = [
			["failure", undefined],
			["notes", "x"],
			["toolLabel", ""],
			["toolDescription", "  "],
			["errorTooSmall", 5],
			["notes", []],
			["notes", ["Note.", ""]],
			["notes", ["Note.", 5]],
		];
		for (const [key, value] of cases) {
			const { d, file } = triggerFile(JSON.stringify({ ...TRIGGER_FALLBACK, [key]: value }));
			const t = loadTriggerTexts(d);
			expect([key, value, t.error]).toEqual([key, value, `smart-compaction: ${file}: "${key}" is missing or empty.\nInstall the package again. The built-in text applies. (SC_TEXT_FILE)`]);
			expect(t.texts).toBe(TRIGGER_FALLBACK);
		}
		// A file with the JSON value null has no keys. The loader does not throw.
		const { d, file } = triggerFile("null");
		const t = loadTriggerTexts(d);
		expect(t.error).toBe(`smart-compaction: ${file}: "toolLabel" is missing or empty.\nInstall the package again. The built-in text applies. (SC_TEXT_FILE)`);
		expect(t.texts).toBe(TRIGGER_FALLBACK);
	});
});

describe("summary", () => {
	test("mergeInstructions", () => {
		expect(mergeInstructions("  Focus on X  ", "P")).toBe("Focus on X\n\nP");
		expect(mergeInstructions(undefined, "P")).toBe("P");
		expect(mergeInstructions("   ", "P")).toBe("P");
	});

	test("fake compact: instructions, thinking level, stream function, retry, result", async () => {
		const { pi, calls } = setup();
		const { ctx, streamCalls } = fakeCtx();
		const prep = preparation();
		const result = await pi.emit("session_before_compact", { preparation: prep, branchEntries: [], customInstructions: "Focus on X", signal: new AbortController().signal }, ctx);
		expect(result).toEqual({ compaction: { summary: "S", firstKeptEntryId: "e5", tokensBefore: 210_000, details: { smartCompaction: MARKER } } });
		const args = calls[0];
		expect(args[0]).toBe(prep);
		expect(args[1]).toBe(HAIKU);
		expect(args[4]).toBe(`Focus on X\n\n${filled("7,600")}`);
		// The session level of the fake is "high". Summaries use "medium" or lower.
		expect(args[6]).toBe("medium");
		expect(args[9]).toEqual(RETRY);
		args[7](HAIKU, { messages: [] }, {});
		expect(streamCalls).toHaveLength(1);
	});

	test("fake compact: no user focus gives the policy text alone", async () => {
		const { pi, calls } = setup();
		await pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: new AbortController().signal }, fakeCtx().ctx);
		expect(calls[0][4]).toBe(filled("7,600"));
	});

	test("the word limit follows the policy threshold of the model", async () => {
		const { pi, calls } = setup();
		const { ctx } = fakeCtx({ model: { ...HAIKU, contextWindow: 32_768 } });
		await pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: new AbortController().signal }, ctx);
		expect(calls[0][4]).toBe(filled("900"));
	});

	test("capThinking: the session level, but not above medium", () => {
		const rows: Array<[string | undefined, string | undefined]> = [
			["max", "medium"],
			["xhigh", "medium"],
			["high", "medium"],
			["medium", "medium"],
			["low", "low"],
			["minimal", "minimal"],
			["off", "off"],
			[undefined, undefined],
			["unknown-level", "medium"],
		];
		for (const [level, expected] of rows) expect(capThinking(level)).toBe(expected);
	});

	test("pickThinking: the highest supported level at or below the target, else the lowest supported level", () => {
		const rows: Array<[string[], string, string]> = [
			[["low", "medium", "high", "xhigh", "max"], "medium", "medium"],
			[["low", "medium", "high", "xhigh", "max"], "off", "low"],
			[["off", "minimal", "low", "medium", "high"], "off", "off"],
			[["off", "low", "high"], "medium", "low"],
			[["off"], "medium", "off"],
			[[], "medium", "off"],
		];
		for (const [supported, target, expected] of rows) expect(pickThinking(supported, target)).toBe(expected);
	});

	test("real pi-ai levels: claude-opus-5-5 has no off level", () => {
		expect(getSupportedThinkingLevels(OPUS)).toEqual(["low", "medium", "high", "xhigh", "max"]);
	});

	test("a session level below the cap stays the same", async () => {
		const { pi, calls } = setup();
		pi.getThinkingLevel = () => "low";
		await pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: new AbortController().signal }, fakeCtx().ctx);
		expect(calls[0][6]).toBe("low");
	});

	test("token cap: one retry at the lowest supported level and with the retry note, then the result and an info note", async () => {
		const calls: any[][] = [];
		const { pi } = setup({
			compact: async (...args: any[]) => {
				calls.push(args);
				if (calls.length === 1) throw new Error(CAP);
				return { summary: "S2", firstKeptEntryId: "e5", tokensBefore: 210_000 };
			},
		});
		const { ctx, notes } = fakeCtx({ model: OPUS });
		const result = await pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], customInstructions: "Focus on X", signal: new AbortController().signal }, ctx);
		expect(result).toEqual({ compaction: { summary: "S2", firstKeptEntryId: "e5", tokensBefore: 210_000, details: { smartCompaction: MARKER } } });
		expect(calls).toHaveLength(2);
		expect(calls[0][6]).toBe("medium");
		expect(calls[1][4]).toBe(`Focus on X\n\n${filled("7,600")}\n\n${RETRY_NOTE}`);
		// "off" gives effort "high" on this model. "low" is the lowest level that it supports.
		expect(calls[1][6]).toBe("low");
		expect(notes).toEqual([["smart-compaction: the summary hit the token cap. A second attempt at thinking level low succeeded.", "info"]]);
	});

	test("token cap on a model that can turn thinking off: the retry uses off", async () => {
		const calls: any[][] = [];
		const { pi } = setup({
			compact: async (...args: any[]) => {
				calls.push(args);
				if (calls.length === 1) throw new Error(CAP);
				return { summary: "S2", firstKeptEntryId: "e5", tokensBefore: 210_000 };
			},
		});
		await pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: new AbortController().signal }, fakeCtx().ctx);
		expect(calls[1][6]).toBe("off");
	});

	test("real compact: a length stop gives a retry at the lowest supported level", async () => {
		const { compact } = await import(`${PI_DIST}/core/compaction/compaction.js`);
		const { pi } = setup({ compact });
		const requests: any[] = [];
		const { ctx, notes } = fakeCtx({
			model: OPUS,
			modelRegistry: {
				streamSimple: (_model: any, _context: any, options: any) => {
					requests.push(options);
					const message = assistant(requests.length === 1 ? "## Goal\nPartial" : "## Goal\nX");
					if (requests.length === 1) message.stopReason = "length";
					return { result: async () => message };
				},
			},
		});
		const result = await pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: new AbortController().signal }, ctx);
		expect(requests.map((o) => o.reasoning)).toEqual(["medium", "low"]);
		expect(result.compaction.summary.startsWith("## Goal\nX")).toBe(true);
		expect(notes).toEqual([["smart-compaction: the summary hit the token cap. A second attempt at thinking level low succeeded.", "info"]]);
	});

	test("token cap two times: one warning, no result, and pi tries its default summary", async () => {
		let count = 0;
		const { pi } = setup({
			compact: async () => {
				count++;
				throw new Error(CAP);
			},
		});
		const { ctx, notes } = fakeCtx();
		const result = await pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: new AbortController().signal }, ctx);
		expect(result).toBeUndefined();
		expect(count).toBe(2);
		expect(notes).toEqual([[`smart-compaction: the summary failed: ${CAP}. pi now tries its default summary.\nNo action needed. Report the error if it repeats. (SC_SUMMARY_FAILED)`, "warning"]]);
	});

	test("token cap with an aborted signal: no retry and no warning", async () => {
		const abort = new AbortController();
		let count = 0;
		const { pi } = setup({
			compact: async () => {
				count++;
				abort.abort();
				throw new Error(CAP);
			},
		});
		const { ctx, notes } = fakeCtx();
		expect(await pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: abort.signal }, ctx)).toBeUndefined();
		expect(count).toBe(1);
		expect(notes).toEqual([]);
	});

	test("real compact: the policy text reaches the summarizer prompt, and carried file lists reach the result", async () => {
		const { compact } = await import(`${PI_DIST}/core/compaction/compaction.js`);
		const { pi } = setup({ compact });
		const { ctx, streamCalls } = fakeCtx();
		const branchEntries = [
			{ type: "message", id: "e1" },
			{ type: "compaction", id: "c1", fromHook: true, details: { readFiles: ["a.ts"], modifiedFiles: ["b.ts"] } },
		];
		const result = await pi.emit("session_before_compact", { preparation: preparation(), branchEntries, signal: new AbortController().signal }, ctx);
		// pi normalizes the request: messages[0] is the system prompt, then the user message holds the prompt.
		const user = streamCalls[0].context.messages.find((m: any) => m.role === "user");
		const prompt: string = typeof user.content === "string" ? user.content : user.content.map((p: any) => p.text ?? "").join("");
		expect(prompt).toContain("Additional focus:");
		expect(prompt).toContain(filled("7,600"));
		expect(prompt).not.toContain("{{maxWords}}");
		expect(result.compaction.summary.startsWith("## Goal")).toBe(true);
		expect(result.compaction.details.readFiles).toContain("a.ts");
		expect(result.compaction.details.modifiedFiles).toContain("b.ts");
	});

	test("carry: only from an earlier extension compaction", () => {
		const prep = preparation();
		const entry = { type: "compaction", fromHook: true, details: { readFiles: ["a.ts"], modifiedFiles: ["b.ts"] } };
		expect(carryFileLists(prep, [entry])).toBe(2);
		expect([...prep.fileOps.read]).toEqual(["a.ts"]);
		expect([...prep.fileOps.edited]).toEqual(["b.ts"]);
		expect(carryFileLists(preparation(), [{ ...entry, fromHook: false }])).toBe(0);
		expect(carryFileLists(preparation(), [])).toBe(0);
	});

	test("fallback: compact throws another error → no retry, no result, and one warning", async () => {
		let count = 0;
		const { pi } = setup({
			compact: async () => {
				count++;
				throw new Error("boom");
			},
		});
		const { ctx, notes } = fakeCtx();
		const result = await pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: new AbortController().signal }, ctx);
		expect(result).toBeUndefined();
		expect(count).toBe(1);
		expect(notes).toEqual([["smart-compaction: the summary failed: boom. pi now tries its default summary.\nNo action needed. Report the error if it repeats. (SC_SUMMARY_FAILED)", "warning"]]);
	});

	test("fallback: an error before the summary call → no result and one warning", async () => {
		let count = 0;
		const { pi } = setup({
			levels: () => {
				throw new Error("no levels");
			},
			compact: async () => {
				count++;
				return {};
			},
		});
		const { ctx, notes } = fakeCtx();
		const result = await pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: new AbortController().signal }, ctx);
		expect(result).toBeUndefined();
		expect(count).toBe(0);
		expect(notes).toEqual([["smart-compaction: the summary failed: no levels. pi now tries its default summary.\nNo action needed. Report the error if it repeats. (SC_SUMMARY_FAILED)", "warning"]]);
	});

	test("fallback: an aborted signal → no result and no warning", async () => {
		const { pi } = setup({ compact: async () => { throw new Error("aborted"); } });
		const { ctx, notes } = fakeCtx();
		const abort = new AbortController();
		abort.abort();
		expect(await pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: abort.signal }, ctx)).toBeUndefined();
		expect(notes).toEqual([]);
	});

	test("fallback: no model or a virtual model → no result, and compact is not called", async () => {
		for (const model of [undefined, { ...HAIKU, api: "pi-virtual" }]) {
			const { pi, calls } = setup();
			const { ctx } = fakeCtx({ model });
			expect(await pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: new AbortController().signal }, ctx)).toBeUndefined();
			expect(calls).toHaveLength(0);
		}
		expect(isVirtualModel({ api: "pi-virtual" })).toBe(true);
		expect(isVirtualModel({ api: "anthropic-messages" })).toBe(false);
	});

	test("fallback: no UI → no notify call", async () => {
		const { pi } = setup({ compact: async () => { throw new Error("boom"); } });
		const { ctx, notes } = fakeCtx({ hasUI: false });
		await pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: new AbortController().signal }, ctx);
		expect(notes).toEqual([]);
	});

	test("headless: the summary result is the same as with a UI", async () => {
		const { pi } = setup();
		const { ctx } = fakeCtx({ hasUI: false });
		const result = await pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: new AbortController().signal }, ctx);
		expect(result).toEqual({ compaction: { summary: "S", firstKeptEntryId: "e5", tokensBefore: 210_000, details: { smartCompaction: MARKER } } });
	});
});

describe("tree", () => {
	test("userWantsSummary: merged instructions and the same replaceInstructions", async () => {
		const { pi } = setup();
		const result = await pi.emit("session_before_tree", { preparation: { userWantsSummary: true, customInstructions: "U", replaceInstructions: true } }, fakeCtx().ctx);
		expect(result).toEqual({ customInstructions: `U\n\n${filled("7,600")}`, replaceInstructions: true });
	});

	test("the word limit follows the model, and no model uses the policy limit", async () => {
		const { pi } = setup();
		const event = { preparation: { userWantsSummary: true, customInstructions: undefined, replaceInstructions: false } };
		const small = await pi.emit("session_before_tree", event, fakeCtx({ model: { ...HAIKU, contextWindow: 32_768 } }).ctx);
		expect(small.customInstructions).toBe(filled("900"));
		const none = await pi.emit("session_before_tree", event, fakeCtx({ model: undefined }).ctx);
		expect(none.customInstructions).toBe(filled("7,600"));
	});

	test("no summary wanted: no result", async () => {
		const { pi } = setup();
		expect(await pi.emit("session_before_tree", { preparation: { userWantsSummary: false } }, fakeCtx().ctx)).toBeUndefined();
	});
});

describe("warnings", () => {
	const late = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };
	/** An agent dir with a state file: apply ran with this policy. */
	const optedIn = (policy = DEFAULT_POLICY) => {
		const d = tmpDir();
		writeState(d, { version: "0.1.0", time: "2026-12-05T10:00:00.000Z", policy, changes: [] });
		return d;
	};

	test("no opt-in (no state file): no drift warning (X2)", async () => {
		const { pi } = setup({ eff: late });
		const { ctx, notes } = fakeCtx();
		await pi.emit("session_start", { reason: "startup" }, ctx);
		await pi.emit("model_select", { model: { ...HAIKU, id: "other" } }, ctx);
		expect(notes).toEqual([]);
	});

	test("opt-in and a policy that changed after apply: one SC_POLICY_CHANGED warning in each session, and no SC_DRIFT", async () => {
		const { pi } = setup({ eff: late, agentDir: optedIn({ ...DEFAULT_POLICY, ceilingPercent: 55 }) });
		const { ctx, notes } = fakeCtx();
		await pi.emit("session_start", { reason: "startup" }, ctx);
		await pi.emit("model_select", { model: { ...HAIKU, id: "other" } }, ctx);
		expect(notes).toHaveLength(1);
		expect(notes[0][0]).toBe("smart-compaction: the policy changed after the last apply.\nRun /smart-compaction apply. (SC_POLICY_CHANGED)");
		expect(notes[0][1]).toBe("warning");
		await pi.emit("session_start", { reason: "new" }, ctx);
		expect(notes).toHaveLength(2);
	});

	test("an opt-in record of 0.1.3 gives no SC_POLICY_CHANGED after the upgrade", async () => {
		const d = tmpDir();
		writeState(d, { version: "0.1.3", time: "2026-12-06T10:00:00.000Z", policy: DEFAULT_POLICY, changes: [] });
		const { pi } = setup({ agentDir: d });
		const { ctx, notes } = fakeCtx();
		await pi.emit("session_start", { reason: "startup" }, ctx);
		await pi.emit("model_select", { model: { ...HAIKU, id: "other" } }, ctx);
		expect(notes.filter(([text]: [string]) => text.endsWith("(SC_POLICY_CHANGED)"))).toEqual([]);
	});

	test("an opt-in record of 0.1.2 with top-level values that settings.json still holds: one SC_APPLY_AGAIN warning in a session", async () => {
		const d = tmpDir();
		writeFileSync(join(d, "settings.json"), JSON.stringify({ compaction: { reserveTokens: 32_769 } }));
		writeState(d, { version: "0.1.2", time: "t", policy: DEFAULT_POLICY, changes: [{ model: null, field: "reserveTokens", old: null, new: 32_769 }] });
		const { pi } = setup({ agentDir: d });
		const { ctx, notes } = fakeCtx();
		await pi.emit("session_start", { reason: "startup" }, ctx);
		await pi.emit("model_select", { model: { ...HAIKU, id: "other" } }, ctx);
		expect(notes.filter(([text]: [string]) => text.endsWith("(SC_APPLY_AGAIN)"))).toHaveLength(1);
		expect(notes.map(([, level]: [string, string]) => level)).toEqual(["warning"]);
	});

	test("a state file that is not valid: one SC_STATE_FILE warning, and no drift warning", async () => {
		const d = tmpDir();
		writeFileSync(join(d, "smart-compaction-state.json"), "{ nope");
		const { pi } = setup({ eff: late, agentDir: d });
		const { ctx, notes } = fakeCtx();
		await pi.emit("session_start", { reason: "startup" }, ctx);
		expect(notes).toHaveLength(1);
		expect(notes[0][0]).toEndWith("(SC_STATE_FILE)");
	});

	test("drift: one time for each model, also across model_select events", async () => {
		const { pi } = setup({ eff: late, agentDir: optedIn() });
		const { ctx, notes } = fakeCtx();
		await pi.emit("session_start", { reason: "startup" }, ctx);
		await pi.emit("model_select", { model: HAIKU }, ctx);
		await pi.emit("model_select", { model: HAIKU }, ctx);
		expect(notes).toEqual([
			["smart-compaction: Compaction for anthropic/claude-haiku-5-5 starts at 983,617 tokens. The smart-compaction policy is 600,000.\nRun /smart-compaction apply. If a trusted project sets this value, change it there. (SC_DRIFT)", "warning"],
		]);
	});

	test("model_select uses the model of the event", async () => {
		const { pi } = setup({ eff: late, agentDir: optedIn() });
		const { ctx, notes } = fakeCtx({ model: undefined });
		await pi.emit("model_select", { model: { ...HAIKU, id: "other" } }, ctx);
		expect(notes[0][0]).toContain("anthropic/other");
	});

	test("no UI → no warning; no model → no crash and no warning", async () => {
		const quiet = setup({ eff: late, agentDir: optedIn() });
		const headless = fakeCtx({ hasUI: false });
		await quiet.pi.emit("session_start", { reason: "startup" }, headless.ctx);
		expect(headless.notes).toEqual([]);
		const none = setup({ eff: late, agentDir: optedIn() });
		const empty = fakeCtx({ model: undefined });
		await none.pi.emit("session_start", { reason: "startup" }, empty.ctx);
		expect(empty.notes).toEqual([]);
	});

	test("policy values → no warning", async () => {
		const { pi } = setup();
		const { ctx, notes } = fakeCtx();
		await pi.emit("session_start", { reason: "startup" }, ctx);
		expect(notes).toEqual([]);
	});

	test("session_start records the other compaction packages; a throw gives an empty list", async () => {
		const { pi, state } = setup();
		const { ctx } = fakeCtx();
		(pi as any).getCommands = () => [{ name: "cached-compaction", source: "extension", sourceInfo: { path: "/x/c.ts", source: "npm:pi-cached-compaction" } }];
		(pi as any).getAllTools = () => [{ name: "compact_context", sourceInfo: { path: join(PKG, "extensions/smart-compaction.ts"), source: "local" } }];
		await pi.emit("session_start", { reason: "startup" }, ctx);
		expect(state.otherPackages).toEqual(["npm:pi-cached-compaction"]);
		(pi as any).getCommands = () => {
			throw new Error("not ready");
		};
		await pi.emit("session_start", { reason: "reload" }, ctx);
		expect(state.otherPackages).toEqual([]);
	});

	test("session_start records the other pruning packages only with prune test or on", async () => {
		const commands = [{ name: "prune", source: "extension", sourceInfo: { path: "/x/p.ts", source: "npm:pi-prune" } }];
		for (const value of ["test", "on"]) {
			const { pi, state } = setup({ env: { PI_SMART_COMPACTION_PRUNE: value } });
			(pi as any).getCommands = () => commands;
			await pi.emit("session_start", { reason: "startup" }, fakeCtx().ctx);
			expect(state.otherPruners).toEqual(["npm:pi-prune"]);
		}
		const { pi, state } = setup({ env: {} });
		(pi as any).getCommands = () => commands;
		await pi.emit("session_start", { reason: "startup" }, fakeCtx().ctx);
		expect(state.otherPruners).toBeUndefined();
	});

	test("a new session shows the load errors again: one time in each session", async () => {
		const d = tmpDir();
		cpSync(join(PKG, "policy"), join(d, "policy"), { recursive: true });
		writeFileSync(join(d, "config.json"), "{ nope");
		const { pi } = setup({ pkgDir: d });
		const { ctx, notes } = fakeCtx();
		await pi.emit("session_start", { reason: "startup" }, ctx);
		await pi.emit("model_select", { model: { ...HAIKU, id: "other" } }, ctx);
		const errors = () => notes.filter(([m]) => m.includes("config.json") && m.endsWith("(SC_POLICY_FILE)"));
		expect(errors()).toHaveLength(1);
		await pi.emit("session_start", { reason: "new" }, ctx);
		expect(errors()).toHaveLength(2);
	});

	test("a new session shows the drift warning again", async () => {
		const { pi } = setup({ eff: late, agentDir: optedIn() });
		const { ctx, notes } = fakeCtx();
		await pi.emit("session_start", { reason: "startup" }, ctx);
		await pi.emit("model_select", { model: HAIKU }, ctx);
		await pi.emit("session_start", { reason: "new" }, ctx);
		expect(notes.filter(([m]) => m.endsWith("(SC_DRIFT)"))).toHaveLength(2);
	});
});

describe("opt-out (PI_SMART_COMPACTION_SUMMARY=off)", () => {
	const off = { [SUMMARY_ENV]: "off" };

	test("the variable name is PI_SMART_COMPACTION_SUMMARY", () => {
		expect(SUMMARY_ENV).toBe("PI_SMART_COMPACTION_SUMMARY");
	});

	test("the state records the switch", () => {
		expect(setup({ env: off }).state.switches.summary).toBe("off");
		expect(setup({ env: { [SUMMARY_ENV]: "1" } }).state.switches.summary).toBe("on");
	});

	test("session_before_compact returns nothing, so pi makes its default summary", async () => {
		const { pi, calls } = setup({ env: off });
		const result = await pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: new AbortController().signal }, fakeCtx().ctx);
		expect(result).toBeUndefined();
		expect(calls).toHaveLength(0);
	});

	test("session_before_tree returns nothing", async () => {
		const { pi } = setup({ env: off });
		const result = await pi.emit("session_before_tree", { preparation: { userWantsSummary: true, customInstructions: undefined, replaceInstructions: false } }, fakeCtx().ctx);
		expect(result).toBeUndefined();
	});

	test("the status line says that the summary instructions are off", () => {
		expect(summaryStatusLine(setup({ env: off }).state)).toBe("Summary instructions: off (PI_SMART_COMPACTION_SUMMARY=off). pi writes its default summaries.");
		expect(summaryStatusLine(setup().state)).toBe("Summary instructions: on (compaction and branch summaries).");
	});
});

// pi makes its default summary from the same preparation, so the file lists must carry in each case.
describe("file lists when pi makes the default summary", () => {
	const earlier = [{ type: "compaction", fromHook: true, details: { readFiles: ["a.ts"], modifiedFiles: ["b.ts"] } }];
	const cases: Array<[string, Record<string, unknown>, Record<string, string>]> = [
		["a virtual model", { model: { ...HAIKU, api: "pi-virtual" } }, {}],
		["no model", { model: undefined }, {}],
		["PI_SMART_COMPACTION_SUMMARY=off", {}, { [SUMMARY_ENV]: "off" }],
	];
	for (const [name, over, env] of cases) {
		test(`${name}: the lists of an earlier extension compaction are in the preparation`, async () => {
			const { pi, calls } = setup({ env });
			const prep = preparation();
			const result = await pi.emit("session_before_compact", { preparation: prep, branchEntries: earlier, signal: new AbortController().signal }, fakeCtx(over).ctx);
			expect(result).toBeUndefined();
			expect(calls).toHaveLength(0);
			expect([...prep.fileOps.read]).toEqual(["a.ts"]);
			expect([...prep.fileOps.edited]).toEqual(["b.ts"]);
		});
	}
});

// A retry of the summary request shows a note, as the pi summary does.
describe("retry callbacks of the package summary", () => {
	test("compact gets callbacks; a scheduled retry gives one warning note", async () => {
		const { pi, calls } = setup();
		const { ctx, notes } = fakeCtx();
		await pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: new AbortController().signal }, ctx);
		const callbacks = calls[0][10];
		expect(typeof callbacks?.onRetryScheduled).toBe("function");
		callbacks.onRetryScheduled(1, 3, 2_000, "overloaded");
		expect(notes).toEqual([["smart-compaction: summary attempt 1 of 3 failed (overloaded). pi tries again in 2 s.\nNo action needed. (SC_SUMMARY_RETRY)", "warning"]]);
	});

	test("without a UI, a scheduled retry gives no note and no error", async () => {
		const { pi, calls } = setup();
		const { ctx, notes } = fakeCtx({ hasUI: false });
		await pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: new AbortController().signal }, ctx);
		calls[0][10].onRetryScheduled(2, 3, 4_000, "x");
		expect(notes).toEqual([]);
	});
});

describe("the result line of the threshold path", () => {
	const USAGE = { input: 1_000, output: 100, cacheRead: 3_000, cacheWrite: 0, totalTokens: 4_100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0123 } };
	const summaryOf = (summary: string) => async () => ({ summary, firstKeptEntryId: "e5", tokensBefore: 210_000, usage: USAGE });
	const before = (pi: any, ctx: any) => pi.emit("session_before_compact", { preparation: preparation(), branchEntries: [], signal: new AbortController().signal }, ctx);
	const compacted = (pi: any, ctx: any, summary: string, fromExtension = true) =>
		pi.emit("session_compact", { type: "session_compact", compactionEntry: { type: "compaction", summary }, fromExtension, reason: "threshold", willRetry: false }, ctx);
	const LINE = "smart-compaction: 210,000 → ~110,001 tokens, pi summary, $0.01, 75% from cache";

	test("the line shows after session_compact with the same summary, one time", async () => {
		const { pi } = setup({ compact: summaryOf("S"), estimateTokens: () => 50_000 });
		const { ctx, notes } = fakeCtx();
		await before(pi, ctx);
		expect(notes).toEqual([]);
		await compacted(pi, ctx, "S");
		expect(notes).toEqual([[LINE, "info"]]);
		await compacted(pi, ctx, "S");
		expect(notes).toHaveLength(1);
	});

	test("another summary, or a compaction that is not from an extension: no line", async () => {
		const { pi } = setup({ compact: summaryOf("S"), estimateTokens: () => 50_000 });
		const { ctx, notes } = fakeCtx();
		await before(pi, ctx);
		await compacted(pi, ctx, "a summary of another package");
		await before(pi, ctx);
		await compacted(pi, ctx, "S", false);
		expect(notes).toEqual([]);
	});

	test("an error in the size estimate after the package summary keeps the summary", async () => {
		const { pi } = setup({
			compact: summaryOf("S"),
			estimateTokens: () => {
				throw new Error("estimate failed");
			},
		});
		const { ctx, notes } = fakeCtx();
		const result = await before(pi, ctx);
		expect(result?.compaction?.summary).toBe("S");
		expect(notes).toEqual([]);
		await compacted(pi, ctx, "S");
		expect(notes.some(([text]: [string]) => text.includes("SC_SUMMARY_FAILED"))).toBe(false);
	});

	test("no UI: no line; no estimateTokens: no size after", async () => {
		const quiet = setup({ compact: summaryOf("S"), estimateTokens: () => 50_000 });
		const headless = fakeCtx({ hasUI: false });
		await before(quiet.pi, headless.ctx);
		await compacted(quiet.pi, headless.ctx, "S");
		expect(headless.notes).toEqual([]);
		const plain = setup({ compact: summaryOf("S") });
		const { ctx, notes } = fakeCtx();
		await before(plain.pi, ctx);
		await compacted(plain.pi, ctx, "S");
		expect(notes).toEqual([["smart-compaction: 210,000 tokens, pi summary, $0.01, 75% from cache", "info"]]);
	});

	test("token cap: the line counts the failed first attempt", async () => {
		const calls: any[][] = [];
		const { pi } = setup({
			estimateTokens: () => 50_000,
			compact: async (...args: any[]) => {
				calls.push(args);
				if (calls.length === 1) throw new Error(CAP);
				return { summary: "S2", firstKeptEntryId: "e5", tokensBefore: 210_000, usage: USAGE };
			},
		});
		const { ctx, notes } = fakeCtx({ model: OPUS });
		await before(pi, ctx);
		await compacted(pi, ctx, "S2");
		expect(notes.at(-1)).toEqual(["smart-compaction: 210,000 → ~110,001 tokens, pi summary, $0.01, 75% from cache (+1 failed attempt not counted)", "info"]);
	});

	test("a retry of pi compact(): the line counts each failed attempt", async () => {
		const { pi } = setup({
			estimateTokens: () => 50_000,
			compact: async (...args: any[]) => {
				args[10]?.onRetryScheduled?.(1, 3, 1_000, "overloaded");
				args[10]?.onRetryScheduled?.(2, 3, 2_000, "overloaded");
				return { summary: "S", firstKeptEntryId: "e5", tokensBefore: 210_000, usage: USAGE };
			},
		});
		const { ctx, notes } = fakeCtx();
		await before(pi, ctx);
		await compacted(pi, ctx, "S");
		expect(notes.at(-1)).toEqual([`${LINE} (+2 failed attempts not counted)`, "info"]);
	});

	test("a new session forgets the stored summary", async () => {
		const { pi } = setup({ compact: summaryOf("S"), estimateTokens: () => 50_000 });
		const { ctx, notes } = fakeCtx();
		await before(pi, ctx);
		await pi.emit("session_start", { reason: "new" }, ctx);
		const count = notes.length;
		await compacted(pi, ctx, "S");
		expect(notes).toHaveLength(count);
	});
});

describe("prune", () => {
	// The handler counts of register() in v0.1.3 (tag v0.1.3), with the deps of setup(): recorded before the prune was wired.
	const V013_COUNTS: Record<string, number> = {
		session_start: 5,
		before_provider_request: 1,
		session_compact: 2,
		session_tree: 1,
		model_select: 2,
		agent_settled: 1,
		turn_end: 1,
		session_before_compact: 1,
		session_before_tree: 1,
	};
	const EFF = { enabled: true, reserveTokens: 400_001, keepRecentTokens: 1_500 };
	const OPUS_CACHE = { ...OPUS, compat: { supportsMidConvoEffort: true }, cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, promptCache: { short: 300, long: 3600 } };
	const SYSTEM = { role: "system", content: "SYSTEM PROMPT", toolsAdded: [{ name: "read" }, { name: "compact_context" }], timestamp: 0 };
	const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const USAGE = { input: 100, output: 2_000, cacheRead: 200_000, cacheWrite: 5_000, totalTokens: 207_100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 } };
	/** The step of the model: a call of compact_context and its result. */
	const A5 = {
		role: "assistant",
		content: [{ type: "toolCall", id: "call-1", name: "compact_context", arguments: { keep: "KEEP-X" } }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		stopReason: "toolUse",
		usage: ZERO,
		timestamp: 100,
	};
	const R5 = { role: "toolResult", toolCallId: "call-1", toolName: "compact_context", content: [{ type: "text", text: "planned" }], isError: false, timestamp: 101 };
	const finalAssistant = (sm: any, timestamp: number) =>
		sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "done" }], api: "anthropic-messages", provider: "anthropic", model: "claude-opus-5-5", stopReason: "stop", usage: ZERO, timestamp });
	const resultEntry = (sm: any, toolCallId: string) =>
		sm.getBranch().findLast((entry: any) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === toolCallId).id;

	/**
	 * register() with the real loader of prepareCompaction and the real convertToLlm, a session of 7 rounds, and a fake ctx with a
	 * fake streamSimple (as cachedSetup of tests/trigger.test.ts). With compaction true, the session ends with a compaction entry.
	 * With note true, it ends with a hidden note of the trigger. request() emits context_with_system, then before_provider_request.
	 */
	async function pruneSetup(options: { env?: Record<string, string>; compaction?: boolean; note?: boolean } = {}) {
		const { importPrepareCompaction } = await import("../lib/pi-internal.ts");
		const { convertToLlm } = await import(`${PI_DIST}/core/messages.js`);
		const { SessionManager } = await import(`${PI_DIST}/index.js`);
		const { addRound, toPayload } = await import("./fakes.ts");
		const pi = fakePi();
		const state = register(pi, {
			compact: async () => ({}),
			loadPrepareCompaction: () => importPrepareCompaction(PI_PKG),
			convertToLlm,
			getSupportedThinkingLevels,
			SettingsManager: {
				create: () => ({ getCompactionSettings: () => EFF, getRetrySettings: () => RETRY, getBlockImages: () => false }),
			},
			getAgentDir: () => "/x/agent",
			pkgDir: PKG,
			entryPath: join(PKG, "extensions/smart-compaction.ts"),
			env: options.env ?? { PI_SMART_COMPACTION_PRUNE: "on" },
		});
		const sm = SessionManager.inMemory("/tmp");
		for (let i = 1; i <= 7; i++) addRound(sm, i);
		finalAssistant(sm, 50);
		if (options.compaction ?? true) sm.appendCompaction("summary", sm.getBranch()[0].id, 50_000);
		if (options.note) sm.appendCustomMessageEntry("smart-compaction:context", "a note", false);
		const requests: any[] = [];
		const streamSimple = (model: any, context: any, opts: any) => {
			const call: any = { model, context, options: opts };
			requests.push(call);
			return {
				result: async () => {
					const candidate = toPayload(context.messages);
					call.payload = (await opts.onPayload?.(candidate, model)) ?? candidate;
					return { role: "assistant", content: [{ type: "text", text: "## Goal\nCACHED" }], api: "anthropic-messages", provider: "anthropic", model: "claude-opus-5-5", stopReason: "stop", usage: USAGE, timestamp: 200 };
				},
			};
		};
		let tokens = 100_000;
		const ctx: any = {
			hasUI: false,
			model: OPUS_CACHE,
			modelRegistry: { streamSimple },
			sessionManager: sm,
			cwd: "/tmp",
			isProjectTrusted: () => false,
			signal: new AbortController().signal,
			getContextUsage: () => ({ tokens, contextWindow: OPUS_CACHE.contextWindow, percent: (tokens * 100) / OPUS_CACHE.contextWindow }),
		};
		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		/** One agent request: the messages of the session, the result of context_with_system, and the payload from that result. */
		const request = async () => {
			const messages = [SYSTEM, ...sm.buildSessionProjection().messages];
			const result = await pi.emit("context_with_system", { type: "context_with_system", messages }, ctx);
			const sent = result?.messages ?? messages;
			await pi.emit("before_provider_request", { type: "before_provider_request", payload: toPayload(convertToLlm(sent)) }, ctx);
			return { messages, sent };
		};
		const turnEnd = (size: number, message: any = {}, toolResults: any[] = []) => {
			tokens = size;
			return pi.emit("turn_end", { type: "turn_end", entries: [], message, toolResults, outcome: "completed" }, ctx);
		};
		/** The model calls compact_context. pi appends the step to the session, then emits turn_end. */
		const compactStep = async () => {
			tokens = 200_000;
			expect(await pi.tools.compact_context.execute("call-1", { keep: "KEEP-X" }, undefined, undefined, ctx)).toBeDefined();
			sm.appendMessage(A5);
			sm.appendMessage(R5);
			return turnEnd(200_000, A5, [R5]);
		};
		return { pi, state, sm, ctx, requests, request, turnEnd, compactStep, stubOf: (id: string) => {
			const entryId = resultEntry(sm, id);
			return `[smart-compaction: tool output removed to save context. Tool: read. Path: f${id.slice(1)}. Size: 4,000 characters. To see it again, call recall_output with id "${entryId}".]`;
		} };
	}
	const resultOf = (messages: any[], toolCallId: string) => messages.find((message: any) => message.role === "toolResult" && message.toolCallId === toolCallId);

	test("prune off: the handler counts of v0.1.3, plus one session_start and one session_tree handler, and no recall_output", () => {
		const { pi } = setup();
		const counts = Object.fromEntries(Object.entries(pi.handlers).map(([name, list]) => [name, list.length]));
		expect(counts).toEqual({ ...V013_COUNTS, session_start: V013_COUNTS.session_start + 1, session_tree: V013_COUNTS.session_tree + 1 });
		expect(pi.tools.recall_output).toBeUndefined();
	});

	test("prune off: a session with an applied prune gets recall_output at session_start", async () => {
		const { SessionManager } = await import(`${PI_DIST}/index.js`);
		const { addRound } = await import("./fakes.ts");
		const sm = SessionManager.inMemory("/tmp");
		for (let i = 1; i <= 2; i++) addRound(sm, i);
		const { pi } = setup();
		const ctx = { hasUI: false, sessionManager: sm };
		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		expect(pi.tools.recall_output).toBeUndefined();
		const t1 = resultEntry(sm, "t1");
		sm.appendCustomEntry("smart-compaction:prune", { version: "0.2.0", applied: true, trigger: "compaction", idleSeconds: null, arm: "on", items: [{ entryId: t1, toolCallId: "t1", tool: "read", chars: 4000 }], charsPerToken: 2.2 });
		await pi.emit("session_start", { type: "session_start", reason: "resume" }, ctx);
		expect(pi.tools.recall_output).toBeDefined();
	});

	test("order: the cached summary request has the stubs of the cold request", async () => {
		const p = await pruneSetup();
		const { messages, sent } = await p.request();
		// The cold request after the compaction has the stub in the t1 result.
		expect(resultOf(messages, "t1").content[0].text).toBe("x".repeat(4000));
		expect(resultOf(sent, "t1").content).toEqual([{ type: "text", text: p.stubOf("t1") }]);
		const result = await p.compactStep();
		expect(p.requests).toHaveLength(1);
		const summaryMessages = p.requests[0].context.messages;
		expect(resultOf(summaryMessages, "t1").content).toEqual([{ type: "text", text: p.stubOf("t1") }]);
		expect(result.entries.map((entry: any) => entry.type)).toEqual(["compaction"]);
		expect(result.entries[0].details.summarySource).toBe("cache");
	});

	test("order: a compaction plan and a pending prune in one turn_end give only the compaction draft", async () => {
		const p = await pruneSetup();
		await p.request();
		expect(p.state.prune).toMatchObject({ coldPoints: 1 });
		const result = await p.compactStep();
		expect(result.entries).toHaveLength(1);
		expect(result.entries[0].type).toBe("compaction");
		expect(result.entries.some((entry: any) => entry.type === "context_edit" || entry.type === "custom")).toBe(false);
	});

	test("order: a note and a pending prune in one turn_end give the note first, then the prune drafts", async () => {
		// No compaction: the cause is idle. The last touch is the final assistant message (time 50), and the context has a note.
		const p = await pruneSetup({ compaction: false, note: true });
		// The first measurement sets the base of the notes. The prune writes its arm record.
		const first = await p.turnEnd(100_000);
		expect(first.entries.map((entry: any) => entry.customType)).toEqual(["smart-compaction:prune-arm"]);
		const { sent } = await p.request();
		expect(resultOf(sent, "t1").content).toEqual([{ type: "text", text: p.stubOf("t1") }]);
		const result = await p.turnEnd(260_000);
		const kinds = result.entries.map((entry: any) => entry.customType ?? entry.type);
		expect(kinds).toEqual(["smart-compaction:context", "smart-compaction:prune", "context_edit", "context_edit"]);
		expect(result.entries[1].data).toMatchObject({ applied: true, trigger: "idle", arm: "on" });
	});

	test("the trigger off and prune on: the prune works and records trigger \"off\"", async () => {
		const p = await pruneSetup({ env: { PI_SMART_COMPACTION_PRUNE: "on", PI_SMART_COMPACTION_TRIGGER: "off" } });
		expect(p.pi.tools.compact_context).toBeUndefined();
		const { sent } = await p.request();
		expect(resultOf(sent, "t1").content).toEqual([{ type: "text", text: p.stubOf("t1") }]);
		const result = await p.turnEnd(100_000);
		const arm = result.entries[0];
		expect(arm.customType).toBe("smart-compaction:prune-arm");
		expect(arm.data).toMatchObject({ arm: "on", mode: "on", trigger: "off" });
		expect(result.entries.map((entry: any) => entry.customType ?? entry.type)).toEqual(["smart-compaction:prune-arm", "smart-compaction:prune", "context_edit", "context_edit"]);
	});

	test("the entry file passes getPromptCacheTtlMs when pi-ai has it", () => {
		const text = readFileSync(join(PKG, "extensions/smart-compaction.ts"), "utf8");
		expect(text).toContain('import * as piAi from "@earendil-works/pi-ai";');
		expect(text).toContain("getPromptCacheTtlMs: piAi.getPromptCacheTtlMs");
	});
});
