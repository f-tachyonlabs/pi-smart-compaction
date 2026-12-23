# pi-compaction-measure

`pi-compaction-measure` reads pi session files and shows the compactions in them: who wrote the summary, the size before and after, the cost, and how often the model read a file again after the compaction removed it.

The tool reads local files only. It makes no network request, and it prints no summary text. The `--json` output has the path of each session file. The table header names the session folder when you give no path (with `~` for the home folder), and "the given paths" when you give paths. The messages on stderr name only the files and folders that they are about.

## Install

With Rust 1.85 or later:

```
cargo install --git https://github.com/f-tachyonlabs/pi-smart-compaction --tag v0.2.1 --locked pi-compaction-measure
```

Or download the binary for your system from the [releases](https://github.com/f-tachyonlabs/pi-smart-compaction/releases): Linux (x86_64 and aarch64, static), macOS (x86_64 and aarch64), or Windows (x86_64). Each archive has a `.sha256` file.

## Usage

```
pi-compaction-measure [--json] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [PATH...]
pi-compaction-measure --prune [--json] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [PATH...]
pi-compaction-measure --replay [--json] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [PATH...]
```

| Option | Effect |
|---|---|
| `PATH...` | Session files, or folders. The tool searches each folder and its subfolders for `*.jsonl` files. A file that two paths name counts one time. A path that does not exist gives a warning on stderr, and the other paths count. |
| `--json` | One JSON object for each session file, one on each line, and no table. |
| `--since YYYY-MM-DD` | Use only the compactions on this day or later (UTC). A date that the calendar does not have (for example `2026-02-30`) is a usage error, exit code 2. |
| `--until YYYY-MM-DD` | Use only the compactions on this day or earlier (UTC). |
| `--prune` | Show only the prune report (see "Prune report"), and no compaction table. `--since` and `--until` then select the windows by the time of their first entry. With `--json`: one JSON object. Without `--prune`, the output does not change. |
| `--replay` | Show only the prune replay (see "Prune replay"). `--since`, `--until`, and `--json` work as with `--prune`. You cannot use it together with `--prune`. |
| `--help`, `--version` | Show the help or the version. |

Without a path, the tool reads `PI_CODING_AGENT_SESSION_DIR`. If that variable is not set, it reads the `sessions` folder of the pi agent folder (`PI_CODING_AGENT_DIR`, else `~/.pi/agent`). If the `settings.json` of the agent folder sets `sessionDir` to another folder, the tool gives a warning (`SC_MEASURE_SESSION_DIR`) with the command for that folder.

A line that is not valid JSON (for example, the last line of a session that pi writes now, or a line that is not valid UTF-8) is skipped. The tool tells the count of skipped lines for each file on stderr. A file that the tool cannot read is skipped with a message on stderr.

## Groups

Each compaction goes into one group. The first rule that applies gives the group:

| Group | Rule |
|---|---|
| `cached summary` | `details.summarySource` is `cache`: the package wrote the summary from the prompt cache. |
| `pi summary (no package)` | `fromHook` is false: pi wrote its default summary. |
| `package summary, compact_context` | The last assistant message before the compaction has a `compact_context` call with a result that is not an error. |
| `package summary, threshold` | All other compactions: the package wrote the summary at the threshold of pi. |

When the compaction has the marker `details.smartCompaction.style`, the group name ends with `, plain` or `, ste`. The package writes no style when its summary switch is off, because pi then writes its default summary.

The tool also counts the data of `global-defaults`, an earlier private version of this package.

## Columns

| Column | Value |
|---|---|
| Count | The compactions in the group. |
| Sessions | The session files with a compaction in the group. |
| Median words | The median of the summary words, without the file lists that pi appends. For an even count, it is the mean of the two middle values. |
| Mean tokens before | The mean of `tokensBefore`. |
| Mean reduction | The mean of `tokensBefore` divided by the context of the first good request after the compaction. `-` when no compaction of the group has a request after it. |
| Re-reads per 100 | The `read` calls of a lost path in the window after the compaction, for each 100 assistant messages of the window. See below. `-` when no compaction of the group has a window. |
| No re-reads | The share of the compactions with 0 re-reads, over the compactions with a window of 1 or more assistant messages. A compaction at the end of a session has no window, so it does not count. `-` when no compaction of the group has a window. |
| Mean summary cost | The mean of the cost of the summary request (the usage of the compaction entry). |

**Lost path.** A path that a `read` call read after the previous compaction, but not in the messages that the compaction kept. A `read` call without a path is not a lost path. A tool result without an id matches no call. The summary must keep the important facts of a lost path, else the model reads the file again.

**Window.** The 40 assistant messages after the compaction, or fewer when the next compaction or the end of the file comes first.

## JSON keys

`--json` gives one object for each session file:

| Key | Value |
|---|---|
| `file` | The path of the session file. |
| `requests` | Assistant messages with a usage. |
| `compactions`, `notes`, `toolCalls` | The counts of compactions, context notes, and `compact_context` calls. |
| `meanContext` | The mean context of the requests (input + cache read + cache write), rounded down. |
| `cacheShare` | The sum of the cache reads divided by the sum of the request contexts. |
| `cost`, `costPerRequest` | The cost of the requests, in total and for each request. |
| `thinkingDropped` | The count of `thinking_dropped` diagnostics of pi. |
| `summaryCost`, `summaryCacheShare` | The cost and the cache share of the summary requests. |
| `cacheWarm` | `requests` and `cost` of the cache-warm requests of pi. |
| `totalCost` | `cost` + `summaryCost` + the cost of `cacheWarm`. |
| `toolCallsDetail` | For each `compact_context` call: `time`, `context` (the tokens of the request with the call), `keepWords`, and `result` (`planned`, `no result`, or `error: <text>`). |
| `compactionsDetail` | For each compaction in the date range: see below. |

Each item of `compactionsDetail`:

| Key | Value |
|---|---|
| `time` | The time of the compaction entry. |
| `group`, `style` | The group (see above), and the style marker or `null`. |
| `source` | `tool` for a `compact_context` compaction, else `pi`. |
| `summarySource` | `cache` or `pi`. |
| `fromHook` | True when an extension wrote the summary. |
| `tokensBefore`, `after`, `reduction` | The size before, the context of the first good request after, and their ratio. |
| `notes`, `noteTokens` | The context notes since the previous compaction, and the token count in each note. |
| `summary` | `words`, `cost`, `cacheShare`, `input`, and `output` of the summary. |
| `headings` | The count of the 6 pi summary headings in the summary. |
| `lost` | The count of lost paths. |
| `window` | The assistant messages in the window (at most 40). |
| `rereads` | `calls`, `paths`, and `tokens` (the characters of the results divided by 4) of the re-reads. |
| `cachedAttemptReason` | The reason of a failed cached summary before a pi summary, or `null`. |

## Prune report

`--prune` shows the data of the prune switch of the package (`prune` set to `test` or `on`). The report shows the counts and costs only. It shows no tool output and no paths.

**Request.** A request is an assistant message with a usage of more than 0 tokens and a stop reason that is not `error` or `aborted`. A failed attempt or an empty usage is not a request. It does not count in the windows, and it is not a touch of the cache.

**Window.** The part of a branch between two compactions. The tool finds the window of each entry from the `parentId` chain, not from the order of the file. A file can hold several branches. The arm of a window comes from its first arm record (`smart-compaction:prune-arm`): `on`, `off`, or `none` when the window has no arm record.

**Fork and clone files.** A fork or a clone copies the entries before the fork into a new session file, with the same ids. The report reads each file, so it counts these entries (requests, prune records, and windows) one time in each file.

**Cold request (D5).** A request is cold when its cache write is 50% or more of its context (input + cache read + cache write), or its cache read is below 50% of the context. The second test covers providers that report no cache write (Venice, Gemini, Copilot): there a cold request is plain input. The tool cannot see the cache lifetime of each request, so the idle cause uses 330 s: the 5-minute cache plus the 30 s margin.

The lines of the report, in order:

| Line | Value |
|---|---|
| `Prune report:` | The sessions, and the windows of each arm. |
| Window table | For each arm (`on`, `off`, `none`): windows, requests, mean context, request cost, and the cost of the warm pings (`cache_warm` entries). |
| `Cold requests:` | The count and the cost of the cold requests by cause. Post-compaction: the first request after a compaction on its branch. Idle: more than 330 s since the last request or warm ping on its branch. Other: all other cold requests, for example the first request of a session. |
| `Prunes:` | The applied prune records: records, items, characters, and the records of each trigger (`compaction`, `idle`). `Shadow:` the records that an `off` window wrote but did not apply. |
| `Wrong cold guesses:` | The prune requests that are not cold (see "Cold request"). The count uses the prune requests of the applied and the shadow records. The prune request is the nearest request before the prune record; when the request before it on the path is a cold aborted request, that one counts, because it sent the stubs and paid the cache write. Expected: 0. |
| `Re-use:` | The applied and shadow items that the model used again in the same window: a `recall_output` call with the id of the item, a `bash` call with the same command, or a `read` call of the same path. The count starts at the prune request, because the first answer can call a tool before pi writes the record. A shadow item counts one time in each window. |
| `Carried stubs:` | The windows that start with stubs from an earlier window, and the arm of the window that wrote each stub. pi keeps the edits of the entries that a compaction keeps. |
| Arm table | For the windows whose arm record has mode `test`: windows, requests, cost per request, mean context, requests per window, re-reads per 100 requests (see "Columns"), `recall_output` calls per 100 requests, and the lost warming. |
| `Saving:` | The parts of the measured saving (see below). |
| `Arm check:` | The cost per request of the `on` windows against the `off` windows, with the 95% interval, also without the windows with carried stubs. `Arm check: no test-mode windows.` when an arm has no test-mode window. `Arm check: cannot compute: the off windows have no request cost.` when the test-mode `off` windows have a request cost of 0: then the percentage is not defined. |
| Verdict lines | `Extra re-use:` and `Measured saving:` (see below). Only when the data has arm records. |

**Lost warming.** A final answer (stop reason `stop`), then the next request on the same path in the same window, with more than 330 s and at most 1,800 s between them, and no warm ping between them. The cost is the cache-write cost of the next request. A gap across a compaction does not count: the first request after a compaction is cold for another cause.

**Measured saving.**

- Gross: for each applied record, the removed tokens (characters / `charsPerToken`) times the sum of the per-token prices that the requests paid for their prefix. The requests are the prune request and the later requests of the same window that descend from it. The prune request, and each cold request, uses the cache-write price (`cost.cacheWrite` / `cacheWrite`). A warm request uses the cache-read price (`cost.cacheRead` / `cacheRead`).
- Re-use cost: for the first re-use of each applied item, the tokens of its tool result times the sum of the per-token prices of the later requests of the window on the same path. The first later request on the path sends the new tool result, so it pays the cache-write price for these tokens. Each request after it uses the price of its own state (cold: the cache-write price, warm: the cache-read price).
- Extra re-use cost: the re-use cost × (a − s) / a, with a and s the re-use shares of the applied and the shadow items. It is 0 when a is 0 or s is more than a.
- Lost warming with trigger off: the lost warming of the windows whose arm record has `trigger` `off`. With `trigger` on, the term is 0.
- Net: gross − extra re-use cost − lost warming with trigger off. The share is the net divided by the request cost of the windows with an arm record.

**Arm check.** The cost per request of the test-mode `on` windows divided by the cost per request of the test-mode `off` windows, minus 1, in percent. The 95% interval comes from a bootstrap: 2,000 draws, each draw takes the windows of each arm again at random (with replacement, the same counts). The generator is splitmix64 with the seed 20261207, so the same data gives the same interval. The check is not a rule: one week of windows gives an interval of about ±10% when the prune has no effect.

**How to read the verdict lines.**

- `Extra re-use: <x> points (<n> applied items, <m> shadow items) - <below | above> the 15-point stop rule.` The points are the re-use share of the applied items minus the re-use share of the shadow items. The stop rule: when the extra re-use is above 15 points after 100 or more applied items, set `prune` to `off`. Below 100 applied items or below 50 shadow items, the line says `not enough data yet`.
- `Measured saving: $<x> (<y>% of request cost) after re-use - <above 0 | not above 0>. Arm check: ...` Below 100 applied items, the line says `not enough data yet`.
- The on rule: when the net saving is above 0 and the extra re-use is at most 15 points, set `prune` to `on`. Else, examine the numbers before you decide. If the arm check interval is fully above 0 (`on` costs more), examine the numbers before you decide.

With `--json`, the prune report is one object with the keys `sessions`, `windows`, `coldRequests`, `prunes`, `shadow`, `wrongGuesses`, `reuse`, `carried`, `lostWarming`, `arms`, `saving`, `armCheck`, and `verdicts`. The values are the same as in the text. Costs are in dollars, rounded to 6 decimals. Shares, percentages and means are not rounded. `armCheck` is `null` when the check cannot run. Then `armCheckReason` gives the reason: `no test-mode windows` (no test-mode `on` window or no test-mode `off` window) or `the off windows have no request cost`. Else `armCheckReason` is `null`. `armCheck` has `withoutCarried`, and `withoutCarriedReason` with the same reasons when `withoutCarried` is `null`. `verdicts` is `null` without arm records. Else it has `extraReuse` (`below`, `above`, or `not enough data`), `extraReusePoints`, and `saving` (`above 0`, `not above 0`, or `not enough data`).

## Prune replay

`--replay` estimates what each prune timing would save on your recorded sessions. It needs no test mode and no paid request. It uses the windows, the requests, and the cold requests of the prune report.

| Policy | When it prunes |
|---|---|
| `cold points` | After a compaction. Also after an idle gap of more than 330 s, when the provider is `anthropic` and the context has a summary or a custom message. This is the `prune` switch of the package: pi has no cache lifetime for the models of most other providers, so the package does not prune at their idle gaps. |
| `cold points + break-even` | Also on a warm cache, when the cache reads of the old outputs reach the price of the rewrite. The rule is LazySweep ([arXiv 2612.28038](https://arxiv.org/abs/2612.28038)), with all old outputs in each prune, and only when the context has a summary or a custom message (in another context, an edit stops the idle cache warming of pi). The rule uses the size of the last request, not the size of the next one. The package does not have this rule. |
| `each old output at once` | In the first request in which an output is old. |
| `best in hindsight` | The best schedule of prunes that each take all old outputs, with knowledge of the whole window. |

**Old output.** The default prune rules: more than 5 answers after the tool result, 2,200 characters or more, and no image. The replay does not read your `smart-compaction.json`.

**Tokens.** The growth of the context between requests gives the tokens for each character, for each model. A model with fewer than 20 such steps uses 2.2 characters for each token. The result is sensitive to this value: on the sessions of the author, 10% more or fewer tokens changed the last line from +2.2% to +2.9% or +1.6%.

**Saved.** The removed tokens times the price of each later request and warm ping of the window: the cache-read price, or the cache-write price for a cold request.

**Rewrite.** The part of the cache read that the prune writes again, times the write price minus the read price. The model: after a prune, only the system prompt and the tools stay in the cache. Their size is the median cache read of the cold requests.

**Re-use.** When a later call uses a pruned output again (as in the prune report), its tokens are paid again to the end of the window. This is a safety margin: the recorded cost already has a second call that the model made without a prune.

**Left out.** Windows with arm `on`, and windows with placeholders: their requests are already smaller. The replay uses the path to the last request of each window.

The last line compares break-even with the cold points only, in percent of the spend (requests, warm pings, and summaries), with a 95% interval from 2,000 bootstrap draws over the sessions.

Limits: the replay does not change what the model does. It does not see an extra re-use that a placeholder causes, a later compaction because of the smaller context, or a cheaper summary. A subscription without costs in the session files gives no saving.

With `--json`, the object has the keys `sessions`, `windows`, `leftOut`, `requests`, `spend`, `policies` (`policy`, `prunes`, `warmPrunes`, `items`, `saved`, `rewrite`, `reuse`, `net`, `share`), and `breakEven` (`percent`, `lo`, `hi`, or `null`).

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success, also with 0 compactions. |
| 2 | A bad option or date, no session files, or no session file that the tool can read (`SC_MEASURE_NO_SESSIONS`). |
