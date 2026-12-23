# Changelog

Each entry starts with "What changes for you": the steps that you must do after an upgrade, and the changes in behavior.

## 0.2.1 (2026-12-23)

### What changes for you

- Install the new tag, then run `/reload`. pi replaces the old entry:

  ```
  pi install git:github.com/f-tachyonlabs/pi-smart-compaction@v0.2.1
  ```

- You do not need to run `apply` again: the policy did not change.
- If you use `"prune": "test"`: compare the arms again, only with the windows after the upgrade: `pi-compaction-measure --prune --since <the day after the upgrade>`. Before, the first window of each session was always `off`, so the arm check compared different types of windows. A window that already has an arm keeps it.
- If you use `pi-compaction-measure`, install it again (see `docs/measure.md`). `--prune` gives a different "Wrong cold guesses" count, and `--replay` is new.

### Added

- `pi-compaction-measure --replay`: an estimate of what each prune timing would save on your recorded sessions: cold points only, cold points and a break-even rule on a warm cache, each old output at once, and the best schedule in hindsight. See "Prune replay" in `docs/measure.md`.

### Fixed

- Test mode of the prune: the first window of a session gets `on` or `off`, each in about half of the sessions. Before, it always got `off`.
- The wrong cold guesses of the prune report: a request also counts as cold when its cache read is below half of its context. Providers that report no cache write (Venice, Gemini, Copilot) reported every prune request as a wrong guess.
- The prune request of a prune record: when the request before it on the path is a cold aborted request, that request counts. It sent the stubs and paid the cache write; the retry after it is warm.
- The price of a cold request on a provider that reports no cache write: the report uses the input price now, not `0`.
- Windows: the package does not go into passive mode when the path of its folder has a link or a short 8.3 name. Before, it took its own `compact_context` tool for the tool of another package.

## 0.2.0 (2026-12-08)

### What changes for you

- Install the new tag, then run `/reload`. pi replaces the old entry:

  ```
  pi install git:github.com/f-tachyonlabs/pi-smart-compaction@v0.2.0
  ```

- Only the status changes until you set the new `prune` switch. Its default is `off`. With `prune` off, a session without a prune sends the same requests as with 0.1.3. You do not need to run `apply` again: the policy did not change.
- To turn the prune on, add `"prune": "on"` (or `"prune": "test"`) to `<agent dir>/smart-compaction.json`, or set `PI_SMART_COMPACTION_PRUNE=on`. Then run `/reload`, and run `/smart-compaction`. See "Prune old tool output (off by default)" in the README.
- The status of `/smart-compaction` has one more line: `Prune: off.` (or the prune mode and the counts of this session).
- If you go back to 0.1.x after a prune, the placeholders stay in the sessions, but `recall_output` is not available. The model then cannot get the pruned output back. It can run the tool call again.
- Before you go back to 0.1.x, remove the `prune` key and the prune rules from `smart-compaction.json`. Else 0.1.x shows an `SC_POLICY_FILE` warning (unknown key) in each session.

### Added

- The `prune` switch (`off`, `test`, `on`; variable `PI_SMART_COMPACTION_PRUNE`; file key `"prune"`). At a cold-cache point (the first request after a compaction, or a request after an idle gap longer than the cache lifetime), the package replaces old, large tool results with a placeholder. At the next completed step, it writes the placeholders to the session file as edits, with a `smart-compaction:prune` record.
- `test` mode: the package selects `on` or `off` for each window, and records the arm (`smart-compaction:prune-arm`). An `off` window records the items that it would prune, and does not change the request.
- The prune rules `pruneAfterRequests` (5, from 1 to 100), `pruneMinChars` (2,200, from 200 to 1,000,000), and `pruneIdleMarginSeconds` (30, from 0 to 3,600) in `config.json` and `smart-compaction.json`. They are not part of the policy of `apply`.
- The `recall_output` tool: it returns the full output of a pruned tool result. With `prune` off, the package registers it only in a session that has a prune.
- A prune line after each prune: `smart-compaction: pruned <n> old tool outputs, …`.
- The codes `SC_PRUNE_FAILED` (with the first 2 stack frames of the package) and `SC_RECALL_UNKNOWN`.
- `/smart-compaction details` shows the prune switch and the prune rules with their sources. With `prune` set to `test` or `on`, the status names other extensions with "prune" in the name of a command or a tool.
- `pi-compaction-measure --prune`: a report of the windows of each arm, the cold requests by cause, the prunes, the re-use of pruned items, the measured saving, an arm check with a 95% interval, and two verdict lines. Without `--prune`, the output does not change.
- `scripts/prune-check.ts`: runs real pi on a fake Anthropic server, and checks the placeholders, the session entries, and that `prune` off sends the same requests as v0.1.3. It runs in `bun run check` and in CI.
- The results issue template asks for the prune report when `prune` was `test` or `on`.

