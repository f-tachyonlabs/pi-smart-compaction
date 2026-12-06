// Access to a pi function that is not a public export (pi 1.7.0). A pi update can move it.
// Then compact_context is not available, and the threshold of pi still works.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { EffectiveCompaction } from "./policy.ts";

/** pi prepareCompaction(). The result is a preparation or undefined. */
export type PrepareCompaction = (pathEntries: any[], settings: EffectiveCompaction) => any;

/** The module of prepareCompaction in the pi package directory. */
export const COMPACTION_MODULE = "dist/core/compaction/compaction.js";

/** Import prepareCompaction from the pi package in packageDir. If the module has no such function, throw an error. */
export async function importPrepareCompaction(packageDir: string): Promise<PrepareCompaction> {
	const path = join(packageDir, COMPACTION_MODULE);
	const loaded = await import(pathToFileURL(path).href);
	if (typeof loaded.prepareCompaction !== "function") throw new Error(`${path} has no prepareCompaction function`);
	return loaded.prepareCompaction;
}
