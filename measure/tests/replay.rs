use std::collections::HashMap;
use std::fs;
use std::process::Command;

use pi_compaction_measure::output::{replay_json, replay_text};
use pi_compaction_measure::prune::SessionPrune;
use pi_compaction_measure::reader::{
    ArmRec, CompactionRec, EditRec, Rec, ToolCall, ToolResult, Usage,
};
use pi_compaction_measure::replay::{
    evaluate, replay_report, sweeps, token_rates, tracks as tracks_with, Item, Policy, Step, Sweep,
    Track, POLICIES,
};

fn close(actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() < 1e-9 * expected.abs().max(1.0),
        "{actual} is not {expected}"
    );
}

/// A warm request: 1,000 tokens, 900 from the cache, read price 1, write price 25. `answers` answers come before it.
fn warm(answers: usize) -> Step {
    Step {
        context: 1_000.0,
        cache_read: 900.0,
        read_price: 1.0,
        write_price: 25.0,
        answers,
        synthetic: true,
        ..Step::default()
    }
}

/// A cold request at a cold point: it reads only the 200 tokens of the front.
fn cold(answers: usize) -> Step {
    Step {
        cache_read: 200.0,
        cold: true,
        point: true,
        ..warm(answers)
    }
}

fn item(tokens: f64) -> Item {
    Item {
        tokens,
        full_tokens: tokens + 10.0,
        ..Item::default()
    }
}

/// A track with a front of 200 tokens.
fn track(steps: Vec<Step>, items: Vec<Item>) -> Track {
    Track {
        steps,
        items,
        front: 200.0,
        spend: 1.0,
    }
}

const AT_1: [Sweep; 1] = [Sweep { step: 1, items: 1 }];

#[test]
fn a_warm_sweep_saves_reads_and_pays_the_rewrite_of_all_that_it_keeps() {
    let t = track((10..14).map(warm).collect(), vec![item(100.0)]);
    let o = evaluate(&t, &AT_1);
    // 3 requests read 100 tokens less. The rewrite: (900 - 100 - 200) tokens at 25 - 1.
    close(o.saved, 300.0);
    close(o.rewrite, 14_400.0);
    close(o.net(), -14_100.0);
    assert_eq!((o.sweeps, o.warm_sweeps, o.items), (1, 1, 1));
}

#[test]
fn a_sweep_at_a_cold_request_saves_the_write_and_has_no_rewrite() {
    let t = track(
        vec![warm(10), cold(11), warm(12), warm(13)],
        vec![item(100.0)],
    );
    let o = evaluate(&t, &AT_1);
    close(o.saved, 100.0 * 25.0 + 2.0 * 100.0);
    close(o.rewrite, 0.0);
    assert_eq!((o.sweeps, o.warm_sweeps), (1, 0));
}

#[test]
fn a_warm_ping_after_the_sweep_reads_less_too() {
    let mut steps: Vec<Step> = (10..14).map(warm).collect();
    steps[0].pings = vec![1.0]; // before the sweep
    steps[2].pings = vec![1.0, 2.0];
    let o = evaluate(&track(steps, vec![item(100.0)]), &AT_1);
    close(o.saved, 300.0 + 100.0 * 3.0);
}

#[test]
fn an_item_that_a_later_call_uses_again_is_paid_again() {
    let mut i = item(100.0);
    i.reuse = vec![0, 2]; // step 0 is before the sweep
    let o = evaluate(&track((10..15).map(warm).collect(), vec![i]), &AT_1);
    // The call is in the answer of step 2: step 3 writes the 110 tokens, step 4 reads them.
    close(o.reuse, 110.0 * 25.0 + 110.0);
}

#[test]
fn the_cold_policy_sweeps_only_at_cold_points() {
    // Item 0 is old at step 0. Item 1 has 5 answers after it at step 1: not old. It is old at step 2.
    let items = vec![
        item(100.0),
        Item {
            answers: 6,
            ..item(100.0)
        },
    ];
    let t = track(vec![warm(10), cold(11), warm(12), cold(13)], items);
    assert_eq!(
        sweeps(&t, Policy::Cold),
        [Sweep { step: 1, items: 1 }, Sweep { step: 3, items: 2 }]
    );
    assert_eq!(
        sweeps(&t, Policy::Eager),
        [Sweep { step: 0, items: 1 }, Sweep { step: 2, items: 2 }]
    );
}

