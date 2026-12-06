/**
 * Privacy scan of the tracked files of the repo.
 *
 * Usage: bun scripts/privacy-scan.ts [--extra <words file>]
 *
 * The scan reads each file that `git ls-files` lists, except this file. For each match it prints `file:line: <pattern name>`
 * and at the end it exits 1. Without a match it prints `privacy scan: clean (<n> files)`.
 * The words file has one word on each line. A word matches as a whole word in any case. The output names the line number of
 * the word in the words file, not the word, so that the CI log does not show it.
 * The scan does not skip lockfiles. A match in a lockfile is a problem to examine, not a match to ignore.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { relative } from "node:path";

export type Match = { line: number; pattern: string };

const PATTERNS: Array<[string, RegExp]> = [
	["home path", /\/Users\/|\/home\/|C:\\Users\\/i],
	["session file name", /\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_/],
	["UUID", /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i],
	["Anthropic key", /sk-ant/],
	["apiKey value", /"apiKey"\s*:\s*"[^"]+"/],
	["private key", /-----BEGIN/],
];

function escape(word: string): string {
	return word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The matches in a text. The line numbers start at 1. */
export function scanText(text: string, extraWords: string[]): Match[] {
	const extra = extraWords
		.map((word, index): [string, RegExp] | undefined => {
			const w = word.trim();
			return w && !w.startsWith("#") ? [`extra word ${index + 1}`, new RegExp(`(?<![\\w-])${escape(w)}(?![\\w-])`, "i")] : undefined;
		})
		.filter((p): p is [string, RegExp] => p !== undefined);
	const matches: Match[] = [];
	text.split("\n").forEach((line, index) => {
		for (const [pattern, regex] of [...PATTERNS, ...extra]) {
			if (regex.test(line)) matches.push({ line: index + 1, pattern });
		}
	});
	return matches;
}

function main(argv: string[]): number {
	let extraWords: string[] = [];
	const at = argv.indexOf("--extra");
	if (at !== -1) {
		const file = argv[at + 1];
		if (!file) {
			console.error("privacy scan: --extra needs a file.");
			return 2;
		}
		extraWords = readFileSync(file, "utf8").split("\n");
	}
	const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
	const self = relative(root, import.meta.path).split("\\").join("/");
	const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
		.split("\0")
		.filter((file) => file && file !== self);
	let found = 0;
	let scanned = 0;
	for (const file of files) {
		let buffer: Buffer;
		try {
			buffer = readFileSync(`${root}/${file}`);
		} catch {
			continue; // A file that git lists but that was deleted.
		}
		scanned++;
		if (buffer.includes(0)) continue; // A binary file.
		for (const match of scanText(buffer.toString("utf8"), extraWords)) {
			console.log(`${file}:${match.line}: ${match.pattern}`);
			found++;
		}
	}
	if (found > 0) {
		console.error(`privacy scan: ${found} match(es). Remove the private data, then run the scan again.`);
		return 1;
	}
	console.log(`privacy scan: clean (${scanned} files)`);
	return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
