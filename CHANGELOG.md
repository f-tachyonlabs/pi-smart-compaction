# Changelog

Each entry starts with "What changes for you": the steps that you must do after an upgrade, and the changes in behavior.

## 0.1.1 (2026-12-06)

### What changes for you

- Install the new tag: `pi install git:github.com/f-tachyonlabs/pi-smart-compaction@v0.1.1`, then run `/reload`. pi replaces the old entry. You do not need to run `apply` again.

### Fixed

- The `apply` and `reset` dialog no longer shows "NaN tokens" when `settings.json` has a `reserveTokens` value that is not a whole number. It says that pi cannot read the value.
- A manual run of the release workflow is now always a dry run, also when it starts on a tag.
- The README sentence about the lock of `settings.json` and the text about paths in `docs/measure.md` are now correct.

## 0.1.0 (2026-12-06)

### What changes for you

- This is the first release. Install it with `pi install git:github.com/f-tachyonlabs/pi-smart-compaction@v0.1.0`, then run `/reload`.
- All parts except the threshold are on after the install. The threshold changes only when you run `/smart-compaction apply`.
- If you used another package that registers `compact_context`, remove it first. pi does not start with two owners of one tool.

### Added

- Summary instructions with a word limit (4% of `min(threshold, limit)`, 7,600 words for most large windows), a thinking cap, and one retry. Two styles: `plain` (default) and `ste`.
- Context notes at 15%, 25%, and 40% of the window.
- The `compact_context` tool, so that the model can compact at a natural break.
- The cached summary of `compact_context` for Anthropic models: the summary request reads the prompt cache.
- The reasoning removal for Anthropic requests with adaptive thinking.
- `/smart-compaction` (short status), `details`, `apply`, and `reset`, with a dialog, a backup, a change list, and `--yes` for print mode.
- Switches as environment variables and in `<agent dir>/smart-compaction.json`, with the policy keys.
- A result line after each compaction that the package writes.
- A code and a fix line in each warning and each stop.
- `pi-compaction-measure`, a Rust tool that measures the compactions in pi session files.
