// Fakes and paths that more than one test file uses.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The pi package that the tests use. The tests load real pi functions from it by absolute path.
 * If PI_PACKAGE_DIR is set, the tests use it, as pi does. Else they use the dev dependency in node_modules.
 */
export const PI_PKG = process.env.PI_PACKAGE_DIR || join(import.meta.dir, "../node_modules/@earendil-works/pi-coding-agent");
if (!existsSync(join(PI_PKG, "package.json"))) throw new Error("pi not found: run bun install, or set PI_PACKAGE_DIR");
/** The pi-ai package of that pi: nested in its node_modules, or next to it. */
export const PI_AI = [join(PI_PKG, "node_modules/@earendil-works/pi-ai"), join(dirname(PI_PKG), "pi-ai")].find((dir) =>
	existsSync(join(dir, "package.json")),
) as string;
if (!PI_AI) throw new Error(`pi-ai not found next to ${PI_PKG}`);

/**
 * A fake pi API for register(). It keeps a list of handlers for each event, and the commands and tools.
 * emit() calls the handlers of an event in sequence. It gives the last result other than undefined.
 * For before_provider_request, each handler gets the payload that the handler before it returned, as in pi.
 */
export function fakePi(level = "high") {
	const handlers: Record<string, Array<(e: any, c: any) => any>> = {};
	const commands: Record<string, any> = {};
	const tools: Record<string, any> = {};
	return {
		handlers,
		commands,
		tools,
		on(name: string, handler: (e: any, c: any) => any) {
			(handlers[name] ??= []).push(handler);
		},
		registerCommand(name: string, def: any) {
			commands[name] = def;
		},
		registerTool(def: any) {
			tools[def.name] = def;
		},
		getThinkingLevel: () => level,
		async emit(name: string, event: any, ctx: any) {
			let result: any;
			let current = event;
			for (const handler of handlers[name] ?? []) {
				const value = await handler(current, ctx);
				if (value === undefined) continue;
				result = value;
				if (name === "before_provider_request") current = { ...current, payload: value };
			}
			return result;
		},
	};
}

const usage = (n: number) => ({ input: n, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: n + 50, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const big = "x".repeat(4000);
/** Append one round: a user message, an assistant message with a tool call, and the tool result. */
export function addRound(sm: any, i: number): void {
	sm.appendMessage({ role: "user", content: [{ type: "text", text: `${i} ${big}` }], timestamp: 3 * i - 2 });
	sm.appendMessage({ role: "assistant", content: [{ type: "thinking", thinking: "t", thinkingSignature: "s" }, { type: "toolCall", id: `t${i}`, name: "read", arguments: { path: `f${i}` } }],
		api: "anthropic-messages", provider: "anthropic", model: "claude-opus-5-5", stopReason: "toolUse", usage: usage(1000 * i), timestamp: 3 * i - 1 });
	sm.appendMessage({ role: "toolResult", toolCallId: `t${i}`, toolName: "read", content: [{ type: "text", text: big }], isError: false, timestamp: 3 * i });
}
/** A session with 4 rounds (12 entries). With keepRecentTokens 1,500, prepareCompaction keeps branch[9] and the entries after it. */
export async function branchFixture(): Promise<any> {
	const { SessionManager } = await import(pathToFileURL(join(PI_PKG, "dist/index.js")).href);
	const sm = SessionManager.inMemory("/tmp");
	for (let i = 1; i <= 4; i++) addRound(sm, i);
	return sm;
}
