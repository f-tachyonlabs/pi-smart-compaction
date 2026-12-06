use std::path::PathBuf;

use pi_compaction_measure::reader::read_session;
use pi_compaction_measure::session::session_values;

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

fn close(actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() < 1e-9,
        "{actual} is not {expected}"
    );
}

#[test]
fn the_reader_skips_the_line_that_is_not_json_and_keeps_the_unknown_entry() {
    let (recs, skipped) = read_session(&fixture("main.jsonl")).unwrap();
    assert_eq!(skipped, 1);
    assert_eq!(recs.len(), 15);
    let unknown = &recs[13];
    assert_eq!(unknown.entry_type, "unknown_kind");
    assert_eq!(unknown.id.as_deref(), Some("x1"));
    assert!(
        unknown.usage.is_none() && unknown.tool_calls.is_empty() && unknown.compaction.is_none()
    );
}

#[test]
fn the_session_values_are_the_hand_values() {
    let (recs, _) = read_session(&fixture("main.jsonl")).unwrap();
    let s = session_values(&recs);
    assert_eq!(s.requests, 6);
    assert_eq!(s.compactions, 1);
    assert_eq!(s.notes, 2);
    assert_eq!(s.tool_calls, 1);
    assert_eq!(s.mean_context, 918);
    close(s.cache_share, 4_600.0 / 5_510.0);
    close(s.cost, 0.16);
    close(s.cost_per_request, 0.16 / 6.0);
    assert_eq!(s.thinking_dropped, 1);
    close(s.summary_cost, 0.06);
    close(s.summary_cache_share, 1_000.0 / 1_005.0);
    assert_eq!(s.cache_warm.requests, 1);
    close(s.cache_warm.cost, 0.005);
    close(s.total_cost, 0.225);
}

#[test]
fn the_compaction_record_has_the_words_without_the_file_lists_and_the_headings() {
    let (recs, _) = read_session(&fixture("main.jsonl")).unwrap();
    let c = recs[11].compaction.as_ref().expect("a compaction record");
    assert_eq!(c.words, 32);
    assert_eq!(c.headings, 6);
    assert_eq!(c.first_kept_entry_id.as_deref(), Some("a3"));
    assert_eq!(c.tokens_before, Some(1_340.0));
    assert!(c.from_hook);
    assert_eq!(c.summary_source.as_deref(), Some("cache"));
    assert_eq!(c.style.as_deref(), Some("plain"));
    assert_eq!(c.cached_attempt_reason, None);
    let usage = recs[11].usage.as_ref().expect("the usage of the summary");
    assert_eq!(
        (usage.input, usage.output, usage.cache_read),
        (5.0, 300.0, 1_000.0)
    );
}

#[test]
fn the_tool_call_keeps_the_keep_text_and_the_read_call_keeps_the_path() {
    let (recs, _) = read_session(&fixture("main.jsonl")).unwrap();
    let read = &recs[3].tool_calls[0];
    assert_eq!(
        (
            read.name.as_str(),
            read.path.as_deref(),
            read.keep.as_deref()
        ),
        ("read", Some("src/a.ts"), None)
    );
    let compact = &recs[9].tool_calls[0];
    assert_eq!(compact.keep.as_deref(), Some("keep src/a.ts and the plan"));
    let read_result = recs[4].tool_result.as_ref().unwrap();
    assert_eq!(
        (read_result.text_len, read_result.text.as_deref()),
        (40, None)
    );
    let compact_result = recs[10].tool_result.as_ref().unwrap();
    assert_eq!(compact_result.text.as_deref(), Some("Compaction planned."));
    assert_eq!(
        recs[5].note_text.as_deref(),
        Some("Context note: the context has 1,100 tokens, 1% of the window.")
    );
}
