// The README must agree with the code: the quick start, the error codes, and each sample block.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { CODES } from "../lib/codes.ts";
import { pruneStatusLine, runStatus } from "../lib/command.ts";
import { DEFAULT_POLICY, DEFAULT_PRUNE_RULES } from "../lib/policy.ts";
import { describeCall, pruneLine, recallUnknownText, stubText } from "../lib/prune.ts";
import { newReasoningCounts } from "../lib/reasoning.ts";
import { resultLine } from "../lib/result-line.ts";
import type { ExtensionState } from "../lib/shared.ts";
import { DEFAULT_SWITCHES } from "../lib/switches.ts";
import { loadTriggerTexts } from "../lib/texts.ts";
import { noteText } from "../lib/trigger.ts";

const PKG = join(import.meta.dir, "..");
const read = (file: string) => readFileSync(join(PKG, file), "utf8").replace(/\r\n/g, "\n");
const README = existsSync(join(PKG, "README.md")) ? read("README.md") : "";
const VERSION = JSON.parse(read("package.json")).version as string;
const SOURCE = "git:github.com/f-tachyonlabs/pi-smart-compaction";

/** The text of a "## " section, without its heading, up to the next "## " heading. Empty if the section does not exist. */
function section(text: string, heading: string): string {
	const lines = text.split("\n");
	const start = lines.indexOf(`## ${heading}`);
	if (start === -1) return "";
	const end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
	return lines.slice(start + 1, end === -1 ? undefined : end).join("\n");
}

/** The contents of the first fenced code block in a text, or undefined. */
function firstBlock(text: string): string | undefined {
	const match = /^```[a-z]*\n([\s\S]*?)^```$/m.exec(text);
	return match?.[1];
}

/** The contents of the code block after the marker comment <!-- sample: name -->, without the last newline. */
function sample(name: string): string | undefined {
	const at = README.indexOf(`<!-- sample: ${name} -->`);
	if (at === -1) return undefined;
	return firstBlock(README.slice(at))?.replace(/\n$/, "");
}

/** A README cell: the {name} placeholders of a fix template show as <name>. */
const cell = (text: string) => text.replace(/\{(\w+)\}/g, "<$1>");

