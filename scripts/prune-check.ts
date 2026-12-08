/**
 * The end-to-end prune check: real pi with this package, against the fake Anthropic server (scripts/fake-anthropic.mjs) on
 * 127.0.0.1. The key is a dummy value, so no request goes to a real model.
 *
 * Usage: bun scripts/prune-check.ts [pi command]   (default: node_modules/.bin/pi)
 *
 * The check does three runs of the same four prompts in the same work folder (the system prompt holds the folder):
 *   - on: smart-compaction.json sets prune "on" and pruneAfterRequests 1. After the compaction, the first request must
 *     have the stub in the result of the second read call, and the next request must start with the same messages. The
 *     session file must have the arm records, the prune record, the context_edit and one compaction with the cached
 *     summary. Each request must have the tool recall_output.
 *   - off: no smart-compaction.json, so the prune is off.
 *   - base: the same as off, with the package of tag v0.1.3.
 * The request bodies of off and base must be equal after the removal of the top-level key "metadata", and they must not
 * have recall_output. The off and base runs also name recall_output in --tools: --tools is an allowlist, and pi removes
 * each tool that it does not name. Thus a wrong registration of recall_output with prune off shows in the requests.
 *
 * On success the check prints "prune check: pass (<pi version>)". Else it prints each failed check and the stderr of pi,
 * and exits 1. It removes its temp folder and stops the server in each case. To examine the requests and the session
 * files of a run, set PRUNE_CHECK_KEEP=1: then the temp folder stays, and the check prints its path.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startFakeAnthropic } from "./fake-anthropic.mjs";

const ROOT = resolve(import.meta.dir, "..");
const BASE_TAG = "v0.1.3";
const RUN_TIMEOUT_MS = 180_000;
const READ_CHARS = 3_000;

const FILLER_1 = "Filler sentence for the free check. ".repeat(600).slice(0, 20_000);
const FILLER_2 = "Second filler sentence for the check. ".repeat(600).slice(0, 20_000);
const PROMPTS = [`${FILLER_1} Reply OK.`, `${FILLER_2} Reply OK.`, "Call compact_context now.", "Last step. Reply OK."];

interface Run {
	name: string;
	status: number | null;
	timedOut: boolean;
	stdout: string;
	stderr: string;
	requests: any[];
	entries: any[];
}

class CheckError extends Error {}

/** The pi command. A value with a slash is a path from the current folder; a value without a slash is a name on PATH. */
function piCommand(arg: string | undefined): string {
	const value = arg ?? "node_modules/.bin/pi";
	return value.includes("/") ? resolve(value) : value;
}

/** The environment for pi: no PI_ or ANTHROPIC_ value of the caller, the temp agent folder, and no network start-up requests. */
function piEnv(agentDir: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined || key.startsWith("PI_") || key.startsWith("ANTHROPIC_")) continue;
		env[key] = value;
	}
	env.PI_CODING_AGENT_DIR = agentDir;
	env.PI_OFFLINE = "1";
	env.PI_SKIP_VERSION_CHECK = "1";
	return env;
}

/** Run a command. Give its status and output. Stop it after the timeout. */
function runCommand(command: string, args: string[], cwd: string, env: Record<string, string>, timeoutMs: number): Promise<{ status: number | null; timedOut: boolean; stdout: string; stderr: string }> {
	return new Promise((done) => {
		const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, timeoutMs);
		child.on("error", (error) => {
			clearTimeout(timer);
			done({ status: null, timedOut, stdout, stderr: `${stderr}${error.message}\n` });
		});
		child.on("close", (status) => {
			clearTimeout(timer);
			done({ status, timedOut, stdout, stderr });
		});
	});
}

/** The .jsonl files under a folder. */
function jsonlFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const name of readdirSync(dir).sort()) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) out.push(...jsonlFiles(path));
		else if (name.endsWith(".jsonl")) out.push(path);
	}
	return out;
}

const readJsonl = (path: string): any[] =>
	existsSync(path)
		? readFileSync(path, "utf8")
				.split("\n")
				.filter((line) => line.trim() !== "")
				.map((line) => JSON.parse(line))
		: [];

