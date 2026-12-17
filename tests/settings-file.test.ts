import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScError } from "../lib/codes.ts";
import { buildCompactionBlock } from "../lib/policy.ts";
import {
	type Change,
	applyChanges,
	changeLines,
	countChanges,
	mergeCompaction,
	stillApplied,
	parseSettings,
	withSettingsLock,
	writeChangeFile,
	writeSettingsChecked,
} from "../lib/settings-file.ts";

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
/** The code of the ScError that fn throws. */
const codeOf = (fn: () => unknown) => {
	try {
		fn();
	} catch (err) {
		return err instanceof ScError ? err.code : `not an ScError: ${(err as Error).message}`;
	}
	return "no error";
};

describe("mergeCompaction", () => {
	test("only the two fields change: enabled, other keys, other models, and other fields stay", () => {
		const current = {
			enabled: false,
			foo: 1,
			reserveTokens: 16_384,
			modelOverrides: { "x/y": { reserveTokens: 5 }, "b/w1m": { reserveTokens: 1, bar: 2 } },
		};
		const { compaction, changes } = mergeCompaction(current, block, ["b/w1m", "c/w128k"]);
		expect(compaction).toEqual({
			enabled: false,
			foo: 1,
			reserveTokens: 16_384,
			modelOverrides: {
				"x/y": { reserveTokens: 5 },
				"b/w1m": { reserveTokens: 400_001, keepRecentTokens: 40_000, bar: 2 },
				"c/w128k": block.modelOverrides["c/w128k"],
			},
		});
		expect(changes.some((c) => c.model === null)).toBe(false);
		// The input does not change.
		expect(current.modelOverrides["b/w1m"]).toEqual({ reserveTokens: 1, bar: 2 });
		expect(changes).toContainEqual({ model: "b/w1m", field: "reserveTokens", old: 1, new: 400_001 });
		expect(changes.some((c) => c.model === "x/y")).toBe(false);
	});

	test("no enabled key: none is added. Equal values: no change", () => {
		const first = mergeCompaction({}, block, ["b/w1m", "c/w128k"]);
		expect("enabled" in first.compaction).toBe(false);
		expect(first.changes.length).toBeGreaterThan(0);
		const again = mergeCompaction(first.compaction, block, ["b/w1m", "c/w128k"]);
		expect(again.changes).toEqual([]);
		expect(again.compaction).toEqual(first.compaction);
	});

	test("a missing or non-object compaction counts as an empty object", () => {
		for (const current of [undefined, null, 3, "x", []]) {
			expect(mergeCompaction(current, block, []).compaction).toEqual(mergeCompaction({}, block, []).compaction);
		}
	});

	test("a registry model that the block omits loses the two fields. An entry that becomes empty goes away", () => {
		const current = {
			modelOverrides: {
				"d/plain": { reserveTokens: 7, keepRecentTokens: 8 },
				"e/extra": { reserveTokens: 7, note: "mine" },
				"f/not-in-registry": { reserveTokens: 7 },
			},
		};
		const { compaction, changes } = mergeCompaction(current, block, ["d/plain", "e/extra"]);
		const overrides = compaction.modelOverrides as Record<string, unknown>;
		expect("d/plain" in overrides).toBe(false);
		expect(overrides["e/extra"]).toEqual({ note: "mine" });
		expect(overrides["f/not-in-registry"]).toEqual({ reserveTokens: 7 });
		expect(changes).toContainEqual({ model: "d/plain", field: "reserveTokens", old: 7, new: null });
		expect(changes).toContainEqual({ model: "d/plain", field: "keepRecentTokens", old: 8, new: null });
		expect(changes).toContainEqual({ model: "e/extra", field: "reserveTokens", old: 7, new: null });
	});

	test("earlier top-level records: a value that the file still holds goes back, and a value that the user changed stays", () => {
		const earlier: Change[] = [
			{ model: null, field: "reserveTokens", old: 16_384, new: 32_769 },
			{ model: null, field: "keepRecentTokens", old: null, new: 40_000 },
		];
		const held = mergeCompaction({ reserveTokens: 32_769, keepRecentTokens: 40_000 }, block, [], earlier);
		expect(held.changes.slice(0, 2)).toEqual([
			{ model: null, field: "reserveTokens", old: 32_769, new: 16_384 },
			{ model: null, field: "keepRecentTokens", old: 40_000, new: null },
		]);
		expect(held.compaction.reserveTokens).toBe(16_384);
		expect("keepRecentTokens" in held.compaction).toBe(false);
		const changed = mergeCompaction({ reserveTokens: 20_000, keepRecentTokens: 40_000 }, block, [], earlier);
		expect(changed.changes.filter((c) => c.model === null)).toEqual([{ model: null, field: "keepRecentTokens", old: 40_000, new: null }]);
		expect(changed.compaction.reserveTokens).toBe(20_000);
		// A record of a model does not change the top level.
		const model = mergeCompaction({}, block, [], [{ model: "b/w1m", field: "reserveTokens", old: null, new: 400_001 }]);
		expect(model.changes.some((c) => c.model === null)).toBe(false);
	});

	test("an earlier record with an explicit null puts back the null", () => {
		const earlier: Change[] = [{ model: null, field: "reserveTokens", old: null, oldNull: true, new: 32_769 }];
		const { changes, compaction } = mergeCompaction({ reserveTokens: 32_769 }, block, [], earlier);
		expect(changes[0]).toEqual({ model: null, field: "reserveTokens", old: 32_769, new: null, newNull: true });
		expect(compaction.reserveTokens).toBeNull();
	});

	test("stillApplied: the same value, or the same absent field", () => {
		const current = { reserveTokens: 32_769, modelOverrides: { "a/b": { keepRecentTokens: 1 } } };
		expect(stillApplied(current, { model: null, field: "reserveTokens", old: 16_384, new: 32_769 })).toBe(true);
		expect(stillApplied(current, { model: null, field: "keepRecentTokens", old: 1, new: null })).toBe(true);
		expect(stillApplied(current, { model: "a/b", field: "keepRecentTokens", old: null, new: 2 })).toBe(false);
		expect(stillApplied(current, { model: "a/b", field: "keepRecentTokens", old: 5, new: 1 })).toBe(true);
	});

	test("the order of the changes: the models in sorted order", () => {
		const { changes } = mergeCompaction({}, block, ["c/w128k", "b/w1m"]);
		expect(changes.map((c) => `${c.model} ${c.field}`)).toEqual([
			...Object.keys(block.modelOverrides)
				.sort()
				.flatMap((key) => Object.keys(block.modelOverrides[key]).map((field) => `${key} ${field}`)),
		]);
	});
});