describe("README", () => {
	test("the first section is the quick start, with the install line of this version and /reload", () => {
		expect(README.split("\n").find((line) => line.startsWith("## "))).toBe("## Quick start");
		const block = firstBlock(section(README, "Quick start")) ?? "";
		expect(block).toContain(`pi install ${SOURCE}@v${VERSION}`);
		expect(block).toContain("/reload");
		expect(block).toContain("/smart-compaction");
	});

	test("each code has a row in Errors with its meaning and its fix", () => {
		const errors = section(README, "Errors");
		const rows = errors.split("\n").filter((line) => line.startsWith("| SC_"));
		for (const [code, entry] of Object.entries(CODES)) {
			expect(rows).toContain(`| ${code} | ${cell(entry.meaning)} | ${cell(entry.fix)} |`);
		}
		expect(rows.length).toBe(Object.keys(CODES).length);
	});

	test("each code is used in lib/, policy/, or measure/src/ outside lib/codes.ts", () => {
		const files: string[] = [];
		const walk = (dir: string) => {
			for (const name of readdirSync(dir)) {
				const path = join(dir, name);
				if (statSync(path).isDirectory()) walk(path);
				else files.push(path);
			}
		};
		for (const dir of ["lib", "policy", "measure/src"]) walk(join(PKG, dir));
		const text = files
			.filter((file) => relative(PKG, file).split("\\").join("/") !== "lib/codes.ts")
			.map((file) => readFileSync(file, "utf8"))
			.join("\n");
		const unused = Object.keys(CODES).filter((code) => !new RegExp(`\\b${code}\\b`).test(text));
		expect(unused).toEqual([]);
	});

	describe("samples", () => {
		const TMP = mkdtempSync(join(tmpdir(), "sc-readme-"));
		afterAll(() => rmSync(TMP, { recursive: true, force: true }));

		test("status: the short status for a 1M-window model, with pi's default settings, no opt-in, and prune off", () => {
			writeFileSync(join(TMP, "settings.json"), "{}\n");
			const ctx = {
				hasUI: true,
				model: { provider: "anthropic", id: "claude-opus-5-5", api: "anthropic-messages", contextWindow: 1_000_000 },
				cwd: TMP,
				isProjectTrusted: () => false,
			};
			const deps: any = {
				SettingsManager: { create: () => ({ getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }) }) },
				getAgentDir: () => TMP,
				pkgDir: PKG,
			};
			const state: ExtensionState = {
				switches: { ...DEFAULT_SWITCHES },
				switchSources: { summary: "default", style: "default", trigger: "default", reasoning: "default", cachedSummary: "default", prune: "default" },
				policy: DEFAULT_POLICY,
				pruneRules: DEFAULT_PRUNE_RULES,
				pruneRuleSources: { pruneAfterRequests: "package", pruneMinChars: "package", pruneIdleMarginSeconds: "package" },
				tool: "on",
				reasoning: newReasoningCounts(),
				cachedSummary: { mode: "on", cache: 0, fallback: 0 },
			} as ExtensionState;
			expect(sample("status")).toBe(runStatus(ctx, deps, state).join("\n"));
		});

		test("note: the second note at 250,000 tokens of a 1M window, with the threshold 600,000", () => {
			const { texts } = loadTriggerTexts(PKG);
			expect(sample("note")).toBe(noteText(texts, { index: 1, percent: 25, tokens: 250_000, rank: "middle" }, 250_000, 1_000_000, 600_000));
		});

		test("tool: a compact_context call with a keep value, and the tool result", () => {
			const { texts } = loadTriggerTexts(PKG);
			const block = sample("tool") ?? "";
			const call = JSON.parse(block.split("\n\n")[0]);
			expect(call.name).toBe("compact_context");
			expect(typeof call.arguments.keep).toBe("string");
			expect(call.arguments.keep.length).toBeGreaterThan(0);
			expect(block).toContain(texts.toolResult);
		});

		test("result: the result line of a cached summary", () => {
			const usage = { input: 4, cacheRead: 232_843, cacheWrite: 1_035, cost: { total: 0.0602 } };
			expect(sample("result")).toBe(resultLine({ before: 612_000, after: 41_000, source: "cache", usage, failedAttempts: 0 }));
		});

		test("measure: the table of the two fixture sessions", () => {
			expect(sample("measure")).toBe(read("measure/tests/fixtures/expected-table.txt").replace(/\n$/, ""));
		});

		const PLACEHOLDER_ID = "a1b2c3d4";

		test("prune-status: prune on from the file, with 2 cold points, 14 items, 52,000 characters, and 1 recall", () => {
			const state = {
				switches: { ...DEFAULT_SWITCHES, prune: "on" },
				switchSources: { summary: "default", style: "default", trigger: "default", reasoning: "default", cachedSummary: "default", prune: "file" },
				prune: { coldPoints: 2, items: 14, chars: 52_000, recalls: 1, arm: "on" },
			} as unknown as ExtensionState;
			expect(sample("prune-status")).toBe(pruneStatusLine(state));
		});

		test("prune-placeholder: the placeholder of a bash result of 12,345 characters", () => {
			const description = describeCall({ name: "bash", arguments: { command: "npm test" } });
			expect(sample("prune-placeholder")).toBe(stubText("bash", description, 12_345, PLACEHOLDER_ID));
		});

		test("prune-line: the prune line of 14 items and 52,000 characters after a compaction", () => {
			expect(sample("prune-line")).toBe(pruneLine(14, 52_000, "compaction", null));
		});

		test("recall: a recall_output call with the id of the placeholder sample", () => {
			const call = JSON.parse(sample("recall") ?? "");
			expect(call.name).toBe("recall_output");
			expect(call.arguments).toEqual({ id: PLACEHOLDER_ID });
			expect(sample("prune-placeholder")).toContain(`id "${call.arguments.id}"`);
		});

		test("recall-unknown: the error result of recall_output for an unknown id", () => {
			expect(sample("recall-unknown")).toBe(recallUnknownText("zzzzzzzz"));
		});

		test("prune-report: the prune report of the fixture session", () => {
			expect(sample("prune-report")).toBe(read("measure/tests/fixtures/expected-prune.txt").replace(/\n$/, ""));
		});
	});
});

describe("CHANGELOG", () => {
	const changelog = existsSync(join(PKG, "CHANGELOG.md")) ? read("CHANGELOG.md") : "";

	test("the entry of this version has a date, and its first ### heading is 'What changes for you'", () => {
		const lines = changelog.split("\n");
		const start = lines.findIndex((line) => line.startsWith(`## ${VERSION} `));
		expect(lines[start]).toMatch(new RegExp(`^## ${VERSION.replace(/\./g, "\\.")} \\(\\d{4}-\\d{2}-\\d{2}\\)$`));
		expect(lines.slice(start + 1).find((line) => line.startsWith("### "))).toBe("### What changes for you");
	});
});
