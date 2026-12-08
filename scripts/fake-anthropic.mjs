// A fake Anthropic Messages API for the free checks (scripts/prune-check.ts). It sends no request to a real model.
//
// startFakeAnthropic({ log, readPath, mode }) starts the server on 127.0.0.1 with a free port. It gives { port, close() }.
// The server writes each request body as one JSON line to the file `log`.
//
// The answer depends on the last message of the request (system messages do not count). The first rule that applies gives
// the answer:
//   - The system prompt of the pi summary ("context summarization assistant"): the text PI-SUMMARY.
//   - "Stop the task for one reply." (the cached summary): the text SUMMARY-FROM-CACHE, or HTTP 500 in mode "fail".
//   - A tool result of compact_context (id toolu_compact1): the text AFTER-COMPACTION.
//   - A tool result of read (id toolu_read<n>): the text OK.
//   - "Call compact_context now.": a compact_context call with the id toolu_compact1. This answer reports 200,000 input
//     tokens, more than the minimum of the tool.
//   - "Reply OK.": a read call of the file `readPath`. Each read call gets a new id: toolu_read1, toolu_read2, and so on.
//   - Any other request: the text UNEXPECTED.
// The server answers a request that is not a POST to /v1/messages with HTTP 404.
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** The SSE body of one answer with one content block. */
function answer(block, usage, stopReason) {
	const start = { type: "message_start", message: { id: `msg_${Date.now()}`, type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } };
	const parts = [sse("message_start", start)];
	if (block.type === "text") {
		parts.push(sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
		parts.push(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: block.text } }));
	} else {
		parts.push(sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } }));
		parts.push(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }));
	}
	parts.push(sse("content_block_stop", { type: "content_block_stop", index: 0 }));
	parts.push(sse("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { ...usage, output_tokens: 20 } }));
	parts.push(sse("message_stop", { type: "message_stop" }));
	return parts.join("");
}

const text = (value) => JSON.stringify(value ?? "");

/**
 * Start the fake server.
 * @param {{ log: string, readPath: string, mode: "ok" | "fail" }} options
 * @returns {Promise<{ port: number, close(): Promise<void> }>}
 */
export function startFakeAnthropic({ log, readPath, mode }) {
	let reads = 0;

	/** The answer for a request body: [status, body]. */
	function decide(body) {
		const messages = (body.messages ?? []).filter((message) => message.role !== "system");
		const last = messages.at(-1) ?? { content: [] };
		const content = Array.isArray(last.content) ? last.content : [{ type: "text", text: String(last.content) }];
		const lastText = text(content);
		const small = { input_tokens: 1_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
		if (text(body.system).includes("context summarization assistant")) return [200, answer({ type: "text", text: "PI-SUMMARY" }, small, "end_turn")];
		if (lastText.includes("Stop the task for one reply.")) {
			if (mode === "fail") return [500, JSON.stringify({ type: "error", error: { type: "api_error", message: "fake server error" } })];
			return [200, answer({ type: "text", text: "SUMMARY-FROM-CACHE\n\n## Goal\nThe free check." }, { input_tokens: 100, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 50 }, "end_turn")];
		}
		const result = content.findLast((block) => block.type === "tool_result");
		if (result?.tool_use_id === "toolu_compact1") return [200, answer({ type: "text", text: "AFTER-COMPACTION" }, small, "end_turn")];
		if (result?.tool_use_id?.startsWith("toolu_read")) return [200, answer({ type: "text", text: "OK" }, small, "end_turn")];
		if (lastText.includes("Call compact_context now.")) {
			return [200, answer({ type: "tool_use", id: "toolu_compact1", name: "compact_context", input: { keep: "KEEP-FREE-CHECK" } }, { input_tokens: 200_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, "tool_use")];
		}
		if (lastText.includes("Reply OK.")) return [200, answer({ type: "tool_use", id: `toolu_read${++reads}`, name: "read", input: { path: readPath } }, small, "tool_use")];
		return [200, answer({ type: "text", text: "UNEXPECTED" }, small, "end_turn")];
	}

	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk;
		});
		req.on("end", () => {
			if (req.method !== "POST" || !req.url.startsWith("/v1/messages")) {
				res.writeHead(404).end();
				return;
			}
			let body;
			try {
				body = JSON.parse(raw);
			} catch {
				res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "body is not JSON" } }));
				return;
			}
			appendFileSync(log, `${JSON.stringify(body)}\n`);
			const [status, out] = decide(body);
			res.writeHead(status, { "content-type": status === 200 ? "text/event-stream" : "application/json" });
			res.end(out);
		});
	});

	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const close = () =>
				new Promise((done) => {
					server.closeAllConnections?.();
					server.close(() => done());
				});
			resolve({ port: server.address().port, close });
		});
	});
}