/** One pi run of the four prompts with a new agent folder, a new session folder and a new fake server. */
async function runPi(options: { name: string; tmp: string; work: string; readPath: string; pi: string; packageDir: string; tools: string; userFile?: object }): Promise<Run> {
	const { name, tmp, work, readPath, pi, packageDir, tools, userFile } = options;
	// The same agent folder path for each run, because pi can put it into the request.
	const agentDir = join(tmp, "agent");
	rmSync(agentDir, { recursive: true, force: true });
	mkdirSync(agentDir, { recursive: true });
	const sessionDir = join(tmp, `sessions-${name}`);
	const log = join(tmp, `requests-${name}.jsonl`);
	const server = await startFakeAnthropic({ log, readPath, mode: "ok" });
	try {
		writeFileSync(join(agentDir, "models.json"), `${JSON.stringify({ providers: { anthropic: { baseUrl: `http://127.0.0.1:${server.port}` } } })}\n`);
		writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify({ compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 2000 } })}\n`);
		if (userFile) writeFileSync(join(agentDir, "smart-compaction.json"), `${JSON.stringify(userFile)}\n`);
		const args = [
			"-p",
			"--session-dir",
			sessionDir,
			"-ne",
			"-e",
			packageDir,
			"-ns",
			"-nc",
			"-np",
			"--no-mcp",
			"--tools",
			tools,
			"--model",
			"anthropic/claude-opus-5-5",
			"--thinking",
			"low",
			"--api-key",
			["sk", "ant", "dummy-no-requests"].join("-"),
			...PROMPTS,
		];
		const result = await runCommand(pi, args, work, piEnv(agentDir), RUN_TIMEOUT_MS);
		const sessions = jsonlFiles(sessionDir);
		return { name, ...result, requests: readJsonl(log), entries: sessions.length === 1 ? readJsonl(sessions[0]) : [] };
	} finally {
		await server.close();
	}
}

/** A copy of a value without the key `key` at any depth. */
function without(value: any, key: string): any {
	if (Array.isArray(value)) return value.map((item) => without(item, key));
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([k]) => k !== key).map(([k, v]) => [k, without(v, key)]));
	return value;
}

/** A copy of a request body without the top-level key "metadata". A nested "metadata" key stays, so that a difference in it shows. */
function withoutMetadata(body: any): any {
	if (!body || typeof body !== "object" || Array.isArray(body)) return body;
	const { metadata: _metadata, ...rest } = body;
	return rest;
}

/** The text of the last message of a request that is not a system message. */
function lastText(request: any): string {
	const messages = (request.messages ?? []).filter((message: any) => message.role !== "system");
	return JSON.stringify(messages.at(-1)?.content ?? "");
}

/** The content of the tool result with the id in a request, as JSON text, or undefined. */
function toolResult(request: any, id: string): string | undefined {
	for (const message of request.messages ?? []) {
		if (!Array.isArray(message.content)) continue;
		for (const block of message.content) if (block?.type === "tool_result" && block.tool_use_id === id) return JSON.stringify(block.content);
	}
	return undefined;
}

const toolNames = (request: any): string[] => (request.tools ?? []).map((tool: any) => tool.name);

/** The checks of the "on" run. Each failed check adds a line to failures. */
function checkOn(run: Run, failures: string[]): void {
	const check = (name: string, pass: boolean, detail = "") => {
		if (!pass) failures.push(`on: ${name}${detail ? ` (${detail})` : ""}`);
	};
	check("pi exits with status 0", run.status === 0 && !run.timedOut, run.timedOut ? "timeout" : `status ${run.status}`);
	check("stderr has no extension error", !run.stderr.includes("Extension error"));
	check("the fake server got requests", run.requests.length > 0);
	const summary = run.requests.findIndex((request) => lastText(request).includes("Stop the task for one reply."));
	check("pi sent the cached-summary request", summary !== -1);
	check("pi did not send its own summary request", !run.requests.some((request) => JSON.stringify(request.system ?? "").includes("context summarization assistant")));
	if (summary !== -1) {
		const cold = run.requests[summary + 1];
		const next = run.requests[summary + 2];
		check("a request comes after the compaction", cold !== undefined);
		check("a second request comes after the compaction", next !== undefined);
		if (cold) {
			const result = toolResult(cold, "toolu_read2");
			check("the first request after the compaction has the toolu_read2 result", result !== undefined);
			check("the toolu_read2 result of that request is the stub", result?.includes("[smart-compaction: tool output removed") === true, result?.slice(0, 120));
			check("the toolu_read2 result of that request has no read text", result?.includes("Line of the read file") === false);
		}
		if (cold && next) {
			const count = cold.messages.length;
			const same = JSON.stringify(without(cold.messages, "cache_control")) === JSON.stringify(without(next.messages.slice(0, count), "cache_control"));
			check("the next request starts with the same messages (cache_control removed)", same);
			check("the next request has the same stub", toolResult(next, "toolu_read2") === toolResult(cold, "toolu_read2"));
		}
	}
	for (const [index, request] of run.requests.entries()) {
		if (!toolNames(request).includes("recall_output")) {
			check("each request has the tool recall_output", false, `request ${index + 1}`);
			break;
		}
	}
	check("pi wrote one session file", run.entries.length > 0);
	const prunes = run.entries.filter((entry) => entry.type === "custom" && entry.customType === "smart-compaction:prune");
	const record = prunes.find((entry) => entry.data?.applied === true && entry.data?.trigger === "compaction");
	const item = record?.data?.items?.find((it: any) => it.toolCallId === "toolu_read2");
	check("the session has a prune record (applied true, trigger compaction) with the toolu_read2 item", item !== undefined, `prune records: ${prunes.length}`);
	if (item) {
		const at = run.entries.indexOf(record);
		check("a context_edit on the entry of the item comes after the prune record", run.entries.slice(at + 1).some((entry) => entry.type === "context_edit" && entry.targetId === item.entryId));
	}
	const compactions = run.entries.filter((entry) => entry.type === "compaction");
	check("the session has one compaction with summarySource cache", compactions.length === 1 && compactions[0].details?.summarySource === "cache", `compactions: ${compactions.length}`);
	const arms = run.entries.filter((entry) => entry.type === "custom" && entry.customType === "smart-compaction:prune-arm");
	check("the session has 2 arm records", arms.length === 2, `arm records: ${arms.length}`);
}

/** The checks of the "off" and "base" runs: the same request bodies apart from the top-level "metadata", and no recall_output. */
function checkOffBase(off: Run, base: Run, failures: string[]): void {
	for (const run of [off, base]) {
		if (run.status !== 0 || run.timedOut) failures.push(`${run.name}: pi exits with status 0 (${run.timedOut ? "timeout" : `status ${run.status}`})`);
		if (run.stderr.includes("Extension error")) failures.push(`${run.name}: stderr has no extension error`);
		if (run.requests.length === 0) failures.push(`${run.name}: the fake server got requests`);
		if (run.requests.some((request) => toolNames(request).includes("recall_output"))) failures.push(`${run.name}: no request has the tool recall_output`);
	}
	if (off.requests.length !== base.requests.length) {
		failures.push(`off and base: the same number of requests (off ${off.requests.length}, base ${base.requests.length})`);
		return;
	}
	for (let i = 0; i < off.requests.length; i++) {
		const a = JSON.stringify(withoutMetadata(off.requests[i]));
		const b = JSON.stringify(withoutMetadata(base.requests[i]));
		if (a !== b) {
			let at = 0;
			while (at < a.length && a[at] === b[at]) at++;
			failures.push(`off and base: request ${i + 1} is equal apart from the top-level "metadata" (first difference at character ${at}: off …${a.slice(Math.max(0, at - 60), at + 60)}… base …${b.slice(Math.max(0, at - 60), at + 60)}…)`);
		}
	}
}

/** Put the package of tag v0.1.3 into dir, with node_modules as a symlink to the node_modules of the repo. */
function extractBase(dir: string): void {
	const git = (args: string[]) => execFileSync("git", args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
	try {
		git(["rev-parse", "-q", "--verify", `refs/tags/${BASE_TAG}`]);
	} catch {
		git(["fetch", "--depth", "1", "origin", "tag", BASE_TAG]);
	}
	mkdirSync(dir, { recursive: true });
	const archive = git(["archive", BASE_TAG]);
	execFileSync("tar", ["-x", "-C", dir], { input: archive });
	symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
}

async function main(): Promise<number> {
	const pi = piCommand(process.argv[2]);
	const tmp = mkdtempSync(join(tmpdir(), "prune-check-"));
	const runs: Run[] = [];
	try {
		const work = join(tmp, "work");
		mkdirSync(work);
		const readPath = join(work, "read.txt");
		writeFileSync(readPath, "Line of the read file for the prune check.\n".repeat(100).slice(0, READ_CHARS));
		const base = join(tmp, "base");
		extractBase(base);

		const common = { tmp, work, readPath, pi };
		const on = await runPi({ ...common, name: "on", packageDir: ROOT, tools: "read,compact_context,recall_output", userFile: { prune: "on", pruneAfterRequests: 1 } });
		runs.push(on);
		// --tools is an allowlist: pi removes each tool that it does not name. The off and base runs name recall_output too,
		// so that a wrong registration of recall_output with prune off shows in the requests. v0.1.3 does not register the
		// tool, so the base requests do not change.
		const off = await runPi({ ...common, name: "off", packageDir: ROOT, tools: "read,compact_context,recall_output" });
		runs.push(off);
		const old = await runPi({ ...common, name: "base", packageDir: base, tools: "read,compact_context,recall_output" });
		runs.push(old);

		const failures: string[] = [];
		checkOn(on, failures);
		checkOffBase(off, old, failures);
		if (failures.length > 0) throw new CheckError(failures.join("\n"));

		const version = (await runCommand(pi, ["--version"], work, piEnv(join(tmp, "agent")), 60_000)).stdout.trim().split("\n")[0];
		console.log(`prune check: pass (${version})`);
		return 0;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`prune check: FAIL\n${message}`);
		for (const run of runs) console.error(`--- stderr of pi (${run.name})\n${run.stderr}`);
		return 1;
	} finally {
		if (process.env.PRUNE_CHECK_KEEP === "1") console.error(`prune check: the temp folder stays: ${tmp}`);
		else rmSync(tmp, { recursive: true, force: true });
	}
}

process.exit(await main());