describe("applyChanges", () => {
	test("old and new swapped give the original compaction back, for a key with a slash and a period", () => {
		const key = "openrouter/anthropic/claude-x.y";
		const original = { enabled: true, reserveTokens: 16_384, modelOverrides: { [key]: { reserveTokens: 1_000, other: true }, "z/z": { keepRecentTokens: 3 } } };
		const big = buildCompactionBlock([{ provider: "openrouter", id: "anthropic/claude-x.y", contextWindow: 1_000_000 }]);
		const { compaction, changes } = mergeCompaction(original, big, [key, "z/z"]);
		expect(applyChanges(original, changes)).toEqual(compaction);
		const back = changes.map((c) => ({ ...c, old: c.new, new: c.old }));
		expect(applyChanges(compaction, back)).toEqual(original);
	});

	test("null deletes the field. An entry and a modelOverrides object that become empty go away", () => {
		const current = { reserveTokens: 1, modelOverrides: { "a/b": { reserveTokens: 2 } } };
		const changes: Change[] = [
			{ model: null, field: "reserveTokens", old: 1, new: null },
			{ model: "a/b", field: "reserveTokens", old: 2, new: null },
		];
		expect(applyChanges(current, changes)).toEqual({});
	});
});

describe("the change list", () => {
	const changes: Change[] = [
		{ model: null, field: "reserveTokens", old: null, new: 32_769 },
		{ model: "a/b", field: "reserveTokens", old: 16_384, new: 400_001 },
		{ model: "c/d", field: "keepRecentTokens", old: 40_000, new: null },
	];

	test("countChanges", () => {
		expect(countChanges(changes)).toEqual({ added: 1, changed: 1, removed: 1 });
		expect(countChanges([])).toEqual({ added: 0, changed: 0, removed: 0 });
	});

	test("changeLines", () => {
		expect(changeLines(changes)).toEqual([
			"(all models) reserveTokens: absent → 32,769",
			"a/b reserveTokens: 16,384 → 400,001",
			"c/d keepRecentTokens: 40,000 → absent",
		]);
	});

	test("writeChangeFile: one line for each change, next to the backups, with the stamp of the backups", () => {
		const d = join(tmpDir(), "backups");
		const now = new Date(2026, 11, 3, 9, 8, 7);
		const path = writeChangeFile(d, "settings.json", changeLines(changes), now);
		expect(path).toBe(join(d, "settings.json.smart-compaction-changes-20261203-090807.txt"));
		expect(readFileSync(path, "utf8")).toBe(`${changeLines(changes).join("\n")}\n`);
		// A second file in the same second gets a number.
		expect(writeChangeFile(d, "settings.json", ["x"], now)).toBe(join(d, "settings.json.smart-compaction-changes-20261203-090807-2.txt"));
	});
});

