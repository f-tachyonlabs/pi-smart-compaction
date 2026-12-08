use std::path::{Path, PathBuf};
use std::process::Command;

use pi_compaction_measure::output::{prune_json, prune_text};
use pi_compaction_measure::prune::{report, windows, SessionPrune, Window};
use pi_compaction_measure::reader::{
    read_session, CompactionRec, PruneItemRec, PruneRec, Rec, Usage, ARM_TYPE, PRUNE_TYPE,
};

fn fixture() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/prune.jsonl")
}

fn recs() -> Vec<Rec> {
    let (recs, skipped) = read_session(&fixture()).unwrap();
    assert_eq!(skipped, 0);
    recs
}

/// The ids of the requests of a window.
fn ids(recs: &[Rec], w: &Window) -> Vec<String> {
    w.requests
        .iter()
        .map(|&i| recs[i].id.clone().unwrap())
        .collect()
}

fn close(actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() < 1e-9,
        "{actual} is not {expected}"
    );
}

fn fixture_report() -> pi_compaction_measure::prune::PruneReport {
    report(&[SessionPrune::new(recs(), 0, |_| true)])
}

#[test]
fn windows_the_sibling_entry_counts_in_window_c1_not_c2() {
    let recs = recs();
    let w = windows(&recs, 0);
    let keys: Vec<&str> = w.iter().map(|w| w.key.as_str()).collect();
    assert_eq!(keys, ["root", "C1", "C2"]);
    assert_eq!(ids(&recs, &w[0]), ["a0", "a0b", "a1", "a2", "a3"]);
    // a8 is after C2 in the file, but its parent is a6 in window C1 (oracle O8).
    assert_eq!(ids(&recs, &w[1]), ["a4", "a5", "a6", "a8"]);
    assert_eq!(ids(&recs, &w[2]), ["a9", "a10", "a11", "a12"]);
    assert!(w.iter().all(|w| w.session == 0));
    assert_eq!(w[0].first_time.as_deref(), Some("2026-12-06T09:00:00.000Z"));
    assert_eq!(w[1].first_time.as_deref(), Some("2026-12-06T09:06:00.000Z"));
    assert_eq!(w[2].first_time.as_deref(), Some("2026-12-06T09:10:00.000Z"));
    // The warm ping w1 is in window root.
    assert_eq!(w[0].warm_pings.len(), 1);
    assert!(w[1].warm_pings.is_empty() && w[2].warm_pings.is_empty());
}

#[test]
fn windows_the_arms_are_on_on_off() {
    let recs = recs();
    let w = windows(&recs, 0);
    let arms: Vec<(&str, &str, &str)> = w
        .iter()
        .map(|w| {
            let a = w.arm.as_ref().unwrap();
            (a.arm.as_str(), a.mode.as_str(), a.trigger.as_str())
        })
        .collect();
    assert_eq!(
        arms,
        [
            ("on", "test", "on"),
            ("on", "test", "on"),
            ("off", "test", "on")
        ]
    );
    // Without the arm records, each window has no arm.
    let without: Vec<Rec> = recs.into_iter().filter(|r| r.arm.is_none()).collect();
    let w = windows(&without, 0);
    assert_eq!(w.len(), 3);
    assert!(w.iter().all(|w| w.arm.is_none()));
}

#[test]
fn the_window_table_has_the_fixture_values() {
    let r = fixture_report();
    assert_eq!(r.sessions, 1);
    assert_eq!(r.windows, 3);
    let rows: Vec<&str> = r.rows.iter().map(|x| x.arm).collect();
    assert_eq!(rows, ["on", "off", "none"]);
    let on = &r.rows[0];
    assert_eq!((on.windows, on.requests), (2, 9));
    // (24,010 + 24,210 + 24,240 + 25,640 + 27,040 + 30,000 + 30,110 + 31,510 + 30,410) / 9
    close(on.mean_context.unwrap(), 247_170.0 / 9.0);
    // root: 0.15105 + 0.0138 + 0.0133375 + 0.021665 + 0.022115; C1: 0.171045 + 0.016175 + 0.02435 + 0.017475
    close(on.request_cost, 0.451_012_5);
    close(on.warm_cost, 0.013_545);
    let off = &r.rows[1];
    assert_eq!((off.windows, off.requests), (1, 4));
    // (30,010 + 30,120 + 31,520 + 31,530) / 4
    close(off.mean_context.unwrap(), 30_795.0);
    // 0.17105 + 0.01643 + 0.024355 + 0.1803
    close(off.request_cost, 0.392_135);
    close(off.warm_cost, 0.0);
    let none = &r.rows[2];
    assert_eq!(
        (none.windows, none.requests, none.mean_context),
        (0, 0, None)
    );
}

#[test]
fn cold_requests_by_cause() {
    let r = fixture_report();
    // a4 (first request after C1) and a9 (first request after C2).
    assert_eq!(r.cold.post_compaction.count, 2);
    close(r.cold.post_compaction.cost, 0.171_045 + 0.171_05);
    // a12: 602 s after a11, with no warm ping between.
    assert_eq!(r.cold.idle.count, 1);
    close(r.cold.idle.cost, 0.1803);
    // a0: the first request of the session.
    assert_eq!(r.cold.other.count, 1);
    close(r.cold.other.cost, 0.151_05);
}

