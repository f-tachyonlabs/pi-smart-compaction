# pi-smart-compaction

Better compaction for the [pi](https://github.com/earendil-works/pi) coding agent: summaries that fit, context notes, a `compact_context` tool, a summary from the prompt cache, old reasoning removed from Anthropic requests, and (off by default) old tool output removed at cold-cache points.

## Quick start

```
pi install git:github.com/f-tachyonlabs/pi-smart-compaction@v0.2.1
/reload
/smart-compaction
```

Run the first line in a shell. Then, in pi, run `/reload` (or start a new session), and run `/smart-compaction`. The status shows the parts that are on for the current model.

All parts except the threshold and the prune are on after the install. The package does not change your `settings.json` until you run `/smart-compaction apply`. See [The 60% threshold (opt-in)](#the-60-threshold-opt-in).

## What it does

| Part | What it does | Models |
|---|---|---|
| Summary instructions | Give each compaction summary a word limit (7,600 words or fewer), the pi headings, and the open promises. A summary that hits the output cap gets one more try at a low thinking level. | All models. Branch summaries (`/tree`) get the instructions and the word limit too. |
| Context notes | Tell the model the size of the context at 15%, 25%, and 40% of the window. A note is a hidden message. | Models with a known window. A note must be at least 90,000 tokens and below the threshold, so a small window gets no notes. |
| `compact_context` tool | Let the model compact at a natural break, for example at the end of a task, before pi compacts at its threshold. | Models with a known window, when automatic compaction is on. |
| Cached summary | Write the summary of `compact_context` from the prompt cache. A cache read costs much less than new input (5% of the input price for Claude Opus 5.5). | Anthropic models with a cache price (`anthropic-messages` API). Other models use the pi summary. |
| Reasoning removal | Remove the thinking blocks of earlier answers from each request, and keep the cache. | Anthropic models with adaptive thinking (`anthropic-messages` API). |
| Prune (off by default) | Replace old, large tool output with a placeholder at cold-cache points. The model can get the output back with `recall_output`. | All models after a compaction. After an idle gap: models with a known cache lifetime. |

## The 60% threshold (opt-in)

pi compacts when the context is near the full window. For a 1,000,000-token window, pi compacts at 983,617 tokens. The package policy compacts earlier: at 60% of the window, but at 192,000 tokens or more, and never above 75%. For a 1,000,000-token window, compaction starts at 600,000 tokens.

The threshold is the only part that changes a file. Run:

```
/smart-compaction apply
```

1. The command computes the policy values (`reserveTokens` and `keepRecentTokens`) for each model of the pi model list. It writes both values as an override for each model (`compaction.modelOverrides`). It does not change the top-level `reserveTokens` and `keepRecentTokens`, so a model that is not in the list keeps your value or the pi default.
2. It shows a dialog with the threshold of the current model before and after, the counts of new, changed, and removed values, and the first 20 values that change. The full list goes to `<agent dir>/backups/settings.json.smart-compaction-changes-<time>.txt`.
3. If you select Yes, it writes `settings.json` with a backup (`<agent dir>/backups/settings.json.<time>.smart-compaction`), and records the change in `<agent dir>/smart-compaction-state.json`. Then the session reloads, and the result shows after the reload.

Other keys of `settings.json` do not change. The command does not add `compaction.enabled`. It takes the lock of pi (`settings.json.lock`) and reads the file again under the lock, so the two writes do not overlap. If the compaction settings changed after the dialog, the command stops and changes nothing. A change of another key stays, and the write goes on.

In print mode (`pi -p`), there is no dialog. Without `--yes`, the command writes nothing: it prints the changes to stderr, stops with `SC_NEEDS_YES`, and pi exits with code 1. Run `/smart-compaction apply --yes` to write them. This rule applies also when only the state file changes.

The `<agent dir>` is `~/.pi/agent`, or the folder of `PI_CODING_AGENT_DIR`. If you use more than one agent folder, run `apply` in each.

A model that you add later has no policy values. The status then tells you to run `apply` again.

Version 0.1.2 and earlier wrote top-level values too. If you ran `apply` with such a version, run it again: it puts back the top-level values that you had before (if you did not change them since), and writes the overrides. Until then, the status and one warning in each session show `SC_APPLY_AGAIN`.

To undo the opt-in, run `/smart-compaction reset`. It puts back each old value that `apply` changed, and keeps each value that you changed after `apply`. It lists the values that it keeps (the first 20 in the dialog; print mode and the change file list all of them). An explicit `null` in `settings.json` counts as a value: `reset` puts back `null`, not an absent field. It uses the same dialog, backup, and `--yes` rule as `apply`. Then it deletes the state file.

## What you'll see

The status after the install, for a model with a 1,000,000-token window (`/smart-compaction`):

<!-- sample: status -->
```
smart-compaction 0.2.1: on for anthropic/claude-opus-5-5 (plain summary, context notes, compact_context, cached summary, reasoning removal).
Threshold: pi default, 983,617 tokens. Run /smart-compaction apply to opt in to the 60% threshold.
Prune: off.
```

`/smart-compaction details` shows the full status: the switches and their sources, the opt-in, the note values, the tool minimum, and the counts of this session.

A context note at 250,000 tokens, after `apply` (the model sees this text; the UI shows it as an info message):

<!-- sample: note -->
```
Context note: the context has 250,000 tokens, 25% of the window. pi compacts automatically at 600,000 tokens. At the next natural break, decide whether to call compact_context. A natural break is the end of a task or of a step.
```

A `compact_context` call of the model, and the tool result:

<!-- sample: tool -->
```
{"name": "compact_context", "arguments": {"keep": "Task: add the retry to src/client.ts. Done: the tests in tests/client.test.ts. Next: update the README. Open promise: run the full test suite before the commit."}}

The compaction runs after this step. Then continue the task with the summary and the recent messages.
```

The result line after a compaction that the package wrote:

<!-- sample: result -->
```
smart-compaction: 612,000 → ~41,000 tokens, cached summary, $0.06, 99% from cache
```

The table of `pi-compaction-measure` (here for the two test sessions of the repo):

<!-- sample: measure -->
```
Sessions: 2 files in the given paths. Compactions: 3.

Group                                  Count  Sessions  Median words  Mean tokens before  Mean reduction  Re-reads per 100  No re-reads  Mean summary cost
pi summary (no package)                    1         1             3             640,000               -                 -            -              $0.30
package summary, compact_context, ste      1         1            10             200,000           20.00              5.00           0%              $0.12
cached summary, plain                      1         1            32               1,340            2.98              0.00         100%              $0.06

Re-reads per 100: read calls of a file that a compaction removed from the context, in the 40 requests after it, for each 100 of those requests.
```

## Switches

Each part has a switch. Set a switch with an environment variable or in the file `<agent dir>/smart-compaction.json`. The variable has priority over the file, and the file has priority over the default.

| Switch | Variable | Values (default first) | Effect of the other value |
|---|---|---|---|
| `summary` | `PI_SMART_COMPACTION_SUMMARY` | `on`, `off` | `off`: no summary instructions and no cached summary. pi writes its default summaries. |
| `style` | `PI_SMART_COMPACTION_STYLE` | `plain`, `ste` | `ste`: the summary instructions ask for ASD-STE100 Simplified Technical English. |
| `trigger` | `PI_SMART_COMPACTION_TRIGGER` | `on`, `off` | `off`: no context notes and no `compact_context` tool. |
| `reasoning` | `PI_SMART_COMPACTION_REASONING` | `remove`, `keep` | `keep`: requests keep all reasoning blocks. |
| `cachedSummary` | `PI_SMART_COMPACTION_CACHED_SUMMARY` | `on`, `off` | `off`: `compact_context` uses only the pi summary. |
| `prune` | `PI_SMART_COMPACTION_PRUNE` | `off`, `test`, `on` | `on`: old, large tool output goes out of the context at cold-cache points. `test`: the same, but only in about half of the windows. See [Prune old tool output (off by default)](#prune-old-tool-output-off-by-default). |

An unknown value gives one warning (`SC_SWITCH_VALUE`), and the next source applies. Run `/reload` after a change of the file. `/smart-compaction details` shows the value and the source of each switch.

The file can also change the policy keys of `config.json`. Example:

```json
{
  "style": "ste",
  "ceilingPercent": 50,
  "notePercents": [20, 35]
}
```

| Policy key | Default | Purpose |
|---|---|---|
| `limit` | 192000 | The lowest threshold, in tokens, when the window permits it. It is also the largest base of the summary word limit. At least 50,000. |
| `responseReserve` | 32768 | The tokens that stay free for one long answer. |
| `smallWindow` | 131072 | Below this window size, the reserve is a fraction of the window. |
| `smallWindowReserveFraction` | 0.25 | The reserve fraction for a small window. |
| `keepRecent` | 40000 | The recent tokens that a compaction keeps as they are. |
| `keepRecentMaxFraction` | 0.25 | The largest fraction of the threshold that a compaction keeps as it is. |
| `ceilingPercent` | 60 | The threshold, in percent of the window. From 10 to 100, and not above `maxPercent`. |
| `maxPercent` | 75 | No threshold goes above this percent of the window. From 10 to 100. A value below `ceilingPercent` caps the threshold. |
| `notePercents` | [15, 25, 40] | The context notes, in percent of the window. |
| `noteFloor` | 90000 | No context note goes below this value, in tokens. |
| `noteGrowthFactor` | 1.5 | After a compaction, a note counts only if it is at least this factor times the first size. |

A key that is not valid gives one warning (`SC_POLICY_FILE`), and the package value applies. For a bad `ceilingPercent` or `maxPercent`, only that key gets the package value; the other keys of the file apply. After a change of a policy key, run `/smart-compaction apply` again.

## Prune old tool output (off by default)

In the sessions of one user, tool output was about half of each request, and most large outputs were not used again. The `prune` switch removes old, large tool results from the context. Each removed result gets a short placeholder. The model can get the full output back with the `recall_output` tool. The session file keeps the full output.

The package prunes only at a cold point. A cold point is a request that must write the full prompt cache again:

- The first request after a compaction. This includes pi's threshold compaction, `/compact`, `compact_context`, and the recovery after an overflow.
- A request after an idle gap that is longer than the cache lifetime of the model plus `pruneIdleMarginSeconds`. This rule applies only when the context already has a compaction summary or a custom message (for example, a context note). A model without a cache lifetime gets only the first rule.

The cost rule: at a cold point, the request writes the full cache also without a prune, so the prune adds no cache write.

A tool result is pruned when all of these are true:

- More than `pruneAfterRequests` answers of the model come after it.
- Its text has `pruneMinChars` characters or more.
- It has no image.
- Another extension did not edit it.

The package never prunes user messages, answers of the model, summaries, or custom messages. At the next completed step, the package writes each placeholder to the session file as an edit (`context_edit`). It also writes a record (`smart-compaction:prune`). The later requests then send the same placeholder, and the cache stays valid.

### Turn it on

1. Install this version:

   ```
   pi install git:github.com/f-tachyonlabs/pi-smart-compaction@v0.2.1
   ```

2. Add `"prune": "on"` to `<agent dir>/smart-compaction.json`. Or set the variable `PI_SMART_COMPACTION_PRUNE=on`.
3. In pi, run `/reload`.
4. In pi, run `/smart-compaction`. The status shows the prune line.

You do not need to run `apply` for the prune. The status line, with the counts of this session:

<!-- sample: prune-status -->
```
Prune: on ("prune": "on" in smart-compaction.json). This session: 2 cold points, 14 items pruned, 52,000 characters removed, 1 recall.
```

The first prune occurs at the next cold point. After each prune, the package shows this line:

<!-- sample: prune-line -->
```
smart-compaction: pruned 14 old tool outputs, 52,000 characters (~23,636 tokens), at a cold cache (after compaction).
```

The token count is an estimate (2.2 characters for each token). Without a UI (for example, in print mode), the package shows no line.

The model sees a placeholder in place of the tool result:

<!-- sample: prune-placeholder -->
```
[smart-compaction: tool output removed to save context. Tool: bash. Command: npm test. Size: 12,345 characters. To see it again, call recall_output with id "a1b2c3d4".]
```

For `bash`, the placeholder shows the first 80 characters of the command. For `read`, it shows the path. To get the output back, the model calls `recall_output` with the id:

<!-- sample: recall -->
```
{"name": "recall_output", "arguments": {"id": "a1b2c3d4"}}
```

The result is the full text of the tool result. For an id that is not a pruned output on the active branch, the result is an error, and the model gets no text of the entry:

<!-- sample: recall-unknown -->
```
No pruned output has the id "zzzzzzzz" on this branch. Use the id from a placeholder, or run the tool call again. (SC_RECALL_UNKNOWN)
```

To turn the prune off, set `prune` to `off`, and run `/reload`. The placeholders stay in the sessions that have them. In such a session, the package registers `recall_output` also with `prune` off, so the model can still get the output back.

### Test mode

With `"prune": "test"`, the package selects `on` or `off` for each window. A window starts at the start of a session and after each compaction. The selection comes from the session and the window, so a restart or `/tree` in the same window gives the same value. About half of the windows are `on`.

- In an `on` window, the package prunes as with `"prune": "on"`.
- In an `off` window, the request does not change. The package records the items that it would prune (`applied: false`). The model does not see this record.
- `recall_output` is available in all windows, so the tool list (and the cache) is the same in both arms.
- In test mode, the status line also shows the arm of the current window.

After about one week, compare the two arms with the measure tool:

```
pi-compaction-measure --prune --since 2026-12-08
```

Use the date of your change of the switch. The report shows only counts and costs. It shows no tool output and no paths. The numbers below come from a test file of the repo (`measure/tests/fixtures`), not from real sessions:

<!-- sample: prune-report -->
```
Prune report: 1 sessions, 3 windows (on 2, off 1, none 0).

Arm   Windows  Requests  Mean context  Request cost  Warm-ping cost
on          2         9        27,463         $0.45           $0.01
off         1         4        30,795         $0.39           $0.00
none        0         0             -         $0.00           $0.00

Cold requests: post-compaction 2 ($0.34), idle 1 ($0.18), other 1 ($0.15). Idle means more than 330 s since the last request or warm ping.
Prunes: 1 records, 1 items, 3,000 characters (compaction 1, idle 0). Shadow: 1 records, 1 items.
Wrong cold guesses: 0 of 2 prune requests (a cache write below 50% and a cache read of 50% or more of the context).
Re-use: applied 1 of 1 items (100.0%), shadow 1 of 1 items (100.0%).
Carried stubs: 1 windows start with 1 stubs from earlier windows (from on 1, from off 0).

Arm  Windows  Requests  Cost per request  Mean context  Requests per window  Re-reads per 100  Recalls per 100  Lost warming
on         2         9             $0.05        27,463                  4.5              0.00            11.11     0 ($0.00)
off        1         4             $0.10        30,795                  4.0              0.00             0.00     1 ($0.18)

Saving: gross $0.01, re-use cost $0.01, extra re-use $0.00, lost warming with trigger off $0.00, net $0.01 (1.3% of the request cost of the windows with an arm record).
Arm check: on -48.9% vs off, 95% interval [-54.7%, -41.6%]. Without the windows with carried stubs: an arm has no window.

Extra re-use: not enough data yet (1 of 100 applied, 1 of 50 shadow items).
Measured saving: not enough data yet (1 of 100 applied items).
```

The last two lines are the verdict lines:

- `Extra re-use` is the re-use share of the pruned items minus the re-use share of the items that the `off` windows recorded, in percentage points. A re-use is a `recall_output` call, a `bash` call with the same command, or a `read` of the same path. The line needs 100 pruned items and 50 recorded items.
- `Measured saving` is the cost that the prunes saved, minus the cost of the extra re-use, minus the cost of the lost cache warming in the windows with `trigger` off. The line needs 100 pruned items.
- If the extra re-use is above 15 points, set `prune` to `off`.
- If the arm check interval is fully above 0 (`on` costs more), do not set `prune` to `on`. Examine the numbers before you decide.
- If the measured saving is above 0, the extra re-use is 15 points or less, and the arm check interval is not fully above 0, set `prune` to `on`.
- In all other cases, examine the numbers before you decide.

[docs/measure.md](docs/measure.md#prune-report) gives each line of the report, the formulas, and the JSON keys.

### Prune rules

Set these keys in `<agent dir>/smart-compaction.json`. Then run `/reload`. `/smart-compaction details` shows the value and the source of each rule.

| Rule | Default | Range | Purpose |
|---|---|---|---|
| `pruneAfterRequests` | 5 | An integer from 1 to 100. | A tool result can be pruned only when more than this number of answers of the model come after it. |
| `pruneMinChars` | 2200 | An integer from 200 to 1,000,000. | A tool result can be pruned only when its text has this number of characters or more (about 1,000 tokens at the default). |
| `pruneIdleMarginSeconds` | 30 | An integer from 0 to 3,600. | An idle gap is a cold point only when it is longer than the cache lifetime plus this number of seconds. |

A rule that is not valid gives one warning (`SC_POLICY_FILE`). Only that rule gets the package value. The prune rules are not part of the policy of `apply`.

### Limits

- The expected effect comes from a simulation only: about 13% less mean context and about 10% less request cost. The simulation used the sessions of one user, with Claude Opus. There is no live measurement yet. Use test mode to measure the effect on your sessions.
- A summary that pi writes after a prune does not see the pruned output.
- Subagents (child pi processes) read the same file and variables, so they prune too.
- With `trigger` set to `off` and `prune` set to `test` or `on`, the package adds a `turn_end` handler. With this handler, pi stops its idle cache warming in a context with a summary, a context note, or an edited entry ([pi issue #10956](https://github.com/earendil-works/pi/issues/10956)). With `trigger` on, the package already has this handler.
- Do not use another package that prunes tool output with `prune` on. Two pruners change the same requests, and each change writes the cache again. With `prune` set to `test` or `on`, `/smart-compaction` shows the line "Other packages may also prune tool output: …" when another extension has "prune" in the name of a command or a tool.

## How it works

**Threshold.** For a window `W`: `reserve = W >= smallWindow ? responseReserve : floor(W * smallWindowReserveFraction)`. The threshold is `T = min(W - reserve, floor(W * maxPercent / 100), max(floor(W * ceilingPercent / 100), limit))`. `apply` writes `reserveTokens = W - T + 1` and `keepRecentTokens = min(keepRecent, floor(T * keepRecentMaxFraction))`, so pi compacts when the context reaches `T`.

| Window | Threshold | Word limit | Context notes |
|---|---|---|---|
| 1,000,000 | 600,000 | 7,600 | 150,000, 250,000, 400,000 |
| 400,000 | 240,000 | 7,600 | 100,000, 160,000 |
| 200,000 | 150,000 | 6,000 | none |
| 128,000 | 96,000 | 3,800 | none |

**Summary.** At each compaction, pi gives the earlier summary to the model, and the model writes a new summary. Without a limit, the summary grows at each compaction. A large summary fills the context, and it can need more output tokens than the model can give. Then the summary fails. The package sets a word limit of 4% of `min(T, limit)`, rounded down to a multiple of 100. It caps the thinking level of the summary at `medium`. If the summary hits the output cap, the package tries one time more at the lowest thinking level. If that also fails, pi writes its default summary. The package also gives the summary the file lists of earlier compactions, so they do not get lost.

**Context notes.** At the end of each step, the package reads the context size from pi. When the size goes up past a note value, the model gets a hidden note with the size and the threshold. The text comes from the position of the note among the notes that count for the model: the first note says "do not compact only because of this note"; the last note, also when it is the only note, says "call compact_context at the next natural break". The first size after a start, a compaction, or a move in the session tree sets a new base and sends no note. After a compaction, a note counts only if it is at least `noteGrowthFactor` times the first size, because a compaction at a small size removes little.

**compact_context.** The model calls the tool with `keep`: what the summary must keep. The tool plans a compaction and returns at once. The compaction runs at the end of the step, and the task continues with the summary and the recent messages. The tool refuses when the context is below its minimum (the lowest note value, or 50% of the threshold), and in the other cases of [Errors](#errors) with the `SC_TOOL_` codes. The tool loads one function of pi that is not a public API (`prepareCompaction`). See [Compatibility](#compatibility).

**Cached summary.** The pi summary request has its own system prompt and sends the conversation as one text, so it reads nothing from the prompt cache. For `compact_context`, the package sends the last agent request again, with the tool step and one summary instruction at the end. The start of that request is in the cache. If the recorded request has no cache marker, pi writes the summary at once. Before the request goes out, a prefix check compares it with the recorded request. If the thinking budget of the session leaves less than 1,024 tokens for the reply, pi writes the summary. The reply must stop normally, have text, and call no tool. If a check or the request fails, pi writes the summary. If a reply reads less than 50% of its input from the cache, the cached summary turns off for the rest of the session (`SC_CACHED_LOW_SHARE`).

**Reasoning removal.** For each Anthropic request with adaptive thinking, the package removes the `thinking` and `redacted_thinking` blocks of all assistant messages before the last one. It puts a copy of the cache marker of pi on the last user message before the last answer, so the next request still reads the cache. The session file keeps all reasoning. The model loses its older reasoning, but the text, the tool calls, and the tool results stay. If the edit cannot be safe (for example, at the limit of 4 cache markers), the request goes out unchanged.

Each compaction entry that the package writes has `details.smartCompaction` (`version`, and `style` when the summary instructions are on). A cached summary also has `details.summarySource: "cache"`. `pi-compaction-measure` uses these keys.

## Results

These numbers come from `pi-compaction-measure` on the sessions of the author: one user, Claude Opus with a 1,000,000-token window, 12 sessions, 126 compactions, from 2026-12-02 to 2026-12-05. An earlier private version of this package wrote the package summaries, in the STE style.

| Group | Count | Sessions | Median words | Mean tokens before | Mean reduction | Re-reads per 100 | No re-reads | Mean summary cost |
|---|---|---|---|---|---|---|---|---|
| pi summary (no package) | 6 | 2 | 4,077 | 380,807 | 5.76 | 1.43 | 67% | $1.87 |
| package summary, threshold | 55 | 3 | 6,772 | 218,055 | 2.18 | 8.08 | 38% | $1.12 |
| package summary, compact_context | 37 | 10 | 4,853 | 311,490 | 3.20 | 2.28 | 68% | $1.02 |
| cached summary | 28 | 8 | 1,589.5 | 321,611 | 3.55 | 0.74 | 86% | $0.20 |

"Mean reduction" is the tokens before divided by the tokens after. "Re-reads per 100" counts the `read` calls of a file that the compaction removed from the context, in the 40 requests after the compaction, for each 100 of those requests. A low value shows that the summary kept what the model needed.

- **The summary size fix.** Before the word limit, package summaries had up to 24,000 words, and one summary failed at the output cap. After the fix, all compactions used the package summary, with no fallback to the pi summary. A failed compaction writes no entry to the session file, so the files cannot count failures directly.
- **The cached summary.** In one test, a cached summary cost $0.06, and a pi summary of the same context cost about $0.92. 99.56% of its input came from the cache.
- **Plain and STE.** In 2 tests on Claude Opus, the plain and the STE summaries both kept 12 of 12 test items and all 6 headings.

Limits of these numbers:

- There is no controlled test. Each group has different tasks, so the groups are not directly comparable.
- The data comes from one user and one model family.
- The groups are small. The pi group has 6 compactions from 2 sessions.
- The measured summaries used the STE style, and most used a limit of 8,000 words. The package ships the plain style and a limit of 7,600 words. The plain style has only the 2 tests above.
- The effect of a long context on the quality of the answers is not measured.

## Measure your own sessions

`pi-compaction-measure` reads your pi session files and shows the same table for your sessions. It reads local files only, makes no network request, and prints no summary text.

Install it with Rust 1.85 or later:

```
cargo install --git https://github.com/f-tachyonlabs/pi-smart-compaction --tag v0.2.1 --locked pi-compaction-measure
```

Or download a binary for Linux, macOS, or Windows from the [releases](https://github.com/f-tachyonlabs/pi-smart-compaction/releases). Each binary has a SHA-256 checksum file.

Use it:

```
pi-compaction-measure                      # the sessions folder of pi
pi-compaction-measure --since 2026-12-01   # only the compactions from this day
pi-compaction-measure ~/old-sessions       # a folder or files
pi-compaction-measure --replay             # estimate what each prune timing would save
```

To share your results, open an issue with the [results template](https://github.com/f-tachyonlabs/pi-smart-compaction/issues/new?template=results.md). Paste the table only. Do not paste `--json` output, summaries, or file paths.

[docs/measure.md](docs/measure.md) gives the options, the groups, the JSON keys, and the exit codes.

## Errors

Each warning and each stop of the package ends with a code. The last line gives the fix. In print mode, a stop of `apply` or `reset` goes to stderr, and pi exits with code 1: a stop for a missing `--yes`, a file that is not valid, or a write that failed. `SC_NO_STATE` and "Up to date" go to stdout, and the exit code is 0.

| Code | Meaning | Fix |
|---|---|---|
| SC_SETTINGS_PARSE | settings.json does not parse. | Fix the JSON in <path>, then run the command again. |
| SC_SETTINGS_LOCKED | Another program holds settings.json.lock. | Run the command again. |
| SC_SETTINGS_CHANGED | settings.json changed during the confirmation. | Run the command again. |
| SC_SETTINGS_WRITE | The write of settings.json failed. | Check the permissions of <path>, then run the command again. |
| SC_SETTINGS_LOAD | pi cannot load the compaction settings. | Fix settings.json. pi uses its defaults until then. |
| SC_NEEDS_YES | The command has no UI for the confirmation, and --yes is missing. | Run /smart-compaction <sub> --yes to write these changes. |
| SC_NO_STATE | reset found no earlier apply. | No action needed: apply did not change this agent directory. |
| SC_STATE_FILE | smart-compaction-state.json is not valid. apply and reset stop until you fix it. | Fix <file>, or delete it. The backups folder next to settings.json keeps each earlier settings.json. |
| SC_STATE_DELETE | reset wrote settings.json, but the delete of smart-compaction-state.json failed. | Delete <file> by hand. settings.json already has the old values. |
| SC_STATE_WRITE | apply wrote settings.json, but the write of smart-compaction-state.json failed. reset cannot undo this apply. | To undo this apply, copy the backup back to settings.json. Then check the permissions of the agent folder. |
| SC_POLICY_FILE | config.json or smart-compaction.json is not valid. The message tells which values apply until you fix the file. | Fix <file>. |
| SC_SWITCH_VALUE | A switch has an unknown value. The package ignores the value: the next source (the file, then the default) applies. | Use one of: <values>. |
| SC_TEXT_FILE | A text file of the package is missing or not valid. | Install the package again. The built-in text applies. |
| SC_DRIFT | After the opt-in, the threshold of a model differs from the policy. | Run /smart-compaction apply. If a trusted project sets this value, change it there. |
| SC_POLICY_CHANGED | The policy changed after the last apply. | Run /smart-compaction apply. |
| SC_APPLY_AGAIN | The opt-in record is from an earlier version that wrote top-level values. Models that the registry did not have can get a wrong threshold. | Run /smart-compaction apply. |
| SC_COMPACTION_OFF | After the opt-in, automatic compaction is off. | Set compaction.enabled to true in settings.json, or delete the key. |
| SC_WINDOW_SMALL | The window of the model is too small for the system prompt. | Use a model with a larger window. |
| SC_CONFLICT | Another extension owns the compact_context tool. | Remove one of the two packages, then run /reload. |
| SC_SUMMARY_FAILED | The package summary failed. pi wrote its default summary. | No action needed. Report the error if it repeats. |
| SC_SUMMARY_RETRY | A summary request failed, and pi tries it again. | No action needed. |
| SC_CACHED_LOW_SHARE | The cached summary read less than 50% of its input from the cache. | No action needed: compact_context uses the pi summary until the next session. |
| SC_REASONING_FAILED | The reasoning removal failed. | No action needed: pi sent the request unchanged. Report the error if it repeats. |
| SC_NOTE_FAILED | A context note failed. | No action needed. Report the error if it repeats. |
| SC_MEASURE_NO_SESSIONS | pi-compaction-measure found no session files. | Pass a folder, or set PI_CODING_AGENT_SESSION_DIR. |
| SC_MEASURE_SESSION_DIR | settings.json sets sessionDir to a folder that pi-compaction-measure did not read. | Run: pi-compaction-measure <dir> |
| SC_TOOL_TOO_SMALL | compact_context: the context is too small for a compaction. | No action needed. The model continues the task. |
| SC_TOOL_RECENT | compact_context: pi compacted the context a short time ago. | No action needed. The model continues the task. |
| SC_TOOL_PLANNED | compact_context: this step already has a planned compaction. | No action needed. The model continues the task. |
| SC_TOOL_NOT_AVAILABLE | compact_context: the compaction function of pi did not load. | Update the package or pi. pi still compacts at its threshold. |
| SC_TOOL_NO_THRESHOLD | compact_context: pi cannot measure the context, or automatic compaction is off. | Use a model with a known window, and keep automatic compaction on. |
| SC_TOOL_NOTHING | compact_context: there is nothing to compact. | No action needed. The model continues the task. |
| SC_TOOL_FAILED | compact_context failed. The context did not change. | No action needed. pi still compacts at its threshold. |
| SC_RECALL_UNKNOWN | recall_output: no pruned output has this id on this branch. | Use the id from a placeholder, or run the tool call again. |
| SC_PRUNE_FAILED | A prune failed. The request went without a prune. | No action needed. If it repeats, set PI_SMART_COMPACTION_PRUNE=off and report the error. |

## Compatibility

- pi 1.7.0 and later. CI runs the tests with pi 1.7.0 and with the newest pi each week.
- Node.js 22.19 or later (the requirement of pi).
- The `compact_context` tool imports `prepareCompaction` from `dist/core/compaction/compaction.js` of the installed pi. This file is not a public API of pi. If a new pi moves or changes it, the tool gives `SC_TOOL_NOT_AVAILABLE`, and pi still compacts at its threshold. The other parts do not use this file.
- The cached summary copies two small functions of pi (`computeFileLists` and `formatFileOperations`, MIT). A test compares the copies with the installed pi.
- The cached summary request does not go through the `before_provider_request` hooks of other extensions. The pi summary request does not go through them either. The cached request sends the last agent request again, as it was when this package saw it, with the full results of the last tool step. Thus an extension that loads after this package and changes or removes content of requests (for example, a redaction extension) does not change this request. If you use such an extension, set `PI_SMART_COMPACTION_CACHED_SUMMARY=off`.

## Other compaction packages

pi runs the summary hook of each installed package, one after the other, and keeps only the last result. Each hook still sends its own summary request, and each request costs money. Thus, with two summary packages, you pay for two summaries, and pi uses one.

Packages on npm that also write or change the summary (checked 2026-12-05): `pi-cached-compaction`, `pi-compaction-cache`, `proper-compact`, `pi-precompact`, `@thgilciffart/pi-compaction`, and `pi-cache-compact-preserved-messages`. If another installed extension has "compact" in the name of a command or a tool, `/smart-compaction` shows the line "Other packages may also change compaction: …". This line is a hint from the names only. It does not change the behavior.

Do not install two packages that register the `compact_context` tool:

- When both load at the start of pi, pi stops with the error `Tool "compact_context" conflicts with …` and exits with code 1. Remove one of the two packages.
- When the other package loads first and this package loads later (for example, with `/reload`, or in an SDK host), this package goes into passive mode: it does nothing, and `/smart-compaction` shows `passive (another package owns compact_context: …)` with the code `SC_CONFLICT`.
- When this package loads first, it cannot see the other package. Then the error of pi above shows the conflict.
- With `PI_SMART_COMPACTION_TRIGGER=off` (or `"trigger": "off"`), this package does not register `compact_context`, so no conflict occurs. The other parts stay on, and the status names the other package in the line "Other packages may also change compaction: …".

## Upgrade

The install line has a version tag, for example `@v0.2.1`. pi does not move a tag, so `pi update` does not install a new version. To upgrade, install again with the new tag:

```
pi install git:github.com/f-tachyonlabs/pi-smart-compaction@v0.2.1
```

pi replaces the old entry. Then run `/reload`. Before you upgrade, read "What changes for you" in [CHANGELOG.md](CHANGELOG.md). If you ran `apply` with 0.1.2 or earlier, or if the policy changed and you opted in, run this in pi:

```
/smart-compaction apply
```

## Uninstall

1. If you ran `apply`, run `/smart-compaction reset` in each agent folder where you ran it. It puts back your old values.
2. Remove the package:

   ```
   pi remove git:github.com/f-tachyonlabs/pi-smart-compaction
   ```

These files stay in the agent folder. You can delete them:

- `smart-compaction.json` (your switches and policy keys, if you made the file).
- `smart-compaction-state.json` (the record of `apply`; `reset` deletes it).
- `backups/settings.json.*.smart-compaction` (the backups of `apply` and `reset`).
- `backups/settings.json.smart-compaction-changes-*.txt` (the change lists).

If you used `prune`, the placeholders stay in your session files after `pi remove`. Without the package, the model cannot get the pruned output back in these sessions. To keep `recall_output`, keep the package installed and set `prune` to `off`. Then the package registers `recall_output` only in sessions with placeholders.

## Development

```
bun install
bun run test                    # the bun tests
bun run check                   # the bun tests, the privacy scan, and the prune check
cd measure && cargo test        # the tests of the measure tool
scripts/load-check.sh . node_modules/.bin/pi   # load the package in real pi
```

`PI_PACKAGE_DIR` selects another pi for the tests. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Credits

- [pi](https://github.com/earendil-works/pi) (MIT). The package copies two small functions of pi for the file lists.
- The ideas of [facebookresearch/context-language-models](https://github.com/facebookresearch/context-language-models) and of the NVIDIA NeMo article on context compaction. These are references only. The package has no code from them.

## License

MIT. See [LICENSE](LICENSE).
