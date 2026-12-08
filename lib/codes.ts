// The stable codes of the user-facing stops and warnings. A code does not change when the text of its message changes.
// README.md lists each code with its meaning and its fix. The fix texts here are templates: {name} is a value at run time.

export const CODES = {
	SC_SETTINGS_PARSE: { meaning: "settings.json does not parse.", fix: "Fix the JSON in {path}, then run the command again." },
	SC_SETTINGS_LOCKED: { meaning: "Another program holds settings.json.lock.", fix: "Run the command again." },
	SC_SETTINGS_CHANGED: { meaning: "settings.json changed during the confirmation.", fix: "Run the command again." },
	SC_SETTINGS_WRITE: { meaning: "The write of settings.json failed.", fix: "Check the permissions of {path}, then run the command again." },
	SC_SETTINGS_LOAD: { meaning: "pi cannot load the compaction settings.", fix: "Fix settings.json. pi uses its defaults until then." },
	SC_NEEDS_YES: { meaning: "The command has no UI for the confirmation, and --yes is missing.", fix: "Run /smart-compaction {sub} --yes to write these changes." },
	SC_NO_STATE: { meaning: "reset found no earlier apply.", fix: "No action needed: apply did not change this agent directory." },
	SC_STATE_FILE: {
		meaning: "smart-compaction-state.json is not valid. apply and reset stop until you fix it.",
		fix: "Fix {file}, or delete it. The backups folder next to settings.json keeps each earlier settings.json.",
	},
	SC_STATE_DELETE: {
		meaning: "reset wrote settings.json, but the delete of smart-compaction-state.json failed.",
		fix: "Delete {file} by hand. settings.json already has the old values.",
	},
	SC_STATE_WRITE: {
		meaning: "apply wrote settings.json, but the write of smart-compaction-state.json failed. reset cannot undo this apply.",
		fix: "To undo this apply, copy the backup back to settings.json. Then check the permissions of the agent folder.",
	},
	SC_POLICY_FILE: {
		meaning: "config.json or smart-compaction.json is not valid. The message tells which values apply until you fix the file.",
		fix: "Fix {file}.",
	},
	SC_SWITCH_VALUE: {
		meaning: "A switch has an unknown value. The package ignores the value: the next source (the file, then the default) applies.",
		fix: "Use one of: {values}.",
	},
	SC_TEXT_FILE: { meaning: "A text file of the package is missing or not valid.", fix: "Install the package again. The built-in text applies." },
	SC_DRIFT: {
		meaning: "After the opt-in, the threshold of a model differs from the policy.",
		fix: "Run /smart-compaction apply. If a trusted project sets this value, change it there.",
	},
	SC_POLICY_CHANGED: { meaning: "The policy changed after the last apply.", fix: "Run /smart-compaction apply." },
	SC_APPLY_AGAIN: {
		meaning: "The opt-in record is from an earlier version that wrote top-level values. Models that the registry did not have can get a wrong threshold.",
		fix: "Run /smart-compaction apply.",
	},
	SC_COMPACTION_OFF: {
		meaning: "After the opt-in, automatic compaction is off.",
		fix: "Set compaction.enabled to true in settings.json, or delete the key.",
	},
	SC_WINDOW_SMALL: { meaning: "The window of the model is too small for the system prompt.", fix: "Use a model with a larger window." },
	SC_CONFLICT: { meaning: "Another extension owns the compact_context tool.", fix: "Remove one of the two packages, then run /reload." },
	SC_SUMMARY_FAILED: { meaning: "The package summary failed. pi wrote its default summary.", fix: "No action needed. Report the error if it repeats." },
	SC_SUMMARY_RETRY: { meaning: "A summary request failed, and pi tries it again.", fix: "No action needed." },
	SC_CACHED_LOW_SHARE: {
		meaning: "The cached summary read less than 50% of its input from the cache.",
		fix: "No action needed: compact_context uses the pi summary until the next session.",
	},
	SC_REASONING_FAILED: {
		meaning: "The reasoning removal failed.",
		fix: "No action needed: pi sent the request unchanged. Report the error if it repeats.",
	},
	SC_NOTE_FAILED: { meaning: "A context note failed.", fix: "No action needed. Report the error if it repeats." },
	SC_MEASURE_NO_SESSIONS: { meaning: "pi-compaction-measure found no session files.", fix: "Pass a folder, or set PI_CODING_AGENT_SESSION_DIR." },
	SC_MEASURE_SESSION_DIR: {
		meaning: "settings.json sets sessionDir to a folder that pi-compaction-measure did not read.",
		fix: "Run: pi-compaction-measure {dir}",
	},
	SC_TOOL_TOO_SMALL: { meaning: "compact_context: the context is too small for a compaction.", fix: "No action needed. The model continues the task." },
	SC_TOOL_RECENT: { meaning: "compact_context: pi compacted the context a short time ago.", fix: "No action needed. The model continues the task." },
	SC_TOOL_PLANNED: { meaning: "compact_context: this step already has a planned compaction.", fix: "No action needed. The model continues the task." },
	SC_TOOL_NOT_AVAILABLE: {
		meaning: "compact_context: the compaction function of pi did not load.",
		fix: "Update the package or pi. pi still compacts at its threshold.",
	},
	SC_TOOL_NO_THRESHOLD: {
		meaning: "compact_context: pi cannot measure the context, or automatic compaction is off.",
		fix: "Use a model with a known window, and keep automatic compaction on.",
	},
	SC_TOOL_NOTHING: { meaning: "compact_context: there is nothing to compact.", fix: "No action needed. The model continues the task." },
	SC_TOOL_FAILED: { meaning: "compact_context failed. The context did not change.", fix: "No action needed. pi still compacts at its threshold." },
	SC_RECALL_UNKNOWN: {
		meaning: "recall_output: no pruned output has this id on this branch.",
		fix: "Use the id from a placeholder, or run the tool call again.",
	},
	SC_PRUNE_FAILED: {
		meaning: "A prune failed. The request went without a prune.",
		fix: "No action needed. If it repeats, set PI_SMART_COMPACTION_PRUNE=off and report the error.",
	},
} as const satisfies Record<string, { meaning: string; fix: string }>;

export type ScCode = keyof typeof CODES;

/** A user-facing message: the package name and the problem, then the fix and the code on the last line. */
export function scText(code: ScCode, what: string, fix: string): string {
	return `smart-compaction: ${what}\n${fix} (${code})`;
}

/** An error with a stable code. Its message is the scText of the code. */
export class ScError extends Error {
	readonly code: ScCode;
	readonly fix: string;

	constructor(code: ScCode, what: string, fix: string) {
		super(scText(code, what, fix));
		this.name = "ScError";
		this.code = code;
		this.fix = fix;
	}
}
