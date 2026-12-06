import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCompactionBlock } from "../lib/policy.ts";
import { replaceCompaction, writeCompaction } from "../lib/settings-file.ts";

// Each temp dir is under TMP. The run removes TMP at the end.
const TMP = mkdtempSync(join(tmpdir(), "sc-settings-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));
let count = 0;
const tmpDir = () => {
	const d = join(TMP, String(++count));
	mkdirSync(d);
	return d;
};

const block = buildCompactionBlock([
	{ provider: "b", id: "w1m", contextWindow: 1_000_000 },
	{ provider: "c", id: "w128k", contextWindow: 128_000 },
]);

describe("replaceCompaction", () => {
	test("equal block: changed is false and the text is byte-identical", () => {
		// Other indentation and another key order inside the block: the values are equal.
		const reordered = { modelOverrides: block.modelOverrides, keepRecentTokens: block.keepRecentTokens, reserveTokens: block.reserveTokens, enabled: true };
		const text = JSON.stringify({ packages: [], compaction: reordered });
		const r = replaceCompaction(text, block);
		expect(r.changed).toBe(false);
		expect(r.text).toBe(text);
	});

	test("replace in place: the key order stays, 2-space indent, final newline", () => {
		const text = JSON.stringify({ packages: [1], compaction: { enabled: false }, theme: "x" });
		const r = replaceCompaction(text, block);
		expect(r.changed).toBe(true);
		expect(Object.keys(JSON.parse(r.text))).toEqual(["packages", "compaction", "theme"]);
		expect(r.text).toBe(`${JSON.stringify({ packages: [1], compaction: block, theme: "x" }, null, 2)}\n`);
	});

	test("append when missing", () => {
		const r = replaceCompaction('{"packages":[]}', block);
		expect(r.changed).toBe(true);
		expect(Object.keys(JSON.parse(r.text))).toEqual(["packages", "compaction"]);
	});

	test("parse error", () => {
		expect(() => replaceCompaction("{ nope", block)).toThrow("settings.json does not parse");
		expect(() => replaceCompaction("[]", block)).toThrow("settings.json does not parse");
	});
});

describe("writeCompaction", () => {
	test("change: one backup with the old bytes, the new block, no temporary file", () => {
		const d = tmpDir();
		const file = join(d, "settings.json");
		const old = '{\n  "packages": []\n}\n';
		writeFileSync(file, old);
		const backups = join(d, "backups");
		const r = writeCompaction(file, block, backups, new Date(2026, 11, 3, 9, 8, 7));
		expect(r).toEqual({ changed: true, backup: join(backups, "settings.json.20261203-090807.smart-compaction") });
		expect(readFileSync(r.backup as string, "utf8")).toBe(old);
		expect(JSON.parse(readFileSync(file, "utf8")).compaction).toEqual(block);
		expect(readdirSync(d).filter((f) => f.includes("tmp"))).toEqual([]);
	});

	// A symlinked settings.json stays a link, and the target gets the new block.
	test("a symlinked settings.json stays a link; the target file gets the block", () => {
		const d = tmpDir();
		mkdirSync(join(d, "real"));
		const target = join(d, "real", "settings.json");
		writeFileSync(target, '{\n  "packages": []\n}\n');
		const link = join(d, "settings.json");
		symlinkSync(target, link);
		const r = writeCompaction(link, block, join(d, "backups"), new Date(2026, 11, 3, 9, 8, 7));
		expect(r.changed).toBe(true);
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(JSON.parse(readFileSync(target, "utf8")).compaction).toEqual(block);
		expect(readdirSync(join(d, "real")).filter((f) => f.includes("tmp"))).toEqual([]);
	});

	test("no change: no backup and the same mtime", () => {
		const d = tmpDir();
		const file = join(d, "settings.json");
		writeFileSync(file, `${JSON.stringify({ compaction: block }, null, 2)}\n`);
		const past = new Date(2020, 0, 1);
		utimesSync(file, past, past);
		expect(writeCompaction(file, block, join(d, "backups"))).toEqual({ changed: false });
		expect(existsSync(join(d, "backups"))).toBe(false);
		expect(statSync(file).mtimeMs).toBe(past.getTime());
	});

	test("parse error: throws, and the file bytes stay", () => {
		const d = tmpDir();
		const file = join(d, "settings.json");
		writeFileSync(file, "{ nope");
		expect(() => writeCompaction(file, block, join(d, "backups"))).toThrow("settings.json does not parse");
		expect(readFileSync(file, "utf8")).toBe("{ nope");
		expect(existsSync(join(d, "backups"))).toBe(false);
	});
});
