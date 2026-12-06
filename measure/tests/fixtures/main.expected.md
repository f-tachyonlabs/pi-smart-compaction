# Expected values of main.jsonl (computed by hand)

The file has 16 lines. Line 16 (`{"type":"mess`) is not valid JSON: 1 skipped line.
Line 14 has the entry type `unknown_kind`: it is kept as an empty record.

## Session values

Assistant messages with usage: a1, a2, a3, a4, a5, a6.

| Message | input | cacheRead | cacheWrite | context (input + cacheRead + cacheWrite) | cost |
|---|---|---|---|---|---|
| a1 | 100 | 900 | 0 | 1,000 | 0.01 |
| a2 | 10 | 1,000 | 90 | 1,100 | 0.02 |
| a3 | 20 | 1,100 | 80 | 1,200 | 0.03 |
| a4 | 30 | 1,200 | 70 | 1,300 | 0.04 |
| a5 | 50 | 0 | 400 | 450 | 0.05 |
| a6 | 60 | 400 | 0 | 460 | 0.01 |
| Sum | 270 | 4,600 | 640 | 5,510 | 0.16 |

- requests: 6
- compactions: 1
- notes: 2 (n1 `global-defaults:context`, n2 `smart-compaction:context`)
- tool_calls: 1 (c1 in a4)
- mean_context: floor(5,510 / 6) = 918
- cache_share: 4,600 / 5,510 = 0.834845735027223...
- cost: 0.16
- cost_per_request: 0.16 / 6 = 0.026666...
- thinking_dropped: 1 (a1)
- summary_cost: 0.06 (k1)
- summary_cache_share: 1,000 / (5 + 1,000 + 0) = 0.995024875621890...
- cache_warm: 1 request, cost 0.005 (w1)
- total_cost: 0.16 + 0.06 + 0.005 = 0.225

## Tool call values

c1: time `2026-12-01T10:00:09.000Z`, context 1,340 (totalTokens of a4), keep words 5 ("keep", "src/a.ts", "and", "the", "plan"), result "planned".

## Compaction values (k1)

- time: `2026-12-01T10:00:11.000Z`
- source: "tool". The last assistant message before k1 is a4. It has the call c1, and the result t2 is not an error.
- tokens_before: 1,340
- after: 450. The first assistant message after k1 is a5: 50 + 0 + 400.
- reduction: 1,340 / 450 = 2.977777...
- notes: 2 (n1 and n2 are between the start and k1; both package note types count)
- note_tokens: [1100, 1200]
  (The old quality-measure.py counts only `global-defaults:context` and gives notes 1, note_tokens [1100]. The tool counts both types.)
- summary words: 32. The summary without the file-list block `\n\n<read-files>\nsrc/a.ts\n</read-files>`, counted by line:
  "## Goal" 2, "Fix the parser." 3, "## Constraints & Preferences" 4, "Keep tests green." 3, "## Progress" 2, "### Done" 2,
  "Read src/a.ts." 2, "## Key Decisions" 3, "Use serde." 2, "## Next Steps" 3, "Write tests." 2, "## Critical Context" 3, "None." 1.
- summary cost 0.06, cache share 0.995024875621890..., input 5, output 300
- headings: 6
- kept: a3 (index 6). lost: the reads before a3 (r1 at a2: src/a.ts) less the reads from a3 to k1 (none) = {src/a.ts}: 1
- window: 2 (a5 and a6; the file ends)
- rereads: 0 calls, 0 paths, 0 tokens
- summary_source: "cache"
- from_hook: true
- style: "plain"
- cached_attempt_reason: none

## Check against the reference

The values above agree with `quality-measure.py` (2026-12-05) on lines 1–15 of the file, with one difference: that script counts only
the `global-defaults:context` notes. With both note types, it also gives notes 2 for the session and for k1.
