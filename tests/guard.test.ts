import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { otherCompactionPackages, samePath } from "../lib/guard.ts";

const TMP = mkdtempSync(join(tmpdir(), "sc-guard-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const OWN = join(TMP, "own", "extensions", "smart-compaction.ts");
mkdirSync(join(TMP, "own", "extensions"), { recursive: true });
writeFileSync(OWN, "");
const info = (path: string, source: string) => ({ path, source });

describe("samePath", () => {
	test("a link and its target are the same path; other files are not", () => {
		const link = join(TMP, "link.ts");
		symlinkSync(OWN, link);
		expect(samePath(link, OWN)).toBe(true);
		expect(samePath(join(TMP, "own", "extensions", "..", "extensions", "smart-compaction.ts"), OWN)).toBe(true);
		expect(samePath(join(TMP, "other.ts"), OWN)).toBe(false);
	});

	test("win32: the case of the letters is not important", () => {
		expect(samePath("C:\\Users\\Me\\pkg\\entry.ts", "c:\\users\\me\\PKG\\entry.ts", "win32")).toBe(true);
		expect(samePath("C:\\Users\\Me\\pkg\\entry.ts", "C:\\Users\\Me\\pkg\\other.ts", "win32")).toBe(false);
		expect(samePath("/a/B", "/a/b", "linux")).toBe(false);
	});
});

describe("otherCompactionPackages", () => {
	test("an extension command with compact in its name gives its source", () => {
		const commands = [{ name: "cached-compaction", source: "extension", sourceInfo: info("/x/pi-cached-compaction/index.ts", "npm:pi-cached-compaction") }];
		expect(otherCompactionPackages(commands, [], OWN)).toEqual(["npm:pi-cached-compaction"]);
	});

	test("the own command and tool give nothing", () => {
		const commands = [{ name: "smart-compaction", source: "extension", sourceInfo: info(OWN, "npm:pi-smart-compaction") }];
		const tools = [{ name: "compact_context", sourceInfo: info(OWN, "npm:pi-smart-compaction") }];
		expect(otherCompactionPackages(commands, tools, OWN)).toEqual([]);
	});

	test("a prompt or skill command, a name without compact, and a built-in tool give nothing", () => {
		const commands = [
			{ name: "compact-notes", source: "prompt", sourceInfo: info("/x/prompts/compact-notes.md", "local") },
			{ name: "compact-skill", source: "skill", sourceInfo: info("/x/skills/compact/SKILL.md", "local") },
			{ name: "review", source: "extension", sourceInfo: info("/x/review.ts", "npm:review") },
		];
		const tools = [{ name: "compact", sourceInfo: info("builtin:compact", "builtin") }];
		expect(otherCompactionPackages(commands, tools, OWN)).toEqual([]);
	});

	test("tools match too, any case; the result is sorted and has each source one time", () => {
		const commands = [{ name: "Compactor", source: "extension", sourceInfo: info("/x/b.ts", "npm:b") }];
		const tools = [
			{ name: "COMPACT_NOW", sourceInfo: info("/x/b.ts", "npm:b") },
			{ name: "smart_compact", sourceInfo: info("/x/a.ts", "git:github.com/a/a") },
			{ name: "no_source", sourceInfo: undefined },
		];
		expect(otherCompactionPackages(commands, tools, OWN)).toEqual(["git:github.com/a/a", "npm:b"]);
	});
});
