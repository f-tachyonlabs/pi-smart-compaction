// Checks of the release workflow that need no GitHub run. A manual run must stay a dry run, also on a tag.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const release = readFileSync(join(import.meta.dir, "../.github/workflows/release.yml"), "utf8");
const ci = readFileSync(join(import.meta.dir, "../.github/workflows/ci.yml"), "utf8");

describe("the actions of both workflows", () => {
	test("each action is pinned to a full commit hash, with the version in a comment", () => {
		const uses = [...ci.matchAll(/^\s*- uses: (.+)$/gm), ...release.matchAll(/^\s*- uses: (.+)$/gm)].map((match) => match[1]);
		expect(uses.length).toBe(16);
		for (const use of uses) expect(use).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40} # (v\d+\.\d+\.\d+|stable branch)$/);
	});

	test("the Rust toolchain is named, because a pinned rust-toolchain commit takes its input", () => {
		expect(ci).toMatch(/dtolnay\/rust-toolchain@[0-9a-f]{40} # stable branch\n\s+with:\n\s+toolchain: stable\n/);
	});
});

/** The text of one job: from "  <name>:" to the next job or the end of the file. */
function job(name: string): string {
	const start = release.indexOf(`\n  ${name}:\n`);
	expect(start).toBeGreaterThan(-1);
	const rest = release.slice(start + 1);
	const next = rest.slice(1).search(/\n {2}[a-z-]+:\n/);
	return next === -1 ? rest : rest.slice(0, next + 1);
}

describe("release.yml", () => {
	test("the release and the upload depend on a tag push, not only on the ref", () => {
		const tagPush = "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/')";
		expect(job("create")).toContain(`if: ${tagPush}`);
		const upload = job("upload");
		expect(upload).toContain(`dry-run: \${{ !(${tagPush}) }}`);
		expect(upload).toContain(`dry-run-intended: \${{ !(${tagPush}) }}`);
	});

	test("a manual run is possible, and the comment says that it is a dry run", () => {
		expect(release).toContain("workflow_dispatch:");
		expect(release).toContain("A manual run (workflow_dispatch) is a dry run");
	});
});
