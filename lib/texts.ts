// The texts of the package. The files in policy/ are the source:
// - summary-plain.md and summary-ste.md: the summary instructions of the two styles.
// - trigger-texts.json: the context notes and the compact_context tool.
// - cached-summary.md: the instruction of the cached summary.
// In the summary text, lib/extension.ts replaces {{maxWords}} with the word limit of the active model.
// These copies apply when a file is missing or not valid. tests/texts.test.ts checks that they are equal.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CODES, scText } from "./codes.ts";

/** The copy of policy/summary-ste.md: the summary instructions in ASD-STE100 Simplified Technical English. */
export const SUMMARY_STE_FALLBACK = "Write this summary in ASD-STE100 Simplified Technical English (STE): one statement in each sentence, active voice, one term for one thing, and no filler.\n\nSize limit: write {{maxWords}} words or fewer. This limit has priority over all other rules here. A longer summary fills the context, and the next summary can then fail.\n\nInside the size limit, completeness has priority over brevity. The summary replaces the earlier conversation. Keep each item that is still relevant:\n- The user's instructions, requirements, and preferences. Keep the exact words when the wording is important.\n- Decisions and the reasons for them.\n- Constraints and limits.\n- Technical findings, measured values, and test results.\n- The state of each task: done, in progress, blocked, and the next steps.\n- Open promises: the actions that the assistant told the user it will do, and did not do yet.\n- Open issues, risks, and questions that have no answer yet.\n- References: file paths, commands, URLs, IDs, versions, configuration keys, and error messages. Write them exactly as they are.\n\nKeep each item from the previous summary that is still relevant. Mark resolved items as resolved. Do not delete facts that later work needs.\n\nIf the summary is near the size limit, make older content shorter first:\n- Write each finished task in one line: the result and the file paths.\n- If a file on disk holds the details, give its path. Do not copy the details.\n- Remove resolved issues and old values that later work does not need.\n- Do not shorten the current task, the open promises, the open issues, or the user's instructions.\n\nDo not change source code, identifiers, quotations, or text that a program must match.";

/** The copy of policy/summary-plain.md: the STE text without its first paragraph. This is the default style. */
export const SUMMARY_PLAIN_FALLBACK = "Size limit: write {{maxWords}} words or fewer. This limit has priority over all other rules here. A longer summary fills the context, and the next summary can then fail.\n\nInside the size limit, completeness has priority over brevity. The summary replaces the earlier conversation. Keep each item that is still relevant:\n- The user's instructions, requirements, and preferences. Keep the exact words when the wording is important.\n- Decisions and the reasons for them.\n- Constraints and limits.\n- Technical findings, measured values, and test results.\n- The state of each task: done, in progress, blocked, and the next steps.\n- Open promises: the actions that the assistant told the user it will do, and did not do yet.\n- Open issues, risks, and questions that have no answer yet.\n- References: file paths, commands, URLs, IDs, versions, configuration keys, and error messages. Write them exactly as they are.\n\nKeep each item from the previous summary that is still relevant. Mark resolved items as resolved. Do not delete facts that later work needs.\n\nIf the summary is near the size limit, make older content shorter first:\n- Write each finished task in one line: the result and the file paths.\n- If a file on disk holds the details, give its path. Do not copy the details.\n- Remove resolved issues and old values that later work does not need.\n- Do not shorten the current task, the open promises, the open issues, or the user's instructions.\n\nDo not change source code, identifiers, quotations, or text that a program must match.";

/** The copy of policy/cached-summary.md. lib/trigger.ts fills {{keep}}, {{keepRecent}}, and {{summaryInstructions}}. */
export const CACHED_SUMMARY_FALLBACK = "Stop the task for one reply. The compact_context tool asked for a compaction of this conversation. Write the summary for that compaction now.\n\nThe summary replaces the conversation up to an earlier point. The newest messages, about {{keepRecent}} tokens, stay unchanged after the summary. Give their details only when the summary needs them.\n\nDo not call tools in this reply. Do not continue the task in this reply. Write only the summary. After the compaction, you continue the task.\n\nUse these headings in this order: \"## Goal\", \"## Constraints & Preferences\", \"## Progress\" with \"### Done\", \"### In Progress\", and \"### Blocked\", \"## Key Decisions\", \"## Next Steps\", and \"## Critical Context\". These are the headings of the pi summary.\n\nWhat the summary must keep (the keep text of compact_context):\n{{keep}}\n\nCopy each command and each path of the keep text exactly.\n\n{{summaryInstructions}}";

