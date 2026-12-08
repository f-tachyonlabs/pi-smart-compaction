// The prune of old tool output at cold-cache points.
// The pure part selects the tool results, makes the stub text, gives the arm of a window, and reads the facts of a branch.
// The pure part does not change a session and does not register handlers.
// It also holds the recall_output tool, which gives the original output of a stub again.
import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { PruneRules } from "./policy.ts";
import type { ExtensionState } from "./shared.ts";

/** The customType of the prune record. */
export const PRUNE_TYPE = "smart-compaction:prune";
/** The customType of the arm record of a window. */
export const ARM_TYPE = "smart-compaction:prune-arm";
/** The name of the tool that gives the original output of a stub. */
export const RECALL_TOOL = "recall_output";
/** The measured number of characters for each token. The texts and the records use it for the token estimate. */
export const CHARS_PER_TOKEN = 2.2;
/** Each stub of this package starts with this text. */
export const STUB_PREFIX = "[smart-compaction: tool output removed";

/** One tool result that the selection found. stub is the text that replaces its content. */
export interface PruneItem {
	/** The session entry id of the tool result. It is also the recall id. */
	entryId: string;
	toolCallId: string;
	tool: string;
	/** The number of text characters of the original content. */
	chars: number;
	stub: string;
}

const fmt = (value: number) => value.toLocaleString("en-US");

/**
 * The number of text characters of a message content. A string gives its length. A list gives the sum of the lengths
 * of its text blocks. null or no content gives 0. A list with an image block, or a value of an other type, gives
 * undefined: the selection never takes such a result.
 */
export function textChars(content: unknown): number | undefined {
	if (content === null || content === undefined) return 0;
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return undefined;
	let sum = 0;
	for (const block of content) {
		if (block?.type === "image") return undefined;
		if (block?.type === "text" && typeof block.text === "string") sum += block.text.length;
	}
	return sum;
}

/**
 * A short description of a tool call for the stub. bash: the command on one line, at most 80 characters. read: the
 * path, and the offset and limit if they exist. Other tools, or no call: an empty string.
 */
export function describeCall(call: { name: string; arguments?: any } | undefined): string {
	const args = call?.arguments;
	if (call?.name === "bash" && typeof args?.command === "string") {
		const chars = Array.from(args.command.replace(/\s+/g, " ").trim());
		if (chars.length === 0) return "";
		return chars.length > 80 ? `Command: ${chars.slice(0, 80).join("")}…` : `Command: ${chars.join("")}.`;
	}
	if (call?.name === "read" && typeof args?.path === "string") {
		const parts: string[] = [];
		if (args.offset !== undefined && args.offset !== null) parts.push(`offset ${args.offset}`);
		if (args.limit !== undefined && args.limit !== null) parts.push(`limit ${args.limit}`);
		return parts.length > 0 ? `Path: ${args.path} (${parts.join(", ")}).` : `Path: ${args.path}.`;
	}
	return "";
}

/** The stub text. The same inputs always give the same string. Without a description, the description and its space are absent. */
export function stubText(tool: string, description: string, chars: number, id: string): string {
	const about = description ? `${description} ` : "";
	return `${STUB_PREFIX} to save context. Tool: ${tool}. ${about}Size: ${fmt(chars)} characters. To see it again, call ${RECALL_TOOL} with id "${id}".]`;
}

/** True if the content is a stub of this package: a string, or a list whose first block is text, that starts with STUB_PREFIX. */
export function isOwnStub(content: unknown): boolean {
	if (typeof content === "string") return content.startsWith(STUB_PREFIX);
	if (!Array.isArray(content)) return false;
	const first = content[0];
	return first?.type === "text" && typeof first.text === "string" && first.text.startsWith(STUB_PREFIX);
}

