// Checks of the release workflow that need no GitHub run. A manual run must stay a dry run, also on a tag.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const release = readFileSync(join(import.meta.dir, "../.github/workflows/release.yml"), "utf8");
const ci = readFileSync(join(import.meta.dir, "../.github/workflows/ci.yml"), "utf8");

describe("the actions of both workflows", () => {
	test("each action is pinned to a full commit hash, with the version in a comment", () => {
		const uses = [...ci.matchAll(/^\s*- uses: (.+)$/gm), ...release.matchAll(/^\s*- uses: (.+)$/gm)].map((match) => match[1]);
		expect(uses.length).toBe(18);
		for (const use of uses) expect(use).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40} # (v\d+\.\d+\.\d+|stable branch)$/);
	});

	test("the Rust toolchain is named, because a pinned rust-toolchain commit takes its input", () => {
		expect(ci).toMatch(/dtolnay\/rust-toolchain@[0-9a-f]{40} # stable branch\n\s+with:\n\s+toolchain: stable\n/);
	});

	test("each new step uses a hash that the other steps already use", () => {
		const pins = (text: string) => [...text.matchAll(/^\s*- uses: ([\w.-]+\/[\w.-]+)@([0-9a-f]{40})/gm)].map((match) => [match[1], match[2]]);
		const byAction = new Map<string, Set<string>>();
		for (const [action, hash] of [...pins(ci), ...pins(release)]) byAction.set(action, (byAction.get(action) ?? new Set()).add(hash));
		for (const [action, hashes] of byAction) expect([action, hashes.size]).toEqual([action, 1]);
	});
});

describe("ci.yml", () => {
	test("a tag push does not start the standalone CI; branch pushes still do", () => {
		expect(ci).toMatch(/\n {2}push:\n {4}branches: \["\*\*"\]\n {4}tags-ignore: \["v\*"\]\n/);
		expect(ci).toMatch(/\n {2}workflow_call:\n/);
	});

	test("a Rust job uses the toolchain of rust-version in measure/Cargo.toml and prints rustc --version", () => {
		const cargo = readFileSync(join(import.meta.dir, "../measure/Cargo.toml"), "utf8");
		const version = cargo.match(/^rust-version = "([\d.]+)"$/m)?.[1];
		expect(version).toBe("1.85");
		expect(ci).toContain(`toolchain: "${version}"`);
		expect(ci).toContain("rustc --version");
	});

	test("ci: the load job runs the prune check", () => {
		const start = ci.indexOf("\n  load:\n");
		expect(start).toBeGreaterThan(-1);
		const rest = ci.slice(start + 1);
		const next = rest.slice(1).search(/\n {2}[a-z-]+:\n/);
		const load = next === -1 ? rest : rest.slice(0, next + 1);
		expect(load).toContain("\n      - run: bun scripts/prune-check.ts node_modules/.bin/pi\n");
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
	test("create and upload wait for a successful CI run", () => {
		expect(job("ci")).toContain("uses: ./.github/workflows/ci.yml");
		expect(job("create")).toMatch(/needs: \[[^\]]*\bci\b[^\]]*\]/);
		const upload = job("upload");
		expect(upload).toMatch(/needs: \[[^\]]*\bci\b[^\]]*\]/);
		expect(upload).toContain("needs.ci.result == 'success'");
		expect(upload).toContain("(needs.create.result == 'skipped' && github.event_name == 'workflow_dispatch')");
	});

	test("the release stays a draft until each archive is uploaded", () => {
		expect(job("create")).toMatch(/\n {10}draft: true\n/);
		const publish = job("publish");
		expect(publish).toContain("needs: [upload]");
		expect(publish).toContain("if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')");
		expect(publish).toMatch(/permissions:\n {6}contents: write\n/);
		expect(publish).toContain("GH_TOKEN: ${{ github.token }}");
		expect(publish).toContain('gh release edit "$GITHUB_REF_NAME" --draft=false --repo "$GITHUB_REPOSITORY"');
	});

	test("the changelog job checks the version of measure/Cargo.toml", () => {
		expect(job("changelog")).toContain("measure/Cargo.toml");
	});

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
