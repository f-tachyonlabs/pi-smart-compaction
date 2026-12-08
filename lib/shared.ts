// Names that lib/extension.ts and lib/command.ts both use.
import type { PrepareCompaction } from "./pi-internal.ts";
import type { EffectiveCompaction, Policy, PruneRules } from "./policy.ts";
import type { ReasoningCounts } from "./reasoning.ts";
import type { SwitchName, SwitchSource, Switches } from "./switches.ts";

/** The name of the package. The command, the status key, and the message prefix use it. */
export const PACKAGE_ID = "smart-compaction";
/** If this environment variable is "off", the extension adds no summary instructions, and pi writes its own summaries. Subagents inherit it. */
export const SUMMARY_ENV = "PI_SMART_COMPACTION_SUMMARY";
/** If this environment variable is "keep", the extension sends all reasoning blocks. Subagents inherit it. */
export const REASONING_ENV = "PI_SMART_COMPACTION_REASONING";
/** If this environment variable is "off", the extension sends no context notes and registers no compact_context tool. Subagents inherit it. */
export const TRIGGER_ENV = "PI_SMART_COMPACTION_TRIGGER";
/** If this environment variable is "off", compact_context uses only the pi summary. Subagents inherit it. */
export const CACHED_SUMMARY_ENV = "PI_SMART_COMPACTION_CACHED_SUMMARY";
/** The prune switch: "off" (the default), "test", or "on". Subagents inherit it. */
export const PRUNE_ENV = "PI_SMART_COMPACTION_PRUNE";

export interface SettingsManagerLike {
	getCompactionSettings(model: unknown): EffectiveCompaction;
	getRetrySettings(): unknown;
	/** True when pi replaces the images of the requests with a text. The cached summary does not run then. */
	getBlockImages?(): boolean;
}

export interface Deps {
	/** pi compact() from @earendil-works/pi-coding-agent. */
	compact: (...args: any[]) => Promise<any>;
	/** Loads prepareCompaction from the installed pi (lib/pi-internal.ts). Without it, compact_context is not available. */
	loadPrepareCompaction?: () => Promise<PrepareCompaction>;
	/** pi convertToLlm() from @earendil-works/pi-coding-agent. Without it, the cached summary does not run. */
	convertToLlm?: (messages: any[]) => any[];
	/** pi getSupportedThinkingLevels() from @earendil-works/pi-ai. It gives the thinking levels of a model, low to high. */
	getSupportedThinkingLevels: (model: any) => string[];
	/** pi SettingsManager from @earendil-works/pi-coding-agent. */
	SettingsManager: { create(cwd: string, agentDir: string, options?: { projectTrusted?: boolean }): SettingsManagerLike };
	/** pi estimateTokens() from @earendil-works/pi-coding-agent. Without it, the result line gives no token count after the compaction. */
	estimateTokens?: (message: any) => number;
	/** pi getPromptCacheTtlMs() from @earendil-works/pi-ai. Without it, lib/prune.ts uses a local copy of the same rule. */
	getPromptCacheTtlMs?: (model: any, options: undefined) => number | undefined;
	getAgentDir: () => string;
	pkgDir: string;
	/** The real path of the entry file. The conflict guard compares it with the owner of compact_context. */
	entryPath: string;
	/** The environment. The default is process.env. */
	env?: Record<string, string | undefined>;
	now?: () => Date;
	/** Output for print mode. The default is process.stdout.write. */
	print?: (text: string) => void;
	/** Error output for print mode. The default is process.stderr.write. */
	printErr?: (text: string) => void;
	/** Set the exit code of print mode. The default sets process.exitCode. */
	setExitCode?: (code: number) => void;
	/** For tests: it runs first inside the lock of settings.json, in apply and reset. */
	duringLock?: () => void;
}

/** The state that the /smart-compaction command reads. */
export interface ExtensionState {
	/** The switch values from env, from smart-compaction.json, or the defaults (lib/switches.ts). */
	switches: Switches;
	/** The source of each switch value. */
	switchSources: Record<SwitchName, SwitchSource>;
	/** The policy: config.json of the package, with the policy keys of smart-compaction.json over it. Each reader uses this value. */
	policy: Policy;
	/** The prune rules: config.json of the package, with the prune rules of smart-compaction.json over it. */
	pruneRules: PruneRules;
	/** The source of each prune rule. */
	pruneRuleSources: Record<keyof PruneRules, "package" | "file">;
	/** The counts of the prunes in this session. */
	prune?: PruneState;
	/** The sources of other extensions that may also remove tool output from the requests. */
	otherPruners?: string[];
	/** The counts of the reasoning removal in this session. */
	reasoning?: ReasoningCounts;
	/**
	 * The state of the compact_context tool:
	 * - "loading": the load of prepareCompaction did not end yet.
	 * - "on": the load succeeded.
	 * - "not available": the load failed, or the entry file gave no loader. toolReason gives the reason.
	 * - "off": the trigger switch is off. The extension registered no tool and started no load.
	 */
	tool?: "on" | "off" | "loading" | "not available";
	/** The reason when tool is "not available": "the compaction module of pi did not load: {error}", or "the entry file gave no loader". */
	toolReason?: string;
	/**
	 * The load of prepareCompaction for the compact_context tool. It resolves after tool changes to "on" or to "not available".
	 * It never rejects. The value is undefined when the entry file gave no loader or when the trigger is off.
	 */
	toolLoad?: Promise<void>;
	/** The state of the cached summary of compact_context. */
	cachedSummary?: CachedSummaryState;
	/** The sources of other extensions that may also change compaction (lib/guard.ts). Each session_start sets it. */
	otherPackages?: string[];
	/** Set when another extension owns compact_context (lib/guard.ts). Then each handler of this package does nothing. */
	passive?: { owner: string };
}

/** The state and the counts of the cached summary in this session. */
export interface CachedSummaryState {
	/** "off" when a switch, a missing dependency, or the guard turned the cached summary off. offReason gives the reason. */
	mode: "on" | "off";
	offReason?: string;
	/** The summaries from the cache in this session. */
	cache: number;
	/** The compactions that used the pi summary instead, in this session. */
	fallback: number;
	/** The reason of the last fallback. */
	lastReason?: string;
}

/** The state and the counts of the prunes in this session. */
export interface PruneState {
	/** The cold points where the package selected tool output. */
	coldPoints: number;
	/** The tool results that the package selected. */
	items: number;
	/** The characters of the selected tool results. */
	chars: number;
	/** The calls of recall_output. */
	recalls: number;
	/** The arm of this session, as in the arm record. */
	arm?: "on" | "off";
}

/** The marker in details.smartCompaction of each compaction entry that the package writes. pi-compaction-measure reads it. */
export interface Marker {
	/** The version of the package. */
	version: string;
	/** The summary style. Absent when the summary switch is off: pi wrote its default summary. */
	style?: "plain" | "ste";
}

/** A virtual model routes to a physical model first. pi marks it with api "pi-virtual". */
export function isVirtualModel(model: { api?: string } | undefined): boolean {
	return model?.api === "pi-virtual";
}
