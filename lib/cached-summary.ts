// The pure functions of the cached summary. lib/trigger.ts sends the request.
// The summary request repeats the last agent request with one more step and one instruction, so it reads that request from the prompt cache.
import { trimReasoning } from "./reasoning.ts";

/** The first sentence of the instruction. The fake server of the free check finds the summary request with it. */
export const INSTRUCTION_START = "Stop the task for one reply.";

/** The top-level fields that come from the candidate of pi-ai, not from the recorded request. betas is the union of both. */
const FROM_CANDIDATE = new Set(["messages", "max_tokens", "stream", "betas"]);

const isObject = (value: unknown): value is Record<string, any> => typeof value === "object" && value !== null;
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/**
 * Fill the instruction template. keepRecent gets thousands separators.
 * The fill makes one pass with a function, so the values stay literal.
 * A $ pattern or a placeholder name in the keep text does not change.
 */
export function fillInstruction(template: string, values: { keep: string; keepRecent: number; summaryInstructions: string }): string {
	const map = { keep: values.keep, keepRecent: values.keepRecent.toLocaleString("en-US"), summaryInstructions: values.summaryInstructions };
	return template.replace(/\{\{(keep|keepRecent|summaryInstructions)\}\}/g, (_placeholder, name: keyof typeof map) => map[name]);
}

/** A copy of computeFileLists of pi (dist/core/compaction/utils.js). tests/pi-internal.test.ts compares the two. */
export function fileLists(fileOps: { read: Set<string>; edited: Set<string>; written: Set<string> }): { readFiles: string[]; modifiedFiles: string[] } {
	const modified = new Set([...fileOps.edited, ...fileOps.written]);
	const readFiles = [...fileOps.read].filter((file) => !modified.has(file)).sort();
	return { readFiles, modifiedFiles: [...modified].sort() };
}

/** A copy of formatFileOperations of pi (dist/core/compaction/utils.js). pi appends this block to each summary. */
export function fileListBlock(readFiles: string[], modifiedFiles: string[]): string {
	const sections: string[] = [];
	if (readFiles.length > 0) sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
	if (modifiedFiles.length > 0) sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
	return sections.length === 0 ? "" : `\n\n${sections.join("\n\n")}`;
}

/**
 * The payload of the summary request. The top-level fields come from the recorded agent request, so that the cache keys stay the same.
 * messages and max_tokens come from the candidate of pi-ai. betas is the union of both lists. If trim is true, the old reasoning goes, as in each agent request.
 * The inputs do not change.
 */
export function buildPayload(captured: Record<string, any>, candidate: Record<string, any>, trim: boolean): Record<string, any> {
	const next: Record<string, any> = {};
	for (const [key, value] of Object.entries(captured)) {
		if (!FROM_CANDIDATE.has(key)) next[key] = structuredClone(value);
	}
	next.messages = structuredClone(candidate.messages);
	next.max_tokens = candidate.max_tokens;
	if ("stream" in candidate) next.stream = candidate.stream;
	const betas = [...(Array.isArray(captured.betas) ? captured.betas : []), ...(Array.isArray(candidate.betas) ? candidate.betas : [])];
	if (betas.length > 0) next.betas = [...new Set(betas)];
	if (!trim) return next;
	return trimReasoning(next).payload ?? next;
}

/** A copy of a value without the cache_control keys. The markers move from request to request, and they do not change the cached text. */
function withoutMarkers(value: unknown): unknown {
	return JSON.parse(JSON.stringify(value ?? null, (key, inner) => (key === "cache_control" ? undefined : inner)));
}

const same = (a: unknown, b: unknown) => JSON.stringify(withoutMarkers(a)) === JSON.stringify(withoutMarkers(b));

/**
 * A message with string content gets one text block with the same text. The prefix hash of pi-ai uses the same rule.
 * trimReasoning makes this change only on its target message, so the agent request and the summary request can use different forms.
 * Only the content of the message changes. The content of a tool_result block keeps its form.
 */
const asBlocks = (message: any) => (isObject(message) && typeof message.content === "string" ? { ...message, content: [{ type: "text", text: message.content }] } : message);

/**
 * The prefix check. k is the last user message before the last answer of the recorded request. The agent request cached the messages 0..k.
 * The summary request reads them from the cache only if they and the top-level fields are the same. Undefined means "pass". Else the result is the reason.
 */
export function prefixCheck(captured: Record<string, any>, next: Record<string, any>): string | undefined {
	const recorded: any[] = Array.isArray(captured.messages) ? captured.messages : [];
	const last = recorded.findLastIndex((message) => message?.role === "assistant");
	const k = last < 0 ? -1 : recorded.slice(0, last).findLastIndex((message) => message?.role === "user");
	if (k < 0) return "the last agent request has no user message before its last answer";
	const keys = new Set([...Object.keys(captured), ...Object.keys(next)].filter((key) => !FROM_CANDIDATE.has(key)));
	for (const key of [...keys].sort()) {
		if (!same(captured[key], next[key])) return `the request differs from the last agent request in ${key}`;
	}
	const messages: any[] = Array.isArray(next.messages) ? next.messages : [];
	for (let index = 0; index <= k; index++) {
		if (index >= messages.length || !same(asBlocks(recorded[index]), asBlocks(messages[index]))) return `the request differs from the last agent request at message ${index}`;
	}
	return undefined;
}