### Changed

- The short status always has the prune line.
- The `cargo install` command in the docs uses `--tag v0.2.0 --locked`.

## 0.1.3 (2026-12-06)

### What changes for you

- Install the new tag, then run `/reload`. pi replaces the old entry:

  ```
  pi install git:github.com/f-tachyonlabs/pi-smart-compaction@v0.1.3
  ```

- If you ran `apply` with 0.1.1 or 0.1.2, run it again in each agent folder where you ran it:

  ```
  /smart-compaction apply
  ```

  The earlier versions also wrote top-level `reserveTokens` and `keepRecentTokens`. A model that is not in the pi model list then got a wrong threshold. For example, a model with a 32,768-token window compacted at 0 tokens. `apply` now puts back the top-level values that you had before (if you did not change them since), and writes both values as an override for each model. `reset` still puts back all values that you had before the first `apply`. Until you run `apply`, the status and one warning in each session show `SC_APPLY_AGAIN`.
- A script that runs `apply` or `reset` in print mode without `--yes` now gets exit code 1, and the text goes to stderr. Before, the exit code was 0. "Up to date" and `SC_NO_STATE` still give exit code 0.
- `ceilingPercent` and `maxPercent` must now be from 10 to 100, and `ceilingPercent` must not be above `maxPercent`. A bad value of one of these keys gets the package value; the other keys of the file still apply.

### Fixed

- `apply` writes no top-level values, so a model that is not in the pi model list keeps your value or the pi default.
- The cached summary of `compact_context` skips the cached request when the last agent request had no cache marker, or when the thinking budget leaves less than 1,024 tokens for the reply. Then pi writes the summary.
- An error in the result line after a compaction no longer drops the summary.
- The last context note gives the "last note" text also when the threshold or the floor removes the higher notes. A token count that is not a number gives no note.
- In print mode, `apply` and `reset` without `--yes` change nothing, also when only the state file would change.
- `apply` writes the state file, and `reset` deletes it, under the lock of `settings.json`. Two `apply` runs at the same time keep each undo record.
- `reset` reports `SC_STATE_DELETE` when it cannot delete the state file after the write.
- The status says `SC_COMPACTION_OFF` when automatic compaction is off, and names `compact_context` and the cached summary only when the tool is available.
- `details` continues when the settings of one model do not load, and counts these models.
- With the trigger off, another package's `compact_context` no longer makes this package passive.
- A new session shows the drift warnings and the load errors again.
- `pi-compaction-measure`: a path that does not exist gives a warning; a file that two paths name counts one time; a date that the calendar does not have is a usage error; a `read` call without a path is not a lost path; a tool result without an id matches no call; a compaction at the end of a session is not in "No re-reads", and a group with no window shows `-` for both re-read columns.
- `scripts/load-check.sh` runs on bash 3.2 (macOS) without `timeout`.

### Changed

- The release workflow runs CI first, makes a draft release, and publishes it only after each archive is uploaded.
- A tag push does not start the CI workflow two times.
- CI also tests `pi-compaction-measure` with Rust 1.85, the lowest version that `measure/Cargo.toml` accepts.
- `@types/bun` has an exact version.
- The `cargo install` command in the docs uses `--tag v0.1.3 --locked`.
- The README states in Compatibility that the cached summary request does not go through the provider hooks of other extensions, as the pi summary request.

## 0.1.2 (2026-12-06)

### What changes for you

- Install the new tag: `pi install git:github.com/f-tachyonlabs/pi-smart-compaction@v0.1.2`, then run `/reload`. pi replaces the old entry. You do not need to run `apply` again. The state file of 0.1.1 stays valid.

### Fixed

- `reset` puts back an explicit `null` in `settings.json` as `null`. Before, it deleted the field. The change lists show `null` and `absent` as different values.
- `apply` now removes an explicit `null` where the policy wants no value. Before, the `null` stayed, and pi stopped with an error on it.
- In print mode, `reset --yes` lists each value that it keeps, with no cap of 20 lines. The dialog keeps the cap.
- If a reload after `apply` or `reset` fails, the result line with the backup path still shows, next to pi's "Reload failed".

### Changed

- Each GitHub Action in the workflows is pinned to a full commit hash.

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
