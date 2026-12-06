# Expected values of limit.jsonl (computed by hand)

The file has 59 lines, all valid. Entry order (index: id):
0 session, 1 u1, 2 a1 (read r1 `src/a.ts`), 3 t1 (80 characters), 4 a2 (read r2 `src/b.ts`), 5 t2, 6 n0 (note without a number),
7 n1 (note, 150,000), 8 a3 (compact_context c1), 9 t3 (planned), 10 k1, 11 a4 (error), 12 a5 (aborted), 13 a6, then a7 to a44.
a10 and a20 read `src/a.ts` (results of 400 and 800 characters). a30 is followed by the note n2 (612,345).
a44 reads `src/a.ts` and calls compact_context c2; after it come t44, t45 (c2 planned), and f1 (`smart-compaction:compact`). Then k2.

Assistant messages between k1 and k2: a4, a5, and a6 to a44 = 2 + 39 = 41.

## Compaction k1

- time `2026-12-02T09:05:00.000Z`
- source "tool": the last assistant message before k1 is a3. Its call c1 has the result t3, which is not an error.
- tokens_before 200,000
- after 10,000: a4 has stopReason "error" and a5 has "aborted", so they do not count. a6: 1,000 + 0 + 9,000.
- reduction 200,000 / 10,000 = 20
- notes 2: n0 (`global-defaults:context`) and n1 (`smart-compaction:context`). note_tokens [none, 150,000].
- summary words 10: "## Goal\nA.\n\n## Progress\nB.\n\n## Next Steps\nC." after the read-files block is removed. headings 3.
- summary cost 0.12, cache share 8,000 / (2,000 + 8,000 + 0) = 0.8, input 2,000, output 500
- kept a2 (index 4). Reads before a2: {src/a.ts}. Reads from a2 to k1: {src/b.ts}. lost {src/a.ts}: 1.
- window 40: the 40 assistant messages a4 to a43. a44 is the 41st and is outside the window.
- rereads: a10 and a20 read `src/a.ts`: calls 2, paths 1, tokens (400 + 800) / 4 = 300. The read in a44 does not count.
- summary_source "pi", from_hook true, style "ste", cached_attempt_reason "stopReason length"

## Compaction k2

- time `2026-12-02T10:00:00.000Z`
- source "pi": the entry just before k2 is the failure message f1 (`smart-compaction:compact`). The planned call c2 in a44 does not count.
- tokens_before 640,000
- after none (no entry after k2), reduction none
- notes 1: n2. note_tokens [612,345].
- summary words 3: "## Goal\nD." after the modified-files block is removed. headings 1.
- summary cost 0.30, cache share 0, input 50,000, output 1,000
- kept a40. Reads from a2 (the kept entry of k1) to a40: {src/b.ts, src/a.ts}. Reads from a40 to k2: {src/a.ts} (a44). lost {src/b.ts}: 1.
- window 0, rereads 0 calls, 0 paths, 0 tokens
- summary_source "pi" (no key), from_hook false, style none, cached_attempt_reason none

## Tool calls

- c1: time `2026-12-02T09:04:00.000Z`, context 1,310 (100 + 10 + 1,100 + 100), keep words 3, result "planned"
- c2: time `2026-12-02T09:16:00.000Z`, context 10,030, keep words 5, result "planned"

## Session values

requests 44, compactions 2, notes 3, tool_calls 2.

## Check against the reference

These values agree with `quality-measure.py` (2026-12-05) when both note types and both failure types count. Without that change,
the script gives k1 notes 1 and k2 source "tool".