#[test]
fn break_even_sweeps_a_warm_cache_when_the_rent_reaches_the_price() {
    // 400 dead tokens, 600 kept: the price is 24 x 600 = 14,400. The rent is 400 for each request since the item got old
    // (step 5, with 6 answers), so it reaches the price at the 36th request: step 40.
    let steps: Vec<Step> = (1..=60).map(warm).collect();
    let t = track(steps.clone(), vec![item(400.0)]);
    assert_eq!(
        sweeps(&t, Policy::BreakEven),
        [Sweep { step: 40, items: 1 }]
    );
    // Without a summary or a custom message in the context, a warm sweep would stop the cache warming of pi.
    let plain = steps
        .iter()
        .map(|s| Step {
            synthetic: false,
            ..s.clone()
        })
        .collect();
    assert_eq!(
        sweeps(&track(plain, vec![item(400.0)]), Policy::BreakEven),
        []
    );
    // Without prices (a subscription), the rule has no price ratio.
    let free = steps
        .iter()
        .map(|s| Step {
            read_price: 0.0,
            write_price: 0.0,
            ..s.clone()
        })
        .collect();
    assert_eq!(
        sweeps(&track(free, vec![item(400.0)]), Policy::BreakEven),
        []
    );
}

/// Small tracks with values from a fixed generator.
fn random_tracks() -> Vec<Track> {
    let mut x = 7_u64;
    let mut next = move |n: u64| {
        x = x
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (x >> 33) % n
    };
    (0..200)
        .map(|_| {
            let steps: Vec<Step> = (0..8)
                .map(|j| {
                    let s = if next(4) == 0 {
                        cold(j + 8)
                    } else {
                        warm(j + 8)
                    };
                    Step {
                        write_price: [2.0, 5.0, 25.0][next(3) as usize],
                        ..s
                    }
                })
                .collect();
            let items = (0..4)
                .map(|k| Item {
                    answers: 2 * k + 1,
                    reuse: if next(5) == 0 {
                        vec![next(8) as usize]
                    } else {
                        vec![]
                    },
                    ..item(20.0 + next(180) as f64)
                })
                .collect();
            track(steps, items)
        })
        .collect()
}

#[test]
fn best_in_hindsight_equals_the_brute_force_over_all_schedules() {
    let mut with_a_warm_sweep = 0;
    for t in random_tracks() {
        let dead = |j: usize| t.items.iter().filter(|i| t.is_old(i, j)).count();
        let mut best = 0.0_f64;
        for mask in 0_u32..256 {
            let mut plan: Vec<Sweep> = Vec::new();
            for j in (0..8).filter(|j| mask >> j & 1 == 1) {
                if dead(j) > plan.last().map_or(0, |s| s.items) {
                    plan.push(Sweep {
                        step: j,
                        items: dead(j),
                    });
                }
            }
            best = best.max(evaluate(&t, &plan).net());
        }
        let o = evaluate(&t, &sweeps(&t, Policy::Best));
        close(o.net(), best);
        with_a_warm_sweep += usize::from(o.warm_sweeps > 0);
    }
    assert!(with_a_warm_sweep > 10, "{with_a_warm_sweep}");
}

// ---- From session records to tracks ----

fn rec(id: &str, parent: Option<&str>) -> Rec {
    Rec {
        entry_type: "message".to_owned(),
        id: Some(id.to_owned()),
        parent_id: parent.map(str::to_owned),
        parent_null: parent.is_none(),
        ..Rec::default()
    }
}

/// An answer at `seconds` with one bash call `c-<id>`. Prices: read $1, write $10 for each token.
fn answer(
    id: &str,
    parent: Option<&str>,
    seconds: f64,
    read: f64,
    write: f64,
    command: &str,
) -> Rec {
    Rec {
        role: Some("assistant".to_owned()),
        provider: Some("anthropic".to_owned()),
        api: Some("anthropic-messages".to_owned()),
        message_time_ms: Some(seconds * 1_000.0),
        usage: Some(Usage {
            cache_read: read,
            cache_write: write,
            cost_cache_read: read,
            cost_cache_write: write * 10.0,
            cost: read + write * 10.0,
            ..Usage::default()
        }),
        tool_calls: vec![ToolCall {
            id: Some(format!("c-{id}")),
            name: "bash".to_owned(),
            command: Some(command.to_owned()),
            ..ToolCall::default()
        }],
        ..rec(id, parent)
    }
}