/** The share of the input that the reply read from the cache: cacheRead / (input + cacheRead + cacheWrite). An empty usage gives 0. */
export function cacheShare(usage: any): number {
	const total = num(usage?.input) + num(usage?.cacheRead) + num(usage?.cacheWrite);
	return total > 0 ? num(usage?.cacheRead) / total : 0;
}

/** True when the provider charged the request: a token field is above 0. */
export function isCharged(usage: any): boolean {
	return num(usage?.input) + num(usage?.output) + num(usage?.cacheRead) + num(usage?.cacheWrite) > 0;
}

const TOKEN_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens"];
const COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "total"];

/** The sum of two usages: each token field and each cost field. A missing usage counts as 0. */
export function addUsage(a: any, b: any): any {
	if (!isObject(a)) return b;
	if (!isObject(b)) return a;
	const sum: Record<string, any> = { ...a };
	for (const field of TOKEN_FIELDS) sum[field] = num(a[field]) + num(b[field]);
	sum.cost = { ...(isObject(a.cost) ? a.cost : {}) };
	for (const field of COST_FIELDS) sum.cost[field] = num(a.cost?.[field]) + num(b.cost?.[field]);
	return sum;
}

/** The longest reason, in characters, in the UI message and the status. An API error text can be long. */
const REASON_LIMIT = 200;

/** A reason on one line, with at most REASON_LIMIT characters. A longer reason gets an ellipsis. */
export function limitReason(reason: string): string {
	const line = reason.replace(/\s+/g, " ").trim();
	return line.length > REASON_LIMIT ? `${line.slice(0, REASON_LIMIT)}…` : line;
}

/** The summary text of a reply, or the reason why the reply cannot give a summary. The checks run in a fixed order. */
export function replyText(reply: any): { text: string } | { reason: string } {
	if (reply?.stopReason === "error" || reply?.stopReason === "aborted") return { reason: reply.errorMessage || "the request failed" };
	const content: any[] = Array.isArray(reply?.content) ? reply.content : [];
	if (content.some((block) => block?.type === "toolCall")) return { reason: "the reply called a tool" };
	if (reply?.stopReason !== "stop") return { reason: `the reply stopped with ${reply?.stopReason}` };
	const text = content
		.filter((block) => block?.type === "text")
		.map((block) => block.text)
		.join("\n");
	if (text.trim() === "") return { reason: "the reply has no text" };
	return { text };
}

/** The blocks where Anthropic reads a cache marker: each block of system (as a list), each tool, and each content block of each message. */
function markerBlocks(captured: Record<string, any>): any[] {
	const system = Array.isArray(captured.system) ? captured.system : [];
	const tools = Array.isArray(captured.tools) ? captured.tools : [];
	const messages: any[] = Array.isArray(captured.messages) ? captured.messages : [];
	const content = messages.flatMap((message) => (Array.isArray(message?.content) ? message.content : []));
	return [...system, ...tools, ...content];
}

/**
 * The cache retention of the recorded request: "long" if a marker has a ttl of 1 hour, "short" for other markers.
 * Undefined when the request has no marker. Then the request did not use the prompt cache, and a summary request cannot read it.
 * Only the positions where Anthropic reads a marker count. A key cache_control in a tool schema is not a marker.
 */
export function cacheRetentionOf(captured: Record<string, any>): "short" | "long" | undefined {
	const markers = markerBlocks(captured)
		.map((block) => (isObject(block) ? block.cache_control : undefined))
		.filter(isObject);
	if (markers.length === 0) return undefined;
	return markers.some((marker) => marker.ttl === "1h") ? "long" : "short";
}

/** The smallest room for the answer under a thinking budget. pi-ai uses the same value (MIN_ANSWER_TOKENS, simple-options.js). */
const MIN_ANSWER_TOKENS = 1024;

/**
 * The reason when the thinking budget of the request leaves less than MIN_ANSWER_TOKENS for the answer. Else undefined.
 * The summary request keeps the thinking field of the agent request, because it is part of the cache key. pi-ai limited
 * max_tokens to the room of the context window, so a higher max_tokens can make the request too large.
 */
export function answerRoomReason(next: Record<string, any>): string | undefined {
	const thinking = next.thinking;
	if (!isObject(thinking) || thinking.type !== "enabled" || typeof thinking.budget_tokens !== "number") return undefined;
	if (typeof next.max_tokens !== "number" || next.max_tokens >= thinking.budget_tokens + MIN_ANSWER_TOKENS) return undefined;
	return "the thinking budget of the session leaves no room for the summary";
}
