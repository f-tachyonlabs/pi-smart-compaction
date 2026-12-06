// The opt-in state file <agentDir>/smart-compaction-state.json. apply writes it, reset reads and deletes it.
// It records the version, the time, the policy, and each value that apply changed (old and new).
// The drift warnings show only when this file exists.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CODES, ScError } from "./codes.ts";
import type { Policy } from "./policy.ts";
import { type Change, isNoChange, stillApplied } from "./settings-file.ts";

export const STATE_FILE = "smart-compaction-state.json";

/**
 * True when an apply of 0.1.2 or earlier wrote a top-level value that the compaction object still holds. Since 0.1.3, apply
 * writes no top-level values and puts these values back, so the user must run apply again.
 */
export function needsApplyAgain(state: { changes: readonly Change[] }, compaction: unknown): boolean {
	return state.changes.some((c) => c.model === null && stillApplied(compaction, c));
}

export interface OptInState {
	/** The version of the package at the last apply. */
	version: string;
	/** The time of the last apply, as an ISO string. */
	time: string;
	/** The policy of the last apply. */
	policy: Policy;
	/** Each value that apply changed. old is the value before the first apply that changed it. */
	changes: Change[];
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
// A value is any JSON value. apply writes numbers, but the old value can be any value that the user had (for example "16k").
const isValue = (value: unknown) => value !== undefined;
// A null mark is true or absent, and only a null value can have it. A state file of 0.1.1 or earlier has no marks.
const isMark = (mark: unknown, value: unknown) => mark === undefined || (mark === true && value === null);
const isChange = (value: unknown): value is Change =>
	isObject(value) &&
	(value.model === null || typeof value.model === "string") &&
	(value.field === "reserveTokens" || value.field === "keepRecentTokens") &&
	isValue(value.old) &&
	isValue(value.new) &&
	isMark(value.oldNull, value.old) &&
	isMark(value.newNull, value.new);

/** Read the state file. A missing file gives {}. A file that is not valid gives an error with a code. */
export function readState(agentDir: string): { state?: OptInState; error?: string } {
	const r = readStateChecked(agentDir);
	return r.error ? { error: r.error.message } : r;
}

/** readState for apply and reset: the error is an ScError, so that the command can stop with it. */
export function readStateChecked(agentDir: string): { state?: OptInState; error?: ScError } {
	const file = join(agentDir, STATE_FILE);
	if (!existsSync(file)) return {};
	const fail = (reason: string) => ({ error: new ScError("SC_STATE_FILE", `${file}: ${reason}`, CODES.SC_STATE_FILE.fix.replace("{file}", file)) });
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(file, "utf8"));
	} catch (err) {
		return fail(`the file does not parse (${(err as Error).message}).`);
	}
	if (!isObject(raw)) return fail("the file must contain a JSON object.");
	if (typeof raw.version !== "string" || typeof raw.time !== "string" || !isObject(raw.policy) || !Array.isArray(raw.changes)) {
		return fail('the file must have "version", "time", "policy", and "changes".');
	}
	if (!raw.changes.every(isChange)) return fail('an item of "changes" is not valid.');
	return { state: raw as unknown as OptInState };
}

/** Write the state file: a temporary file, then a rename. */
export function writeState(agentDir: string, state: OptInState): void {
	const file = join(agentDir, STATE_FILE);
	const temporary = join(agentDir, `.${STATE_FILE}.tmp-${process.pid}`);
	writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`);
	renameSync(temporary, file);
}

/** Delete the state file. A missing file is not an error. */
export function deleteState(agentDir: string): void {
	rmSync(join(agentDir, STATE_FILE), { force: true });
}

/**
 * Join the changes of an earlier apply and of a new apply. For the same model and field, keep the earlier old value and
 * take the later new value. A record whose old value is equal to its new value goes away. The order: the earlier records, then the new ones.
 */
export function mergeStateChanges(previous: readonly Change[], next: readonly Change[]): Change[] {
	const id = (c: Change) => `${c.model === null ? "" : `m:${c.model}`}\u0000${c.field}`;
	const merged = new Map<string, Change>();
	for (const c of previous) merged.set(id(c), { ...c });
	for (const c of next) {
		const earlier = merged.get(id(c));
		if (!earlier) {
			merged.set(id(c), { ...c });
			continue;
		}
		// Keep the earlier old value and its mark. Take the later new value and its mark.
		const { newNull: _, ...rest } = earlier;
		merged.set(id(c), { ...rest, new: c.new, ...(c.newNull && { newNull: true as const }) });
	}
	return [...merged.values()].filter((c) => !isNoChange(c));
}