/** Read the policy texts for a summary style. A missing or empty file gives the built-in copy and an error. */
export function loadTexts(pkgDir: string, style: "plain" | "ste"): { summary: string; cachedSummary: string; errors: string[] } {
	const read = (file: string) => {
		try {
			return readFileSync(join(pkgDir, file), "utf8").trim();
		} catch {
			return "";
		}
	};
	const errors: string[] = [];
	const pick = (file: string, fallback: string) => {
		const text = read(file);
		if (text) return text;
		errors.push(scText("SC_TEXT_FILE", `${join(pkgDir, file)}: the file is missing or empty.`, CODES.SC_TEXT_FILE.fix));
		return fallback;
	};
	const summary = style === "ste" ? pick("policy/summary-ste.md", SUMMARY_STE_FALLBACK) : pick("policy/summary-plain.md", SUMMARY_PLAIN_FALLBACK);
	const cachedSummary = pick("policy/cached-summary.md", CACHED_SUMMARY_FALLBACK);
	return { summary, cachedSummary, errors };
}

/** The texts of the context notes and the compact_context tool. The caller replaces each {name} placeholder with a value. */
export interface TriggerTexts {
	toolLabel: string;
	toolDescription: string;
	keepDescription: string;
	toolResult: string;
	errorTooSmall: string;
	errorRecentCompaction: string;
	errorAlreadyPlanned: string;
	errorNotAvailable: string;
	errorNoThreshold: string;
	reasonModel: string;
	reasonOff: string;
	reasonSettings: string;
	reasonLoad: string;
	nothingToCompact: string;
	failure: string;
	notes: readonly string[];
}

/** The copy of policy/trigger-texts.json. */
export const TRIGGER_FALLBACK: Readonly<TriggerTexts> = Object.freeze({
	toolLabel: "Compact context",
	toolDescription: "Replace the older part of this conversation with a summary. The recent messages stay. Call this tool only at a natural break: at the end of a task or of a step. In keep, write what the summary must keep. The compaction runs after this step. Then continue the task. Context notes tell you the size of the context.",
	keepDescription: "What the summary must keep: the current task, decisions, open promises, open issues, file paths, and the next steps. Write a short list of 300 words or fewer.",
	toolResult: "The compaction runs after this step. Then continue the task with the summary and the recent messages.",
	errorTooSmall: "compact_context did not run: the context has {tokens} tokens. A compaction is useful only above {minimum} tokens. (SC_TOOL_TOO_SMALL)",
	errorRecentCompaction: "compact_context did not run: pi compacted the context a short time ago. (SC_TOOL_RECENT)",
	errorAlreadyPlanned: "compact_context did not run: this step already has a planned compaction. (SC_TOOL_PLANNED)",
	errorNotAvailable: "compact_context did not run: {reason}. pi compacts automatically at {threshold} tokens. (SC_TOOL_NOT_AVAILABLE)",
	errorNoThreshold: "compact_context did not run: {reason}. (SC_TOOL_NO_THRESHOLD)",
	reasonModel: "pi cannot measure the context for this model",
	reasonOff: "automatic compaction is off in the settings",
	reasonSettings: "the compaction settings did not load",
	reasonLoad: "the compaction function of pi did not load",
	nothingToCompact: "compact_context did not run: there is nothing to compact. (SC_TOOL_NOTHING)",
	failure: "compact_context failed: {error}. The context did not change. pi compacts automatically at {threshold} tokens. (SC_TOOL_FAILED)",
	notes: Object.freeze([
		"Context note: the context has {tokens} tokens, {percent}% of the window. pi compacts automatically at {threshold} tokens. Do not compact only because of this note. If a task is done and you do not need its details, you can call compact_context.",
		"Context note: the context has {tokens} tokens, {percent}% of the window. pi compacts automatically at {threshold} tokens. At the next natural break, decide whether to call compact_context. A natural break is the end of a task or of a step.",
		"Context note: the context has {tokens} tokens, {percent}% of the window. pi compacts automatically at {threshold} tokens. Call compact_context at the next natural break. If the task ends soon, call it at the end of the task.",
	]),
});

/**
 * Read policy/trigger-texts.json. A bad file gives TRIGGER_FALLBACK and one error.
 * A file is bad if it is missing or does not parse, or if a key has a wrong type or an empty value.
 */
export function loadTriggerTexts(pkgDir: string): { texts: TriggerTexts; error?: string } {
	const file = join(pkgDir, "policy/trigger-texts.json");
	const fail = (reason: string) => ({ texts: TRIGGER_FALLBACK, error: scText("SC_TEXT_FILE", `${file}: ${reason}.`, CODES.SC_TEXT_FILE.fix) });
	if (!existsSync(file)) return fail("the file is missing");
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(file, "utf8"));
	} catch (err) {
		return fail(`the file does not parse (${(err as Error).message})`);
	}
	// A JSON null has no keys.
	const given = (raw ?? {}) as Record<string, unknown>;
	const isText = (value: unknown) => typeof value === "string" && value.trim() !== "";
	const texts: Record<string, unknown> = {};
	for (const [key, fallback] of Object.entries(TRIGGER_FALLBACK)) {
		const value = given[key];
		// A valid value is a text that is not empty. For notes, it is a list of one or more such texts.
		const valid = typeof fallback === "string" ? isText(value) : Array.isArray(value) && value.length > 0 && value.every(isText);
		if (!valid) return fail(`"${key}" is missing or empty`);
		texts[key] = value;
	}
	return { texts: texts as unknown as TriggerTexts };
}