#[test]
fn prunes_and_shadow_records() {
    let r = fixture_report();
    assert_eq!(
        (r.prunes.records, r.prunes.items, r.prunes.chars),
        (1, 1, 3_000)
    );
    assert_eq!((r.prunes.compaction, r.prunes.idle), (1, 0));
    assert_eq!((r.shadow.records, r.shadow.items), (1, 1));
    // The prune events: the request is the nearest assistant ancestor of the record.
    let recs = recs();
    let s = SessionPrune::new(recs.clone(), 0, |_| true);
    let events: Vec<(usize, &str, &str)> = s
        .events
        .iter()
        .map(|e| {
            (
                e.window,
                recs[e.record].id.as_deref().unwrap(),
                recs[e.request.unwrap()].id.as_deref().unwrap(),
            )
        })
        .collect();
    assert_eq!(events, [(1, "p1", "a4"), (2, "p2", "a9")]);
}

#[test]
fn the_reader_reads_the_prune_entries() {
    let recs = recs();
    let by_id = |id: &str| recs.iter().find(|r| r.id.as_deref() == Some(id)).unwrap();
    let p1 = by_id("p1").prune.clone().unwrap();
    assert!(p1.applied);
    assert_eq!(
        (p1.trigger.as_str(), p1.arm.as_str(), p1.idle_seconds),
        ("compaction", "on", None)
    );
    close(p1.chars_per_token, 2.2);
    assert_eq!(p1.items.len(), 1);
    let item = &p1.items[0];
    assert_eq!(
        (
            item.entry_id.as_str(),
            item.tool_call_id.as_str(),
            item.tool.as_str()
        ),
        ("t1", "toolu_r1", "read")
    );
    close(item.chars, 3_000.0);
    assert!(!by_id("p2").prune.as_ref().unwrap().applied);
    let edit = by_id("e1").edit.clone().unwrap();
    assert_eq!((edit.target_id.as_str(), edit.own_stub), ("t1", true));
    assert_eq!(by_id("a5").tool_calls[0].recall_id.as_deref(), Some("t1"));
    assert_eq!(by_id("a2").tool_calls[0].command.as_deref(), Some("make"));
    assert_eq!(by_id("a1").tool_calls[0].command, None);
    assert_eq!(by_id("a5").parent_id.as_deref(), Some("e1"));
    assert_eq!(by_id("a4").message_time_ms, Some(1_796_547_971_000.0));
    let u = by_id("a4").usage.clone().unwrap();
    close(u.cost_cache_write, 0.168_75);
    close(u.cost_cache_read, 0.001_495);
}

