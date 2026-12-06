// The reasoning removal. Each Anthropic request keeps only the newest reasoning,
// with one extra cache marker. A pure function. It does not change its input.

/** The reason why a payload goes out unchanged. */
export type UnchangedReason =
	| "no adaptive thinking"
	| "no assistant message"
	| "no marker in messages"
	| "no user message before the last answer"
	| "the target block cannot have a marker"
	| "marker limit"
	| "nothing to change";

export interface TrimResult {
	/** The new payload. It is undefined when the payload goes out unchanged. */
	payload?: Record<string, any>;
	/** The number of removed reasoning blocks. */
	removed: number;
	/** True when the result has the extra marker. */
	marker: boolean;
	unchanged?: UnchangedReason;
}

/** The counts of the reasoning removal in this session. */
export interface ReasoningCounts {
	/** The requests with at least one removed block. */
	requests: number;
	removedBlocks: number;
	/** The requests with the extra marker. */
	markers: number;
	/** The unchanged requests for each reason. The key "error" counts the handler errors. */
	unchanged: Record<string, number>;
}

/** The Anthropic API accepts 4 cache markers or less in one request. */
const MARKER_LIMIT = 4;
/** The block types that can have a marker. pi-ai uses the same list. */
const MARKABLE_TYPES = new Set(["text", "image", "tool_result", "tool_addition", "tool_removal"]);
const REASONING_TYPES = new Set(["thinking", "redacted_thinking"]);

export function newReasoningCounts(): ReasoningCounts {
	return { requests: 0, removedBlocks: 0, markers: 0, unchanged: {} };
}

/** Add one result to the counts. */
export function countResult(counts: ReasoningCounts, result: TrimResult): void {
	if (result.removed > 0) counts.requests++;
	counts.removedBlocks += result.removed;
	if (result.marker) counts.markers++;
	if (result.unchanged) counts.unchanged[result.unchanged] = (counts.unchanged[result.unchanged] ?? 0) + 1;
}

const noChange = (reason: UnchangedReason): TrimResult => ({ removed: 0, marker: false, unchanged: reason });
const isObject = (value: unknown): value is Record<string, any> => typeof value === "object" && value !== null;
const hasMarker = (block: unknown) => isObject(block) && block.cache_control != null;
/** The value if it is an array, else an empty array. */
const asArray = (value: unknown): any[] => (Array.isArray(value) ? value : []);

/** Step 9: remove the reasoning blocks of the assistant messages before index L. Give the number of removed blocks. */
function removeReasoning(messages: any[], L: number): number {
	let removed = 0;
	for (let index = 0; index < L; index++) {
		const message = messages[index];
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		const kept = message.content.filter((block: any) => !REASONING_TYPES.has(block?.type));
		// A message with only reasoning blocks does not change.
		if (kept.length === 0) continue;
		removed += message.content.length - kept.length;
		message.content = kept;
	}
	return removed;
}

/**
 * Remove the reasoning before the last answer from an Anthropic request payload. Put a copy of the marker of pi
 * on the last user message before the last answer. The same payload gives the same result.
 */
export function trimReasoning(payload: unknown): TrimResult {
	// Step 1: the request must use adaptive thinking.
	if (!isObject(payload) || payload.thinking?.type !== "adaptive") return noChange("no adaptive thinking");
	// Step 2: L is the index of the last answer.
	const L = asArray(payload.messages).findLastIndex((message) => message?.role === "assistant");
	if (L < 0) return noChange("no assistant message");
	// Step 3: make all later changes on a copy.
	const next = structuredClone(payload);
	const messages: any[] = next.messages;
	// Step 4: the marker of pi is the last cache_control value in the messages.
	const piMarker = messages.flatMap((message) => asArray(message?.content)).findLast(hasMarker)?.cache_control;
	// Step 5: without a marker in the messages, the request uses no cache (cache retention "none").
	if (piMarker === undefined) {
		if (asArray(next.system).some(hasMarker) || asArray(next.tools).some(hasMarker)) return noChange("no marker in messages");
		const removed = removeReasoning(messages, L);
		return removed > 0 ? { payload: next, removed, marker: false } : noChange("nothing to change");
	}
	// Step 6: the target is the last user message before L. Other roles (for example "system") do not count.
	const target = messages.slice(0, L).findLastIndex((message) => message?.role === "user");
	if (target < 0) return noChange("no user message before the last answer");
	const message = messages[target];
	// String content that is not empty becomes one text block. pi-ai does the same for its own marker.
	if (typeof message.content === "string" && message.content !== "") message.content = [{ type: "text", text: message.content }];
	const block = asArray(message.content).at(-1);
	if (!isObject(block) || !MARKABLE_TYPES.has(block.type)) return noChange("the target block cannot have a marker");
	// Steps 7 and 8: if the target has no marker, add a copy of the marker of pi. The copy keeps a ttl.
	let marker = false;
	if (!hasMarker(block)) {
		const system = asArray(next.system);
		let count = [system, asArray(next.tools), ...messages.map((m) => asArray(m?.content))].flat().filter(hasMarker).length;
		// At the limit, the marker of the first system block can go. A later marker covers the same prefix.
		if (count >= MARKER_LIMIT && system.length >= 2 && hasMarker(system[0])) {
			delete system[0].cache_control;
			count--;
		}
		if (count >= MARKER_LIMIT) return noChange("marker limit");
		block.cache_control = { ...piMarker };
		marker = true;
	}
	// Steps 9 and 10: remove the old reasoning, and give the result.
	const removed = removeReasoning(messages, L);
	if (!marker && removed === 0) return noChange("nothing to change");
	return { payload: next, removed, marker };
}
