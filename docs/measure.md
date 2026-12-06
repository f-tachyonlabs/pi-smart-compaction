# pi-compaction-measure

`pi-compaction-measure` reads pi session files and shows the compactions in them: who wrote the summary, the size before and after, the cost, and how often the model read a file again after the compaction removed it.

The tool reads local files only. It makes no network request, and it prints no summary text. The `--json` output has the path of each session file. The table header names the session folder when you give no path (with `~` for the home folder), and "the given paths" when you give paths. The messages on stderr name only the files and folders that they are about.

## Install

With Rust 1.85 or later:

```
cargo install --git https://github.com/f-tachyonlabs/pi-smart-compaction --tag v0.1.3 --locked pi-compaction-measure
```

Or download the binary for your system from the [releases](https://github.com/f-tachyonlabs/pi-smart-compaction/releases): Linux (x86_64 and aarch64, static), macOS (x86_64 and aarch64), or Windows (x86_64). Each archive has a `.sha256` file.

## Usage

```
pi-compaction-measure [--json] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [PATH...]
```

| Option | Effect |
|---|---|
| `PATH...` | Session files, or folders. The tool searches each folder and its subfolders for `*.jsonl` files. A file that two paths name counts one time. A path that does not exist gives a warning on stderr, and the other paths count. |
| `--json` | One JSON object for each session file, one on each line, and no table. |
| `--since YYYY-MM-DD` | Use only the compactions on this day or later (UTC). A date that the calendar does not have (for example `2026-02-30`) is a usage error, exit code 2. |
| `--until YYYY-MM-DD` | Use only the compactions on this day or earlier (UTC). |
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

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success, also with 0 compactions. |
| 2 | A bad option or date, no session files, or no session file that the tool can read (`SC_MEASURE_NO_SESSIONS`). |
