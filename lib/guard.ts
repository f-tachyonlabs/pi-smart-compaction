// Other packages that can change compaction.
// - The conflict guard (toolOwner): another extension that owns the compact_context tool makes this package passive.
// - The hint (otherCompactionPackages): pi runs the summary hook of each package, one after the other, and keeps only the
//   last result. Each hook still pays for its own summary. This finds the likely other packages by name.
// - The prune hint (otherPruningPackages): another package that also removes tool output can change the same requests.
import { realpathSync } from "node:fs";
import { resolve, win32 } from "node:path";

/** The source of a command or a tool, as pi gives it in sourceInfo. */
export interface SourceRef {
	path: string;
	source: string;
}

/**
 * The name of a source for the user. pi gives a package source such as "npm:x" or "git:github.com/a/b", or an origin word
 * such as "cli", "local", or "auto" for a file that loads by path. An origin word (only lower-case letters) does not name the
 * package, so the path names it.
 */
export function sourceLabel(info: SourceRef): string {
	return info.source && !/^[a-z]+$/.test(info.source) ? info.source : info.path;
}

/** True when the two paths name the same file. A link counts as its target. On win32, the case of the letters is not important. */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
	// realpath also expands a link and a short 8.3 name of Windows. A path that the file system does not have keeps its
	// resolved form, so that the comparison of two missing paths still works.
	const real = (p: string) => {
		try {
			return realpathSync(p);
		} catch {
			return platform === "win32" ? win32.resolve(p) : resolve(p);
		}
	};
	// path.win32 also accepts "/" as a separator, and the case of the letters is not important on Windows.
	return platform === "win32" ? real(a).toLowerCase() === real(b).toLowerCase() : real(a) === real(b);
}

/**
 * The sources of the other extensions with a name that matches the pattern, in a command or a tool. Prompt and skill
 * commands, built-in tools, and the commands and tools of this package do not count. The result is sorted, with each source
 * one time.
 */
function otherPackagesNamed(
	pattern: RegExp,
	commands: ReadonlyArray<{ name: string; source?: string; sourceInfo?: SourceRef }>,
	tools: ReadonlyArray<{ name: string; sourceInfo?: SourceRef }>,
	ownEntry: string,
	platform: NodeJS.Platform,
): string[] {
	const found = new Set<string>();
	const check = (name: string, info: SourceRef | undefined) => {
		if (!info || typeof info.source !== "string" || typeof info.path !== "string") return;
		if (!pattern.test(name) || info.source === "builtin" || samePath(info.path, ownEntry, platform)) return;
		found.add(sourceLabel(info));
	};
	for (const command of commands) if (command.source === "extension") check(command.name, command.sourceInfo);
	for (const tool of tools) check(tool.name, tool.sourceInfo);
	return [...found].sort();
}

/** The sources of the other extensions with "compact" (any case) in the name of a command or a tool (otherPackagesNamed). */
export function otherCompactionPackages(
	commands: ReadonlyArray<{ name: string; source?: string; sourceInfo?: SourceRef }>,
	tools: ReadonlyArray<{ name: string; sourceInfo?: SourceRef }>,
	ownEntry: string,
	platform: NodeJS.Platform = process.platform,
): string[] {
	return otherPackagesNamed(/compact/i, commands, tools, ownEntry, platform);
}

/**
 * The sources of the other extensions with "prune" (any case) in the name of a command or a tool (otherPackagesNamed).
 * These extensions may also remove tool output from the requests.
 */
export function otherPruningPackages(
	commands: ReadonlyArray<{ name: string; source?: string; sourceInfo?: SourceRef }>,
	tools: ReadonlyArray<{ name: string; sourceInfo?: SourceRef }>,
	ownEntry: string,
	platform: NodeJS.Platform = process.platform,
): string[] {
	return otherPackagesNamed(/prune/i, commands, tools, ownEntry, platform);
}

/** The name of the tool that the conflict guard checks. */
const GUARDED_TOOL = "compact_context";

/**
 * The owner of the compact_context tool when it is another extension, as sourceLabel gives it.
 * pi gives the first extension that registered a tool name. Without a sourceInfo, or with the own entry file, the result is undefined.
 */
export function toolOwner(
	tools: ReadonlyArray<{ name: string; sourceInfo?: SourceRef }>,
	ownEntry: string,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	const info = tools.find((tool) => tool.name === GUARDED_TOOL)?.sourceInfo;
	if (!info || typeof info.path !== "string" || samePath(info.path, ownEntry, platform)) return undefined;
	return sourceLabel(info);
}
