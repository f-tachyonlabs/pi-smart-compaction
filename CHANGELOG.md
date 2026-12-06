# Changelog

Each entry starts with "What changes for you": the steps that you must do after an upgrade, and the changes in behavior.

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
