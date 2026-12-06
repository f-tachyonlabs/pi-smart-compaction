import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileListBlock, fileLists } from "../lib/cached-summary.ts";
import { COMPACTION_MODULE, importPrepareCompaction } from "../lib/pi-internal.ts";
import { PI_PKG, branchFixture } from "./fakes.ts";

const TMP = mkdtempSync(join(tmpdir(), "sc-internal-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const SETTINGS = { enabled: true, reserveTokens: 400_001, keepRecentTokens: 1_500 };

describe("importPrepareCompaction", () => {
	// CI runs these tests with pi 1.7.0 and with the newest pi. The pi under test must be the version that the run asks for.
	test("the tests load the pi version that PI_EXPECTED_VERSION names", () => {
		const { version } = JSON.parse(readFileSync(join(PI_PKG, "package.json"), "utf8"));
		expect(version).toBe(process.env.PI_EXPECTED_VERSION ?? "1.7.0");
	});

	test("loads prepareCompaction from the installed pi", async () => {
		const prepare = await importPrepareCompaction(PI_PKG);
		expect(typeof prepare).toBe("function");
		const branch = (await branchFixture()).getBranch();
		expect(branch).toHaveLength(12);
		const prep = prepare(branch, SETTINGS);
		expect(prep.firstKeptEntryId).toBe(branch[9].id);
		expect(branch[9].message.role).toBe("user");
		expect(prep.messagesToSummarize).toHaveLength(9);
		expect(prep.isSplitTurn).toBe(false);
	});

	test("gives undefined when keepRecentTokens keeps the full branch", async () => {
		const prepare = await importPrepareCompaction(PI_PKG);
		const branch = (await branchFixture()).getBranch();
		expect(prepare(branch, { ...SETTINGS, keepRecentTokens: 1_000_000 })).toBeUndefined();
	});

	test("gives undefined when the last entry is a compaction", async () => {
		const prepare = await importPrepareCompaction(PI_PKG);
		const sm = await branchFixture();
		const prep = prepare(sm.getBranch(), SETTINGS);
		sm.appendCompaction("S", prep.firstKeptEntryId, 5000, { readFiles: [], modifiedFiles: [] }, true, undefined);
		expect(sm.getBranch().at(-1).type).toBe("compaction");
		expect(prepare(sm.getBranch(), SETTINGS)).toBeUndefined();
	});

	test("rejects when the directory has no compaction module", async () => {
		const dir = join(TMP, "missing");
		mkdirSync(dir);
		await expect(importPrepareCompaction(dir)).rejects.toThrow("compaction.js");
	});

	test("rejects when the compaction module has no prepareCompaction function", async () => {
		const dir = join(TMP, "no-function");
		const file = join(dir, COMPACTION_MODULE);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, "export const x = 1;\n");
		await expect(importPrepareCompaction(dir)).rejects.toThrow(`${file} has no prepareCompaction function`);
	});
});

describe("file lists (copies of pi functions)", () => {
	// lib/cached-summary.ts copies computeFileLists and formatFileOperations of pi (dist/core/compaction/utils.js).
	// A pi update can change them. Then this test fails, and the copies must change.
	test("fileLists and fileListBlock give the same output as the functions of the installed pi", async () => {
		const pi = await import(join(PI_PKG, "dist/core/compaction/utils.js"));
		const inputs = [
			{ read: new Set<string>(), edited: new Set<string>(), written: new Set<string>() },
			{ read: new Set(["/b", "/a"]), edited: new Set<string>(), written: new Set<string>() },
			{ read: new Set(["/z", "/a", "/m"]), edited: new Set(["/m", "/q"]), written: new Set(["/a", "/w"]) },
		];
		for (const ops of inputs) {
			const ours = fileLists(ops);
			const theirs = pi.computeFileLists(ops);
			expect(ours).toEqual(theirs);
			expect(fileListBlock(ours.readFiles, ours.modifiedFiles)).toBe(pi.formatFileOperations(theirs.readFiles, theirs.modifiedFiles));
		}
	});
});
