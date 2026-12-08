import { expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");

/** The path and the text of each file that the package ships or tests, except this file. */
function shippedFiles(): Array<[string, string]> {
	const out: Array<[string, string]> = [];
	const walk = (dir: string) => {
		for (const name of readdirSync(dir).sort()) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else out.push([relative(ROOT, path), readFileSync(path, "utf8")]);
		}
	};
	for (const dir of ["extensions", "lib", "policy", "tests"]) walk(join(ROOT, dir));
	for (const file of ["config.json", "package.json"]) out.push([file, readFileSync(join(ROOT, file), "utf8")]);
	return out.filter(([file]) => file !== join("tests", "package.test.ts"));
}

test("package.json: pi package with peer host packages and no runtime dependencies", () => {
	const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
	expect(pkg.name).toBe("pi-smart-compaction");
	expect(pkg.keywords).toContain("pi-package");
	expect(pkg.pi.extensions).toEqual(["./extensions/smart-compaction.ts"]);
	expect(pkg.dependencies).toBeUndefined();
	expect(pkg.peerDependencies).toEqual({ "@earendil-works/pi-ai": "*", "@earendil-works/pi-coding-agent": "*" });
	expect(pkg.engines.node).toBe(">=22.19");
	expect(pkg.license).toBe("MIT");
});

test("no old names, private references, or home paths in the shipped files", () => {
	const bad = ["global-defaults", "GLOBAL_DEFAULTS", "Goal 9", ["/Us", "ers/"].join(""), "/opt/homebrew", "Homebrew", "communication-standard", "STE summary failed", "STE summary hit"];
	const found: string[] = [];
	for (const [file, text] of shippedFiles()) {
		for (const word of bad) if (text.includes(word)) found.push(`${file}: ${word}`);
	}
	expect(found).toEqual([]);
});

test("@types/bun has an exact version", () => {
	const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
	expect(pkg.devDependencies["@types/bun"]).toMatch(/^\d+\.\d+\.\d+$/);
});

test("the check script runs the prune check", () => {
	const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
	expect(pkg.scripts.check).toContain("bun scripts/prune-check.ts");
});
