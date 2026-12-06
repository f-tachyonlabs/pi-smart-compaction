// Entry file of the pi-smart-compaction package. It gives the pi functions to lib/extension.ts.
// See ../README.md.
import { realpathSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	SettingsManager,
	compact,
	convertToLlm,
	estimateTokens,
	getAgentDir,
	getPackageDir,
} from "@earendil-works/pi-coding-agent";
import { register } from "../lib/extension.ts";
import { importPrepareCompaction } from "../lib/pi-internal.ts";

const ENTRY_PATH = realpathSync(fileURLToPath(import.meta.url));
const PKG_DIR = dirname(dirname(ENTRY_PATH));

export default function (pi: ExtensionAPI) {
	register(pi, {
		compact,
		convertToLlm,
		estimateTokens,
		getSupportedThinkingLevels,
		SettingsManager,
		getAgentDir,
		pkgDir: PKG_DIR,
		entryPath: ENTRY_PATH,
		loadPrepareCompaction: () => importPrepareCompaction(getPackageDir()),
	});
}