describe("withSettingsLock", () => {
	test("a fresh lock of another program: SC_SETTINGS_LOCKED after about 1 s, and the lock of the other program stays", () => {
		const file = join(tmpDir(), "settings.json");
		mkdirSync(`${file}.lock`);
		let ran = false;
		const start = Date.now();
		expect(codeOf(() => withSettingsLock(file, () => (ran = true)))).toBe("SC_SETTINGS_LOCKED");
		const elapsed = Date.now() - start;
		expect(elapsed).toBeGreaterThanOrEqual(900);
		expect(elapsed).toBeLessThan(2_000);
		expect(ran).toBe(false);
		expect(existsSync(`${file}.lock`)).toBe(true);
	});

	test("a long pause of this process (for example a system sleep) gives SC_SETTINGS_LOCKED; the lock of the other program stays", () => {
		const file = join(tmpDir(), "settings.json");
		mkdirSync(`${file}.lock`);
		// The first read of the clock is the start. Each later read is 20 s later: the wait is over, and the lock looks stale.
		let reads = 0;
		const now = () => Date.now() + (reads++ === 0 ? 0 : 20_000);
		expect(codeOf(() => withSettingsLock(file, () => 1, { now }))).toBe("SC_SETTINGS_LOCKED");
		expect(existsSync(`${file}.lock`)).toBe(true);
	});

	test("a stale lock (11 s old) goes away, and fn runs", () => {
		const file = join(tmpDir(), "settings.json");
		mkdirSync(`${file}.lock`);
		const past = new Date(Date.now() - 11_000);
		utimesSync(`${file}.lock`, past, past);
		expect(withSettingsLock(file, () => 42)).toBe(42);
		expect(existsSync(`${file}.lock`)).toBe(false);
	});

	test("the lock folder exists during fn, and goes away after fn returns or throws", () => {
		const file = join(tmpDir(), "settings.json");
		expect(withSettingsLock(file, () => existsSync(`${file}.lock`))).toBe(true);
		expect(existsSync(`${file}.lock`)).toBe(false);
		expect(() =>
			withSettingsLock(file, () => {
				throw new Error("boom");
			}),
		).toThrow("boom");
		expect(existsSync(`${file}.lock`)).toBe(false);
	});
});

