// The prune of old tool output at cold-cache points.
// The pure part selects the tool results, makes the stub text, gives the arm of a window, and reads the facts of a branch.
// The pure part does not change a session and does not register handlers.
// It also holds the recall_output tool, which gives the original output of a stub again,
// and the runtime: the handlers that put the stubs into the requests and write the records and the edits.
import { createHash } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CODES, scText } from "./codes.ts";
import type { PruneRules } from "./policy.ts";
import type { ExtensionState } from "./shared.ts";
import { errorText } from "./summary.ts";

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
 * The arm of a window in test mode: SHA-256 over the UTF-8 bytes of `${sessionId}\u0000${windowKey}`. An even first byte
 * gives "on", an odd first byte gives "off". The same window always gives the same arm, so no state is necessary.
 * Do not use the low bit of a simple hash such as FNV-1a: it is only the parity of the input. The key of the first window
 * is the session id, so the two equal texts cancel, and each first window gets the same arm.
 */
export function armOf(sessionId: string, windowKey: string): "on" | "off" {
	const hash = createHash("sha256").update(`${sessionId}\u0000${windowKey}`).digest();
	return (hash[0] & 1) === 0 ? "on" : "off";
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
	/**
	 * The arm of the latest arm record of the current window, if its value is "on" or "off". A fork or a clone copies
	 * this record into a new session id; the window keeps this arm, not the hash of the new id.
	 */
	arm?: "on" | "off";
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
			facts.arm = undefined;
		} else if (entry?.type === "message" && entry.message?.role === "assistant") {
			facts.postCompaction = false;
			const time = entry.message.timestamp;
			if (typeof time === "number" && Number.isFinite(time)) lastAssistant = time;
		} else if (entry?.type === "usage" && entry.kind === "cache_warm") {
			const time = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
			if (Number.isFinite(time)) lastWarm = time;
		} else if (entry?.type === "custom" && entry.customType === ARM_TYPE) {
			facts.armRecorded = true;
			const arm = entry.data?.arm;
			facts.arm = arm === "on" || arm === "off" ? arm : undefined;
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

/** The options of the prune runtime. */
export interface PruneOptions {
	/** "on": each window gets the prune. "test": the arm of each window (armOf) selects the prune or only a record. */
	mode: "test" | "on";
	rules: PruneRules;
	state: ExtensionState;
	/** The package version for the records. */
	version: string;
	/** The trigger switch, for the arm record. */
	trigger: "on" | "off";
	/** The package folder, for the stack frames of a warning. */
	pkgDir: string;
	/** Show a warning one time in each session. The key names the warning. */
	warnOnce: (ctx: any, key: string, text: string) => void;
	/** The clock in ms. The default is Date.now. */
	now?: () => number;
	/** pi-ai getPromptCacheTtlMs. Without it, cacheTtlMs uses the local rule. */
	getPromptCacheTtlMs?: (model: any, options: undefined) => number | undefined;
	/** The environment for the local cache lifetime rule. The default is process.env. */
	env?: Record<string, string | undefined>;
}

/** The selection of a cold point that has no durable record yet. applied is false for a shadow selection (test mode, arm "off"). */
interface Pending {
	applied: boolean;
	trigger: "compaction" | "idle";
	idleSeconds: number | null;
	arm: "on" | "off";
	items: PruneItem[];
}

/** The applied prune whose info line shows when its edits are on the branch. */
interface LineDue {
	firstId: string;
	items: number;
	chars: number;
	trigger: "compaction" | "idle";
	idleSeconds: number | null;
}

/** The object that registerPruneEarly gives and registerPruneLate takes. Its fields are internal to this module. */
export interface PruneRuntime {
	/** @internal The turn_end handler. */
	readonly turnEnd: (event: any, ctx: any) => unknown;
}

/**
 * Register the prune handlers that must come before the trigger handlers (design 6.2, 6.5, 6.6, 6.8):
 * context_with_system, before_provider_request, session_start, session_tree, session_compact, model_select and
 * agent_settled. Also register recall_output, so that the tool list stays the same for the whole session.
 * The runtime state has one owner: this function. Each handler catches its errors: an error gives no change and
 * the SC_PRUNE_FAILED warning.
 */
export function registerPruneEarly(pi: any, options: PruneOptions): PruneRuntime {
	const { mode, rules, state, version, trigger, pkgDir, warnOnce } = options;
	const now = options.now ?? Date.now;
	let pending: Pending | undefined;
	let postCompaction = false;
	let windowKey: string | undefined;
	let armRecorded = false;
	/** The arm of the arm record of the current window, if the window has one. */
	let recordedArm: "on" | "off" | undefined;
	let lastTouchMs: number | undefined;
	/** True after the trigger proposed a compaction: the next request reads the branch facts again. */
	let compactionProposed = false;
	let lineDue: LineDue | undefined;
	/** True when the facts of the current window are known (from session_start, session_tree or a read on demand). */
	let factsRead = false;

	const counts = () => (state.prune ??= { coldPoints: 0, items: 0, chars: 0, recalls: 0 });
	const sessionIdOf = (ctx: any) => String(ctx.sessionManager.getSessionId());
	/** In test mode: the arm of the arm record of the window. Only a window without a record uses the hash (armOf). */
	const armFor = (ctx: any): "on" | "off" => (mode === "on" ? "on" : (recordedArm ?? armOf(sessionIdOf(ctx), windowKey ?? sessionIdOf(ctx))));

	/** Set the facts from the active branch. keepTouch keeps a later last touch of this process. */
	const readFacts = (ctx: any, keepTouch: boolean) => {
		const facts = branchFacts(ctx.sessionManager.getBranch(), sessionIdOf(ctx));
		postCompaction = facts.postCompaction;
		windowKey = facts.windowKey;
		armRecorded = facts.armRecorded;
		recordedArm = facts.arm;
		// In test mode, the status shows the recorded arm at once.
		if (mode === "test" && facts.arm) counts().arm = facts.arm;
		const touches = [facts.lastTouchMs, keepTouch ? lastTouchMs : undefined].filter((time): time is number => time !== undefined);
		lastTouchMs = touches.length > 0 ? Math.max(...touches) : undefined;
		factsRead = true;
	};
	const ensureFacts = (ctx: any) => {
		if (!factsRead) readFacts(ctx, true);
	};

	/** Run body. On an error: no change from body, and the SC_PRUNE_FAILED warning. */
	const guarded = <T>(ctx: any, body: () => T): T | undefined => {
		try {
			return body();
		} catch (err) {
			const frames = packageFrames(err, pkgDir);
			const where = frames.length > 0 ? ` (at ${frames.join(", ")})` : "";
			warnOnce(ctx, "prune", scText("SC_PRUNE_FAILED", `a prune failed: ${errorText(err)}${where}.`, CODES.SC_PRUNE_FAILED.fix));
			return undefined;
		}
	};

	/** If an applied prune waits for its line: find its edit on the branch, then count it and show the line. */
	const showLine = (ctx: any) => {
		if (!lineDue) return;
		const due = lineDue;
		lineDue = undefined;
		const branch = ctx.sessionManager.getBranch() as any[];
		let found = false;
		for (let i = branch.length - 1; i >= 0; i--) {
			if (branch[i]?.type === "context_edit" && branch[i].targetId === due.firstId) {
				found = true;
				break;
			}
		}
		if (!found) return;
		const prune = counts();
		prune.items += due.items;
		prune.chars += due.chars;
		if (ctx.hasUI) ctx.ui.notify(pruneLine(due.items, due.chars, due.trigger, due.idleSeconds), "info");
	};

	/** The messages with the stubs of an applied pending selection. The other fields and index 0 stay. */
	const withStubs = (messages: any[], selected: Pending) => {
		const stubs = new Map(selected.items.map((item) => [item.toolCallId, item.stub]));
		// A later request can hold a new result with the same toolCallId. Stub only an id that occurs one time.
		const count = new Map<string, number>();
		for (const message of messages)
			if (message?.role === "toolResult") count.set(message.toolCallId, (count.get(message.toolCallId) ?? 0) + 1);
		return {
			messages: messages.map((message, i) =>
				i > 0 && message?.role === "toolResult" && stubs.has(message.toolCallId) && count.get(message.toolCallId) === 1
					? { ...message, content: [{ type: "text", text: stubs.get(message.toolCallId) }] }
					: message,
			),
		};
	};

	const onContext = (event: any, ctx: any) => {
		showLine(ctx);
		const messages: any[] = event.messages;
		// While a selection waits for its turn_end, each request (a retry, or the next prompt after an abort) gets the same stubs.
		if (pending) return pending.applied ? withStubs(messages, pending) : undefined;
		if (compactionProposed) {
			compactionProposed = false;
			readFacts(ctx, true);
		}
		ensureFacts(ctx);
		let cause: "compaction" | "idle";
		const time = now();
		if (postCompaction) cause = "compaction";
		else if (idleCold(time, lastTouchMs, cacheTtlMs(ctx.model, options.getPromptCacheTtlMs, options.env ?? process.env), rules.pruneIdleMarginSeconds) && hasSyntheticContext(messages))
			cause = "idle";
		else return undefined;
		const arm = armFor(ctx);
		const items = selectItems(messages, ctx.sessionManager.buildSessionProjection(), rules);
		// The counts change only after the selection: an error above changes nothing.
		const prune = counts();
		prune.coldPoints++;
		prune.arm = arm;
		if (items.length === 0) return undefined;
		const idleSeconds = cause === "idle" ? Math.round((time - (lastTouchMs as number)) / 1000) : null;
		pending = { applied: arm === "on", trigger: cause, idleSeconds, arm, items };
		return pending.applied ? withStubs(messages, pending) : undefined;
	};

	const onTurnEnd = (event: any, ctx: any) => {
		if (event?.outcome !== "completed") return undefined;
		ensureFacts(ctx);
		postCompaction = false;
		const entries: any[] = Array.isArray(event.entries) ? event.entries : [];
		if (entries.some((entry) => entry?.type === "compaction")) {
			// The compaction starts a new window. Its first request is the next cold point (oracle O14).
			pending = undefined;
			compactionProposed = true;
			return undefined;
		}
		const drafts: any[] = [];
		const recordArm = armRecorded ? undefined : armFor(ctx);
		if (recordArm) {
			drafts.push({
				type: "custom",
				customType: ARM_TYPE,
				data: { version, arm: recordArm, mode, trigger, rule: { pruneAfterRequests: rules.pruneAfterRequests, pruneMinChars: rules.pruneMinChars, pruneIdleMarginSeconds: rules.pruneIdleMarginSeconds } },
			});
		}
		const selected = pending;
		let line: LineDue | undefined;
		if (selected) {
			const onBranch = new Set<string>();
			for (const entry of ctx.sessionManager.getBranch() as any[]) {
				if (entry?.type === "message" && entry.message?.role === "toolResult" && typeof entry.id === "string") onBranch.add(entry.id);
			}
			const items = selected.items.filter((item) => onBranch.has(item.entryId));
			if (items.length > 0) {
				drafts.push({
					type: "custom",
					customType: PRUNE_TYPE,
					data: {
						version,
						applied: selected.applied,
						trigger: selected.trigger,
						idleSeconds: selected.idleSeconds,
						arm: selected.arm,
						items: items.map(({ entryId, toolCallId, tool, chars }) => ({ entryId, toolCallId, tool, chars })),
						charsPerToken: CHARS_PER_TOKEN,
					},
				});
				if (selected.applied) {
					for (const item of items) drafts.push({ type: "context_edit", targetId: item.entryId, replacement: { content: item.stub } });
					const chars = items.reduce((sum, item) => sum + item.chars, 0);
					line = { firstId: items[0].entryId, items: items.length, chars, trigger: selected.trigger, idleSeconds: selected.idleSeconds };
				}
			}
		}
		// The state changes only after all the drafts are made: an error above changes nothing.
		if (recordArm) {
			armRecorded = true;
			recordedArm = recordArm;
			// The status shows the arm of the current window, also when the window had no cold point.
			counts().arm = recordArm;
		}
		if (line) lineDue = line;
		pending = undefined;
		return drafts.length > 0 ? { entries: [...entries, ...drafts] } : undefined;
	};

	pi.registerTool(recallTool({ state, pendingIds: () => new Set((pending?.items ?? []).map((item) => item.entryId)) }));

	pi.on("context_with_system", (event: any, ctx: any) => guarded(ctx, () => onContext(event, ctx)));
	pi.on("before_provider_request", () => {
		lastTouchMs = now();
		return undefined;
	});
	pi.on("session_start", (_event: any, ctx: any) => {
		// New counts. The arm of the window is not known until the arm record on the branch, a cold point or a new arm record.
		state.prune = { coldPoints: 0, items: 0, chars: 0, recalls: 0 };
		pending = undefined;
		lineDue = undefined;
		compactionProposed = false;
		factsRead = false;
		guarded(ctx, () => readFacts(ctx, false));
	});
	pi.on("session_tree", (_event: any, ctx: any) => {
		// The branch can be in another window. Remove the arm of the earlier window.
		if (state.prune) state.prune.arm = undefined;
		pending = undefined;
		lineDue = undefined;
		compactionProposed = false;
		factsRead = false;
		// Keep the last touch of this process. A short time after a request, the cache can still hold the shared prefix
		// of the new branch. Then a prune adds a cache write (AG3: err to warm).
		guarded(ctx, () => readFacts(ctx, true));
	});
	pi.on("session_compact", (event: any, ctx: any) => {
		guarded(ctx, () => {
			const id = event.compactionEntry.id;
			// The compaction starts a new window. Remove the arm of the earlier window.
			if (state.prune) state.prune.arm = undefined;
			pending = undefined;
			compactionProposed = false;
			postCompaction = true;
			windowKey = String(id);
			armRecorded = false;
			recordedArm = undefined;
			factsRead = true;
		});
	});
	pi.on("model_select", () => {
		pending = undefined;
	});
	pi.on("agent_settled", (_event: any, ctx: any) => {
		guarded(ctx, () => showLine(ctx));
	});

	return { turnEnd: (event: any, ctx: any) => guarded(ctx, () => onTurnEnd(event, ctx)) };
}

/** Register the prune turn_end handler. It must come after the trigger handlers, so that it sees their drafts in event.entries. */
export function registerPruneLate(pi: any, runtime: PruneRuntime): void {
	pi.on("turn_end", runtime.turnEnd);
}
