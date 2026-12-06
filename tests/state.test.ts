import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_POLICY } from "../lib/policy.ts";
import type { Change } from "../lib/settings-file.ts";
import { type OptInState, STATE_FILE, deleteState, mergeStateChanges, readState, writeState } from "../lib/state.ts";

const TMP = mkdtempSync(join(tmpdir(), "sc-state-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));
let count = 0;
const tmpDir = () => {
	const d = join(TMP, String(++count));
	mkdirSync(d);
	return d;
};

const change = (model: string | null, old: number | null, next: number | null, field: Change["field"] = "reserveTokens"): Change => ({ model, field, old, new: next });

describe("mergeStateChanges", () => {
	test("for the same model and field: the earlier old value and the later new value", () => {
		expect(mergeStateChanges([change(null, 16_384, 32_769)], [change(null, 32_769, 30_000)])).toEqual([change(null, 16_384, 30_000)]);
	});

	test("a record that returns to its old value goes away", () => {
		expect(mergeStateChanges([change("a/b", null, 5)], [change("a/b", 5, null)])).toEqual([]);
	});

	test("null marks: the earlier old mark stays, the later new mark wins, and an explicit null differs from an absent field", () => {
		const first: Change = { model: null, field: "reserveTokens", old: null, oldNull: true, new: 32_769 };
		expect(mergeStateChanges([first], [change(null, 32_769, 30_000)])).toEqual([{ ...first, new: 30_000 }]);
		// Back to an explicit null: no change, so the record goes away. Back to an absent field: a change, so it stays.
		expect(mergeStateChanges([first], [{ model: null, field: "reserveTokens", old: 32_769, new: null, newNull: true }])).toEqual([]);
		expect(mergeStateChanges([first], [change(null, 32_769, null)])).toEqual([{ ...first, new: null }]);
	});

	test("other records stay, in the order earlier first, then the new keys", () => {
		const previous = [change("a/b", 1, 2), change("c/d", 3, 4)];
		const next = [change("c/d", 4, 5), change("e/f", null, 6), change("a/b", 2, 7, "keepRecentTokens")];
		expect(mergeStateChanges(previous, next)).toEqual([change("a/b", 1, 2), change("c/d", 3, 5), change("e/f", null, 6), change("a/b", 2, 7, "keepRecentTokens")]);
	});
});

describe("the state file", () => {
	const sample: OptInState = { version: "0.1.0", time: "2026-12-05T10:00:00.000Z", policy: DEFAULT_POLICY, changes: [change(null, 16_384, 32_769)] };

	test("the name, a write, and a read", () => {
		expect(STATE_FILE).toBe("smart-compaction-state.json");
		const d = tmpDir();
		expect(readState(d)).toEqual({});
		writeState(d, sample);
		expect(readState(d)).toEqual({ state: sample });
		expect(readdirSync(d)).toEqual([STATE_FILE]);
		expect(readFileSync(join(d, STATE_FILE), "utf8").endsWith("}\n")).toBe(true);
	});

	test("a file that does not parse, or that has the wrong shape, gives an error with a code", () => {
		const d = tmpDir();
		for (const text of ["{ nope", "[]", '{"version":"0.1.0"}', '{"version":"0.1.0","time":"x","policy":{},"changes":[{"model":3}]}']) {
			writeFileSync(join(d, STATE_FILE), text);
			const r = readState(d);
			expect(r.state).toBeUndefined();
			expect(r.error).toStartWith(`smart-compaction: ${join(d, STATE_FILE)}: `);
			expect(r.error).toEndWith("(SC_STATE_FILE)");
		}
	});

	test("an old value that is not a number (for example \"16k\") is valid: apply and reset do not stop on it", () => {
		const d = tmpDir();
		const odd: OptInState = { ...sample, changes: [{ model: null, field: "reserveTokens", old: "16k" as any, new: 32_769 }, { model: "a/b", field: "keepRecentTokens", old: { x: 1 } as any, new: null }] };
		writeState(d, odd);
		expect(readState(d)).toEqual({ state: odd });
	});

	test("a null mark is valid only as true on a null value; a file of 0.1.1 without marks stays valid", () => {
		const d = tmpDir();
		const marked: OptInState = { ...sample, changes: [{ model: null, field: "reserveTokens", old: null, oldNull: true, new: 32_769 }] };
		writeState(d, marked);
		expect(readState(d)).toEqual({ state: marked });
		for (const bad of [{ old: 5, oldNull: true }, { old: null, oldNull: false }, { new: 5, newNull: true }]) {
			writeFileSync(join(d, STATE_FILE), JSON.stringify({ ...sample, changes: [{ ...sample.changes[0], ...bad }] }));
			expect(readState(d).error).toEndWith("(SC_STATE_FILE)");
		}
		writeFileSync(join(d, STATE_FILE), JSON.stringify({ ...sample, version: "0.1.1", changes: [change("a/b", null, 5)] }));
		expect(readState(d).state?.changes).toEqual([change("a/b", null, 5)]);
	});

	test("deleteState removes the file, and a missing file is not an error", () => {
		const d = tmpDir();
		writeState(d, sample);
		deleteState(d);
		expect(existsSync(join(d, STATE_FILE))).toBe(false);
		deleteState(d);
	});
});
