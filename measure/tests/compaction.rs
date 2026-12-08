use std::path::PathBuf;

use pi_compaction_measure::compaction::{compaction_values, tool_call_values, CompactionValues};
use pi_compaction_measure::reader::read_session;

fn values(
    name: &str,
) -> (
    Vec<CompactionValues>,
    Vec<pi_compaction_measure::compaction::ToolCallValues>,
) {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name);
    let (recs, _) = read_session(&path).unwrap();
    (compaction_values(&recs), tool_call_values(&recs))
}

fn close(actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() < 1e-9,
        "{actual} is not {expected}"
    );
}

#[test]
fn main_fixture_compaction() {
    let (c, _) = values("main.jsonl");
    assert_eq!(c.len(), 1);
    let k1 = &c[0];
    assert_eq!(k1.time.as_deref(), Some("2026-12-01T10:00:11.000Z"));
    assert_eq!(k1.source, "tool");
    assert_eq!(k1.tokens_before, Some(1_340.0));
    assert_eq!(k1.after, Some(450));
    close(k1.reduction.unwrap(), 1_340.0 / 450.0);
    assert_eq!(k1.notes, 2);
    assert_eq!(k1.note_tokens, vec![Some(1_100), Some(1_200)]);
    assert_eq!(k1.summary.words, 32);
    close(k1.summary.cost, 0.06);
    close(k1.summary.cache_share, 1_000.0 / 1_005.0);
    assert_eq!((k1.summary.input, k1.summary.output), (5, 300));
    assert_eq!(
        (k1.rereads.calls, k1.rereads.paths, k1.rereads.tokens),
        (0, 0, 0)
    );
    assert_eq!(k1.summary_source, "cache");
    assert!(k1.from_hook);
    assert_eq!((k1.window, k1.lost, k1.headings), (2, 1, 6));
    assert_eq!(k1.style.as_deref(), Some("plain"));
    assert_eq!(k1.cached_attempt_reason, None);
}

#[test]
fn limit_fixture_first_compaction() {
    let (c, _) = values("limit.jsonl");
    assert_eq!(c.len(), 2);
    let k1 = &c[0];
    assert_eq!(k1.time.as_deref(), Some("2026-12-02T09:05:00.000Z"));
    assert_eq!(k1.source, "tool");
    assert_eq!(k1.tokens_before, Some(200_000.0));
    // after skips the error and the aborted message.
    assert_eq!(k1.after, Some(10_000));
    close(k1.reduction.unwrap(), 20.0);
    assert_eq!(k1.notes, 2);
    assert_eq!(k1.note_tokens, vec![None, Some(150_000)]);
    assert_eq!(k1.summary.words, 10);
    assert_eq!(k1.headings, 3);
    close(k1.summary.cost, 0.12);
    close(k1.summary.cache_share, 0.8);
    assert_eq!((k1.summary.input, k1.summary.output), (2_000, 500));
    assert_eq!((k1.window, k1.lost), (40, 1));
    assert_eq!(
        (k1.rereads.calls, k1.rereads.paths, k1.rereads.tokens),
        (2, 1, 300)
    );
    assert_eq!(k1.summary_source, "pi");
    assert!(k1.from_hook);
    assert_eq!(k1.style.as_deref(), Some("ste"));
    assert_eq!(
        k1.cached_attempt_reason.as_deref(),
        Some("stopReason length")
    );
}

#[test]
fn limit_fixture_second_compaction() {
    let (c, _) = values("limit.jsonl");
    let k2 = &c[1];
    assert_eq!(k2.time.as_deref(), Some("2026-12-02T10:00:00.000Z"));
    // The failure message of the tool comes after the planned call, so pi wrote the summary.
    assert_eq!(k2.source, "pi");
    assert_eq!(k2.tokens_before, Some(640_000.0));
    assert_eq!((k2.after, k2.reduction), (None, None));
    assert_eq!(k2.notes, 1);
    assert_eq!(k2.note_tokens, vec![Some(612_345)]);
    assert_eq!((k2.summary.words, k2.headings), (3, 1));
    close(k2.summary.cost, 0.30);
    close(k2.summary.cache_share, 0.0);
    assert_eq!((k2.summary.input, k2.summary.output), (50_000, 1_000));
    assert_eq!((k2.window, k2.lost), (0, 1));
    assert_eq!(
        (k2.rereads.calls, k2.rereads.paths, k2.rereads.tokens),
        (0, 0, 0)
    );
    assert_eq!(k2.summary_source, "pi");
    assert!(!k2.from_hook);
    assert_eq!(
        (k2.style.as_deref(), k2.cached_attempt_reason.as_deref()),
        (None, None)
    );
}

