import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "../lib/extension.ts";
import { DEFAULT_POLICY, DEFAULT_PRUNE_RULES, PARTIAL_APPLIES, parsePolicy } from "../lib/policy.ts";
import { DEFAULT_SWITCHES, SWITCH_ENV, USER_FILE, loadUserConfig, switchReason } from "../lib/switches.ts";
import { fakePi } from "./fakes.ts";

const PKG = join(import.meta.dir, "..");
const TMP = mkdtempSync(join(tmpdir(), "sc-switches-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));
let count = 0;
/** An agent dir. With text, it has a smart-compaction.json with this text. */
const agentDir = (text?: string) => {
	const d = join(TMP, String(++count));
	mkdirSync(d);
	if (text !== undefined) writeFileSync(join(d, USER_FILE), text);
	return d;
};
const json = (value: unknown) => agentDir(JSON.stringify(value));
const ALL_DEFAULT = { summary: "default", style: "default", trigger: "default", reasoning: "default", cachedSummary: "default", prune: "default" };
const ALL_PACKAGE = { pruneAfterRequests: "package", pruneMinChars: "package", pruneIdleMarginSeconds: "package" };

describe("the names", () => {
	test("the user file and the variables", () => {
		expect(USER_FILE).toBe("smart-compaction.json");
		expect(SWITCH_ENV).toEqual({
			summary: "PI_SMART_COMPACTION_SUMMARY",
			style: "PI_SMART_COMPACTION_STYLE",
			trigger: "PI_SMART_COMPACTION_TRIGGER",
			reasoning: "PI_SMART_COMPACTION_REASONING",
			cachedSummary: "PI_SMART_COMPACTION_CACHED_SUMMARY",
			prune: "PI_SMART_COMPACTION_PRUNE",
		});
		expect(DEFAULT_SWITCHES).toEqual({ summary: "on", style: "plain", trigger: "on", reasoning: "remove", cachedSummary: "on", prune: "off" });
	});
});

describe("loadUserConfig", () => {
	test("no file and no variables: the defaults, each source default, and no warnings", () => {
		expect(loadUserConfig(agentDir(), {}, DEFAULT_POLICY)).toEqual({
			switches: DEFAULT_SWITCHES,
			sources: ALL_DEFAULT,
			policy: DEFAULT_POLICY,
			pruneRules: DEFAULT_PRUNE_RULES,
			pruneRuleSources: ALL_PACKAGE,
			warnings: [],
		});
	});

	test("the file sets switches", () => {
		const r = loadUserConfig(json({ style: "ste", trigger: "off" }), {}, DEFAULT_POLICY);
		expect(r.switches).toEqual({ ...DEFAULT_SWITCHES, style: "ste", trigger: "off" });
		expect(r.sources).toEqual({ ...ALL_DEFAULT, style: "file", trigger: "file" });
		expect(r.warnings).toEqual([]);
	});

	test("a variable wins over the file", () => {
		const r = loadUserConfig(json({ style: "ste" }), { PI_SMART_COMPACTION_STYLE: "plain" }, DEFAULT_POLICY);
		expect(r.switches.style).toBe("plain");
		expect(r.sources.style).toBe("env");
	});

	test("each variable sets its switch", () => {
		const env = {
			PI_SMART_COMPACTION_SUMMARY: "off",
			PI_SMART_COMPACTION_STYLE: "ste",
			PI_SMART_COMPACTION_TRIGGER: "off",
			PI_SMART_COMPACTION_REASONING: "keep",
			PI_SMART_COMPACTION_CACHED_SUMMARY: "off",
			PI_SMART_COMPACTION_PRUNE: "test",
		};
		const r = loadUserConfig(agentDir(), env, DEFAULT_POLICY);
		expect(r.switches).toEqual({ summary: "off", style: "ste", trigger: "off", reasoning: "keep", cachedSummary: "off", prune: "test" });
		expect(Object.values(r.sources)).toEqual(["env", "env", "env", "env", "env", "env"]);
	});

	test("an empty variable counts as not set, and a value can have spaces and capitals", () => {
		const r = loadUserConfig(json({ trigger: "off" }), { PI_SMART_COMPACTION_TRIGGER: "", PI_SMART_COMPACTION_STYLE: " STE " }, DEFAULT_POLICY);
		expect([r.switches.trigger, r.sources.trigger, r.switches.style, r.sources.style]).toEqual(["off", "file", "ste", "env"]);
		expect(r.warnings).toEqual([]);
	});

	test("an unknown value of a variable: one warning, and the next source applies", () => {
		const r = loadUserConfig(agentDir(), { PI_SMART_COMPACTION_STYLE: "bold" }, DEFAULT_POLICY);
		expect([r.switches.style, r.sources.style]).toEqual(["plain", "default"]);
		expect(r.warnings).toHaveLength(1);
		expect(r.warnings[0]).toContain("PI_SMART_COMPACTION_STYLE");
		expect(r.warnings[0]).toContain('"bold"');
		expect(r.warnings[0]).toBe('smart-compaction: PI_SMART_COMPACTION_STYLE has the unknown value "bold". The package ignores it.\nUse one of: plain, ste. (SC_SWITCH_VALUE)');
		const withFile = loadUserConfig(json({ style: "ste" }), { PI_SMART_COMPACTION_STYLE: "bold" }, DEFAULT_POLICY);
		expect([withFile.switches.style, withFile.sources.style]).toEqual(["ste", "file"]);
	});

	test("an unknown value in the file: one warning that names the key, and the default applies", () => {
		const dir = json({ trigger: false });
		const r = loadUserConfig(dir, {}, DEFAULT_POLICY);
		expect([r.switches.trigger, r.sources.trigger]).toEqual(["on", "default"]);
		expect(r.warnings).toHaveLength(1);
		expect(r.warnings[0]).toBe(`smart-compaction: ${join(dir, USER_FILE)}: "trigger" has the unknown value false. The package ignores it.\nUse one of: on, off. (SC_SWITCH_VALUE)`);
	});

	test("policy keys of the file go over the package values", () => {
		const base = { ...DEFAULT_POLICY, keepRecent: 30_000 };
		const r = loadUserConfig(json({ limit: 150_000 }), {}, base);
		expect(r.policy).toEqual({ ...base, limit: 150_000 });
		expect(r.warnings).toEqual([]);
	});

	test("a bad policy key: one warning, and the package values apply", () => {
		const base = { ...DEFAULT_POLICY, keepRecent: 30_000 };
		const dir = json({ limit: 10, keepRecent: 20_000, style: "ste" });
		const r = loadUserConfig(dir, {}, base);
		expect(r.policy).toEqual(base);
		// The switches of the file still apply.
		expect(r.switches.style).toBe("ste");
		expect(r.warnings).toHaveLength(1);
		expect(r.warnings[0]).toBe(
			`smart-compaction: ${join(dir, USER_FILE)}: "limit" must be at least 50,000. The package ignores the policy keys of this file.\nFix ${join(dir, USER_FILE)}. (SC_POLICY_FILE)`,
		);
	});

	test("a percent key that 0.1.2 accepted and 0.1.3 rejects keeps the other keys of the file", () => {
		const dir = json({ ceilingPercent: 70, maxPercent: 60, keepRecent: 30_000 });
		const r = loadUserConfig(dir, {}, DEFAULT_POLICY);
		expect(r.policy).toEqual({ ...DEFAULT_POLICY, maxPercent: 60, keepRecent: 30_000 });
		expect(r.warnings).toHaveLength(1);
		expect(r.warnings[0]).toContain('"ceilingPercent" must not be above "maxPercent".');
		expect(r.warnings[0]).toEndWith("(SC_POLICY_FILE)");
	});

	test("an unknown key: one warning that names each unknown key, and the other keys apply", () => {
		const dir = json({ trigerr: "off", limitt: 1, trigger: "off" });
		const r = loadUserConfig(dir, {}, DEFAULT_POLICY);
		expect(r.switches.trigger).toBe("off");
		expect(r.warnings).toHaveLength(1);
		expect(r.warnings[0]).toStartWith(`smart-compaction: ${join(dir, USER_FILE)}: unknown keys "limitt", "trigerr". The package ignores them.`);
		expect(r.warnings[0]).toEndWith("(SC_POLICY_FILE)");
	});

	test("a file that does not parse, or that is not an object: one warning, and the defaults apply", () => {
		for (const text of ["{bad", "[]", "3", "null"]) {
			const dir = agentDir(text);
			const r = loadUserConfig(dir, { PI_SMART_COMPACTION_TRIGGER: "off" }, DEFAULT_POLICY);
			expect(r.policy).toEqual(DEFAULT_POLICY);
			// A variable still applies.
			expect(r.switches).toEqual({ ...DEFAULT_SWITCHES, trigger: "off" });
			expect(r.warnings).toHaveLength(1);
			expect(r.warnings[0]).toStartWith(`smart-compaction: ${join(dir, USER_FILE)}: `);
			expect(r.warnings[0]).toEndWith("(SC_POLICY_FILE)");
		}
	});

	test("switches: prune is off by default; env and file set test or on", () => {
		const none = loadUserConfig(agentDir(), {}, DEFAULT_POLICY);
		expect([none.switches.prune, none.sources.prune]).toEqual(["off", "default"]);
		const file = loadUserConfig(json({ prune: "Test" }), {}, DEFAULT_POLICY);
		expect([file.switches.prune, file.sources.prune]).toEqual(["test", "file"]);
		expect(file.warnings).toEqual([]);
		const env = loadUserConfig(json({ prune: "test" }), { PI_SMART_COMPACTION_PRUNE: "on" }, DEFAULT_POLICY);
		expect([env.switches.prune, env.sources.prune]).toEqual(["on", "env"]);
		expect(env.warnings).toEqual([]);
	});

	test("switches: a prune value that is not a string gives SC_SWITCH_VALUE", () => {
		const dir = json({ prune: true });
		const r = loadUserConfig(dir, {}, DEFAULT_POLICY);
		expect([r.switches.prune, r.sources.prune]).toEqual(["off", "default"]);
		expect(r.warnings).toHaveLength(1);
		expect(r.warnings[0]).toBe(`smart-compaction: ${join(dir, USER_FILE)}: "prune" has the unknown value true. The package ignores it.\nUse one of: off, test, on. (SC_SWITCH_VALUE)`);
	});

	test("prune rules: the package values, and the file overrides single keys", () => {
		const none = loadUserConfig(agentDir(), {}, DEFAULT_POLICY);
		expect(none.pruneRules).toEqual(DEFAULT_PRUNE_RULES);
		expect(none.pruneRuleSources).toEqual(ALL_PACKAGE);
		const r = loadUserConfig(json({ pruneMinChars: 5000 }), {}, DEFAULT_POLICY);
		expect(r.pruneRules).toEqual({ ...DEFAULT_PRUNE_RULES, pruneMinChars: 5_000 });
		expect(r.pruneRuleSources).toEqual({ ...ALL_PACKAGE, pruneMinChars: "file" });
		expect(r.warnings).toEqual([]);
		// The package rules are the base of the file keys.
		const base = { ...DEFAULT_PRUNE_RULES, pruneAfterRequests: 8 };
		const withBase = loadUserConfig(json({ pruneIdleMarginSeconds: 0 }), {}, DEFAULT_POLICY, base);
		expect(withBase.pruneRules).toEqual({ ...base, pruneIdleMarginSeconds: 0 });
	});

	test("prune rules: each key out of range keeps the package value and gives SC_POLICY_FILE", () => {
		const cases: Array<[string, unknown, string]> = [
			["pruneAfterRequests", 0, '"pruneAfterRequests" must be an integer from 1 to 100.'],
			["pruneAfterRequests", 101, '"pruneAfterRequests" must be an integer from 1 to 100.'],
			["pruneAfterRequests", 2.5, '"pruneAfterRequests" must be an integer from 1 to 100.'],
			["pruneAfterRequests", "5", '"pruneAfterRequests" must be an integer from 1 to 100.'],
			["pruneMinChars", 199, '"pruneMinChars" must be an integer from 200 to 1,000,000.'],
			["pruneMinChars", 1_000_001, '"pruneMinChars" must be an integer from 200 to 1,000,000.'],
			["pruneIdleMarginSeconds", -1, '"pruneIdleMarginSeconds" must be an integer from 0 to 3,600.'],
			["pruneIdleMarginSeconds", 3_601, '"pruneIdleMarginSeconds" must be an integer from 0 to 3,600.'],
		];
		for (const [key, value, text] of cases) {
			const other = key === "pruneMinChars" ? { pruneAfterRequests: 9 } : { pruneMinChars: 3_000 };
			const dir = json({ [key]: value, ...other, limit: 150_000, style: "ste" });
			const r = loadUserConfig(dir, {}, DEFAULT_POLICY);
			expect(r.pruneRules).toEqual({ ...DEFAULT_PRUNE_RULES, ...other });
			expect((r.pruneRuleSources as Record<string, string>)[key]).toBe("package");
			// The other keys of the file apply.
			expect(r.policy).toEqual({ ...DEFAULT_POLICY, limit: 150_000 });
			expect(r.switches.style).toBe("ste");
			expect(r.warnings).toEqual([
				`smart-compaction: ${join(dir, USER_FILE)}: ${text} ${PARTIAL_APPLIES}\nFix ${join(dir, USER_FILE)}. (SC_POLICY_FILE)`,
			]);
		}
	});

	test("prune rules are not policy keys: no unknown-key warning, and the policy does not change", () => {
		const r = loadUserConfig(json({ pruneAfterRequests: 7 }), {}, DEFAULT_POLICY);
		expect(r.warnings).toEqual([]);
		expect(r.policy).toEqual(DEFAULT_POLICY);
		expect(Object.keys(r.policy).filter((key) => key.startsWith("prune"))).toEqual([]);
		expect(r.pruneRules.pruneAfterRequests).toBe(7);
	});

	test("switchReason names the variable or the file key of a switch", () => {
		const r = loadUserConfig(json({ trigger: "off" }), { PI_SMART_COMPACTION_SUMMARY: "off" }, DEFAULT_POLICY);
		expect(switchReason(r.switches, r.sources, "summary")).toBe("PI_SMART_COMPACTION_SUMMARY=off");
		expect(switchReason(r.switches, r.sources, "trigger")).toBe('"trigger": "off" in smart-compaction.json');
		expect(switchReason(r.switches, r.sources, "style")).toBe("default plain");
	});
});

describe("parsePolicy", () => {
	test("the keys go over the base, and the 0.5.3 rules apply", () => {
		const base = { ...DEFAULT_POLICY, keepRecent: 30_000 };
		expect(parsePolicy({ limit: 150_000 }, base)).toEqual({ policy: { ...base, limit: 150_000 } });
		expect(parsePolicy({}, base)).toEqual({ policy: base });
		expect(parsePolicy({ limit: 10 }, base)).toEqual({ policy: base, error: '"limit" must be at least 50,000.' });
		expect(parsePolicy({ responseReserve: 200_000 }, base).error).toBe('"responseReserve" must be less than "smallWindow".');
		expect(parsePolicy([], base).error).toBe("the file must contain a JSON object.");
	});
});

describe("the extension reads the switches", () => {
	const setup = (env: Record<string, string>, dir = agentDir()) => {
		const pi = fakePi();
		const state = register(pi, {
			compact: async () => ({}),
			getSupportedThinkingLevels: () => ["off"],
			convertToLlm: (messages: any[]) => messages,
			SettingsManager: { create: () => ({ getCompactionSettings: () => ({ enabled: true, reserveTokens: 400_001, keepRecentTokens: 40_000 }), getRetrySettings: () => ({}) }) },
			getAgentDir: () => dir,
			pkgDir: PKG,
			entryPath: join(PKG, "extensions/smart-compaction.ts"),
			env,
		});
		return { pi, state };
	};

	test("PI_SMART_COMPACTION_SUMMARY=off also turns the cached summary off", () => {
		const { state } = setup({ PI_SMART_COMPACTION_SUMMARY: "off" });
		expect(state.switches.summary).toBe("off");
		expect(state.cachedSummary?.offReason).toBe("PI_SMART_COMPACTION_SUMMARY=off");
	});

	test("the STE style keeps the cached summary on", () => {
		const { state } = setup({ PI_SMART_COMPACTION_STYLE: "ste" });
		expect(state.switches.style).toBe("ste");
		expect(state.cachedSummary?.mode).toBe("on");
	});

	test("the file turns the trigger off, and the state holds the merged policy and the sources", () => {
		const { pi, state } = setup({}, json({ trigger: "off", limit: 150_000 }));
		expect(state.tool).toBe("off");
		expect(state.cachedSummary?.offReason).toBe('"trigger": "off" in smart-compaction.json');
		expect(pi.tools.compact_context).toBeUndefined();
		expect(state.policy.limit).toBe(150_000);
		expect(state.switchSources.trigger).toBe("file");
	});

	test("the state holds the prune rules and their sources, and no prune counts", () => {
		const { state } = setup({}, json({ pruneMinChars: 5_000, prune: "test" }));
		expect(state.switches.prune).toBe("test");
		expect(state.pruneRules).toEqual({ ...DEFAULT_PRUNE_RULES, pruneMinChars: 5_000 });
		expect(state.pruneRuleSources).toEqual({ ...ALL_PACKAGE, pruneMinChars: "file" });
		expect(state.prune).toBeUndefined();
	});

	test("the warnings of the user file show one time in each session, with the load errors, at the first model check", async () => {
		const { pi } = setup({ PI_SMART_COMPACTION_STYLE: "bold" });
		const notes: Array<[string, string]> = [];
		const ctx: any = {
			hasUI: true,
			ui: { notify: (m: string, t: string) => notes.push([m, t]), setStatus() {} },
			model: { provider: "anthropic", id: "claude-haiku-5-5", api: "anthropic-messages", contextWindow: 1_000_000 },
			cwd: "/tmp",
			isProjectTrusted: () => false,
			getSystemPrompt: () => "",
		};
		await pi.emit("session_start", { reason: "startup" }, ctx);
		await pi.emit("model_select", { model: { ...ctx.model, id: "other" } }, ctx);
		const coded = () => notes.filter(([m]) => m.endsWith("(SC_SWITCH_VALUE)"));
		expect(coded()).toHaveLength(1);
		expect(coded()[0][1]).toBe("warning");
		await pi.emit("session_start", { reason: "new" }, ctx);
		expect(coded()).toHaveLength(2);
	});
});