/**
 * Select the tool results to prune (design 6.3). messages is the request list (index 0 can be the system message).
 * projection gives the source entry of each message: the function uses it only to find the entry id of each toolCallId,
 * to count repeated toolCallIds, and to find the targets of context edits.
 * A result qualifies when all of these are true: more than pruneAfterRequests assistant messages come after it in
 * messages; its toolCallId is not empty and occurs one time in the projection; its entry is found; it has at least
 * pruneMinChars text characters and no image block; it is not a stub of this package; its entry is not the target of a
 * context edit (an earlier prune of this package, or an edit of another extension).
 */
export function selectItems(messages: any[], projection: { entries: any[] }, rules: PruneRules): PruneItem[] {
	// The toolCall block of each toolCallId, for the description.
	const calls = new Map<string, { name: string; arguments?: any }>();
	for (const message of messages) {
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (block?.type === "toolCall" && typeof block.id === "string" && !calls.has(block.id)) calls.set(block.id, block);
		}
	}
	// The source entry of each toolCallId, the number of results with that id, and the targets of the edits.
	const entryOf = new Map<string, string>();
	const count = new Map<string, number>();
	const edited = new Set<string>();
	for (const projected of projection.entries) {
		const source = projected?.sourceEntry;
		if (source?.type === "context_edit") {
			if (typeof source.targetId === "string") edited.add(source.targetId);
			continue;
		}
		if (source?.type !== "message" || source.message?.role !== "toolResult") continue;
		const id = source.message.toolCallId;
		if (typeof id !== "string") continue;
		count.set(id, (count.get(id) ?? 0) + 1);
		entryOf.set(id, source.id);
	}
	// One backward pass: the number of assistant messages after each tool result.
	const items: PruneItem[] = [];
	let after = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role === "assistant") {
			after++;
			continue;
		}
		if (message?.role !== "toolResult" || after <= rules.pruneAfterRequests) continue;
		const id = message.toolCallId;
		if (typeof id !== "string" || id === "" || count.get(id) !== 1) continue;
		const entryId = entryOf.get(id);
		if (typeof entryId !== "string" || edited.has(entryId)) continue;
		const chars = textChars(message.content);
		if (chars === undefined || chars < rules.pruneMinChars || isOwnStub(message.content)) continue;
		const call = calls.get(id);
		const tool = typeof message.toolName === "string" && message.toolName ? message.toolName : typeof call?.name === "string" && call.name ? call.name : "unknown";
		items.push({ entryId, toolCallId: id, tool, chars, stub: stubText(tool, describeCall(call), chars, entryId) });
	}
	return items.reverse();
}

/**
 * The arm of a window in test mode: FNV-1a 32-bit over the UTF-8 bytes of `${sessionId}\u0000${windowKey}`. An even
 * hash gives "on", an odd hash gives "off". The same window always gives the same arm, so no state is necessary.
 */
export function armOf(sessionId: string, windowKey: string): "on" | "off" {
	let hash = 0x811c9dc5;
	for (const byte of new TextEncoder().encode(`${sessionId}\u0000${windowKey}`)) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
	return (hash & 1) === 0 ? "on" : "off";
}

/** The prune facts of the active branch. */
export interface BranchFacts {
	/** True if no assistant message entry comes after the latest compaction entry (entry order, design 6.2 item 1). */
	postCompaction: boolean;
	/** The id of the latest compaction entry, or the session id without a compaction. */
	windowKey: string;
	/** The latest of the last assistant message timestamp and the time of the last cache_warm usage entry, in ms. */
	lastTouchMs: number | undefined;
	/** True if an arm record comes after the latest compaction entry (or anywhere, without a compaction). */
	armRecorded: boolean;
	/** True if the branch holds a prune record with applied not false. */
	applied: boolean;
}

