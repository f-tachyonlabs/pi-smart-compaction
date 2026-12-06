// Integration test: a real pi AgentSession (pi 1.7.0 SDK) with the faux provider of pi-ai and the real register().
// The faux provider makes no network request and has no cost. The tests check the context notes, the compact_context tool,
// and the compaction from end to end.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { register } from "../lib/extension.ts";
import { importPrepareCompaction } from "../lib/pi-internal.ts";
import { TRIGGER_FALLBACK } from "../lib/texts.ts";
import { PI_AI, PI_PKG } from "./fakes.ts";

const PKG = join(import.meta.dir, "..");
const pi = await import(pathToFileURL(join(PI_PKG, "dist/index.js")).href);
const ai = await import(pathToFileURL(join(PI_AI, "dist/index.js")).href);

// Each temp dir is under TMP. The run removes TMP at the end.
const TMP = mkdtempSync(join(tmpdir(), "sc-integration-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

/** A step of the script. The reply function makes the message at the time of the request, so that its timestamp is correct. */
type Step = () => any;
/** A step with a text reply. */
const say = (text: string): Step => () => ai.fauxAssistantMessage(text);
/** A step with one or more tool calls in one message. */
const call =
	(...calls: Array<[string, Record<string, unknown>]>): Step =>
	() =>
		ai.fauxAssistantMessage(
			calls.map(([name, args]) => ai.fauxToolCall(name, args)),
			{ stopReason: "toolUse" },
		);

interface Run {
	session: any;
	/** The JSON text of each model request, other than the summary requests. */
	requests: string[];
	/** The JSON text of each summary request. */
	summaries: string[];
	/** The context size at each turn_end, before pi applies the entries of the handlers. */
	usages: Array<number | null | undefined>;
	/** The arguments of each compact() call through the extension. */
	compactCalls: any[][];
}

/** The session of the current test. afterEach disposes it. */
let current: any;
/** The model refreshes that pi started and did not wait for. */
const refreshes: Promise<unknown>[] = [];
afterEach(async () => {
	await current?.dispose();
	current = undefined;
	// A refresh reads auth.json in the temp dir. If it ends after afterAll, it makes the removed dir again.
	await Promise.allSettled(refreshes.splice(0));
});

/**
 * Start a pi session with the faux model (window 100,000), the extension, and the big_read test tool.
 * One reply function serves each request: a summary request gets "FAUX SUMMARY", and each other request gets the next step of the script.
 */
async function startSession(
	name: string,
	compaction: { reserveTokens: number; keepRecentTokens: number },
	config: Record<string, unknown>,
	script: Step[],
): Promise<Run> {
	const dir = join(TMP, name, "agent");
	const gd = join(TMP, name, "gd");
	mkdirSync(dir, { recursive: true });
	mkdirSync(gd, { recursive: true });
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ compaction: { enabled: true, ...compaction } }));
	cpSync(join(PKG, "policy"), join(gd, "policy"), { recursive: true });
	writeFileSync(join(gd, "config.json"), JSON.stringify(config));

	const faux = ai.fauxProvider({ models: [{ id: "faux-100k", contextWindow: 100_000, reasoning: false }] });
	const modelRuntime = await pi.ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json") });
	// registerNativeProvider() starts a refresh and does not wait for it. Keep the promise of each refresh for afterEach.
	const refresh = modelRuntime.refresh.bind(modelRuntime);
	modelRuntime.refresh = (options?: unknown) => {
		const promise = refresh(options);
		refreshes.push(promise);
		return promise;
	};
	modelRuntime.registerNativeProvider(faux.provider);
	const compactCalls: any[][] = [];
	const compact = (...args: any[]) => {
		compactCalls.push(args);
		return pi.compact(...args);
	};
	const ext = (api: any) =>
		register(api, {
			compact,
			getSupportedThinkingLevels: ai.getSupportedThinkingLevels,
			SettingsManager: pi.SettingsManager,
			getAgentDir: () => dir,
			pkgDir: gd,
			entryPath: join(PKG, "extensions/smart-compaction.ts"),
			env: {},
			loadPrepareCompaction: () => importPrepareCompaction(PI_PKG),
		});
	// The context at each turn_end. This factory loads after smart-compaction, so it sees the value before pi applies the entries of the handlers.
	const usages: Array<number | null | undefined> = [];
	const tools = (api: any) => {
		api.registerTool({
			name: "big_read",
			label: "Big read",
			description: "Test tool.",
			parameters: { type: "object", properties: { chars: { type: "number" } }, required: ["chars"] },
			execute: async (_id: string, p: any) => ({ content: [{ type: "text", text: "r".repeat(p.chars) }], details: {} }),
		});
		api.on("turn_end", (_e: any, ctx: any) => {
			usages.push(ctx.getContextUsage()?.tokens);
		});
	};

	const requests: string[] = [];
	const summaries: string[] = [];
	let next = 0;
	const reply = (context: unknown) => {
		const text = JSON.stringify(context);
		if (text.includes("context summarization assistant")) {
			summaries.push(text);
			return ai.fauxAssistantMessage("## Goal\nFAUX SUMMARY");
		}
		requests.push(text);
		// After the last step, the reply "SCRIPT END" makes the check of the last message fail.
		return (script[next++] ?? say("SCRIPT END"))();
	};
	faux.setResponses(Array.from({ length: 40 }, () => reply));

	// The loader reads no skills and no context files (AGENTS.md). Thus the base context does not depend on the files of the host.
	const resourceLoader = new pi.DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		extensionFactories: [ext, tools],
		noSkills: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();
	const { session } = await pi.createAgentSession({
		cwd: dir,
		agentDir: dir,
		model: faux.getModel(),
		thinkingLevel: "off",
		modelRuntime,
		resourceLoader,
		sessionManager: pi.SessionManager.inMemory(dir),
		settingsManager: pi.SettingsManager.create(dir, dir),
	});
	current = session;
	return { session, requests, summaries, usages, compactCalls };
}

