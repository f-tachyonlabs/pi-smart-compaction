// The "compaction" key of a settings.json file: the merge of the policy values, the change list, pi's lock, and the checked write.
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { CODES, ScError } from "./codes.ts";
import type { CompactionBlock } from "./policy.ts";

/** The two fields that apply and reset change. */
export type ChangeField = "reserveTokens" | "keepRecentTokens";
const FIELDS: readonly ChangeField[] = ["reserveTokens", "keepRecentTokens"];

/**
 * One change of one field. model null means the top-level field of the compaction object.
 * A null value means that the field is absent, except when the mark oldNull or newNull is set: then the value is an explicit
 * JSON null in settings.json. apply writes numbers. An old value is the value that the user had, which can be any JSON value.
 * pi stops with an error on a value that is not a whole number of 0 or more (also on null), but reset puts it back as it was.
 * A state file of 0.1.1 or earlier has no marks, so its null values mean absent fields, as before.
 */
export type ChangeValue = unknown;
export interface Change {
	model: string | null;
	field: ChangeField;
	old: ChangeValue;
	new: ChangeValue;
	/** True when old is an explicit null, not an absent field. */
	oldNull?: true;
	/** True when new is an explicit null, not an absent field. Only reset writes an explicit null. */
	newNull?: true;
}

/** True when the old or the new side of a change is an absent field (null without the mark). */
export const oldAbsent = (c: Change) => c.old === null && !c.oldNull;
export const newAbsent = (c: Change) => c.new === null && !c.newNull;

/** True when a change does not change the file: the same value, and the same absent or null state. */
export const isNoChange = (c: Change) => jsonEqual(c.old, c.new) && oldAbsent(c) === newAbsent(c);

/** The change that undoes c: old and new swap, and so do the marks. */
export function reverseChange(c: Change): Change {
	return { model: c.model, field: c.field, old: c.new, new: c.old, ...(c.newNull && { oldNull: true as const }), ...(c.oldNull && { newNull: true as const }) };
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const fmt = (n: number) => n.toLocaleString("en-US");

/** Deep equality for JSON values. The order of object keys is not important. */
export function jsonEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	if (Array.isArray(a)) {
		const other = b as unknown[];
		return a.length === other.length && a.every((value, i) => jsonEqual(value, other[i]));
	}
	const left = a as Json;
	const right = b as Json;
	const keys = Object.keys(left);
	return keys.length === Object.keys(right).length && keys.every((key) => key in right && jsonEqual(left[key], right[key]));
}

/** Parse the text of a settings.json file. A parse error or a value that is not an object throws ScError SC_SETTINGS_PARSE. */
export function parseSettings(text: string, path = "settings.json"): Json {
	const fail = (reason: string) => new ScError("SC_SETTINGS_PARSE", `${path} does not parse: ${reason}.`, CODES.SC_SETTINGS_PARSE.fix.replace("{path}", path));
	let settings: unknown;
	try {
		settings = JSON.parse(text.replace(/^\uFEFF/, ""));
	} catch (err) {
		throw fail((err as Error).message);
	}
	if (!isObject(settings)) throw fail("the file must contain a JSON object");
	return settings;
}

/** The value of a field as a change value: absent is null. isNull is true for an explicit null. */
const fieldValue = (entry: unknown, field: ChangeField): { value: ChangeValue; isNull: boolean } => {
	if (!isObject(entry) || !(field in entry)) return { value: null, isNull: false };
	return { value: entry[field], isNull: entry[field] === null };
};

/**
 * True when the compaction object still holds the value that change c wrote: the same value, or the same absent field.
 * An explicit null counts as a value.
 */
export function stillApplied(current: unknown, c: Change): boolean {
	const base = isObject(current) ? current : {};
	const overrides = isObject(base.modelOverrides) ? base.modelOverrides : {};
	const entry = c.model === null ? base : overrides[c.model];
	const present = isObject(entry) && c.field in entry;
	if (newAbsent(c)) return !present;
	return present && jsonEqual((entry as Json)[c.field], c.new);
}

/**
 * The changes that put the policy block into the current compaction object, and the result.
 * - The top-level reserveTokens and keepRecentTokens belong to the user. They change only through earlier: for each record
 *   of an earlier apply with model null whose value the object still holds, the old value of the record comes back (or the
 *   field goes away). A value that the user changed after that apply stays.
 * - For each key of block.modelOverrides and each registry key, only these two fields change: they get the value of the
 *   block, or go away when the block has no value. An entry that becomes empty goes away.
 * - enabled stays as it is, and the merge never adds it. All other keys, other models, and other fields stay.
 * - A field counts as a change only when the value differs.
 * The order: the top-level fields, then the models in sorted order.
 */