/** Read the prune facts from the entries of the active branch (root first). */
export function branchFacts(branch: any[], sessionId: string): BranchFacts {
	const facts: BranchFacts = { postCompaction: false, windowKey: sessionId, lastTouchMs: undefined, armRecorded: false, applied: false };
	let lastAssistant: number | undefined;
	let lastWarm: number | undefined;
	for (const entry of branch) {
		if (entry?.type === "compaction") {
			facts.postCompaction = true;
			facts.windowKey = String(entry.id);
			facts.armRecorded = false;
		} else if (entry?.type === "message" && entry.message?.role === "assistant") {
			facts.postCompaction = false;
			const time = entry.message.timestamp;
			if (typeof time === "number" && Number.isFinite(time)) lastAssistant = time;
		} else if (entry?.type === "usage" && entry.kind === "cache_warm") {
			const time = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
			if (Number.isFinite(time)) lastWarm = time;
		} else if (entry?.type === "custom" && entry.customType === ARM_TYPE) {
			facts.armRecorded = true;
		} else if (entry?.type === "custom" && entry.customType === PRUNE_TYPE && entry.data?.applied !== false) {
			facts.applied = true;
		}
	}
	const times = [lastAssistant, lastWarm].filter((time): time is number => time !== undefined);
	facts.lastTouchMs = times.length > 0 ? Math.max(...times) : undefined;
	return facts;
}

/**
 * The cache lifetime of the model in ms. With getTtl (pi-ai getPromptCacheTtlMs), its result. Else the same rule:
 * model.promptCache.long seconds with PI_CACHE_RETENTION=long, else model.promptCache.short seconds.
 * No lifetime, a bad value or an error gives undefined (then the idle rule does not apply).
 */
export function cacheTtlMs(
	model: any,
	getTtl?: (model: any, options: undefined) => number | undefined,
	env: Record<string, string | undefined> = process.env,
): number | undefined {
	try {
		let ms: unknown;
		if (getTtl) ms = getTtl(model, undefined);
		else {
			const seconds = model?.promptCache?.[env.PI_CACHE_RETENTION === "long" ? "long" : "short"];
			ms = typeof seconds === "number" ? seconds * 1000 : undefined;
		}
		return typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? ms : undefined;
	} catch {
		return undefined;
	}
}

/** True if the idle gap is longer than the cache lifetime plus the margin. A missing or bad value gives false. */
export function idleCold(nowMs: number, lastTouchMs: number | undefined, ttlMs: number | undefined, marginSeconds: number): boolean {
	if (lastTouchMs === undefined || ttlMs === undefined) return false;
	if (![nowMs, lastTouchMs, ttlMs, marginSeconds].every(Number.isFinite)) return false;
	return nowMs - lastTouchMs > ttlMs + marginSeconds * 1000;
}

/** True if the model context holds a compaction summary or a custom message (design 6.2 item 2). */
export function hasSyntheticContext(messages: any[]): boolean {
	return messages.some((message) => message?.role === "compactionSummary" || message?.role === "custom");
}

/**
 * The first count stack frames of err in lib/ or extensions/ of the package, as "relative/path:line".
 * The frames can have plain paths or file:// URLs. A value that is not an Error gives [].
 */
export function packageFrames(err: unknown, pkgDir: string, count = 2): string[] {
	if (!(err instanceof Error) || typeof err.stack !== "string") return [];
	const frames: string[] = [];
	for (const line of err.stack.split("\n")) {
		if (frames.length >= count) break;
		const match = /^\s*at\s+(?:.*?\()?(.+?):(\d+)(?::\d+)?\)?\s*$/.exec(line);
		if (!match) continue;
		let path = match[1];
		if (path.startsWith("file://")) {
			try {
				path = fileURLToPath(path);
			} catch {
				continue;
			}
		}
		if (!isAbsolute(path)) continue;
		const rel = relative(pkgDir, path).split(sep).join("/");
		if (rel.startsWith("lib/") || rel.startsWith("extensions/")) frames.push(`${rel}:${match[2]}`);
	}
	return frames;
}

/** The info line after an applied prune. Tokens are characters / CHARS_PER_TOKEN; both are rounded. */
export function pruneLine(items: number, chars: number, trigger: "compaction" | "idle", idleSeconds: number | null): string {
	const outputs = items === 1 ? "output" : "outputs";
	const when = trigger === "compaction" ? "after compaction" : `after ${fmt(Math.round((idleSeconds ?? 0) / 60))} min idle`;
	return `smart-compaction: pruned ${fmt(items)} old tool ${outputs}, ${fmt(chars)} characters (~${fmt(Math.round(chars / CHARS_PER_TOKEN))} tokens), at a cold cache (${when}).`;
}