/** The text in a JSON string, without the quotes. A request text is JSON, so it contains this form. */
const inJson = (text: string) => JSON.stringify(text).slice(1, -1);
/** The messages of the message entries. */
const messagesOf = (entries: any[]) => entries.filter((entry) => entry.type === "message").map((entry) => entry.message);
/** The text blocks of a message, joined. */
const textOf = (message: any) =>
	message.content
		.filter((block: any) => block.type === "text")
		.map((block: any) => block.text)
		.join("");
/** The text of the last assistant message. */
const lastAssistantText = (entries: any[]) =>
	textOf(
		messagesOf(entries)
			.filter((message) => message.role === "assistant")
			.at(-1),
	);
/** The entries of the context notes. */
const notesOf = (entries: any[]) =>
	entries.filter((entry) => entry.type === "custom_message" && entry.customType === "smart-compaction:context");
/** The compaction entries. */
const compactionsOf = (entries: any[]) => entries.filter((entry) => entry.type === "compaction");

describe("integration (pi AgentSession with the faux provider)", () => {
	test("notes, an early compact_context call, and a compaction by the tool", async () => {
		// The threshold of pi is 100,000 - 40,001 + 1 = 60,000. The notes are 15,000, 25,000, and 40,000. The tool minimum is 15,000.
		const run = await startSession("a", { reserveTokens: 40_001, keepRecentTokens: 2_000 }, { noteFloor: 1000 }, [
			say("OK"),
			call(["compact_context", { keep: "EARLY" }]),
			call(["big_read", { chars: 60_000 }]),
			call(["big_read", { chars: 110_000 }]),
			call(["compact_context", { keep: "KEEP-X" }]),
			say("DONE"),
		]);
		await run.session.prompt("P1");
		await run.session.prompt("P2");
		const entries = run.session.sessionManager.getEntries();

		// The sizes of the script work when the base context is below 10,000 tokens.
		expect(run.usages[0]).toBeLessThan(10_000);
		expect(run.requests[0]).toContain('"compact_context"');
		expect(run.requests[0]).toContain(inJson(TRIGGER_FALLBACK.toolDescription));

		// S1: the context is below the tool minimum.
		const toolResults = messagesOf(entries).filter((message) => message.role === "toolResult" && message.toolName === "compact_context");
		expect(toolResults[0].isError).toBe(true);
		expect(textOf(toolResults[0])).toMatch(
			/^compact_context did not run: the context has [\d,]+ tokens\. A compaction is useful only above 15,000 tokens\. \(SC_TOOL_TOO_SMALL\)$/,
		);

		// S2 crosses 15,000 (the first note). S3 crosses 25,000 and 40,000 (one note with the text of 40,000).
		const notes = notesOf(entries);
		expect(notes).toHaveLength(2);
		for (const note of notes) expect(note.display).toBe(false);
		expect(notes[0].content).toMatch(
			/^Context note: the context has [\d,]+ tokens, \d+% of the window\. pi compacts automatically at 60,000 tokens\. Do not compact only/,
		);
		expect(notes[1].content).toMatch(
			/^Context note: the context has [\d,]+ tokens, \d+% of the window\. pi compacts automatically at 60,000 tokens\. Call compact_context at the next natural break\./,
		);
		expect(run.requests[3]).toContain(inJson(notes[0].content));

		// S4: the tool compaction at turn_end. pi does not compact.
		const compactions = compactionsOf(entries);
		expect(compactions).toHaveLength(1);
		expect(compactions[0].fromHook).toBe(true);
		expect(compactions[0].summary).toContain("FAUX SUMMARY");
		expect(run.compactCalls).toHaveLength(1);
		// Each summary request has the keep text and the summary instructions.
		expect(run.summaries.length).toBeGreaterThan(0);
		for (const summary of run.summaries) {
			expect(summary).toContain("KEEP-X");
			expect(summary).toContain("Size limit: write ");
		}

		// S5 sees the summary, and the big tool results are gone.
		expect(run.requests[5]).toContain("FAUX SUMMARY");
		expect(run.requests[5]).not.toContain("r".repeat(1000));
		expect(run.requests).toHaveLength(6);
		expect(lastAssistantText(entries)).toBe("DONE");
	}, 30_000);

	test("a tool step above the threshold of pi gives one compaction", async () => {
		// The threshold of pi is 100,000 - 70,001 + 1 = 30,000. The note is 5,000. The tool minimum is 5,000.
		const run = await startSession("b", { reserveTokens: 70_001, keepRecentTokens: 2_000 }, { noteFloor: 1000, notePercents: [5] }, [
			call(["big_read", { chars: 80_000 }]),
			call(["big_read", { chars: 40_000 }], ["compact_context", { keep: "KEEP-B" }]),
			say("DONE"),
		]);
		await run.session.prompt("P");
		const entries = run.session.sessionManager.getEntries();

		// The tool step S2 went above the threshold of pi.
		expect(run.usages[0]).toBeLessThan(30_000);
		expect(run.usages[1]).toBeGreaterThan(30_000);

		// The tool compaction at turn_end came first. Then pi saw a small context and did not compact a second time.
		const compactions = compactionsOf(entries);
		expect(compactions).toHaveLength(1);
		expect(compactions[0].fromHook).toBe(true);
		expect(typeof compactions[0].tokensBefore).toBe("number");
		expect(compactions[0].tokensBefore).toBeGreaterThan(0);
		expect(run.compactCalls).toHaveLength(1);

		// A split turn: one prompt with a tool chain gives a turn prefix.
		const preparation = run.compactCalls[0][0];
		expect(preparation.isSplitTurn).toBe(true);
		expect(preparation.turnPrefixMessages.length).toBeGreaterThan(0);
		expect(run.summaries.length).toBeGreaterThan(0);
		// The summary requests include the turn-prefix summary. Each request gets the keep text and the summary instructions.
		for (const summary of run.summaries) {
			expect(summary).toContain("KEEP-B");
			expect(summary).toContain("Size limit: write ");
		}

		expect(run.requests).toHaveLength(3);
		expect(lastAssistantText(entries)).toBe("DONE");
	}, 30_000);

	test("a note at the last turn_end of a prompt makes no extra request, and the model sees the note with the next prompt", async () => {
		// The threshold of pi is 100,000 - 40,001 + 1 = 60,000. The notes are 15,000, 25,000, and 40,000.
		const run = await startSession("c", { reserveTokens: 40_001, keepRecentTokens: 2_000 }, { noteFloor: 1000 }, [
			say("OK"),
			say("t".repeat(60_000)),
			say("DONE"),
		]);
		// The turn_end of P1 is the first measurement, so it sets the note base.
		// P2 has one text step (about 15,000 tokens). Thus its turn_end is the last turn_end of P2.
		await run.session.prompt("P1");
		await run.session.prompt("P2");

		// The context after P2 is between 15,000 and 25,000, so the step crossed only the first note value.
		expect(run.usages[1]).toBeGreaterThan(15_000);
		expect(run.usages[1]).toBeLessThan(25_000);
		const notes = notesOf(run.session.sessionManager.getEntries());
		expect(notes).toHaveLength(1);
		expect(notes[0].display).toBe(false);
		// The note did not start an extra request. P1 and P2 made one request each.
		expect(run.requests).toHaveLength(2);

		// The model sees the note with the next prompt.
		await run.session.prompt("P3");
		expect(run.requests[2]).toContain(inJson(notes[0].content));
		expect(run.requests).toHaveLength(3);
		expect(lastAssistantText(run.session.sessionManager.getEntries())).toBe("DONE");
	}, 30_000);

	test("a model that is not in the registry uses pi's defaults after apply (no top-level values)", async () => {
		const run = await startSession("defaults", {} as any, {}, []);
		const notes: string[] = [];
		const ui = { notify: (message: string) => notes.push(message), confirm: async () => true };
		await run.session.bindExtensions({
			uiContext: new Proxy(ui, { get: (target: any, name) => target[name] ?? (() => undefined) }),
			mode: "interactive",
			commandContextActions: { reload: async () => {} },
			onError: () => {},
		});
		await run.session.prompt("/smart-compaction apply");
		const dir = join(TMP, "defaults", "agent");
		const compaction = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).compaction;
		expect(Object.keys(compaction).sort()).toEqual(["enabled", "modelOverrides"]);
		const other = { provider: "other", id: "small-32k", contextWindow: 32_768 };
		// pi's default reserve: compaction starts at 32,768 - 16,384 + 1 = 16,385 tokens, not at 0.
		expect(pi.SettingsManager.create(dir, dir).getCompactionSettings(other).reserveTokens).toBe(16_384);
	}, 30_000);

	test("apply and reset with a UI: the session reloads, the new instance shows the result, and pi reports no error", async () => {
		const run = await startSession("reload", { reserveTokens: 16_384, keepRecentTokens: 20_000 }, {}, []);
		const notes: Array<[string, string]> = [];
		const errors: string[] = [];
		const ui = {
			notify: (message: string, type = "info") => notes.push([message, type]),
			confirm: async () => true,
		};
		// The UI of pi has more methods. The package uses only notify, confirm, and setStatus here.
		const uiContext = new Proxy(ui, { get: (target: any, name) => target[name] ?? (() => undefined) });
		const session = run.session;
		await session.bindExtensions({
			uiContext,
			mode: "interactive",
			commandContextActions: {
				waitForIdle: async () => {},
				newSession: async () => ({ cancelled: true }),
				fork: async () => ({ cancelled: true }),
				navigateTree: async () => ({ cancelled: true }),
				switchSession: async () => ({ cancelled: true }),
				reload: async () => {
					await session.reload();
				},
			},
			onError: (error: any) => errors.push(error.error),
		});
		const dir = join(TMP, "reload", "agent");
		const key = `${session.model.provider}/${session.model.id}`;
		const reserve = () => JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).compaction.modelOverrides?.[key]?.reserveTokens;

		await session.prompt("/smart-compaction apply");
		expect(errors).toEqual([]);
		expect(reserve()).toBe(25_001);
		// The real SettingsManager of pi: a model that is not in the registry keeps the top-level value of the user.
		const other = { provider: "other", id: "small-32k", contextWindow: 32_768 };
		expect(pi.SettingsManager.create(dir, dir).getCompactionSettings(other)).toEqual({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 });
		const applied = notes.filter(([text]) => text.startsWith("Changed: "));
		expect(applied.map(([text, type]) => [text.split("\n").at(-1), type])).toEqual([["The session reloaded.", "info"]]);

		await session.prompt("/smart-compaction reset");
		expect(errors).toEqual([]);
		expect(reserve()).toBeUndefined();
		expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).compaction).toEqual({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 });
		expect(notes.filter(([text]) => text.startsWith("Changed: "))).toHaveLength(2);
	}, 30_000);

	test("a reload that fails after pi made the ctx stale: the result still shows, with the backup path, and pi reports no extension error", async () => {
		const run = await startSession("reload-fails", { reserveTokens: 16_384, keepRecentTokens: 20_000 }, {}, []);
		const notes: Array<[string, string]> = [];
		const errors: string[] = [];
		const ui = { notify: (message: string, type = "info") => notes.push([message, type]), confirm: async () => true };
		const uiContext = new Proxy(ui, { get: (target: any, name) => target[name] ?? (() => undefined) });
		const session = run.session;
		const reloadErrors: string[] = [];
		await session.bindExtensions({
			uiContext,
			mode: "tui",
			commandContextActions: {
				waitForIdle: async () => {},
				newSession: async () => ({ cancelled: true }),
				fork: async () => ({ cancelled: true }),
				navigateTree: async () => ({ cancelled: true }),
				switchSession: async () => ({ cancelled: true }),
				// As interactive mode: pi catches a reload error and shows "Reload failed".
				reload: async () => {
					try {
						await session.reload();
					} catch (err) {
						reloadErrors.push((err as Error).message);
					}
				},
			},
			onError: (error: any) => errors.push(error.error),
		});
		// The reload fails after pi made the old ctx stale (agent-session.js: invalidate, then the reload of the resources).
		const loader = (session as any)._resourceLoader;
		loader.reload = async () => {
			throw new Error("test: the resource reload failed");
		};
		await session.prompt("/smart-compaction apply");
		expect(reloadErrors).toEqual(["test: the resource reload failed"]);
		expect(errors).toEqual([]);
		const shown = notes.filter(([text]) => text.startsWith("Changed: "));
		expect(shown).toHaveLength(1);
		expect(shown[0][1]).toBe("info");
		expect(shown[0][0]).toContain("Backup: ");
		expect(shown[0][0]).toEndWith("Run /reload to use the new values.");
	}, 30_000);
});