#[test]
fn a_bad_field_makes_the_record_missing() {
    let dir = std::env::temp_dir().join(format!("pcm-prune-bad-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("bad.jsonl");
    let lines = [
        format!(
            r#"{{"type":"custom","customType":"{PRUNE_TYPE}","id":"p","data":{{"applied":"yes","trigger":"compaction","arm":"on","items":[],"charsPerToken":2.2}}}}"#
        ),
        format!(
            r#"{{"type":"custom","customType":"{ARM_TYPE}","id":"r","data":{{"arm":"on","mode":3,"trigger":"on"}}}}"#
        ),
        r#"{"type":"context_edit","id":"e","targetId":7,"replacement":{"content":"x"}}"#.to_owned(),
        r#"{"type":"context_edit","id":"f","targetId":"t","replacement":{"content":"other text"}}"#
            .to_owned(),
    ];
    std::fs::write(&file, lines.join("\n")).unwrap();
    let (recs, _) = read_session(&file).unwrap();
    assert_eq!(recs[0].prune, None);
    assert_eq!(recs[1].arm, None);
    assert_eq!(recs[2].edit, None);
    let edit = recs[3].edit.clone().unwrap();
    assert_eq!((edit.target_id.as_str(), edit.own_stub), ("t", false));
}

fn request(id: &str, u: Usage) -> Rec {
    Rec {
        entry_type: "message".to_owned(),
        id: Some(id.to_owned()),
        role: Some("assistant".to_owned()),
        usage: Some(u),
        ..Rec::default()
    }
}

fn prune_record(id: &str) -> Rec {
    Rec {
        entry_type: "custom".to_owned(),
        id: Some(id.to_owned()),
        custom_type: Some(PRUNE_TYPE.to_owned()),
        prune: Some(PruneRec {
            applied: true,
            trigger: "idle".to_owned(),
            idle_seconds: Some(400.0),
            arm: "on".to_owned(),
            items: vec![PruneItemRec {
                entry_id: "t".to_owned(),
                tool_call_id: "c".to_owned(),
                tool: "bash".to_owned(),
                chars: 2_500.0,
            }],
            chars_per_token: 2.2,
        }),
        ..Rec::default()
    }
}

#[test]
fn wrong_cold_guesses_use_the_cache_write() {
    // The fixture: both prune requests (a4, a9) write about 90% of the context.
    let r = fixture_report();
    assert_eq!((r.wrong_guesses, r.prune_requests), (0, 2));
    // A prune request that reads 30% and writes 40% of the context: a wrong guess (oracle O3).
    let u = Usage {
        input: 300.0,
        cache_read: 300.0,
        cache_write: 400.0,
        ..Usage::default()
    };
    let recs = vec![request("q", u), prune_record("p")];
    let r = report(&[SessionPrune::new(recs, 0, |_| true)]);
    assert_eq!((r.wrong_guesses, r.prune_requests), (1, 1));
    assert_eq!((r.prunes.records, r.prunes.idle), (1, 1));
}

#[test]
fn a_session_without_parent_ids_uses_the_file_order() {
    // A request has a usage of more than 0 tokens (the good-request rule).
    let u = Usage {
        input: 10.0,
        ..Usage::default()
    };
    let compaction = Rec {
        entry_type: "compaction".to_owned(),
        id: Some("K".to_owned()),
        compaction: Some(CompactionRec::default()),
        ..Rec::default()
    };
    let recs = vec![
        request("x1", u.clone()),
        request("x2", u.clone()),
        compaction,
        request("x3", u.clone()),
    ];
    let w = windows(&recs, 4);
    let keys: Vec<&str> = w.iter().map(|w| w.key.as_str()).collect();
    assert_eq!(keys, ["root", "K"]);
    assert_eq!(w[0].requests, [0, 1]);
    assert_eq!(w[1].requests, [3]);
    assert_eq!(w[1].session, 4);
}

#[test]
fn the_text_starts_with_the_lines_of_the_report() {
    let text = prune_text(&fixture_report());
    let expected = "\
Prune report: 1 sessions, 3 windows (on 2, off 1, none 0).

Arm   Windows  Requests  Mean context  Request cost  Warm-ping cost
on          2         9        27,463         $0.45           $0.01
off         1         4        30,795         $0.39           $0.00
none        0         0             -         $0.00           $0.00

Cold requests: post-compaction 2 ($0.34), idle 1 ($0.18), other 1 ($0.15). Idle means more than 330 s since the last request or warm ping.
Prunes: 1 records, 1 items, 3,000 characters (compaction 1, idle 0). Shadow: 1 records, 1 items.
Wrong cold guesses: 0 of 2 prune requests (cache write below 50% of the context).
";
    assert!(text.starts_with(expected), "{text}");
    let json = prune_json(&fixture_report());
    assert_eq!(json["windows"]["count"], 3);
    assert_eq!(json["wrongGuesses"]["count"], 0);
    assert_eq!(json["wrongGuesses"]["of"], 2);
    assert_eq!(json["prunes"]["characters"], 3_000);
}

fn run(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_pi-compaction-measure"))
        .args(args)
        .env_remove("PI_CODING_AGENT_DIR")
        .env_remove("PI_CODING_AGENT_SESSION_DIR")
        .output()
        .expect("the binary runs")
}

fn path(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

#[test]
fn cli_prune_gives_the_report_and_the_run_without_prune_gives_the_table() {
    let file = path(&fixture());
    let out = run(&["--prune", &file]);
    assert_eq!(out.status.code(), Some(0));
    let stdout = String::from_utf8(out.stdout).unwrap();
    assert!(
        stdout.starts_with("Prune report: 1 sessions, 3 windows (on 2, off 1, none 0).\n"),
        "{stdout}"
    );
    assert!(!stdout.contains("Group"), "{stdout}");
    let table = String::from_utf8(run(&[&file]).stdout).unwrap();
    assert!(
        table.starts_with("Sessions: 1 file in the given paths. Compactions: 2."),
        "{table}"
    );
    // --since and --until select the windows by the time of their first entry.
    let late = String::from_utf8(run(&["--prune", "--since", "2026-12-07", &file]).stdout).unwrap();
    assert!(
        late.starts_with("Prune report: 1 sessions, 0 windows (on 0, off 0, none 0).\n"),
        "{late}"
    );
    let day = String::from_utf8(
        run(&[
            "--prune",
            "--since",
            "2026-12-06",
            "--until",
            "2026-12-06",
            &file,
        ])
        .stdout,
    )
    .unwrap();
    assert!(
        day.starts_with("Prune report: 1 sessions, 3 windows"),
        "{day}"
    );
    // --prune --json: one JSON object.
    let json = run(&["--prune", "--json", &file]);
    let value: serde_json::Value = serde_json::from_slice(&json.stdout).unwrap();
    assert_eq!(value["windows"]["count"], 3);
}

#[test]
fn the_compaction_values_have_the_compaction_id() {
    let c = pi_compaction_measure::compaction::compaction_values(&recs());
    let ids: Vec<Option<&str>> = c.iter().map(|c| c.id.as_deref()).collect();
    assert_eq!(ids, [Some("C1"), Some("C2")]);
}
