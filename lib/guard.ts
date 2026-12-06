// Other packages that can change compaction. pi runs the summary hook of each package, one after the other, and keeps only
// the last result. Each hook still pays for its own summary. This file finds the likely other packages by name.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

/** The source of a command or a tool, as pi gives it in sourceInfo. */
export interface SourceRef {
	path: string;
	source: string;
}

/** True when the two paths name the same file. A link counts as its target. On win32, the case of the letters is not important. */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
	if (platform === "win32") return resolve(a).toLowerCase() === resolve(b).toLowerCase();
	const real = (p: string) => {
		try {
			return realpathSync(p);
		} catch {
			return resolve(p);
		}
	};
	return real(a) === real(b);
}

/**
 * The sources of the other extensions with "compact" (any case) in the name of a command or a tool. Prompt and skill commands,
 * built-in tools, and the commands and tools of this package do not count. The result is sorted, with each source one time.
 */
export function otherCompactionPackages(
	commands: ReadonlyArray<{ name: string; source?: string; sourceInfo?: SourceRef }>,
	tools: ReadonlyArray<{ name: string; sourceInfo?: SourceRef }>,
	ownEntry: string,
	platform: NodeJS.Platform = process.platform,
): string[] {
	const found = new Set<string>();
	const check = (name: string, info: SourceRef | undefined) => {
		if (!info || typeof info.source !== "string" || typeof info.path !== "string") return;
		if (!/compact/i.test(name) || info.source === "builtin" || samePath(info.path, ownEntry, platform)) return;
		found.add(info.source);
	};
	for (const command of commands) if (command.source === "extension") check(command.name, command.sourceInfo);
	for (const tool of tools) check(tool.name, tool.sourceInfo);
	return [...found].sort();
}
