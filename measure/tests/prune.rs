use std::path::{Path, PathBuf};
use std::process::Command;

use pi_compaction_measure::output::{prune_json, prune_text, verdicts};
use pi_compaction_measure::prune::{
    arm_check, arm_rows, bootstrap, carried_stubs, lost_warming, price_per_token, report, reuse,
    reuse_items, saving, windows, ArmCheck, Carried, LostWarming, NoArmCheck, Reuse, Saving,
    SessionPrune, Window,
};
use pi_compaction_measure::reader::{
    read_session, ArmRec, CompactionRec, EditRec, PruneItemRec, PruneRec, Rec, ToolCall,
    ToolResult, Usage, ARM_TYPE, PRUNE_TYPE, RECALL_TOOL,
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
    // A prune request that reads 60% and writes 30% of the context: a wrong guess (oracle O3). A read share of 50% or
    // more, and a write share below 50%, is neither cold enough nor warm enough.
    let u = Usage {
        input: 100.0,
        cache_read: 600.0,
        cache_write: 300.0,
        ..Usage::default()
    };
    let recs = vec![request("q", u), prune_record("p")];
    let r = report(&[SessionPrune::new(recs, 0, |_| true)]);
    assert_eq!((r.wrong_guesses, r.prune_requests), (1, 1));
    assert_eq!((r.prunes.records, r.prunes.idle), (1, 1));
}

#[test]
fn wrong_cold_guesses_a_provider_that_reports_no_cache_write() {
    // Venice and Gemini report the whole prompt as plain input when it is cold, and a cache read when it is warm. They
    // report no cache write at all.
    let cold = Usage {
        input: 1_000.0,
        ..Usage::default()
    };
    let recs = vec![request("q", cold), prune_record("p")];
    let r = report(&[SessionPrune::new(recs, 0, |_| true)]);
    assert_eq!((r.wrong_guesses, r.prune_requests), (0, 1));

    let warm = Usage {
        input: 10.0,
        cache_read: 990.0,
        ..Usage::default()
    };
    let recs = vec![request("q", warm), prune_record("p")];
    let r = report(&[SessionPrune::new(recs, 0, |_| true)]);
    assert_eq!((r.wrong_guesses, r.prune_requests), (1, 1));
}

#[test]
fn wrong_cold_guesses_an_aborted_request_carries_the_stubs() {
    // The aborted request sent the stubbed prompt and paid the cache write, so it is the prune request of the record.
    // The warm retry after it is not.
    let u = Usage {
        input: 100.0,
        cache_write: 900.0,
        ..Usage::default()
    };
    let mut aborted = request("q", u);
    aborted.stop_reason = Some("aborted".to_owned());
    let retry = Usage {
        input: 10.0,
        cache_read: 990.0,
        ..Usage::default()
    };
    let recs = vec![aborted, request("r", retry), prune_record("p")];
    let r = report(&[SessionPrune::new(recs, 0, |_| true)]);
    assert_eq!((r.wrong_guesses, r.prune_requests), (0, 1));
}