/** The error text of recall_output for an id that it does not accept. The text holds only the id, not the text of an entry. */
export function recallUnknownText(id: string): string {
	return `No pruned output has the id "${id}" on this branch. Use the id from a placeholder, or run the tool call again. (SC_RECALL_UNKNOWN)`;
}

/** The text blocks of a message content. A string becomes one text block. Other blocks (for example images) are left out. */
function textBlocks(content: unknown): Array<{ type: "text"; text: string }> {
	if (typeof content === "string") return [{ type: "text", text: content }];
	if (!Array.isArray(content)) return [];
	return content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => ({ type: "text" as const, text: block.text }));
}

/**
 * The recall_output tool. It gives the original text blocks of a tool result that the package replaced with a stub.
 * It accepts an id only if the id is a toolResult message entry on the active branch, and one of these is true:
 * a prune record on the branch with applied not false lists it; pendingIds() has it (a selection that has no record
 * yet); or a context edit on the branch replaces it with a stub of this package. Else execute throws recallUnknownText.
 * The tool has no promptSnippet and no promptGuidelines, so the system prompt does not change.
 */
export function recallTool(options: { state: ExtensionState; pendingIds: () => ReadonlySet<string> }) {
	const { state, pendingIds } = options;
	return {
		name: RECALL_TOOL,
		label: "Recall output",
		description:
			"Return the full output of an old tool call that smart-compaction replaced with a placeholder. Use the id from the placeholder. Call this tool only when you need that output again.",
		parameters: {
			type: "object",
			properties: { id: { type: "string", description: "The id from the placeholder." } },
			required: ["id"],
		},
		async execute(_toolCallId: string, params: any, _signal: unknown, _onUpdate: unknown, ctx: any) {
			const id = typeof params?.id === "string" ? params.id : String(params?.id);
			// One walk of the active branch: the entry with the id, the items of the applied records, and the stub edit targets.
			let target: any;
			const recorded = new Set<string>();
			const stubbed = new Set<string>();
			for (const entry of ctx.sessionManager.getBranch() as any[]) {
				if (entry?.id === id) target = entry;
				if (entry?.type === "custom" && entry.customType === PRUNE_TYPE && entry.data?.applied !== false && Array.isArray(entry.data?.items)) {
					for (const item of entry.data.items) if (typeof item?.entryId === "string") recorded.add(item.entryId);
				} else if (entry?.type === "context_edit" && typeof entry.targetId === "string" && isOwnStub(entry.replacement?.content)) {
					stubbed.add(entry.targetId);
				}
			}
			const accepted = recorded.has(id) || stubbed.has(id) || pendingIds().has(id);
			if (target?.type !== "message" || target.message?.role !== "toolResult" || !accepted) throw new Error(recallUnknownText(id));
			const content = textBlocks(target.message.content);
			state.prune ??= { coldPoints: 0, items: 0, chars: 0, recalls: 0 };
			state.prune.recalls++;
			return { content, details: {} };
		},
	};
}

/**
 * For the prune switch off: register recall_output when the active branch holds an applied prune record, so that the
 * stubs of an earlier session still work. The check runs at session_start and at session_tree. The tool is registered
 * one time for each process. The handlers never throw: on an error they do nothing.
 */
export function registerRecallWhenPruned(pi: any, state: ExtensionState): void {
	let registered = false;
	const check = (_event: unknown, ctx: any) => {
		if (registered) return;
		try {
			const sm = ctx?.sessionManager;
			if (!branchFacts(sm.getBranch(), sm.getSessionId()).applied) return;
			state.prune ??= { coldPoints: 0, items: 0, chars: 0, recalls: 0 };
			pi.registerTool(recallTool({ state, pendingIds: () => new Set<string>() }));
			registered = true;
		} catch {
			// No tool. The next session_start or session_tree checks again.
		}
	};
	pi.on("session_start", check);
	pi.on("session_tree", check);
}