export function mergeCompaction(
	current: unknown,
	block: CompactionBlock,
	registryKeys: readonly string[],
	earlier: readonly Change[] = [],
): { compaction: Json; changes: Change[] } {
	const base = isObject(current) ? current : {};
	const overrides = isObject(base.modelOverrides) ? base.modelOverrides : {};
	const changes: Change[] = [];
	// next is a number, or null for an absent field. An explicit null always differs from it.
	const add = (model: string | null, field: ChangeField, old: { value: ChangeValue; isNull: boolean }, next: number | null) => {
		const change: Change = { model, field, old: old.value, new: next, ...(old.isNull && { oldNull: true as const }) };
		if (!isNoChange(change)) changes.push(change);
	};
	for (const field of FIELDS) {
		const record = earlier.find((c) => c.model === null && c.field === field);
		// The object still holds record.new, so the reverse change starts from the current value.
		if (record && stillApplied(base, record) && !isNoChange(record)) changes.push(reverseChange(record));
	}
	const keys = [...new Set([...Object.keys(block.modelOverrides), ...registryKeys])].sort();
	for (const key of keys) {
		const wanted = block.modelOverrides[key];
		for (const field of FIELDS) add(key, field, fieldValue(overrides[key], field), wanted?.[field] ?? null);
	}
	return { compaction: applyChanges(base, changes), changes };
}

/**
 * Put the new value of each change into a copy of the compaction object. An absent new value deletes the field; an explicit
 * null (newNull) writes null. An entry that becomes empty goes away, and a modelOverrides object that becomes empty goes away
 * too. reset uses this function with reverseChange.
 */
export function applyChanges(current: unknown, changes: readonly Change[]): Json {
	const result: Json = isObject(current) ? structuredClone(current) : {};
	for (const change of changes) {
		const remove = newAbsent(change);
		if (change.model === null) {
			if (remove) delete result[change.field];
			else result[change.field] = change.new;
			continue;
		}
		if (!isObject(result.modelOverrides)) {
			if (remove) continue;
			result.modelOverrides = {};
		}
		const overrides = result.modelOverrides as Json;
		if (!isObject(overrides[change.model])) {
			if (remove) continue;
			overrides[change.model] = {};
		}
		const entry = overrides[change.model] as Json;
		if (remove) delete entry[change.field];
		else entry[change.field] = change.new;
		if (Object.keys(entry).length === 0) {
			delete overrides[change.model];
			if (Object.keys(overrides).length === 0) delete result.modelOverrides;
		}
	}
	return result;
}

/** One line for each change: "<model or (all models)> <field>: <old, null, or absent> → <new, null, or absent>". */
export function changeLines(changes: readonly Change[]): string[] {
	const value = (n: ChangeValue, absent: boolean) => (absent ? "absent" : typeof n === "number" ? fmt(n) : JSON.stringify(n));
	return changes.map((c) => `${c.model ?? "(all models)"} ${c.field}: ${value(c.old, oldAbsent(c))} → ${value(c.new, newAbsent(c))}`);
}

/** The counts of the changes: added (old absent), removed (new absent), and changed (both set; null counts as set). */
export function countChanges(changes: readonly Change[]): { added: number; changed: number; removed: number } {
	const counts = { added: 0, changed: 0, removed: 0 };
	for (const c of changes) {
		if (oldAbsent(c)) counts.added++;
		else if (newAbsent(c)) counts.removed++;
		else counts.changed++;
	}
	return counts;
}

