// The "compaction" key of a settings.json file.
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { CompactionBlock } from "./policy.ts";

/** Deep equality for JSON values. The order of object keys is not important. */
function jsonEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	if (Array.isArray(a)) {
		const other = b as unknown[];
		return a.length === other.length && a.every((value, i) => jsonEqual(value, other[i]));
	}
	const left = a as Record<string, unknown>;
	const right = b as Record<string, unknown>;
	const keys = Object.keys(left);
	return keys.length === Object.keys(right).length && keys.every((key) => key in right && jsonEqual(left[key], right[key]));
}

/** Parse the text of a settings.json file. It throws "settings.json does not parse: <reason>". */
export function parseSettings(text: string): Record<string, unknown> {
	let settings: unknown;
	try {
		settings = JSON.parse(text.replace(/^\uFEFF/, ""));
	} catch (err) {
		throw new Error(`settings.json does not parse: ${(err as Error).message}`);
	}
	if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
		throw new Error("settings.json does not parse: the file must contain a JSON object");
	}
	return settings as Record<string, unknown>;
}

/**
 * Put the block into the text of a settings.json file. Other keys and their order stay.
 * The text stays byte-identical when the file already holds an equal block.
 */
export function replaceCompaction(text: string, block: CompactionBlock): { changed: boolean; text: string } {
	const object = parseSettings(text);
	if (jsonEqual(object.compaction, block)) return { changed: false, text };
	object.compaction = block; // An existing key keeps its position. A new key goes last.
	return { changed: true, text: `${JSON.stringify(object, null, 2)}\n` };
}

const pad = (n: number) => String(n).padStart(2, "0");
const stamp = (d: Date) =>
	`${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

/**
 * Write the block into a settings.json file. With a change, copy the old file to backupDir first,
 * then write a temporary file and rename it. With no change, do nothing.
 */
export function writeCompaction(
	path: string,
	block: CompactionBlock,
	backupDir: string,
	now: Date = new Date(),
): { changed: boolean; backup?: string } {
	const result = replaceCompaction(readFileSync(path, "utf8"), block);
	if (!result.changed) return { changed: false };
	mkdirSync(backupDir, { recursive: true });
	let backup = join(backupDir, `${basename(path)}.${stamp(now)}.smart-compaction`);
	for (let n = 2; existsSync(backup); n++) backup = join(backupDir, `${basename(path)}.${stamp(now)}-${n}.smart-compaction`);
	copyFileSync(path, backup, constants.COPYFILE_EXCL);
	// Write through a link: the rename goes to the target, so a symlinked settings.json stays a link.
	const target = realpathSync(path);
	const temporary = join(dirname(target), `.${basename(target)}.tmp-${process.pid}`);
	writeFileSync(temporary, result.text, { mode: statSync(target).mode & 0o777 });
	renameSync(temporary, target);
	return { changed: true, backup };
}