fn result(id: &str, parent: &str, chars: usize) -> Rec {
    Rec {
        role: Some("toolResult".to_owned()),
        tool_result: Some(ToolResult {
            tool_call_id: Some(format!("c-{parent}")),
            text_len: chars,
            ..ToolResult::default()
        }),
        ..rec(id, Some(parent))
    }
}

/// `n` answers a0.. (10 s apart), each with a result r0.. of `chars` characters. The first request is cold with a front of 100.
fn session(n: usize, chars: usize) -> Vec<Rec> {
    let mut out = Vec::new();
    for k in 0..n {
        let parent = k.checked_sub(1).map(|p| format!("r{p}"));
        let (read, write) = if k == 0 {
            (100.0, 900.0)
        } else {
            (10_000.0, 500.0)
        };
        let id = format!("a{k}");
        out.push(answer(
            &id,
            parent.as_deref(),
            10.0 * k as f64,
            read,
            write,
            &format!("cmd {k}"),
        ));
        out.push(result(&format!("r{k}"), &id, chars));
    }
    out
}

/// The tracks with the default token rate.
fn tracks(s: &SessionPrune) -> (Vec<Track>, usize) {
    tracks_with(s, &HashMap::new())
}

fn prune(recs: Vec<Rec>) -> SessionPrune {
    SessionPrune::new(recs, 0, |_| true)
}

#[test]
fn a_window_gives_its_requests_large_results_front_and_spend() {
    let (t, left_out) = tracks(&prune(session(8, 2_200)));
    assert_eq!((t.len(), left_out), (1, 0));
    let t = &t[0];
    assert_eq!(t.steps.len(), 8);
    close(t.front, 100.0);
    close(t.spend, 100.0 + 9_000.0 + 7.0 * 15_000.0);
    assert!(t.steps[0].cold && !t.steps[1].cold);
    // The first request of a session is not a cold point: nothing can be old there.
    assert!(t.steps.iter().all(|s| !s.point && !s.synthetic));
    close(t.steps[1].read_price, 1.0);
    close(t.steps[1].write_price, 10.0);
    // r7 comes after the last request.
    assert_eq!(t.items.len(), 7);
    close(t.items[0].tokens, (2_200.0 - 220.0) / 2.2);
    close(t.items[0].full_tokens, 1_000.0);
    // More than 5 answers after r0 (a1 to a6): request a7.
    assert!(!t.is_old(&t.items[0], 6) && t.is_old(&t.items[0], 7));
}

/// `n` answers of the model "m". Each result has 4,000 characters and adds 1,000 tokens: 4 characters for each token.
fn growing(n: usize) -> Vec<Rec> {
    let mut recs = session(n, 4_000);
    for (k, rec) in recs.iter_mut().filter(|r| r.is_assistant()).enumerate() {
        rec.model = Some("m".to_owned());
        let u = rec.usage.as_mut().unwrap();
        // The answer has 300 tokens, 200 of them reasoning. The next request has them; the request after it has only 100.
        (u.output, u.reasoning) = (300.0, 200.0);
        let reasoning = if k > 0 { 200.0 } else { 0.0 };
        u.cache_read = 10_000.0 + 1_100.0 * k as f64 + reasoning;
        u.cache_write = 0.0;
    }
    recs
}

