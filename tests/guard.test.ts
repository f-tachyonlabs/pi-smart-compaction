import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { otherCompactionPackages, otherPruningPackages, samePath, toolOwner } from "../lib/guard.ts";

const TMP = mkdtempSync(join(tmpdir(), "sc-guard-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const OWN = join(TMP, "own", "extensions", "smart-compaction.ts");
mkdirSync(join(TMP, "own", "extensions"), { recursive: true });
writeFileSync(OWN, "");
const info = (path: string, source: string) => ({ path, source });

describe("samePath", () => {
	test("a link and its target are the same path; other files are not", () => {
		const link = join(TMP, "link.ts");
		symlinkSync(OWN, link);
		expect(samePath(link, OWN)).toBe(true);
		expect(samePath(join(TMP, "own", "extensions", "..", "extensions", "smart-compaction.ts"), OWN)).toBe(true);
		expect(samePath(join(TMP, "other.ts"), OWN)).toBe(false);
	});

	test("win32: the case of the letters is not important", () => {
		expect(samePath("C:\\Users\\Me\\pkg\\entry.ts", "c:\\users\\me\\PKG\\entry.ts", "win32")).toBe(true);
		expect(samePath("C:\\Users\\Me\\pkg\\entry.ts", "C:\\Users\\Me\\pkg\\other.ts", "win32")).toBe(false);
		expect(samePath("/a/B", "/a/b", "linux")).toBe(false);
	});
});

describe("otherCompactionPackages", () => {
	test("an extension command with compact in its name gives its source", () => {
		const commands = [{ name: "cached-compaction", source: "extension", sourceInfo: info("/x/pi-cached-compaction/index.ts", "npm:pi-cached-compaction") }];
		expect(otherCompactionPackages(commands, [], OWN)).toEqual(["npm:pi-cached-compaction"]);
	});

	test("the own command and tool give nothing", () => {
		const commands = [{ name: "smart-compaction", source: "extension", sourceInfo: info(OWN, "npm:pi-smart-compaction") }];
		const tools = [{ name: "compact_context", sourceInfo: info(OWN, "npm:pi-smart-compaction") }];
		expect(otherCompactionPackages(commands, tools, OWN)).toEqual([]);
	});

	test("a prompt or skill command, a name without compact, and a built-in tool give nothing", () => {
		const commands = [
			{ name: "compact-notes", source: "prompt", sourceInfo: info("/x/prompts/compact-notes.md", "local") },
			{ name: "compact-skill", source: "skill", sourceInfo: info("/x/skills/compact/SKILL.md", "local") },
			{ name: "review", source: "extension", sourceInfo: info("/x/review.ts", "npm:review") },
		];
		const tools = [{ name: "compact", sourceInfo: info("builtin:compact", "builtin") }];
		expect(otherCompactionPackages(commands, tools, OWN)).toEqual([]);
	});

	test("tools match too, any case; the result is sorted and has each source one time", () => {
		const commands = [{ name: "Compactor", source: "extension", sourceInfo: info("/x/b.ts", "npm:b") }];
		const tools = [
			{ name: "COMPACT_NOW", sourceInfo: info("/x/b.ts", "npm:b") },
			{ name: "smart_compact", sourceInfo: info("/x/a.ts", "git:github.com/a/a") },
			{ name: "no_source", sourceInfo: undefined },
		];
		expect(otherCompactionPackages(commands, tools, OWN)).toEqual(["git:github.com/a/a", "npm:b"]);
	});
});

describe("otherPruningPackages", () => {
	test("otherPruningPackages: prune, pruner and unprune in any case; not builtin, not this package", () => {
		const commands = [
			{ name: "PRUNE", source: "extension", sourceInfo: info("/x/c.ts", "npm:c") },
			{ name: "prune-notes", source: "prompt", sourceInfo: info("/x/prompts/prune.md", "local") },
			{ name: "compactor", source: "extension", sourceInfo: info("/x/d.ts", "npm:d") },
		];
		const tools = [
			{ name: "Pruner", sourceInfo: info("/x/b.ts", "npm:b") },
			{ name: "unprune_output", sourceInfo: info("/x/a.ts", "git:github.com/a/a") },
			{ name: "prune", sourceInfo: info("builtin:prune", "builtin") },
			{ name: "prune_now", sourceInfo: info(OWN, "npm:pi-smart-compaction") },
			{ name: "no_source", sourceInfo: undefined },
		];
		expect(otherPruningPackages(commands, tools, OWN)).toEqual(["git:github.com/a/a", "npm:b", "npm:c"]);
		expect(otherPruningPackages([], [], OWN)).toEqual([]);
	});
});

describe("toolOwner", () => {
	test("another path gives its source; without a source, its path", () => {
		expect(toolOwner([{ name: "compact_context", sourceInfo: info("/x/other/index.ts", "npm:other") }], OWN)).toBe("npm:other");
		expect(toolOwner([{ name: "compact_context", sourceInfo: info("/x/other/index.ts", "") }], OWN)).toBe("/x/other/index.ts");
	});

	test("an origin word of pi (cli, local, auto) is not a package name: the path names the owner", () => {
		for (const source of ["cli", "local", "auto"]) {
			expect(toolOwner([{ name: "compact_context", sourceInfo: info("/x/other.ts", source) }], OWN)).toBe("/x/other.ts");
		}
		expect(otherCompactionPackages([{ name: "compactor", source: "extension", sourceInfo: info("/x/c.ts", "cli") }], [], OWN)).toEqual(["/x/c.ts"]);
	});

	test("the own path, also through a link, gives undefined; no compact_context gives undefined", () => {
		expect(toolOwner([{ name: "compact_context", sourceInfo: info(OWN, "local") }], OWN)).toBeUndefined();
		const linkDir = join(TMP, "own-link");
		symlinkSync(join(TMP, "own"), linkDir);
		expect(toolOwner([{ name: "compact_context", sourceInfo: info(join(linkDir, "extensions", "smart-compaction.ts"), "local") }], OWN)).toBeUndefined();
		expect(toolOwner([{ name: "read", sourceInfo: info("/x/r.ts", "npm:r") }], OWN)).toBeUndefined();
		expect(toolOwner([{ name: "compact_context" }], OWN)).toBeUndefined();
	});

	test("win32: C:\\Pkg\\Ext.ts and c:/pkg/ext.ts are the same path", () => {
		expect(toolOwner([{ name: "compact_context", sourceInfo: info("c:/pkg/ext.ts", "local") }], "C:\\Pkg\\Ext.ts", "win32")).toBeUndefined();
		expect(toolOwner([{ name: "compact_context", sourceInfo: info("c:/pkg/other.ts", "npm:o") }], "C:\\Pkg\\Ext.ts", "win32")).toBe("npm:o");
	});
});

describe("passive mode", () => {
	const { register } = require("../lib/extension.ts");
	const { runStatus } = require("../lib/command.ts");
	const { fakePi } = require("./fakes.ts");
	const PKG = join(import.meta.dir, "..");
	const ENTRY = join(PKG, "extensions", "smart-compaction.ts");
	const MODEL = { provider: "anthropic", id: "claude-haiku-5-5", api: "anthropic-messages", contextWindow: 1_000_000, reasoning: true };
	const effective = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };

	function setup(owner: { path: string; source: string }, env: Record<string, string> = {}) {
		const pi: any = fakePi();
		const summaries: unknown[] = [];
		const deps = {
			compact: async (...args: unknown[]) => {
				summaries.push(args);
				return { summary: "S", firstKeptEntryId: "e1", tokensBefore: 1 };
			},
			getSupportedThinkingLevels: () => ["off", "low", "medium", "high"],
			SettingsManager: { create: () => ({ getCompactionSettings: () => effective, getRetrySettings: () => ({}), getBlockImages: () => false }) },
			getAgentDir: () => join(TMP, "agent"),
			pkgDir: PKG,
			entryPath: ENTRY,
			env,
		};
		const state = register(pi, deps);
		pi.getAllTools = () => [{ name: "compact_context", sourceInfo: owner }];
		pi.getCommands = () => [];
		const notes: Array<[string, string]> = [];
		const ctx: any = {
			hasUI: true,
			ui: { notify: (message: string, type: string) => notes.push([message, type]), setStatus: () => {} },
			model: MODEL,
			cwd: TMP,
			isProjectTrusted: () => false,
			getContextUsage: () => ({ tokens: 700_000, contextWindow: 1_000_000, percent: 70 }),
			getSystemPrompt: () => "",
		};
		return { pi, state, deps, ctx, notes, summaries };
	}

	/** The requests that the reasoning handler saw: the changed ones and the unchanged ones of each reason. */
	const handled = (state: any) => state.reasoning.requests + Object.values(state.reasoning.unchanged as Record<string, number>).reduce((a, b) => a + b, 0);

	const signedPayload = () => ({
		model: "claude-haiku-5-5",
		messages: [
			{ role: "user", content: [{ type: "text", text: "Q1" }] },
			{ role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "s" }, { type: "text", text: "A1" }] },
			{ role: "user", content: [{ type: "text", text: "Q2", cache_control: { type: "ephemeral" } }] },
		],
	});

	test("another owner: one SC_CONFLICT warning, the handlers do nothing, and the status says passive", async () => {
		const { pi, state, deps, ctx, notes, summaries } = setup({ path: "/x/other/index.ts", source: "npm:pi-other-compaction" });
		await pi.emit("session_start", { reason: "startup" }, ctx);
		expect(state.passive).toEqual({ owner: "npm:pi-other-compaction" });
		expect(notes).toHaveLength(1);
		expect(notes[0][1]).toBe("warning");
		expect(notes[0][0]).toStartWith("smart-compaction: another package owns compact_context: npm:pi-other-compaction. This package does nothing in this session.");
		expect(notes[0][0]).toEndWith("(SC_CONFLICT)");
		const payload = signedPayload();
		expect(await pi.emit("before_provider_request", { payload }, ctx)).toBeUndefined();
		expect(payload).toEqual(signedPayload());
		expect(await pi.emit("context_with_system", { messages: [] }, ctx)).toBeUndefined();
		expect(await pi.emit("turn_end", { entries: [], toolResults: [], outcome: "completed" }, ctx)).toBeUndefined();
		const preparation = { firstKeptEntryId: "e1", messagesToSummarize: [], turnPrefixMessages: [], tokensBefore: 1, fileOps: { read: new Set(), edited: new Set() }, settings: effective };
		expect(await pi.emit("session_before_compact", { preparation, branchEntries: [], signal: new AbortController().signal }, ctx)).toBeUndefined();
		expect(await pi.emit("session_before_tree", { preparation: { userWantsSummary: true } }, ctx)).toBeUndefined();
		await pi.emit("model_select", { model: { ...MODEL, id: "other" } }, ctx);
		expect(summaries).toEqual([]);
		expect(notes).toHaveLength(1);
		expect(handled(state)).toBe(0);
		pi.getCommands = () => [{ name: "compactor", source: "extension", sourceInfo: { path: "/x/other/index.ts", source: "npm:pi-other-compaction" } }];
		await pi.emit("session_start", { reason: "reload" }, ctx);
		expect(state.otherPackages).toEqual([]);
		expect(runStatus(ctx, deps, state)).toHaveLength(1);
		expect(runStatus(ctx, deps, state)[0]).toMatch(/^smart-compaction \S+: passive \(another package owns compact_context: npm:pi-other-compaction\)\.$/);
	});

	test("only the own tool: active, and no warning", async () => {
		const { pi, state, ctx, notes } = setup({ path: ENTRY, source: "local" });
		await pi.emit("session_start", { reason: "startup" }, ctx);
		expect(state.passive).toBeUndefined();
		expect(notes).toEqual([]);
		await pi.emit("before_provider_request", { payload: signedPayload() }, ctx);
		expect(handled(state)).toBe(1);
	});

	test("trigger off: another package's compact_context does not make this package passive", async () => {
		const { pi, state, ctx, notes } = setup({ path: "/x/other/index.ts", source: "npm:pi-other-compaction" }, { PI_SMART_COMPACTION_TRIGGER: "off" });
		pi.getCommands = () => [{ name: "compactor", source: "extension", sourceInfo: { path: "/x/other/index.ts", source: "npm:pi-other-compaction" } }];
		await pi.emit("session_start", { reason: "startup" }, ctx);
		expect(state.passive).toBeUndefined();
		expect(notes.filter(([m]) => m.endsWith("(SC_CONFLICT)"))).toEqual([]);
		// The hint of other packages names the owner of the tool.
		expect(state.otherPackages).toEqual(["npm:pi-other-compaction"]);
		// The summary hook still runs.
		const preparation = { firstKeptEntryId: "e1", messagesToSummarize: [], turnPrefixMessages: [], tokensBefore: 1, fileOps: { read: new Set(), edited: new Set() }, settings: effective };
		const result = await pi.emit("session_before_compact", { preparation, branchEntries: [], signal: new AbortController().signal }, ctx);
		expect(result).toBeDefined();
	});

	test("a later session_start without the other owner makes the package active again", async () => {
		const { pi, state, ctx } = setup({ path: "/x/other/index.ts", source: "npm:o" });
		await pi.emit("session_start", { reason: "startup" }, ctx);
		expect(state.passive).toEqual({ owner: "npm:o" });
		pi.getAllTools = () => [{ name: "compact_context", sourceInfo: { path: ENTRY, source: "local" } }];
		await pi.emit("session_start", { reason: "reload" }, ctx);
		expect(state.passive).toBeUndefined();
	});
});
