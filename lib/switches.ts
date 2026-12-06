// The switches of the package. Each switch has an environment variable and a key in the optional user file
// <agentDir>/smart-compaction.json. The user file can also set policy keys. The order of precedence is env > file > default.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CODES, scText } from "./codes.ts";
import { PARTIAL_APPLIES, POLICY_KEYS, type Policy, parsePolicy } from "./policy.ts";
import { CACHED_SUMMARY_ENV, REASONING_ENV, SUMMARY_ENV, TRIGGER_ENV } from "./shared.ts";

export type SwitchName = "summary" | "style" | "trigger" | "reasoning" | "cachedSummary";

export interface Switches {
	/** "off": no summary instructions and no cached summary. pi writes its default summaries. */
	summary: "on" | "off";
	/** The text of the summary instructions: plain English, or ASD-STE100 Simplified Technical English. */
	style: "plain" | "ste";
	/** "off": no context notes and no compact_context tool. */
	trigger: "on" | "off";
	/** "keep": the package sends all reasoning blocks. */
	reasoning: "remove" | "keep";
	/** "off": compact_context uses only the pi summary. */
	cachedSummary: "on" | "off";
}

export type SwitchSource = "env" | "file" | "default";

export const DEFAULT_SWITCHES: Switches = Object.freeze({ summary: "on", style: "plain", trigger: "on", reasoning: "remove", cachedSummary: "on" });

/** The environment variable of each switch. Subagents inherit the variables. */
export const SWITCH_ENV: Record<SwitchName, string> = Object.freeze({
	summary: SUMMARY_ENV,
	style: "PI_SMART_COMPACTION_STYLE",
	trigger: TRIGGER_ENV,
	reasoning: REASONING_ENV,
	cachedSummary: CACHED_SUMMARY_ENV,
});

/** The name of the user file in the agent directory. */
export const USER_FILE = "smart-compaction.json";

/** The values of each switch. The first value is the default. */
const VALUES: Record<SwitchName, readonly string[]> = {
	summary: ["on", "off"],
	style: ["plain", "ste"],
	trigger: ["on", "off"],
	reasoning: ["remove", "keep"],
	cachedSummary: ["on", "off"],
};

const SWITCH_NAMES = Object.keys(VALUES) as SwitchName[];

export interface UserConfig {
	switches: Switches;
	sources: Record<SwitchName, SwitchSource>;
	/** The package policy with the policy keys of the user file over it. */
	policy: Policy;
	/** The warnings for the user. Each warning has a code. */
	warnings: string[];
}

/** A value of a variable or of the file: spaces and capitals do not count. Other types are not valid. */
const normalize = (value: unknown): string | undefined => (typeof value === "string" ? value.trim().toLowerCase() : undefined);

/**
 * Read the switches from env and from <agentDir>/smart-compaction.json, and put the policy keys of the file over packagePolicy.
 * A missing file is not an error. Each problem gives one warning, and the next source applies. The function does not throw.
 */
export function loadUserConfig(agentDir: string, env: Record<string, string | undefined>, packagePolicy: Policy): UserConfig {
	const file = join(agentDir, USER_FILE);
	const warnings: string[] = [];
	const fileWarning = (what: string) => warnings.push(scText("SC_POLICY_FILE", `${file}: ${what}`, CODES.SC_POLICY_FILE.fix.replace("{file}", file)));
	const valueWarning = (what: string, name: SwitchName) =>
		warnings.push(scText("SC_SWITCH_VALUE", what, CODES.SC_SWITCH_VALUE.fix.replace("{values}", VALUES[name].join(", "))));

	let given: Record<string, unknown> = {};
	if (existsSync(file)) {
		try {
			const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
			if (raw && typeof raw === "object" && !Array.isArray(raw)) given = raw as Record<string, unknown>;
			else fileWarning("the file must contain a JSON object. The package ignores the file.");
		} catch (err) {
			fileWarning(`the file does not parse (${(err as Error).message}). The package ignores the file.`);
		}
	}

	const unknown = Object.keys(given)
		.filter((key) => !(SWITCH_NAMES as string[]).includes(key) && !(POLICY_KEYS as string[]).includes(key))
		.sort();
	if (unknown.length > 0) {
		const names = unknown.map((key) => `"${key}"`).join(", ");
		fileWarning(unknown.length === 1 ? `unknown key ${names}. The package ignores it.` : `unknown keys ${names}. The package ignores them.`);
	}

	let policy = { ...packagePolicy };
	const policyPart = Object.fromEntries(Object.entries(given).filter(([key]) => (POLICY_KEYS as string[]).includes(key)));
	if (Object.keys(policyPart).length > 0) {
		const parsed = parsePolicy(policyPart, packagePolicy);
		if (parsed.error === undefined || parsed.partial) policy = parsed.policy;
		if (parsed.error !== undefined) fileWarning(`${parsed.error} ${parsed.partial ? PARTIAL_APPLIES : "The package ignores the policy keys of this file."}`);
	}

	const switches: Record<string, string> = { ...DEFAULT_SWITCHES };
	const sources = {} as Record<SwitchName, SwitchSource>;
	for (const name of SWITCH_NAMES) {
		sources[name] = "default";
		if (name in given) {
			const value = normalize(given[name]);
			if (value !== undefined && VALUES[name].includes(value)) {
				switches[name] = value;
				sources[name] = "file";
			} else {
				valueWarning(`${file}: "${name}" has the unknown value ${JSON.stringify(given[name])}. The package ignores it.`, name);
			}
		}
		const variable = SWITCH_ENV[name];
		const raw = env[variable];
		const value = normalize(raw);
		// An empty variable counts as not set.
		if (value === undefined || value === "") continue;
		if (VALUES[name].includes(value)) {
			switches[name] = value;
			sources[name] = "env";
		} else {
			valueWarning(`${variable} has the unknown value ${JSON.stringify(raw)}. The package ignores it.`, name);
		}
	}
	return { switches: switches as unknown as Switches, sources, policy, warnings };
}

/** The reason text of a switch value for the status lines: the variable, the file key, or "default". */
export function switchReason(switches: Switches, sources: Record<SwitchName, SwitchSource>, name: SwitchName): string {
	const value = switches[name];
	if (sources[name] === "env") return `${SWITCH_ENV[name]}=${value}`;
	if (sources[name] === "file") return `"${name}": "${value}" in ${USER_FILE}`;
	return `default ${value}`;
}