#[test]
fn the_growth_of_the_context_gives_the_tokens_for_each_character() {
    let s = prune(growing(30));
    let rates = token_rates(std::slice::from_ref(&s));
    close(rates["m"], 0.25);
    let t = &tracks_with(&s, &rates).0[0];
    close(t.items[0].tokens, (4_000.0 - 220.0) * 0.25);
    close(t.items[0].full_tokens, 1_000.0);
    // A step with a user message is not a sample: the growth has the text of the user too.
    let mut with_user = growing(30);
    for r in with_user.iter_mut().filter(|r| r.tool_result.is_some()) {
        r.tool_result.as_mut().unwrap().text_len = 4_000;
    }
    let mut out: Vec<Rec> = Vec::new();
    for r in with_user {
        let id = r.id.clone().unwrap();
        let result = r.tool_result.is_some();
        out.push(r);
        if result {
            let user = Rec {
                role: Some("user".to_owned()),
                ..rec(&format!("u-{id}"), Some(&id))
            };
            out.push(user);
        }
    }
    for i in 1..out.len() {
        out[i].parent_id = out[i - 1].id.clone();
    }
    assert!(token_rates(&[prune(out)]).is_empty());
    // Only the Anthropic requests lose the reasoning of the answer before.
    let mut other = growing(30);
    for r in &mut other {
        r.api = r.api.take().map(|_| "openai-completions".to_owned());
    }
    close(token_rates(&[prune(other)])["m"], 0.2);
    // Too few steps: no measured rate, so the replay uses 2.2 characters for each token.
    assert!(token_rates(&[prune(growing(10))]).is_empty());
}

#[test]
fn small_results_and_results_with_an_image_are_not_items() {
    assert!(tracks(&prune(session(8, 2_199))).0[0].items.is_empty());
    let mut recs = session(8, 2_200);
    recs[1].tool_result.as_mut().unwrap().has_image = true;
    assert_eq!(tracks(&prune(recs)).0[0].items.len(), 6);
}

#[test]
fn the_same_command_later_is_a_reuse() {
    let mut recs = session(8, 2_200);
    recs[8].tool_calls[0].command = Some("cmd 0".to_owned()); // a4
    let t = &tracks(&prune(recs)).0[0];
    assert_eq!(t.items[0].reuse, [4]);
    assert!(t.items[1].reuse.is_empty());
}

/// The session, a compaction that keeps the entries from r5 on, then 3 more answers. The second comes after 400 s.
fn with_compaction() -> Vec<Rec> {
    let mut recs = session(8, 2_200);
    recs.push(Rec {
        entry_type: "compaction".to_owned(),
        compaction: Some(CompactionRec {
            first_kept_entry_id: Some("r5".to_owned()),
            ..CompactionRec::default()
        }),
        usage: Some(Usage {
            cost: 7.0,
            ..Usage::default()
        }),
        ..rec("K", Some("r7"))
    });
    recs.push(answer("b0", Some("K"), 100.0, 150.0, 5_000.0, "x"));
    recs.push(result("s0", "b0", 10));
    recs.push(answer("b1", Some("s0"), 500.0, 150.0, 6_000.0, "y"));
    recs.push(result("s1", "b1", 10));
    recs.push(answer("b2", Some("s1"), 510.0, 6_000.0, 100.0, "z"));
    recs
}

#[test]
fn a_window_after_a_compaction_starts_with_the_kept_results_and_has_cold_points() {
    let (t, _) = tracks(&prune(with_compaction()));
    assert_eq!(t.len(), 2);
    // The summary cost belongs to the window that it ends.
    close(t[0].spend, 100.0 + 9_000.0 + 7.0 * 15_000.0 + 7.0);
    let w = &t[1];
    assert_eq!(w.items.len(), 3); // r5, r6, r7
    let points: Vec<bool> = w.steps.iter().map(|s| s.point).collect();
    assert_eq!(points, [true, true, false]); // the first request, and the idle gap of 400 s
    assert!(w.steps.iter().all(|s| s.synthetic));
    close(w.front, 150.0);
    // After r5 come a6 and a7 of the kept part.
    assert_eq!(w.steps[0].answers - w.items[0].answers, 2);
}

/// The cold points of the window after the compaction.
fn points(recs: Vec<Rec>) -> Vec<bool> {
    let (t, _) = tracks(&prune(recs));
    t[1].steps.iter().map(|s| s.point).collect()
}

#[test]
fn an_idle_gap_is_a_cold_point_only_for_a_provider_with_a_cache_lifetime() {
    let mut recs = with_compaction();
    for r in &mut recs {
        r.provider = r.provider.take().map(|_| "venice".to_owned());
    }
    // The first request after the compaction is a cold point for each model.
    assert_eq!(points(recs), [true, false, false]);
}