describe("writeSettingsChecked", () => {
	const now = new Date(2026, 11, 3, 9, 8, 7);

	test("success: a backup with the old bytes, the new compaction, the same key order and mode, and no temporary file", () => {
		const d = tmpDir();
		const file = join(d, "settings.json");
		const old = '{\n  "packages": [],\n  "compaction": { "enabled": false },\n  "theme": "x"\n}\n';
		writeFileSync(file, old);
		chmodSync(file, 0o600);
		const backups = join(d, "backups");
		const next = { enabled: false, reserveTokens: 5 };
		const r = writeSettingsChecked(file, { enabled: false }, next, backups, now);
		expect(r).toEqual({ backup: join(backups, "settings.json.20261203-090807.smart-compaction") });
		expect(readFileSync(r.backup as string, "utf8")).toBe(old);
		expect(readFileSync(file, "utf8")).toBe(`${JSON.stringify({ packages: [], compaction: next, theme: "x" }, null, 2)}\n`);
		// On Windows, chmod only toggles the read-only bit, so the mode reads 0666.
		if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(readdirSync(d).filter((f) => f.includes("tmp"))).toEqual([]);
		expect(existsSync(`${file}.lock`)).toBe(false);
	});

	test("the compaction changed after the read: SC_SETTINGS_CHANGED, and the file is byte-identical", () => {
		const d = tmpDir();
		const file = join(d, "settings.json");
		const text = '{"compaction":{"reserveTokens":7}}';
		writeFileSync(file, text);
		expect(codeOf(() => writeSettingsChecked(file, { reserveTokens: 6 }, { reserveTokens: 1 }, join(d, "backups"), now))).toBe("SC_SETTINGS_CHANGED");
		expect(readFileSync(file, "utf8")).toBe(text);
		expect(existsSync(join(d, "backups"))).toBe(false);
	});

	test("a file that does not parse at write time: SC_SETTINGS_PARSE, and the file stays", () => {
		const d = tmpDir();
		const file = join(d, "settings.json");
		writeFileSync(file, "{ nope");
		expect(codeOf(() => writeSettingsChecked(file, undefined, { reserveTokens: 1 }, join(d, "backups"), now))).toBe("SC_SETTINGS_PARSE");
		expect(readFileSync(file, "utf8")).toBe("{ nope");
	});

	test("a missing settings.json: the write makes it, and there is no backup", () => {
		const d = tmpDir();
		const file = join(d, "settings.json");
		expect(writeSettingsChecked(file, undefined, { reserveTokens: 1 }, join(d, "backups"), now)).toEqual({});
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ compaction: { reserveTokens: 1 } });
		expect(existsSync(join(d, "backups"))).toBe(false);
	});

	test("a write error: SC_SETTINGS_WRITE that names the backup, and the old file stays", () => {
		if (process.platform === "win32" || process.getuid?.() === 0) return;
		// The link is in a folder that the process can write, so the lock works. The target folder is read-only, so the temporary file fails.
		const d = tmpDir();
		mkdirSync(join(d, "real"));
		const target = join(d, "real", "settings.json");
		writeFileSync(target, "{}");
		const link = join(d, "settings.json");
		symlinkSync(target, link);
		const backups = join(d, "backups");
		chmodSync(join(d, "real"), 0o500);
		let error: unknown;
		try {
			writeSettingsChecked(link, undefined, { reserveTokens: 1 }, backups, now);
		} catch (err) {
			error = err;
		} finally {
			chmodSync(join(d, "real"), 0o700);
		}
		expect(error instanceof ScError && error.code).toBe("SC_SETTINGS_WRITE");
		const backup = join(backups, "settings.json.20261203-090807.smart-compaction");
		expect((error as Error).message).toContain(`The backup is ${backup}.`);
		expect(readFileSync(backup, "utf8")).toBe("{}");
		expect(readFileSync(target, "utf8")).toBe("{}");
		expect(existsSync(`${link}.lock`)).toBe(false);
	});

	test("a symlinked settings.json: the lock is next to the link, the target changes, and the link stays a link", () => {
		if (process.platform === "win32") return;
		const d = tmpDir();
		mkdirSync(join(d, "real"));
		const target = join(d, "real", "settings.json");
		writeFileSync(target, '{\n  "packages": []\n}\n');
		const link = join(d, "settings.json");
		symlinkSync(target, link);
		let lockAtLink = false;
		let lockAtTarget = true;
		const r = writeSettingsChecked(link, undefined, { reserveTokens: 1 }, join(d, "backups"), now, () => {
			lockAtLink = existsSync(`${link}.lock`);
			lockAtTarget = existsSync(`${target}.lock`);
		});
		expect([lockAtLink, lockAtTarget]).toEqual([true, false]);
		expect(r.backup).toBeDefined();
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(JSON.parse(readFileSync(target, "utf8")).compaction).toEqual({ reserveTokens: 1 });
		expect(readdirSync(join(d, "real")).filter((f) => f.includes("tmp"))).toEqual([]);
	});
});

describe("parseSettings", () => {
	test("a parse error and a non-object give SC_SETTINGS_PARSE", () => {
		expect(codeOf(() => parseSettings("{ nope"))).toBe("SC_SETTINGS_PARSE");
		expect(codeOf(() => parseSettings("[]"))).toBe("SC_SETTINGS_PARSE");
		expect(parseSettings('\uFEFF{"a":1}')).toEqual({ a: 1 });
	});
});