#[test]
fn tool_calls_of_both_fixtures() {
    let (_, main) = values("main.jsonl");
    assert_eq!(main.len(), 1);
    assert_eq!(main[0].time.as_deref(), Some("2026-12-01T10:00:09.000Z"));
    assert_eq!(
        (main[0].context, main[0].keep_words, main[0].result.as_str()),
        (1_340, 5, "planned")
    );
    let (_, limit) = values("limit.jsonl");
    let got: Vec<_> = limit
        .iter()
        .map(|t| {
            (
                t.time.as_deref(),
                t.context,
                t.keep_words,
                t.result.as_str(),
            )
        })
        .collect();
    assert_eq!(
        got,
        vec![
            (Some("2026-12-02T09:04:00.000Z"), 1_310, 3, "planned"),
            (Some("2026-12-02T09:16:00.000Z"), 10_030, 5, "planned"),
        ]
    );
}

#[test]
fn the_token_count_of_a_note() {
    use pi_compaction_measure::compaction::note_tokens;
    assert_eq!(
        note_tokens("Note: the context has 612,345 tokens, 61%."),
        Some(612_345)
    );
    assert_eq!(note_tokens("the context has 9 tokens"), Some(9));
    assert_eq!(
        note_tokens("the context has many tokens; the context has 1,000 tokens"),
        Some(1_000)
    );
    assert_eq!(note_tokens("the context has 1,000 words"), None);
    assert_eq!(note_tokens("no number"), None);
}

mod built {
    use pi_compaction_measure::compaction::{compaction_values, tool_call_values};
    use pi_compaction_measure::reader::{CompactionRec, Rec, ToolCall, ToolResult, Usage};

    fn assistant(id: &str, calls: Vec<ToolCall>) -> Rec {
        Rec {
            entry_type: "message".to_owned(),
            id: Some(id.to_owned()),
            role: Some("assistant".to_owned()),
            stop_reason: Some("toolUse".to_owned()),
            usage: Some(Usage::default()),
            tool_calls: calls,
            ..Rec::default()
        }
    }

    fn result(id: Option<&str>, chars: usize) -> Rec {
        Rec {
            entry_type: "message".to_owned(),
            role: Some("toolResult".to_owned()),
            tool_result: Some(ToolResult {
                tool_call_id: id.map(str::to_owned),
                text_len: chars,
                ..ToolResult::default()
            }),
            ..Rec::default()
        }
    }

    fn read(id: Option<&str>, path: Option<&str>) -> ToolCall {
        ToolCall {
            id: id.map(str::to_owned),
            name: "read".to_owned(),
            path: path.map(str::to_owned),
            ..ToolCall::default()
        }
    }

    fn compaction(kept: &str) -> Rec {
        Rec {
            entry_type: "compaction".to_owned(),
            id: Some("k".to_owned()),
            compaction: Some(CompactionRec {
                first_kept_entry_id: Some(kept.to_owned()),
                ..CompactionRec::default()
            }),
            ..Rec::default()
        }
    }

    #[test]
    fn a_read_call_without_a_path_is_not_a_lost_path() {
        let recs = vec![
            assistant("a1", vec![read(Some("r1"), None)]),
            result(Some("r1"), 400),
            assistant("a2", vec![]),
            compaction("a2"),
            assistant("a3", vec![read(Some("r2"), None)]),
            result(Some("r2"), 400),
        ];
        let c = &compaction_values(&recs)[0];
        assert_eq!(c.lost, 0);
        assert_eq!(
            (c.rereads.calls, c.rereads.paths, c.rereads.tokens),
            (0, 0, 0)
        );
    }

    #[test]
    fn a_tool_result_without_an_id_matches_no_call() {
        let compact = ToolCall {
            id: None,
            name: "compact_context".to_owned(),
            keep: Some("k".to_owned()),
            ..ToolCall::default()
        };
        let recs = vec![
            assistant("a1", vec![compact]),
            result(None, 10),
            compaction("a1"),
        ];
        assert_eq!(tool_call_values(&recs)[0].result, "no result");
        assert_eq!(compaction_values(&recs)[0].source, "pi");
        // A re-read without an id gets no result text: 0 tokens.
        let recs = vec![
            assistant("a1", vec![read(Some("r1"), Some("/f"))]),
            result(Some("r1"), 400),
            assistant("a2", vec![]),
            compaction("a2"),
            assistant("a3", vec![read(None, Some("/f"))]),
            result(None, 800),
        ];
        let c = &compaction_values(&recs)[0];
        assert_eq!((c.lost, c.rereads.calls, c.rereads.tokens), (1, 1, 0));
    }
}