#[test]
fn a_warm_ping_during_the_answer_before_is_a_touch() {
    // pi writes the ping before the entry of the answer, because the answer is not complete at that time.
    let ping = |at: &str| {
        let mut recs = with_compaction();
        let b0 = recs
            .iter()
            .position(|r| r.id.as_deref() == Some("b0"))
            .unwrap();
        recs[b0].parent_id = Some("w".to_owned());
        recs.insert(
            b0,
            Rec {
                entry_type: "usage".to_owned(),
                usage_kind: Some("cache_warm".to_owned()),
                timestamp: Some(at.to_owned()),
                usage: Some(Usage {
                    cache_read: 10.0,
                    cost_cache_read: 20.0,
                    ..Usage::default()
                }),
                ..rec("w", Some("K"))
            },
        );
        recs
    };
    // b0 starts at 100 s and b1 at 500 s. The ping at 370 s keeps the cache warm.
    let recs = ping("1970-01-01T00:06:10.000Z");
    // The ping repeats the request b0, not a request before it.
    assert_eq!(tracks(&prune(recs.clone())).0[1].steps[0].pings, [2.0]);
    assert_eq!(points(recs), [true, false, false]);
    assert_eq!(
        points(ping("1970-01-01T00:01:50.000Z")),
        [true, true, false]
    );
}

#[test]
fn a_repeated_or_missing_tool_call_id_gives_no_item() {
    let mut recs = session(8, 2_200);
    for i in [1, 3] {
        recs[i].tool_result.as_mut().unwrap().tool_call_id = Some("same".to_owned());
    }
    recs[5].tool_result.as_mut().unwrap().tool_call_id = Some(String::new());
    recs[7].tool_result.as_mut().unwrap().tool_call_id = None;
    assert_eq!(tracks(&prune(recs)).0[0].items.len(), 3);
}

#[test]
fn a_context_note_makes_the_later_context_synthetic() {
    let mut recs = session(8, 2_200);
    recs[6].entry_type = "message".to_owned();
    recs.insert(
        6,
        Rec {
            entry_type: "custom_message".to_owned(),
            ..rec("note", Some("r2"))
        },
    );
    recs[7].parent_id = Some("note".to_owned()); // a3
    let t = &tracks(&prune(recs)).0[0];
    let first = t.steps.iter().position(|s| s.synthetic);
    assert_eq!(first, Some(3));
}

#[test]
fn only_the_path_to_the_last_request_counts() {
    let mut recs = session(8, 2_200);
    recs.push(answer("side", Some("r2"), 200.0, 5_000.0, 100.0, "side"));
    let t = &tracks(&prune(recs)).0[0];
    assert_eq!(t.steps.len(), 4); // a0, a1, a2, side
}

#[test]
fn windows_with_arm_on_or_with_placeholders_are_left_out() {
    let mut on = session(8, 2_200);
    on[0].arm = Some(ArmRec {
        arm: "on".to_owned(),
        mode: "test".to_owned(),
        trigger: "on".to_owned(),
    });
    assert_eq!(tracks(&prune(on)), (vec![], 1));
    let edit = |target: &str, parent: &str| Rec {
        entry_type: "context_edit".to_owned(),
        edit: Some(EditRec {
            target_id: target.to_owned(),
            own_stub: true,
        }),
        ..rec("e", Some(parent))
    };
    let mut stubbed = session(8, 2_200);
    stubbed.push(edit("r0", "r7"));
    assert_eq!(tracks(&prune(stubbed)).1, 1);
    // The edit is before the compaction, and the compaction keeps its target: both windows are left out.
    let mut carried = with_compaction();
    carried[16].parent_id = Some("e".to_owned());
    carried.insert(16, edit("r6", "r7"));
    assert_eq!(tracks(&prune(carried)).1, 2);
}

// ---- The report ----

#[test]
fn the_report_has_a_row_for_each_policy_and_the_interval() {
    let r = replay_report(&[prune(with_compaction()), prune(session(8, 2_200))]);
    assert_eq!(
        (r.sessions, r.windows, r.left_out, r.requests),
        (2, 3, 0, 19)
    );
    let policies: Vec<Policy> = r.rows.iter().map(|x| x.policy).collect();
    assert_eq!(policies, POLICIES);
    let i = r.break_even.unwrap();
    assert!(i.lo <= i.percent && i.percent <= i.hi);
    let text = replay_text(&r);
    assert!(
        text.starts_with("Prune replay: 2 sessions, 3 windows, 19 requests, spend $"),
        "{text}"
    );
    assert!(
        text.contains("Break-even against cold points only: "),
        "{text}"
    );
    let v = replay_json(&r);
    assert_eq!(v["policies"].as_array().unwrap().len(), 4);
    assert_eq!(v["policies"][0]["policy"], "cold points");
    assert_eq!(v["windows"], 3);
}

