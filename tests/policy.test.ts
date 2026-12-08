import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_POLICY,
	DEFAULT_PRUNE_RULES,
	type ModelInfo,
	PARTIAL_APPLIES,
	PI_DEFAULTS,
	buildCompactionBlock,
	compactionStart,
	isValidWindow,
	loadPolicy,
	mergeModelLists,
	modelValues,
	noteValues,
	PRUNE_RULE_KEYS,
	parsePruneRules,
	percentOf,
	policyWarnings,
	resolveValue,
	summaryWordLimit,
	toolMinimum,
} from "../lib/policy.ts";

const PKG = join(import.meta.dir, "..");

// Each temp dir is under TMP. The run removes TMP at the end.
const TMP = mkdtempSync(join(tmpdir(), "sc-policy-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));
let count = 0;
const tmpDir = () => {
	const d = join(TMP, String(++count));
	mkdirSync(d);
	return d;
};
const m = (provider: string, id: string, contextWindow: number): ModelInfo => ({ provider, id, contextWindow });

describe("modelValues", () => {
	// [window, threshold, reserveTokens, keepRecentTokens]
	const rows: Array<[number, number, number, number]> = [
		[10_000_000, 6_000_000, 4_000_001, 40_000],
		[1_000_000, 600_000, 400_001, 40_000],
		[400_000, 240_000, 160_001, 40_000],
		[333_334, 200_000, 133_335, 40_000],
		[320_000, 192_000, 128_001, 40_000],
		[272_000, 192_000, 80_001, 40_000],
		[262_144, 192_000, 70_145, 40_000],
		[256_000, 192_000, 64_001, 40_000],
		[232_768, 174_576, 58_193, 40_000],
		[232_769, 174_576, 58_194, 40_000],
		[200_000, 150_000, 50_001, 37_500],
		[192_768, 144_576, 48_193, 36_144],
		[192_767, 144_575, 48_193, 36_143],
		[131_072, 98_304, 32_769, 24_576],
		[131_071, 98_303, 32_769, 24_575],
		[128_000, 96_000, 32_001, 24_000],
		[32_768, 24_576, 8_193, 6_144],
		[4_095, 3_071, 1_025, 767],
	];
	for (const [window, threshold, reserveTokens, keepRecentTokens] of rows) {
		test(`window ${window}`, () => {
			expect(modelValues(window)).toEqual({ threshold, reserveTokens, keepRecentTokens });
		});
	}
	test("pi starts compaction exactly at the threshold", () => {
		for (const [window, threshold] of rows) expect(compactionStart(window, modelValues(window).reserveTokens)).toBe(threshold);
	});
});

describe("summaryWordLimit", () => {
	// [window, words]: 4% of min(threshold, limit), in steps of 100, and at least 100. An invalid window uses the limit.
	const rows: Array<[unknown, number]> = [
		[10_000_000, 7_600],
		[1_000_000, 7_600],
		[400_000, 7_600],
		[262_144, 7_600],
		[200_000, 6_000],
		[131_072, 3_900],
		[32_768, 900],
		[8_192, 200],
		[1_000, 100],
		[0, 7_600],
		[undefined, 7_600],
	];
	for (const [window, words] of rows) {
		test(`window ${window}`, () => {
			expect(summaryWordLimit(window)).toBe(words);
		});
	}

	test("a lower policy limit gives a lower word limit", () => {
		expect(summaryWordLimit(1_000_000, { ...DEFAULT_POLICY, limit: 100_000 })).toBe(4_000);
	});
});

describe("noteValues", () => {
	// [window, threshold, notes as [index, percent, tokens]]
	const rows: Array<[number, number, Array<[number, number, number]>]> = [
		[1_000_000, 600_000, [[0, 15, 150_000], [1, 25, 250_000], [2, 40, 400_000]]],
		[400_000, 240_000, [[1, 25, 100_000], [2, 40, 160_000]]],
		[272_000, 200_000, [[2, 40, 108_800]]],
		[262_144, 196_608, [[2, 40, 104_857]]],
		[200_000, 150_000, []],
		[128_000, 96_000, []],
		// Old settings: pi still starts compaction at 200,000 tokens.
		[1_000_000, 200_000, [[0, 15, 150_000]]],
		// A note must be less than the threshold.
		[1_000_000, 150_000, []],
	];
	const rankOf = (position: number, count: number) => (position === count - 1 ? "last" : position === 0 ? "first" : "middle");
	const notes = (items: Array<[number, number, number]>) =>
		items.map(([index, percent, tokens], position) => ({ index, percent, tokens, rank: rankOf(position, items.length) }));
	for (const [window, threshold, items] of rows) {
		test(`window ${window}, threshold ${threshold}`, () => {
			expect(noteValues(window, threshold)).toEqual(notes(items));
		});
	}

	test("a lower noteFloor keeps the small notes", () => {
		expect(noteValues(100_000, 60_000, { ...DEFAULT_POLICY, noteFloor: 1_000 })).toEqual(
			notes([[0, 15, 15_000], [1, 25, 25_000], [2, 40, 40_000]]),
		);
	});

	test("the rank comes from the position after the floor and the threshold", () => {
		const ranks = (window: number, threshold: number, p = DEFAULT_POLICY) => noteValues(window, threshold, p).map((note) => note.rank);
		expect(ranks(1_000_000, 600_000, { ...DEFAULT_POLICY, notePercents: [20, 35] })).toEqual(["first", "last"]);
		expect(noteValues(400_000, 240_000).map((note) => [note.tokens, note.rank])).toEqual([
			[100_000, "first"],
			[160_000, "last"],
		]);
		expect(ranks(1_000_000, 600_000, { ...DEFAULT_POLICY, notePercents: [30] })).toEqual(["last"]);
		expect(ranks(1_000_000, 600_000)).toEqual(["first", "middle", "last"]);
	});
});

describe("toolMinimum", () => {
	// [window, threshold, minimum]: the first note, or half the threshold if no note counts.
	const rows: Array<[number, number, number]> = [
		[1_000_000, 600_000, 150_000],
		[400_000, 240_000, 100_000],
		[200_000, 150_000, 75_000],
		[4_095, 3_071, 1_535],
		[1_000_000, 200_000, 150_000],
	];
	for (const [window, threshold, minimum] of rows) {
		test(`window ${window}, threshold ${threshold}`, () => {
			expect(toolMinimum(window, threshold)).toBe(minimum);
		});
	}

	test("no note percents: half the threshold", () => {
		expect(toolMinimum(1_000_000, 600_000, { ...DEFAULT_POLICY, notePercents: [] })).toBe(300_000);
	});
});

test("percentOf: whole percent of the window, rounded down", () => {
	expect(percentOf(150_000, 1_000_000)).toBe(15);
	expect(percentOf(155_000, 1_000_000)).toBe(15);
	expect(percentOf(600_000, 1_000_000)).toBe(60);
	expect(percentOf(3_071, 4_095)).toBe(74);
});

test("PI_DEFAULTS: the defaults of pi (settings-manager.js)", () => {
	expect(PI_DEFAULTS).toEqual({ reserveTokens: 16_384, keepRecentTokens: 20_000 });
});

test("isValidWindow", () => {
	for (const w of [1, 1_000_000]) expect(isValidWindow(w)).toBe(true);
	for (const w of [0, -1, 1.5, Number.NaN, undefined, "200000"]) expect(isValidWindow(w)).toBe(false);
});

describe("buildCompactionBlock", () => {
	const models = [
		m("a", "w200k", 200_000),
		m("b", "w1m", 1_000_000),
		m("c", "w128k", 128_000),
		m("d", "zero", 0),
		m("d", "negative", -1),
		m("d", "fraction", 1.5),
		m("d", "nan", Number.NaN),
		{ provider: "d", id: "missing" } as unknown as ModelInfo,
	];

	test("no top-level values, and each registry model has both fields", () => {
		expect(buildCompactionBlock(models)).toEqual({
			enabled: true,
			modelOverrides: {
				"a/w200k": { reserveTokens: 50_001, keepRecentTokens: 37_500 },
				"b/w1m": { reserveTokens: 400_001, keepRecentTokens: 40_000 },
				"c/w128k": { reserveTokens: 32_001, keepRecentTokens: 24_000 },
			},
		});
		const block = buildCompactionBlock(models) as Record<string, unknown>;
		expect("reserveTokens" in block || "keepRecentTokens" in block).toBe(false);
	});

	test("is deterministic, with sorted keys", () => {
		const many = [m("z", "1", 1_000_000), m("a", "2", 2_000_000), m("m", "3", 128_000), m("b", "4", 262_144)];
		const once = JSON.stringify(buildCompactionBlock(many));
		const shuffled = JSON.stringify(buildCompactionBlock([...many].reverse()));
		expect(shuffled).toBe(once);
		const keys = Object.keys(buildCompactionBlock(many).modelOverrides);
		expect(keys).toEqual([...keys].sort());
	});
});

test("mergeModelLists: union, and the smallest window on a conflict", () => {
	const r = mergeModelLists([
		[m("p", "x", 1_000_000), m("p", "y", 200_000), m("p", "bad", 0)],
		[m("p", "x", 2_000_000), m("q", "z", 128_000), m("p", "bad", 300_000)],
	]);
	expect(r.models).toEqual([m("p", "bad", 300_000), m("p", "x", 1_000_000), m("p", "y", 200_000), m("q", "z", 128_000)]);
	expect(r.conflicts).toEqual([{ key: "p/x", windows: [1_000_000, 2_000_000] }]);
});

describe("resolveValue: the order and the checks of pi (getCompactionTokenSetting)", () => {
	test("an override field wins, else the top-level field, else the default of pi", () => {
		const compaction = { reserveTokens: 30_000, modelOverrides: { "b/w1m": { reserveTokens: 400_001 } } };
		expect(resolveValue(compaction, "b/w1m", "reserveTokens")).toEqual({ value: 400_001 });
		expect(resolveValue(compaction, "zzz/none", "reserveTokens")).toEqual({ value: 30_000 });
		expect(resolveValue(compaction, "b/w1m", "keepRecentTokens")).toEqual({ value: 20_000 });
		expect(resolveValue(undefined, "b/w1m", "reserveTokens")).toEqual({ value: 16_384 });
	});

	test("an invalid top-level value with a valid override gives the error of pi", () => {
		const compaction = { reserveTokens: "x", modelOverrides: { "b/w1m": { reserveTokens: 50_001 } } };
		expect(resolveValue(compaction, "b/w1m", "reserveTokens")).toEqual({ error: 'reserveTokens "x"' });
	});

	test("an override of null, or an entry that is not an object, gives an error", () => {
		expect(resolveValue({ reserveTokens: 1_000, modelOverrides: { "a/b": { reserveTokens: null } } }, "a/b", "reserveTokens")).toEqual({
			error: "reserveTokens null",
		});
		expect(resolveValue({ modelOverrides: { "a/b": 5 } }, "a/b", "reserveTokens")).toEqual({ error: 'modelOverrides["a/b"] 5' });
		expect(resolveValue({ reserveTokens: -1 }, "a/b", "reserveTokens")).toEqual({ error: "reserveTokens -1" });
		expect(resolveValue({ reserveTokens: 1.5 }, "a/b", "reserveTokens")).toEqual({ error: "reserveTokens 1.5" });
	});
});

describe("policyWarnings", () => {
	const on = (reserveTokens: number, keepRecentTokens: number) => ({ enabled: true, reserveTokens, keepRecentTokens });

	test("auto-compaction off", () => {
		expect(policyWarnings("p/m", 1_000_000, { ...on(800_001, 40_000), enabled: false }, 22_000)).toEqual([
			"smart-compaction: Automatic compaction is off in the settings. The smart-compaction policy needs it on.\nSet compaction.enabled to true in settings.json, or delete the key. (SC_COMPACTION_OFF)",
		]);
	});

	test("late start", () => {
		expect(policyWarnings("p/m", 1_000_000, on(16_384, 20_000), 22_000)).toEqual([
			"smart-compaction: Compaction for p/m starts at 983,617 tokens. The smart-compaction policy is 600,000.\nRun /smart-compaction apply. If a trusted project sets this value, change it there. (SC_DRIFT)",
		]);
	});

	test("old settings: pi still starts at 200,000 tokens", () => {
		expect(policyWarnings("p/m", 1_000_000, on(800_001, 40_000), 22_000)).toEqual([
			"smart-compaction: Compaction for p/m starts at 200,000 tokens. The smart-compaction policy is 600,000.\nRun /smart-compaction apply. If a trusted project sets this value, change it there. (SC_DRIFT)",
		]);
	});

	test("early start", () => {
		const w = policyWarnings("p/m", 1_000_000, on(900_000, 40_000), 22_000);
		expect(w).toHaveLength(1);
		expect(w[0]).toContain("starts at 100,001 tokens");
	});

	test("window too small", () => {
		expect(policyWarnings("p/m", 32_768, on(8_193, 6_144), 22_000)).toEqual([
			"smart-compaction: p/m has a 32,768-token window. The system prompt uses about 22,000 tokens. Compaction cannot keep the context below 24,576 tokens.\nUse a model with a larger window. (SC_WINDOW_SMALL)",
		]);
	});

	test("policy values give no warning", () => {
		expect(policyWarnings("p/m", 1_000_000, on(400_001, 40_000), 22_000)).toEqual([]);
	});
});

describe("loadPolicy", () => {
	test("missing file: the defaults, no error", () => {
		expect(loadPolicy(tmpDir())).toEqual({ policy: DEFAULT_POLICY, pruneRules: DEFAULT_PRUNE_RULES });
	});

	test("partial file: given keys apply, other keys keep the defaults", () => {
		const d = tmpDir();
		writeFileSync(join(d, "config.json"), JSON.stringify({ _about: "x", limit: 150_000 }));
		expect(loadPolicy(d)).toEqual({ policy: { ...DEFAULT_POLICY, limit: 150_000 }, pruneRules: DEFAULT_PRUNE_RULES });
	});

	test("the config.json of the package agrees with the defaults", () => {
		expect(loadPolicy(PKG)).toEqual({ policy: DEFAULT_POLICY, pruneRules: DEFAULT_PRUNE_RULES });
		// The file states each prune rule, and the _about text says when the rules apply.
		const raw = JSON.parse(readFileSync(join(PKG, "config.json"), "utf8"));
		for (const key of PRUNE_RULE_KEYS) expect(raw[key]).toBe(DEFAULT_PRUNE_RULES[key]);
		expect(raw._about).toEndWith(
			" The prune rules (pruneAfterRequests, pruneMinChars, pruneIdleMarginSeconds) apply only when the prune switch is test or on.",
		);
	});

	test("the prune keys of config.json go to pruneRules and not to the policy", () => {
		const d = tmpDir();
		writeFileSync(join(d, "config.json"), JSON.stringify({ limit: 150_000, pruneAfterRequests: 7, pruneIdleMarginSeconds: 0 }));
		expect(loadPolicy(d)).toEqual({
			policy: { ...DEFAULT_POLICY, limit: 150_000 },
			pruneRules: { ...DEFAULT_PRUNE_RULES, pruneAfterRequests: 7, pruneIdleMarginSeconds: 0 },
		});
	});

	test("a bad prune key in config.json: SC_POLICY_FILE, and the valid keys apply", () => {
		const d = tmpDir();
		const file = join(d, "config.json");
		writeFileSync(file, JSON.stringify({ limit: 150_000, pruneAfterRequests: 0, pruneMinChars: 3_000 }));
		const r = loadPolicy(d);
		expect(r.policy).toEqual({ ...DEFAULT_POLICY, limit: 150_000 });
		expect(r.pruneRules).toEqual({ ...DEFAULT_PRUNE_RULES, pruneMinChars: 3_000 });
		expect(r.error).toBe(`smart-compaction: ${file}: "pruneAfterRequests" must be an integer from 1 to 100. ${PARTIAL_APPLIES}\nFix ${file}. (SC_POLICY_FILE)`);
		// A bad prune key and a bad percent key give one error with both reasons.
		writeFileSync(file, JSON.stringify({ maxPercent: 5, pruneMinChars: 100 }));
		const both = loadPolicy(d);
		expect(both.policy).toEqual(DEFAULT_POLICY);
		expect(both.pruneRules).toEqual(DEFAULT_PRUNE_RULES);
		expect(both.error).toContain('"maxPercent" must be a number from 10 to 100. "pruneMinChars" must be an integer from 200 to 1,000,000.');
		expect(both.error).toContain(PARTIAL_APPLIES);
		// A policy error that stops the read keeps the valid prune keys.
		writeFileSync(file, JSON.stringify({ limit: 10, pruneMinChars: 3_000 }));
		const fatal = loadPolicy(d);
		expect(fatal.policy).toEqual(DEFAULT_POLICY);
		expect(fatal.pruneRules).toEqual({ ...DEFAULT_PRUNE_RULES, pruneMinChars: 3_000 });
		expect(fatal.error).toContain("The built-in policy applies.");
	});

	test("the default limit is 192,000 (an 8,000-token margin under 200,000 for the pi token estimate)", () => {
		expect(DEFAULT_POLICY.limit).toBe(192_000);
	});

	// A small limit gives a tiny summary word limit (4% of min(threshold, limit)).
	test("a limit below 50,000 is an error, and the built-in policy applies", () => {
		const d = tmpDir();
		writeFileSync(join(d, "config.json"), JSON.stringify({ limit: 1_000 }));
		const r = loadPolicy(d);
		expect(r.policy).toEqual(DEFAULT_POLICY);
		expect(r.error).toContain('"limit" must be at least 50,000.');
		writeFileSync(join(d, "config.json"), JSON.stringify({ limit: 50_000 }));
		expect(loadPolicy(d)).toEqual({ policy: { ...DEFAULT_POLICY, limit: 50_000 }, pruneRules: DEFAULT_PRUNE_RULES });
	});

	test("the default noteGrowthFactor is 1.5", () => {
		expect(DEFAULT_POLICY.noteGrowthFactor).toBe(1.5);
	});

	test("the threshold and note keys apply", () => {
		const given = { ceilingPercent: 50, maxPercent: 70, notePercents: [10, 20], noteFloor: 1000, noteGrowthFactor: 2 };
		const d = tmpDir();
		writeFileSync(join(d, "config.json"), JSON.stringify(given));
		expect(loadPolicy(d)).toEqual({ policy: { ...DEFAULT_POLICY, ...given }, pruneRules: DEFAULT_PRUNE_RULES });
	});

	test("an empty notePercents list is valid", () => {
		const d = tmpDir();
		writeFileSync(join(d, "config.json"), JSON.stringify({ notePercents: [] }));
		expect(loadPolicy(d)).toEqual({ policy: { ...DEFAULT_POLICY, notePercents: [] }, pruneRules: DEFAULT_PRUNE_RULES });
	});

	test("the error texts of the percent keys", () => {
		const error = (given: Record<string, unknown>) => {
			const d = tmpDir();
			writeFileSync(join(d, "config.json"), JSON.stringify(given));
			return loadPolicy(d).error;
		};
		expect(error({ ceilingPercent: 0 })).toContain('"ceilingPercent" must be a number from 10 to 100.');
		expect(error({ maxPercent: 150 })).toContain('"maxPercent" must be a number from 10 to 100.');
		expect(error({ noteGrowthFactor: 0.9 })).toContain('"noteGrowthFactor" must be a number that is 1 or more.');
		expect(error({ notePercents: [15, 15] })).toContain(
			'"notePercents" must be a list of numbers above 0 and below 100, in ascending order.',
		);
	});

	test("ceilingPercent above maxPercent is not valid, and the other keys of the file apply", () => {
		const d = tmpDir();
		writeFileSync(join(d, "config.json"), JSON.stringify({ ceilingPercent: 70, maxPercent: 60, keepRecent: 30_000 }));
		const r = loadPolicy(d);
		expect(r.policy).toEqual({ ...DEFAULT_POLICY, maxPercent: 60, keepRecent: 30_000 });
		expect(r.error).toContain('"ceilingPercent" must not be above "maxPercent".');
		expect(r.error).toEndWith("(SC_POLICY_FILE)");
	});

	test("a maxPercent alone below the ceilingPercent of the base is valid: it caps the threshold, as in 0.1.2", () => {
		const d = tmpDir();
		writeFileSync(join(d, "config.json"), JSON.stringify({ maxPercent: 50 }));
		const r = loadPolicy(d);
		expect(r).toEqual({ policy: { ...DEFAULT_POLICY, maxPercent: 50 }, pruneRules: DEFAULT_PRUNE_RULES });
		expect(modelValues(1_000_000, r.policy).threshold).toBe(500_000);
		// Both keys, and the ceiling above the maximum: the ceiling gets the package value, and the maximum of the file stays.
		writeFileSync(join(d, "config.json"), JSON.stringify({ ceilingPercent: 70, maxPercent: 50 }));
		const both = loadPolicy(d);
		expect(both.policy).toEqual({ ...DEFAULT_POLICY, maxPercent: 50 });
		expect(both.error).toContain('"ceilingPercent" must not be above "maxPercent".');
		expect(modelValues(1_000_000, both.policy).threshold).toBe(500_000);
	});

	test("maxPercent or ceilingPercent below 10 is not valid, and the other keys apply", () => {
		for (const key of ["maxPercent", "ceilingPercent"]) {
			const d = tmpDir();
			writeFileSync(join(d, "config.json"), JSON.stringify({ [key]: 5, limit: 150_000 }));
			const r = loadPolicy(d);
			expect(r.policy).toEqual({ ...DEFAULT_POLICY, limit: 150_000 });
			expect(r.error).toContain(`"${key}" must be a number from 10 to 100.`);
		}
	});

	test("bad JSON: the defaults and an error that names config.json", () => {
		const d = tmpDir();
		writeFileSync(join(d, "config.json"), "{ nope");
		const r = loadPolicy(d);
		expect(r.policy).toEqual(DEFAULT_POLICY);
		expect(r.error).toContain("config.json");
	});

	for (const [key, value] of [
		["limit", -5],
		["smallWindowReserveFraction", 2],
		["keepRecentMaxFraction", 0],
		["responseReserve", 200_000],
		["ceilingPercent", 0],
		["ceilingPercent", -1],
		["ceilingPercent", 101],
		["ceilingPercent", "60"],
		["ceilingPercent", null],
		["maxPercent", 0],
		["maxPercent", 150],
		["maxPercent", "75"],
		["notePercents", "15"],
		["notePercents", [0]],
		["notePercents", [100]],
		["notePercents", [25, 15]],
		["notePercents", [15, 15]],
		["notePercents", [15, "25"]],
		["notePercents", {}],
		["noteFloor", 0],
		["noteFloor", -1],
		["noteFloor", 1.5],
		["noteFloor", "90000"],
		["noteGrowthFactor", 0.9],
		["noteGrowthFactor", 0],
		["noteGrowthFactor", -1],
		["noteGrowthFactor", "1.5"],
		["noteGrowthFactor", null],
	] as const) {
		test(`bad value ${key}=${JSON.stringify(value)}: the defaults and an error that names the key`, () => {
			const d = tmpDir();
			writeFileSync(join(d, "config.json"), JSON.stringify({ [key]: value }));
			const r = loadPolicy(d);
			expect(r.policy).toEqual(DEFAULT_POLICY);
			expect(r.error).toContain(key);
		});
	}
});

describe("prune rules", () => {
	test("the defaults, the keys, and a frozen object", () => {
		expect(DEFAULT_PRUNE_RULES).toEqual({ pruneAfterRequests: 5, pruneMinChars: 2_200, pruneIdleMarginSeconds: 30 });
		expect(Object.isFrozen(DEFAULT_PRUNE_RULES)).toBe(true);
		expect([...PRUNE_RULE_KEYS]).toEqual(["pruneAfterRequests", "pruneMinChars", "pruneIdleMarginSeconds"]);
	});

	test("parsePruneRules checks each key alone, and the ends of each range are valid", () => {
		const base = { ...DEFAULT_PRUNE_RULES, pruneMinChars: 4_000 };
		expect(parsePruneRules({}, base)).toEqual({ rules: base, errors: [] });
		expect(parsePruneRules({ pruneAfterRequests: 1, pruneMinChars: 200, pruneIdleMarginSeconds: 0, limit: 1 }, base)).toEqual({
			rules: { pruneAfterRequests: 1, pruneMinChars: 200, pruneIdleMarginSeconds: 0 },
			errors: [],
		});
		expect(parsePruneRules({ pruneAfterRequests: 100, pruneMinChars: 1_000_000, pruneIdleMarginSeconds: 3_600 }, base).errors).toEqual([]);
		expect(parsePruneRules({ pruneAfterRequests: null, pruneMinChars: 199, pruneIdleMarginSeconds: 60 }, base)).toEqual({
			rules: { ...base, pruneIdleMarginSeconds: 60 },
			errors: ['"pruneAfterRequests" must be an integer from 1 to 100.', '"pruneMinChars" must be an integer from 200 to 1,000,000.'],
		});
	});
});
