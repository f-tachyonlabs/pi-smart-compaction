import { describe, expect, test } from "bun:test";
import { scanText } from "../scripts/privacy-scan.ts";

// The strings are built at run time, so that this file does not match the scan itself.
const j = (...parts: string[]) => parts.join("");

describe("scanText", () => {
	test("each pattern gives its name and the line number", () => {
		const text = [
			"clean line",
			j("/Us", "ers/x/file"),
			j("/ho", "me/x"),
			j("C:\\Us", "ers\\x"),
			j("2026-12-05T10-11-12-123Z", "_abc.jsonl"),
			j("0123ABCD-0123-", "4567-89ab-0123456789AB"),
			j("sk-", "ant-xyz"),
			j('"api', 'Key": "', 'value"'),
			j("-----BEG", "IN PRIVATE KEY-----"),
		].join("\n");
		expect(scanText(text, [])).toEqual([
			{ line: 2, pattern: "home path" },
			{ line: 3, pattern: "home path" },
			{ line: 4, pattern: "home path" },
			{ line: 5, pattern: "session file name" },
			{ line: 6, pattern: "UUID" },
			{ line: 7, pattern: "Anthropic key" },
			{ line: 8, pattern: "apiKey value" },
			{ line: 9, pattern: "private key" },
		]);
	});

	test("an apiKey without a value is clean", () => {
		expect(scanText(j('"api', 'Key": ""'), [])).toEqual([]);
	});

	test("an extra word matches as a whole word in any case, and its text is not printed", () => {
		const words = ["secretname"];
		expect(scanText("a SecretName here\nsecretnames\nxsecretname", words)).toEqual([{ line: 1, pattern: "extra word 1" }]);
	});

	test("a line with two patterns gives two results", () => {
		expect(scanText(j("/ho", "me/x sk-", "ant"), [])).toEqual([
			{ line: 1, pattern: "home path" },
			{ line: 1, pattern: "Anthropic key" },
		]);
	});
});