const pad = (n: number) => String(n).padStart(2, "0");
const stamp = (d: Date) =>
	`${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

/** A path in dir that does not exist yet: name(stamp), else name(stamp-2), name(stamp-3), and so on. */
function freePath(dir: string, name: (s: string) => string, now: Date): string {
	let path = join(dir, name(stamp(now)));
	for (let n = 2; existsSync(path); n++) path = join(dir, name(`${stamp(now)}-${n}`));
	return path;
}

/** Write the full change list to <backupDir>/<settingsName>.smart-compaction-changes-<stamp>.txt. The result is the path. */
export function writeChangeFile(backupDir: string, settingsName: string, lines: readonly string[], now: Date = new Date()): string {
	mkdirSync(backupDir, { recursive: true });
	const path = freePath(backupDir, (s) => `${settingsName}.smart-compaction-changes-${s}.txt`, now);
	writeFileSync(path, lines.length > 0 ? `${lines.join("\n")}\n` : "", { flag: "wx" });
	return path;
}

/** Wait ms milliseconds. The lock wait is short, and the command runs one time, so a blocking wait is acceptable. */
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Run fn while this process holds pi's lock of settings.json. pi (proper-lockfile) uses the folder "<settingsPath>.lock"
 * next to the path as given (not next to the link target). If the folder exists, try again every 20 ms for waitMs.
 * Inside the wait time, a lock folder older than staleMs is stale: remove it. After waitMs, throw ScError SC_SETTINGS_LOCKED.
 * The lock folder goes away after fn returns or throws.
 */
export function withSettingsLock<T>(settingsPath: string, fn: () => T, opts: { waitMs?: number; staleMs?: number; now?: () => number } = {}): T {
	const waitMs = opts.waitMs ?? 1_000;
	const staleMs = opts.staleMs ?? 10_000;
	const now = opts.now ?? Date.now;
	const lock = `${settingsPath}.lock`;
	const start = now();
	for (;;) {
		try {
			mkdirSync(lock);
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
				throw new ScError("SC_SETTINGS_WRITE", `the lock ${lock} cannot be made: ${(err as Error).message}.`, CODES.SC_SETTINGS_WRITE.fix.replace("{path}", dirname(lock)));
			}
		}
		// Check the deadline before the stale rule. After a long pause of this process (for example a system sleep), each lock
		// looks old, also a lock that another program holds now. Thus remove a stale lock only inside the wait time.
		const time = now();
		if (time - start >= waitMs) {
			throw new ScError("SC_SETTINGS_LOCKED", `another program holds ${lock}.`, CODES.SC_SETTINGS_LOCKED.fix);
		}
		let age = 0;
		try {
			age = time - statSync(lock).mtimeMs;
		} catch {
			// The other program removed its lock. Try again at once.
			continue;
		}
		if (age > staleMs) {
			rmSync(lock, { recursive: true, force: true });
			continue;
		}
		sleep(20);
	}
	try {
		return fn();
	} finally {
		rmSync(lock, { recursive: true, force: true });
	}
}

/**
 * Write nextCompaction into settings.json while this process holds pi's lock.
 * - Read the file again (a missing file counts as {}). If its compaction is not equal to expectedCompaction, throw SC_SETTINGS_CHANGED.
 * - Copy the old file to <backupDir>/settings.json.<stamp>.smart-compaction. A missing file gets no backup.
 * - Write a temporary file and rename it over the target of a link, so a symlinked settings.json stays a link.
 * Other keys and their order stay. A write error throws SC_SETTINGS_WRITE that names the backup.
 * duringLock is for tests: it runs first inside the lock. afterWrite runs after the rename, inside the lock; it must not throw.
 */
export function writeSettingsChecked(
	settingsPath: string,
	expectedCompaction: unknown,
	nextCompaction: Json,
	backupDir: string,
	now: Date = new Date(),
	duringLock?: () => void,
	afterWrite?: () => void,
): { backup?: string } {
	return withSettingsLock(settingsPath, () => {
		duringLock?.();
		const exists = existsSync(settingsPath);
		const settings = exists ? parseSettings(readFileSync(settingsPath, "utf8"), settingsPath) : {};
		if (!jsonEqual(settings.compaction, expectedCompaction)) {
			throw new ScError("SC_SETTINGS_CHANGED", `the compaction settings in ${settingsPath} changed after the preview.`, CODES.SC_SETTINGS_CHANGED.fix);
		}
		settings.compaction = nextCompaction; // An existing key keeps its position. A new key goes last.
		const text = `${JSON.stringify(settings, null, 2)}\n`;
		let backup: string | undefined;
		let temporary: string | undefined;
		try {
			if (exists) {
				mkdirSync(backupDir, { recursive: true });
				backup = freePath(backupDir, (s) => `${basename(settingsPath)}.${s}.smart-compaction`, now);
				copyFileSync(settingsPath, backup, constants.COPYFILE_EXCL);
			}
			const target = exists ? realpathSync(settingsPath) : settingsPath;
			temporary = join(dirname(target), `.${basename(target)}.tmp-${process.pid}`);
			writeFileSync(temporary, text, exists ? { mode: statSync(target).mode & 0o777 } : {});
			renameSync(temporary, target);
			temporary = undefined;
		} catch (err) {
			if (temporary) rmSync(temporary, { force: true });
			const saved = backup ? ` The backup is ${backup}.` : "";
			throw new ScError("SC_SETTINGS_WRITE", `the write of ${settingsPath} failed: ${(err as Error).message}.${saved}`, CODES.SC_SETTINGS_WRITE.fix.replace("{path}", settingsPath));
		}
		// The caller catches its own errors: settings.json has the new values now.
		afterWrite?.();
		return backup ? { backup } : {};
	});
}