#[test]
fn without_a_window_the_report_has_no_table() {
    let r = replay_report(&[]);
    assert!(r.break_even.is_none());
    assert_eq!(
        replay_text(&r),
        "Prune replay: 0 sessions, 0 windows, 0 requests, spend $0.00. Left out: 0 windows with arm on or with placeholders.\nNo window to replay.\n"
    );
    assert!(replay_json(&r)["breakEven"].is_null());
}

#[test]
fn sessions_without_cost_say_so() {
    let mut recs = session(8, 2_200);
    for u in recs.iter_mut().filter_map(|r| r.usage.as_mut()) {
        (u.cost, u.cost_cache_read, u.cost_cache_write) = (0.0, 0.0, 0.0);
    }
    let text = replay_text(&replay_report(&[prune(recs)]));
    assert!(text.contains("1 windows, 8 requests"), "{text}");
    assert!(
        text.ends_with("These sessions have no cost, so the replay has nothing to compare.\n"),
        "{text}"
    );
}

#[test]
fn the_interval_draws_sessions_not_windows() {
    // One session: each draw is the same session, so the interval has no width.
    // The first window has a note and 60 requests, so break-even prunes there and not in the second window.
    let mut recs = session(60, 2_200);
    recs[2].parent_id = Some("note".to_owned());
    recs.insert(
        2,
        Rec {
            entry_type: "custom_message".to_owned(),
            ..rec("note", Some("r0"))
        },
    );
    recs.push(Rec {
        entry_type: "compaction".to_owned(),
        compaction: Some(CompactionRec::default()),
        ..rec("K", Some("r59"))
    });
    recs.push(answer("b0", Some("K"), 700.0, 100.0, 9_000.0, "x"));
    let r = replay_report(&[prune(recs)]);
    let i = r.break_even.unwrap();
    assert!(i.percent != 0.0);
    assert_eq!((r.windows, i.lo, i.hi), (2, i.percent, i.percent));
}

#[test]
fn cli_replay_reads_a_file_and_refuses_prune_at_the_same_time() {
    let dir = std::env::temp_dir().join(format!("pcm-replay-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let file = dir.join("s.jsonl");
    let image = r#"{"type":"message","id":"b","parentId":"a","timestamp":"2026-12-06T09:00:01.000Z","message":{"role":"toolResult","toolCallId":"c","content":[{"type":"text","text":"x"},{"type":"image","data":""}]}}"#;
    let request = r#"{"type":"message","id":"a","parentId":null,"timestamp":"2026-12-06T09:00:00.000Z","message":{"role":"assistant","stopReason":"stop","content":[],"usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":100,"totalTokens":102,"cost":{"total":0.5,"cacheWrite":0.5}}}}"#;
    fs::write(&file, format!("{request}\n{image}\n")).unwrap();
    let (recs, _) = pi_compaction_measure::reader::read_session(&file).unwrap();
    assert!(recs[1].tool_result.as_ref().unwrap().has_image);
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_pi-compaction-measure"))
            .args(args)
            .arg(&file)
            .output()
            .unwrap()
    };
    let out = run(&["--replay"]);
    assert_eq!(out.status.code(), Some(0));
    let text = String::from_utf8(out.stdout).unwrap();
    assert!(
        text.starts_with("Prune replay: 1 sessions, 1 windows, 1 requests, spend $0.50."),
        "{text}"
    );
    let out = run(&["--replay", "--json"]);
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["spend"], 0.5);
    let out = run(&["--replay", "--since", "2026-12-07"]);
    assert!(String::from_utf8(out.stdout).unwrap().contains("0 windows"));
    assert_eq!(run(&["--replay", "--prune"]).status.code(), Some(2));
    fs::remove_dir_all(&dir).unwrap();
}