#[test]
fn price_per_token_a_provider_without_cache_write_uses_the_input_price() {
    let u = Usage {
        input: 1_000.0,
        cost_input: 0.001,
        ..Usage::default()
    };
    // The cold request, and the first stubbed request (first): both pay the input price.
    close(price_per_token(&u, true), 1e-6);
    close(price_per_token(&u, false), 1e-6);
    let warm = Usage {
        input: 10.0,
        cache_read: 990.0,
        cost_cache_read: 0.000_099,
        ..Usage::default()
    };
    close(price_per_token(&warm, false), 1e-7);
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
Wrong cold guesses: 0 of 2 prune requests (a cache write below 50% and a cache read of 50% or more of the context).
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

// Task 9: re-use, shadow, carried stubs, lost warming, arm rows.

/// A message entry with an id and a parent.
fn entry(id: &str, parent: Option<&str>) -> Rec {
    Rec {
        entry_type: "message".to_owned(),
        id: Some(id.to_owned()),
        parent_id: parent.map(str::to_owned),
        parent_null: parent.is_none(),
        ..Rec::default()
    }
}

/// A good request at a message time in seconds, with a usage of 100 tokens and the cache write `write`.
fn ask(id: &str, parent: Option<&str>, seconds: f64, write: f64, calls: Vec<ToolCall>) -> Rec {
    Rec {
        role: Some("assistant".to_owned()),
        stop_reason: Some(if calls.is_empty() { "stop" } else { "toolUse" }.to_owned()),
        message_time_ms: Some(seconds * 1000.0),
        timestamp: Some(format!(
            "1970-01-01T00:{:02}:{:02}.000Z",
            seconds as u64 / 60,
            seconds as u64 % 60
        )),
        usage: Some(Usage {
            input: 10.0,
            cache_read: 100.0 - write,
            cache_write: write,
            cost: 0.01,
            cost_cache_write: write / 1_000.0,
            ..Usage::default()
        }),
        tool_calls: calls,
        ..entry(id, parent)
    }
}

fn call(id: &str, name: &str) -> ToolCall {
    ToolCall {
        id: Some(id.to_owned()),
        name: name.to_owned(),
        ..ToolCall::default()
    }
}

fn bash_call(id: &str, command: &str) -> ToolCall {
    ToolCall {
        command: Some(command.to_owned()),
        ..call(id, "bash")
    }
}

fn read_call(id: &str, path: &str) -> ToolCall {
    ToolCall {
        path: Some(path.to_owned()),
        ..call(id, "read")
    }
}

fn recall_call(id: &str, target: &str) -> ToolCall {
    ToolCall {
        recall_id: Some(target.to_owned()),
        ..call(id, RECALL_TOOL)
    }
}

fn result(id: &str, parent: &str, call_id: &str, chars: usize) -> Rec {
    Rec {
        role: Some("toolResult".to_owned()),
        tool_result: Some(ToolResult {
            tool_call_id: Some(call_id.to_owned()),
            text_len: chars,
            ..ToolResult::default()
        }),
        ..entry(id, Some(parent))
    }
}

fn arm_record(id: &str, parent: &str, arm: &str, mode: &str) -> Rec {
    Rec {
        entry_type: "custom".to_owned(),
        custom_type: Some(ARM_TYPE.to_owned()),
        arm: Some(ArmRec {
            arm: arm.to_owned(),
            mode: mode.to_owned(),
            trigger: "on".to_owned(),
        }),
        ..entry(id, Some(parent))
    }
}

/// A prune record with items (entry id, tool call id, tool), 3,000 characters each.
fn prune_of(id: &str, parent: &str, applied: bool, items: &[(&str, &str, &str)]) -> Rec {
    Rec {
        entry_type: "custom".to_owned(),
        custom_type: Some(PRUNE_TYPE.to_owned()),
        prune: Some(PruneRec {
            applied,
            trigger: "compaction".to_owned(),
            idle_seconds: None,
            arm: if applied { "on" } else { "off" }.to_owned(),
            items: items
                .iter()
                .map(|(e, c, t)| PruneItemRec {
                    entry_id: (*e).to_owned(),
                    tool_call_id: (*c).to_owned(),
                    tool: (*t).to_owned(),
                    chars: 3_000.0,
                })
                .collect(),
            chars_per_token: 2.2,
        }),
        ..entry(id, Some(parent))
    }
}

fn compaction_at(id: &str, parent: &str, first_kept: &str) -> Rec {
    Rec {
        entry_type: "compaction".to_owned(),
        compaction: Some(CompactionRec {
            first_kept_entry_id: Some(first_kept.to_owned()),
            ..CompactionRec::default()
        }),
        ..entry(id, Some(parent))
    }
}

fn edit_of(id: &str, parent: &str, target: &str) -> Rec {
    Rec {
        entry_type: "context_edit".to_owned(),
        edit: Some(EditRec {
            target_id: target.to_owned(),
            own_stub: true,
        }),
        ..entry(id, Some(parent))
    }
}

fn warm_ping(id: &str, parent: &str, time: &str) -> Rec {
    Rec {
        entry_type: "usage".to_owned(),
        usage_kind: Some("cache_warm".to_owned()),
        timestamp: Some(time.to_owned()),
        usage: Some(Usage::default()),
        ..entry(id, Some(parent))
    }
}

fn session(recs: Vec<Rec>) -> SessionPrune {
    SessionPrune::new(recs, 0, |_| true)
}

#[test]
fn reuse_the_recall_in_window_c1_counts_for_the_applied_item() {
    let s = session(recs());
    let (applied, _) = reuse(std::slice::from_ref(&s));
    assert_eq!(
        applied,
        Reuse {
            items: 1,
            reused: 1
        }
    );
    let items = reuse_items(&s);
    let item = items.iter().find(|i| i.applied).unwrap();
    assert_eq!(item.entry_id, "t1");
    close(item.chars, 3_000.0);
    close(item.chars_per_token, 2.2);
    // The first re-use event: the recall_output call of a5, with the 3,000-character result t5.
    let event = item.event.as_ref().unwrap();
    assert_eq!(s.recs[event.request].id.as_deref(), Some("a5"));
    assert_eq!(event.tool, RECALL_TOOL);
    assert_eq!(event.result_chars, Some(3_000));
}

#[test]
fn reuse_the_bash_make_in_window_c2_counts_for_the_shadow_item() {
    let s = session(recs());
    let (_, shadow) = reuse(std::slice::from_ref(&s));
    assert_eq!(
        shadow,
        Reuse {
            items: 1,
            reused: 1
        }
    );
    let items = reuse_items(&s);
    let item = items.iter().find(|i| !i.applied).unwrap();
    assert_eq!(item.entry_id, "t2");
    let event = item.event.as_ref().unwrap();
    assert_eq!(s.recs[event.request].id.as_deref(), Some("a10"));
    assert_eq!(
        (event.tool.as_str(), event.result_chars),
        ("bash", Some(3_000))
    );
    let r = fixture_report();
    assert_eq!(
        r.reuse_applied,
        Reuse {
            items: 1,
            reused: 1
        }
    );
    assert_eq!(
        r.reuse_shadow,
        Reuse {
            items: 1,
            reused: 1
        }
    );
}

#[test]
fn reuse_a_reuse_in_the_first_stubbed_request_counts() {
    // Oracle O7: the prune request q itself has the recall_output call, before the record p at its turn_end.
    let recs = vec![
        ask("a", None, 0.0, 90.0, vec![read_call("c1", "src/x.ts")]),
        result("t", "a", "c1", 3_000),
        compaction_at("K", "t", "a"),
        ask("q", Some("K"), 10.0, 90.0, vec![recall_call("c2", "t")]),
        result("r", "q", "c2", 3_000),
        prune_of("p", "r", true, &[("t", "c1", "read")]),
        ask("b", Some("p"), 20.0, 1.0, vec![]),
    ];
    let s = session(recs);
    let (applied, _) = reuse(std::slice::from_ref(&s));
    assert_eq!(
        applied,
        Reuse {
            items: 1,
            reused: 1
        }
    );
    let event = reuse_items(&s)[0].event.clone().unwrap();
    assert_eq!(s.recs[event.request].id.as_deref(), Some("q"));
    assert_eq!(event.result_chars, Some(3_000));
}

#[test]
fn reuse_a_read_of_the_path_counts_and_other_branches_and_requests_before_do_not() {
    let recs = vec![
        ask("a", None, 0.0, 90.0, vec![read_call("c1", "src/x.ts")]),
        result("t", "a", "c1", 3_000),
        compaction_at("K", "t", "a"),
        ask("q", Some("K"), 10.0, 90.0, vec![]),
        prune_of("p", "q", true, &[("t", "c1", "read")]),
        // A sibling branch from the compaction: not a descendant of the prune request.
        ask(
            "x",
            Some("K"),
            15.0,
            90.0,
            vec![read_call("c3", "src/x.ts")],
        ),
        ask(
            "b",
            Some("p"),
            20.0,
            1.0,
            vec![read_call("c2", "src/other.ts")],
        ),
        ask("d", Some("b"), 30.0, 1.0, vec![read_call("c4", "src/x.ts")]),
    ];
    let s = session(recs);
    let items = reuse_items(&s);
    let event = items[0].event.clone().unwrap();
    assert_eq!(s.recs[event.request].id.as_deref(), Some("d"));
    assert_eq!((event.tool.as_str(), event.result_chars), ("read", None));
    // Without the read of d: no re-use.
    let recs: Vec<Rec> = s
        .recs
        .iter()
        .filter(|r| r.id.as_deref() != Some("d"))
        .cloned()
        .collect();
    assert_eq!(
        reuse(&[session(recs)]).0,
        Reuse {
            items: 1,
            reused: 0
        }
    );
}

#[test]
fn shadow_the_same_item_at_two_cold_points_counts_one_time() {
    // Oracle O10: the shadow item t is in the records of 2 cold points of the same window.
    let recs = vec![
        ask("a", None, 0.0, 90.0, vec![bash_call("c1", "make")]),
        result("t", "a", "c1", 3_000),
        compaction_at("K", "t", "a"),
        ask("q", Some("K"), 10.0, 90.0, vec![]),
        prune_of("p", "q", false, &[("t", "c1", "bash")]),
        ask("q2", Some("p"), 1_000.0, 90.0, vec![]),
        prune_of("p2", "q2", false, &[("t", "c1", "bash")]),
        ask("b", Some("p2"), 1_010.0, 1.0, vec![bash_call("c2", "make")]),
    ];
    let s = session(recs);
    let (_, shadow) = reuse(std::slice::from_ref(&s));
    assert_eq!(
        shadow,
        Reuse {
            items: 1,
            reused: 1
        }
    );
    let items = reuse_items(&s);
    assert_eq!(items.len(), 1);
    // The item counts from its first selection p.
    assert_eq!(s.recs[items[0].record].id.as_deref(), Some("p"));
    // The Prunes line still counts the 2 records.
    let r = report(&[s]);
    assert_eq!((r.shadow.records, r.shadow.items), (2, 2));
    assert_eq!(
        r.reuse_shadow,
        Reuse {
            items: 1,
            reused: 1
        }
    );
}

#[test]
fn carried_window_c2_inherits_1_stub_from_an_on_window() {
    let s = session(recs());
    let keys: Vec<&str> = s.windows.iter().map(|w| w.key.as_str()).collect();
    assert_eq!(keys, ["root", "C1", "C2"]);
    assert!(carried_stubs(&s, 0).is_empty());
    assert!(carried_stubs(&s, 1).is_empty());
    let stubs = carried_stubs(&s, 2);
    assert_eq!(stubs.len(), 1);
    assert_eq!(s.recs[stubs[0].target].id.as_deref(), Some("t1"));
    assert_eq!(s.recs[stubs[0].edit].id.as_deref(), Some("e1"));
    assert_eq!(stubs[0].from, "on");
    assert_eq!(
        fixture_report().carried,
        Carried {
            windows: 1,
            stubs: 1,
            from_on: 1,
            from_off: 0
        }
    );
}

#[test]
fn carried_an_edit_of_an_entry_before_the_kept_part_is_not_carried() {
    let recs = vec![
        ask("a", None, 0.0, 90.0, vec![read_call("c1", "src/x.ts")]),
        result("t", "a", "c1", 3_000),
        arm_record("r", "t", "off", "test"),
        ask("b", Some("r"), 10.0, 1.0, vec![]),
        edit_of("e", "b", "t"),
        ask("d", Some("e"), 20.0, 1.0, vec![]),
        // K keeps only d: the edit of t is not in the kept part.
        compaction_at("K", "d", "d"),
        ask("f", Some("K"), 30.0, 90.0, vec![]),
        // L keeps t (first kept a): the stub of t, from an off window, is in the kept part.
        compaction_at("L", "d", "a"),
        ask("g", Some("L"), 40.0, 90.0, vec![]),
    ];
    let s = session(recs);
    let keys: Vec<&str> = s.windows.iter().map(|w| w.key.as_str()).collect();
    assert_eq!(keys, ["root", "K", "L"]);
    assert!(carried_stubs(&s, 1).is_empty());
    let stubs = carried_stubs(&s, 2);
    assert_eq!(stubs.len(), 1);
    assert_eq!(stubs[0].from, "off");
    assert_eq!(
        report(&[s]).carried,
        Carried {
            windows: 1,
            stubs: 1,
            from_on: 0,
            from_off: 1
        }
    );
}

#[test]
fn the_arm_check_also_runs_without_the_windows_with_carried_stubs() {
    let s = session(recs());
    let all = arm_rows(std::slice::from_ref(&s), false);
    assert_eq!((all[0].windows, all[1].windows), (2, 1));
    // Window C2 (off) starts with the stub of t1, so the rows without carried stubs have no off window.
    let without = arm_rows(std::slice::from_ref(&s), true);
    assert_eq!(
        (without[0].arm, without[0].windows, without[0].requests),
        ("on", 2, 9)
    );
    assert_eq!(
        (without[1].arm, without[1].windows, without[1].requests),
        ("off", 0, 0)
    );
    assert_eq!(without[1].cost_per_request, None);
}

#[test]
fn lost_warming_one_gap_in_the_off_window_with_the_cache_write_cost_of_the_next_request() {
    let s = session(recs());
    // a11 (final answer, entry time 09:10:33) then a12 (message time 09:20:33): 600 s, no warm ping.
    let lost = lost_warming(&s, 2);
    assert_eq!(lost.gaps, 1);
    close(lost.cost, 0.178_25);
    // Window C1: a6 then a8 is 2,315 s, more than 1,800 s. Window root: no next request after a3 in the window.
    assert_eq!(lost_warming(&s, 0), LostWarming::default());
    assert_eq!(lost_warming(&s, 1), LostWarming::default());
    let r = fixture_report();
    assert_eq!(r.arms[0].lost_warming, LostWarming::default());
    assert_eq!(r.arms[1].lost_warming.gaps, 1);
    close(r.arms[1].lost_warming.cost, 0.178_25);
}

#[test]
fn lost_warming_a_gap_of_1801_s_or_with_a_warm_ping_is_not_lost() {
    let gap = |next: f64, ping: bool| {
        let mut recs = vec![
            ask("a", None, 0.0, 90.0, vec![]),
            ask("b", Some("a"), 10.0, 1.0, vec![]),
        ];
        let mut parent = "b";
        if ping {
            recs.push(warm_ping("w", "b", "1970-01-01T00:04:40.000Z"));
            parent = "w";
        }
        recs.push(entry("u", Some(parent)));
        recs.push(ask("c", Some("u"), next, 90.0, vec![]));
        lost_warming(&session(recs), 0)
    };
    // The final answer b has the entry time 00:00:10 (10 s).
    assert_eq!(gap(10.0 + 600.0, false).gaps, 1);
    close(gap(10.0 + 600.0, false).cost, 0.09);
    assert_eq!(gap(10.0 + 1_800.0, false).gaps, 1);
    assert_eq!(gap(10.0 + 1_801.0, false), LostWarming::default());
    assert_eq!(gap(10.0 + 330.0, false), LostWarming::default());
    assert_eq!(gap(10.0 + 600.0, true), LostWarming::default());
}

#[test]
fn arm_rows_only_test_mode_windows_the_values_of_the_fixture() {
    let r = fixture_report();
    assert_eq!(r.arms.len(), 2);
    let on = &r.arms[0];
    assert_eq!((on.arm, on.windows, on.requests), ("on", 2, 9));
    // (0.15105 + 0.0138 + 0.0133375 + 0.021665 + 0.022115 + 0.171045 + 0.016175 + 0.02435 + 0.017475) / 9
    close(on.cost_per_request.unwrap(), 0.451_012_5 / 9.0);
    close(on.mean_context.unwrap(), 247_170.0 / 9.0);
    close(on.requests_per_window.unwrap(), 4.5);
    // Only C1 has compaction values: 0 re-read calls in a window of 3 assistant messages (a4, a5, a6).
    close(on.rereads_per_100.unwrap(), 0.0);
    // 1 recall_output call (a5) in 9 requests.
    close(on.recalls_per_100.unwrap(), 100.0 / 9.0);
    let off = &r.arms[1];
    assert_eq!((off.arm, off.windows, off.requests), ("off", 1, 4));
    close(off.cost_per_request.unwrap(), 0.392_135 / 4.0);
    close(off.mean_context.unwrap(), 30_795.0);
    close(off.requests_per_window.unwrap(), 4.0);
    close(off.rereads_per_100.unwrap(), 0.0);
    close(off.recalls_per_100.unwrap(), 0.0);

    // With mode "on" in the arm record of C1, only the root window is an on window of test mode.
    let mut recs = recs();
    for rec in recs.iter_mut().filter(|r| r.id.as_deref() == Some("arm1")) {
        rec.arm.as_mut().unwrap().mode = "on".to_owned();
    }
    let r = report(&[session(recs)]);
    assert_eq!((r.arms[0].windows, r.arms[0].requests), (1, 5));
    // The root window has no compaction, so no re-read value exists.
    assert_eq!(r.arms[0].rereads_per_100, None);
    close(r.arms[0].recalls_per_100.unwrap(), 0.0);
    // The window table counts all modes.
    assert_eq!(r.rows[0].windows, 2);
}

#[test]
fn arm_rows_the_rereads_come_from_the_compaction_of_the_window() {
    // a reads x.ts, K keeps only b, and c reads x.ts again: 1 re-read in a window of 2 assistant messages.
    let recs = vec![
        ask("a", None, 0.0, 90.0, vec![read_call("c1", "x.ts")]),
        result("t", "a", "c1", 400),
        ask("b", Some("t"), 10.0, 1.0, vec![]),
        compaction_at("K", "b", "b"),
        arm_record("r", "K", "on", "test"),
        ask("c", Some("r"), 20.0, 90.0, vec![read_call("c2", "x.ts")]),
        result("t2", "c", "c2", 400),
        ask("d", Some("t2"), 30.0, 1.0, vec![]),
    ];
    let r = report(&[session(recs)]);
    assert_eq!((r.arms[0].windows, r.arms[0].requests), (1, 2));
    close(r.arms[0].rereads_per_100.unwrap(), 50.0);
    // The root window has no arm record, so it is in no arm row.
    assert_eq!(r.arms[1].windows, 0);
    assert_eq!(r.arms[1].rereads_per_100, None);
}

#[test]
fn the_text_has_the_reuse_carried_and_arm_lines_after_the_lines_of_task_8() {
    let text = prune_text(&fixture_report());
    let expected = "\
Wrong cold guesses: 0 of 2 prune requests (a cache write below 50% and a cache read of 50% or more of the context).
Re-use: applied 1 of 1 items (100.0%), shadow 1 of 1 items (100.0%).
Carried stubs: 1 windows start with 1 stubs from earlier windows (from on 1, from off 0).

Arm  Windows  Requests  Cost per request  Mean context  Requests per window  Re-reads per 100  Recalls per 100  Lost warming
on         2         9             $0.05        27,463                  4.5              0.00            11.11     0 ($0.00)
off        1         4             $0.10        30,795                  4.0              0.00             0.00     1 ($0.18)
";
    assert!(text.contains(expected), "{text}");
    // Without items and without test-mode windows: "-" for the values that do not exist.
    let empty = prune_text(&report(&[]));
    assert!(
        empty.contains("Re-use: applied 0 of 0 items (-), shadow 0 of 0 items (-).\n"),
        "{empty}"
    );
    assert!(
        empty.contains("\non         0         0                 -             -                    -                 -                -     0 ($0.00)\n"),
        "{empty}"
    );
    let json = prune_json(&fixture_report());
    assert_eq!(json["reuse"]["applied"]["reused"], 1);
    assert_eq!(json["reuse"]["shadow"]["items"], 1);
    assert_eq!(json["carried"]["fromOn"], 1);
    assert_eq!(json["lostWarming"]["off"]["gaps"], 1);
    assert_eq!(json["arms"][0]["arm"], "on");
    assert_eq!(json["arms"][1]["requests"], 4);
    assert_eq!(json["arms"][1]["reReadsPer100"], 0);
}

// Task 10: measured saving, arm check, verdict lines, JSON.

/// The 3,000 characters of the applied item t1 at 2.2 characters per token.
const T1_TOKENS: f64 = 3_000.0 / 2.2;

#[test]
fn saving_the_fixture_values() {
    let s = fixture_report().saving;
    assert_eq!(saving(&[session(recs())]), s);
    // Prune record p1, prune request a4. a4 and its later descendants in window C1: a4, a5, a6, a8.
    // a4 (the first stubbed request): cacheWrite cost / cacheWrite = 0.16875 / 27,000 = 0.00000625.
    // a5 (warm): cacheRead cost / cacheRead = 0.015 / 30,000 = 0.0000005.
    // a6 (warm): 0.01505 / 30,100 = 0.0000005. a8 (warm): 0.01505 / 30,100 = 0.0000005.
    // gross = 3,000 / 2.2 × (0.00000625 + 3 × 0.0000005) = 1,363.64 × 0.00000775 = 0.01056818...
    close(
        s.gross,
        T1_TOKENS * (0.168_75 / 27_000.0 + 0.015 / 30_000.0 + 2.0 * 0.015_05 / 30_100.0),
    );
    close(s.gross, 0.010_568_181_818_181_818);
    // C_applied: the first re-use of t1 is the recall of a5 with the 3,000-character result t5. The later requests on the
    // same descent are a6 and a8. a6 is the first request after the re-use: it sends the new result t5, so it pays the
    // cache-write price: cacheWrite cost / cacheWrite = 0.00875 / 1,400 = 0.00000625. a8 is warm (cache write 300 of the
    // context 30,410): cacheRead cost / cacheRead = 0.01505 / 30,100 = 0.0000005.
    // C_applied = 3,000 / 2.2 × (0.00000625 + 0.0000005) = 1,363.64 × 0.00000675 = 0.00920454...
    close(
        s.reuse_cost,
        T1_TOKENS * (0.008_75 / 1_400.0 + 0.015_05 / 30_100.0),
    );
    close(s.reuse_cost, 0.009_204_545_454_545_454);
    // The re-use shares: applied a = 1 of 1, shadow s = 1 of 1. extra = C_applied × max(0, (1 − 1) / 1) = 0.
    close(s.extra_reuse_cost, 0.0);
    // All arm records have trigger "on": no lost-warming term.
    close(s.lost_warming_cost, 0.0);
    // net = gross − extra − lost warming = 0.01056818.
    close(s.net, 0.010_568_181_818_181_818);
    // The request cost of the windows with an arm record (all 3): 0.4510125 + 0.392135 = 0.8431475.
    // share = 0.01056818 / 0.8431475 = 0.012534 (1.3%).
    close(s.share.unwrap(), 0.010_568_181_818_181_818 / 0.843_147_5);

    // Without the bash re-run of a10, the shadow share s is 0 of 1: extra = C_applied × (1 − 0) / 1 = 0.00920454...
    // net = 0.01056818 − 0.00920454 = 0.00136364. share = 0.00136364 / 0.8431475 = 0.0016173 (0.2%).
    let mut recs = recs();
    for rec in recs.iter_mut().filter(|r| r.id.as_deref() == Some("a10")) {
        rec.tool_calls[0].command = Some("ls".to_owned());
    }
    let s = report(&[session(recs)]).saving;
    close(s.extra_reuse_cost, 0.009_204_545_454_545_454);
    close(s.net, 0.010_568_181_818_181_818 - 0.009_204_545_454_545_454);
    close(
        s.net,
        T1_TOKENS
            * (0.168_75 / 27_000.0 - 0.008_75 / 1_400.0 + 0.015 / 30_000.0 + 0.015_05 / 30_100.0),
    );
    close(
        s.share.unwrap(),
        (0.010_568_181_818_181_818 - 0.009_204_545_454_545_454) / 0.843_147_5,
    );
}

#[test]
fn saving_the_first_stubbed_request_uses_the_cache_write_price() {
    // Oracle O12. The prune request q is warm (cache write 1 of 100), but it is the first request with the stub.
    let recs = vec![
        ask("a", None, 0.0, 90.0, vec![read_call("c1", "src/x.ts")]),
        result("t", "a", "c1", 3_000),
        compaction_at("K", "t", "a"),
        ask("q", Some("K"), 10.0, 1.0, vec![]),
        prune_of("p", "q", true, &[("t", "c1", "read")]),
    ];
    let s = report(&[session(recs.clone())]).saving;
    // gross = 3,000 / 2.2 × (cacheWrite cost 0.001 / cacheWrite 1) = 1.36363636.
    close(s.gross, T1_TOKENS * 0.001);
    let q = recs[3].usage.as_ref().unwrap();
    close(price_per_token(q, true), 0.001);
    // As a later request, q is warm: the cache-read price (cacheRead cost 0 / cacheRead 99).
    close(price_per_token(q, false), 0.0);
    // A cold later request uses the cache-write price.
    let a = recs[0].usage.as_ref().unwrap();
    close(price_per_token(a, false), 0.09 / 90.0);
    // A token count of 0 gives the price 0.
    assert_eq!(price_per_token(&Usage::default(), true), 0.0);
    assert_eq!(price_per_token(&Usage::default(), false), 0.0);
}

#[test]
fn saving_the_lost_warming_term_only_with_trigger_off() {
    // Oracle O13. With trigger "off" in the arm record of C2 (the window with the 600 s gap), the cost of the gap counts.
    let with_trigger = |ids: &[&str]| {
        let mut recs = recs();
        for rec in recs.iter_mut() {
            if ids.contains(&rec.id.as_deref().unwrap_or("")) {
                rec.arm.as_mut().unwrap().trigger = "off".to_owned();
            }
        }
        report(&[session(recs)]).saving
    };
    let s = with_trigger(&["arm2"]);
    close(s.lost_warming_cost, 0.178_25);
    // net = 0.01056818 − 0 − 0.17825 = −0.16768182.
    close(s.net, 0.010_568_181_818_181_818 - 0.178_25);
    // Trigger "off" only in C1 and root: these windows have no lost warming.
    close(with_trigger(&["arm0", "arm1"]).lost_warming_cost, 0.0);
    close(with_trigger(&[]).lost_warming_cost, 0.0);
}

#[test]
fn arm_check_the_same_seed_gives_the_same_interval_and_no_effect_gives_an_interval_around_0() {
    // 200 windows from one distribution (a fixed linear congruential sequence), 100 on and 100 off.
    let mut x: u64 = 1;
    let mut next = || {
        x = x.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
        (x >> 33) as f64 / (1u64 << 31) as f64
    };
    let all: Vec<(f64, usize)> = (0..200)
        .map(|_| {
            let requests = 1 + (next() * 20.0) as usize;
            (requests as f64 * (0.03 + 0.04 * next()), requests)
        })
        .collect();
    let (on, off): (Vec<_>, Vec<_>) = all.iter().enumerate().partition(|(i, _)| i % 2 == 0);
    let on: Vec<(f64, usize)> = on.into_iter().map(|(_, w)| *w).collect();
    let off: Vec<(f64, usize)> = off.into_iter().map(|(_, w)| *w).collect();
    let a = bootstrap(&on, &off).unwrap();
    assert_eq!(bootstrap(&on, &off).unwrap(), a);
    assert!(a.lo < 0.0 && 0.0 < a.hi, "{a:?}");
    assert!(a.lo < a.percent && a.percent < a.hi, "{a:?}");
    // No off window: no check.
    assert_eq!(bootstrap(&on, &[]), Err(NoArmCheck::NoWindows));
    // A small case, with the values of an independent Python implementation of the same bootstrap (seed 20261207, the
    // on draw before the off draw, index next_u64() % n, sorted, draws[50] and draws[1949]).
    let small = bootstrap(
        &[(0.5, 10), (0.9, 12), (0.2, 5), (1.1, 20)],
        &[(0.7, 10), (0.3, 8), (1.0, 15)],
    )
    .unwrap();
    // percent = (2.7 / 47) / (2.0 / 33) − 1 = −5.2128%.
    close(small.percent, -5.212_765_957_446_797);
    close(small.lo, -27.399_999_999_999_99);
    close(small.hi, 45.312_5);

    // The fixture: on = root (0.2219675, 5 requests) and C1 (0.229045, 4); off = C2 (0.392135, 4).
    // percent = (0.4510125 / 9) / (0.392135 / 4) − 1 = −48.88%. The draws of the on windows give 3 values:
    // root twice −54.7%, one of each −48.9%, C1 twice −41.6%. Each has about 500 of the 2,000 draws.
    let r = fixture_report();
    let c = r.arm_check.unwrap();
    close(
        c.percent,
        ((0.451_012_5 / 9.0) / (0.392_135 / 4.0) - 1.0) * 100.0,
    );
    close(c.lo, ((0.443_935 / 10.0) / (0.392_135 / 4.0) - 1.0) * 100.0);
    close(c.hi, ((0.458_09 / 8.0) / (0.392_135 / 4.0) - 1.0) * 100.0);
    // Without the windows with carried stubs, C2 is out, and the off arm has no window.
    assert_eq!(r.arm_check_without_carried, None);
    assert_eq!(
        r.arm_check_without_carried_reason,
        Some(NoArmCheck::NoWindows)
    );
    assert_eq!(r.arm_check_reason, None);
    assert_eq!(
        arm_check(&[session(recs())], true),
        Err(NoArmCheck::NoWindows)
    );
    assert_eq!(arm_check(&[session(recs())], false), Ok(c));
    let none: Result<ArmCheck, NoArmCheck> = arm_check(&[], false);
    assert_eq!(none, Err(NoArmCheck::NoWindows));
}

fn reuse_of(items: usize, reused: usize) -> Reuse {
    Reuse { items, reused }
}

fn saving_of(net: f64) -> Saving {
    Saving {
        net,
        share: Some(net / 100.0),
        ..Saving::default()
    }
}

#[test]
fn verdicts_below_above_and_not_enough_data() {
    let check = ArmCheck {
        percent: 3.2,
        lo: -1.04,
        hi: 7.5,
    };
    let (reuse, cost) = verdicts(
        &reuse_of(100, 20),
        &reuse_of(50, 5),
        &saving_of(12.345),
        Ok(&check),
    );
    assert_eq!(
        reuse,
        "Extra re-use: 10.0 points (100 applied items, 50 shadow items) - below the 15-point stop rule."
    );
    assert_eq!(
        cost,
        "Measured saving: $12.35 (12.3% of request cost) after re-use - above 0. Arm check: on +3.2% vs off, 95% interval [-1.0%, +7.5%]."
    );
    let (reuse, _) = verdicts(
        &reuse_of(100, 30),
        &reuse_of(50, 5),
        &saving_of(1.0),
        Err(NoArmCheck::NoWindows),
    );
    assert_eq!(
        reuse,
        "Extra re-use: 20.0 points (100 applied items, 50 shadow items) - above the 15-point stop rule."
    );
    // Exactly 15 points is not above the stop rule.
    let (reuse, _) = verdicts(
        &reuse_of(100, 25),
        &reuse_of(50, 5),
        &saving_of(1.0),
        Err(NoArmCheck::NoWindows),
    );
    assert!(
        reuse.ends_with(
            "15.0 points (100 applied items, 50 shadow items) - below the 15-point stop rule."
        ),
        "{reuse}"
    );
    let (reuse, cost) = verdicts(
        &reuse_of(99, 20),
        &reuse_of(50, 5),
        &saving_of(1.0),
        Err(NoArmCheck::NoWindows),
    );
    assert_eq!(
        reuse,
        "Extra re-use: not enough data yet (99 of 100 applied, 50 of 50 shadow items)."
    );
    assert_eq!(
        cost,
        "Measured saving: not enough data yet (99 of 100 applied items)."
    );
    let (reuse, _) = verdicts(
        &reuse_of(100, 20),
        &reuse_of(49, 5),
        &saving_of(1.0),
        Err(NoArmCheck::NoWindows),
    );
    assert_eq!(
        reuse,
        "Extra re-use: not enough data yet (100 of 100 applied, 49 of 50 shadow items)."
    );
    // Net 0 or less: not above 0. No test-mode off window: no arm check.
    let (_, cost) = verdicts(
        &reuse_of(100, 20),
        &reuse_of(49, 5),
        &saving_of(0.0),
        Err(NoArmCheck::NoWindows),
    );
    assert_eq!(
        cost,
        "Measured saving: $0.00 (0.0% of request cost) after re-use - not above 0. Arm check: no test-mode windows."
    );
    let (_, cost) = verdicts(
        &reuse_of(100, 20),
        &reuse_of(0, 0),
        &saving_of(-2.5),
        Ok(&check),
    );
    assert!(cost.starts_with("Measured saving: $-2.50 (-2.5% of request cost) after re-use - not above 0. Arm check: on +3.2%"), "{cost}");

    // The fixture has arm records: the text ends with the verdict lines.
    let text = prune_text(&fixture_report());
    assert!(text.ends_with("\n\nExtra re-use: not enough data yet (1 of 100 applied, 1 of 50 shadow items).\nMeasured saving: not enough data yet (1 of 100 applied items).\n"), "{text}");
    let json = prune_json(&fixture_report());
    assert_eq!(json["verdicts"]["extraReuse"], "not enough data");
    assert_eq!(json["verdicts"]["saving"], "not enough data");
    // Without arm records: no verdict lines, and the JSON verdicts are null.
    let recs: Vec<Rec> = recs().into_iter().filter(|r| r.arm.is_none()).collect();
    let r = report(&[session(recs)]);
    let text = prune_text(&r);
    assert!(!text.contains("Extra re-use:"), "{text}");
    assert!(!text.contains("Measured saving:"), "{text}");
    assert!(
        text.contains("\nArm check: no test-mode windows.\n"),
        "{text}"
    );
    assert_eq!(prune_json(&r)["verdicts"], serde_json::Value::Null);
    assert_eq!(prune_json(&r)["armCheck"], serde_json::Value::Null);
    assert_eq!(prune_json(&r)["armCheckReason"], "no test-mode windows");
}

#[test]
fn arm_check_the_off_windows_have_no_request_cost_gives_a_true_reason() {
    // The test-mode windows exist (on: root and C1; off: C2), but the requests of C2 (a9 to a12) cost 0. The cost per
    // request of the off windows is 0, so the percent is not defined. The reason is not "no test-mode windows".
    let mut free = recs();
    for rec in free.iter_mut() {
        if ["a9", "a10", "a11", "a12"].contains(&rec.id.as_deref().unwrap_or("")) {
            rec.usage.as_mut().unwrap().cost = 0.0;
        }
    }
    let r = report(&[session(free.clone())]);
    assert_eq!(r.arm_check, None);
    assert_eq!(r.arm_check_reason, Some(NoArmCheck::NoOffCost));
    assert_eq!(
        arm_check(&[session(free)], false),
        Err(NoArmCheck::NoOffCost)
    );
    assert_eq!(
        bootstrap(&[(1.0, 1)], &[(0.0, 2)]),
        Err(NoArmCheck::NoOffCost)
    );
    let text = prune_text(&r);
    assert!(
        text.contains("\nArm check: cannot compute: the off windows have no request cost.\n"),
        "{text}"
    );
    assert!(!text.contains("no test-mode windows"), "{text}");
    let json = prune_json(&r);
    assert_eq!(json["armCheck"], serde_json::Value::Null);
    assert_eq!(
        json["armCheckReason"],
        "the off windows have no request cost"
    );
    // The saving verdict line gives the same reason.
    let (_, cost) = verdicts(
        &reuse_of(100, 20),
        &reuse_of(50, 5),
        &saving_of(1.0),
        Err(NoArmCheck::NoOffCost),
    );
    assert!(
        cost.ends_with(
            "after re-use - above 0. Arm check: cannot compute: the off windows have no request cost."
        ),
        "{cost}"
    );

    // Without the windows with carried stubs: the root window is off and its requests cost 0, C2 (off, cost above 0) has
    // a carried stub. The full check exists (off: root and C2), the check without carried stubs has only root.
    let mut recs = recs();
    for rec in recs.iter_mut() {
        let id = rec.id.as_deref().unwrap_or("");
        if id == "arm0" {
            rec.arm.as_mut().unwrap().arm = "off".to_owned();
        }
        if ["a0", "a0b", "a1", "a2", "a3"].contains(&id) {
            rec.usage.as_mut().unwrap().cost = 0.0;
        }
    }
    let r = report(&[session(recs)]);
    assert!(r.arm_check.is_some());
    assert_eq!(r.arm_check_reason, None);
    assert_eq!(
        r.arm_check_without_carried_reason,
        Some(NoArmCheck::NoOffCost)
    );
    let text = prune_text(&r);
    assert!(
        text.contains(" Without the windows with carried stubs: cannot compute: the off windows have no request cost.\n"),
        "{text}"
    );
    let json = prune_json(&r);
    assert_eq!(json["armCheck"]["withoutCarried"], serde_json::Value::Null);
    assert_eq!(
        json["armCheck"]["withoutCarriedReason"],
        "the off windows have no request cost"
    );
    assert_eq!(json["armCheckReason"], serde_json::Value::Null);
}

#[test]
fn cli_prune_on_the_fixture_gives_expected_prune_txt_and_the_json_has_the_same_numbers() {
    let file = path(&fixture());
    let out = run(&["--prune", &file]);
    assert_eq!(out.status.code(), Some(0));
    let expected = std::fs::read_to_string(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/expected-prune.txt"),
    )
    .unwrap();
    assert_eq!(String::from_utf8(out.stdout).unwrap(), expected);

    let out = run(&["--prune", "--json", &file]);
    let text = String::from_utf8(out.stdout).unwrap();
    assert_eq!(text.lines().count(), 1, "{text}");
    let v: serde_json::Value = serde_json::from_str(&text).unwrap();
    let keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
    for key in [
        "windows",
        "coldRequests",
        "prunes",
        "shadow",
        "wrongGuesses",
        "reuse",
        "carried",
        "lostWarming",
        "arms",
        "saving",
        "armCheck",
        "verdicts",
    ] {
        assert!(keys.contains(&key), "{key} in {keys:?}");
    }
    // Money has 6 decimals at most.
    assert_eq!(v["saving"]["gross"], 0.010_568);
    // C_applied = 3,000 / 2.2 × (0.00875 / 1,400 + 0.01505 / 30,100) = 0.00920454... → 0.009205.
    assert_eq!(v["saving"]["reuseCost"], 0.009_205);
    assert_eq!(v["saving"]["extraReuseCost"], 0);
    assert_eq!(v["saving"]["lostWarmingCost"], 0);
    assert_eq!(v["saving"]["net"], 0.010_568);
    assert_eq!(v["coldRequests"]["postCompaction"]["cost"], 0.342_095);
    assert_eq!(v["lostWarming"]["off"]["cost"], 0.178_25);
    close(
        v["saving"]["share"].as_f64().unwrap(),
        0.010_568_181_818_181_818 / 0.843_147_5,
    );
    let c = &v["armCheck"];
    assert_eq!(format!("{:+.1}", c["percent"].as_f64().unwrap()), "-48.9");
    assert_eq!(format!("{:+.1}", c["lo"].as_f64().unwrap()), "-54.7");
    assert_eq!(format!("{:+.1}", c["hi"].as_f64().unwrap()), "-41.6");
    assert_eq!(c["draws"], 2_000);
    assert_eq!(c["seed"], 20_261_207);
    assert_eq!(c["withoutCarried"], serde_json::Value::Null);
    assert_eq!(c["withoutCarriedReason"], "no test-mode windows");
    assert_eq!(v["armCheckReason"], serde_json::Value::Null);
    assert_eq!(v["verdicts"]["extraReuse"], "not enough data");
    assert_eq!(v["verdicts"]["extraReusePoints"], serde_json::Value::Null);
    assert_eq!(v["verdicts"]["saving"], "not enough data");
    assert_eq!(v["reuse"]["applied"]["items"], 1);
}
