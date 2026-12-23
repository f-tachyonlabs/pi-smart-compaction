//! The plain table and the JSON line of a session.

use std::path::Path;

use serde_json::{json, Value};

use crate::compaction::{CompactionValues, ToolCallValues};
use crate::groups::{group_of, GroupValues};
use crate::prune::{
    ArmCheck, CauseCount, LostWarming, NoArmCheck, PruneReport, Reuse, Saving, DRAWS, IDLE_SECONDS,
    SEED,
};
use crate::replay::ReplayReport;
use crate::session::SessionValues;

/// The note under the table.
pub const REREADS_NOTE: &str = "Re-reads per 100: read calls of a file that a compaction removed from the context, in the 40 requests after it, for each 100 of those requests.";

/// A whole number with "," between the groups of 3 digits.
pub fn thousands(value: u64) -> String {
    let digits = value.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// The lines of a table: the head and the rows. The first column aligns left, the other columns align right, with 2 spaces
/// between the columns and no space at the end of a line.
fn columns(head: &[&str], rows: Vec<Vec<String>>) -> String {
    let widths: Vec<usize> = (0..head.len())
        .map(|i| {
            rows.iter()
                .map(|r| r[i].len())
                .chain([head[i].len()])
                .max()
                .unwrap_or(0)
        })
        .collect();
    let line = |cells: Vec<String>| {
        let parts: Vec<String> = cells
            .iter()
            .enumerate()
            .map(|(i, cell)| {
                if i == 0 {
                    format!("{cell:<w$}", w = widths[i])
                } else {
                    format!("{cell:>w$}", w = widths[i])
                }
            })
            .collect();
        format!("{}\n", parts.join("  ").trim_end())
    };
    let mut out = line(head.iter().map(|h| h.to_string()).collect());
    for row in rows {
        out.push_str(&line(row));
    }
    out
}

/// A cost with a "$" and 2 decimals.
fn money(value: f64) -> String {
    format!("${value:.2}")
}

/// The table of the groups: the header line, an empty line, the columns, and the note. Without groups, one line says so.
pub fn table(groups: &[GroupValues], header: &str) -> String {
    let mut out = format!("{header}\n\n");
    if groups.is_empty() {
        out.push_str("No compactions to measure.\n");
        return out;
    }
    let head = [
        "Group",
        "Count",
        "Sessions",
        "Median words",
        "Mean tokens before",
        "Mean reduction",
        "Re-reads per 100",
        "No re-reads",
        "Mean summary cost",
    ];
    let rows: Vec<Vec<String>> = groups
        .iter()
        .map(|g| {
            vec![
                g.name.clone(),
                g.count.to_string(),
                g.sessions.to_string(),
                // A median of an even count can end in .5.
                if g.median_words.fract() == 0.0 {
                    thousands(g.median_words as u64)
                } else {
                    // The median of whole numbers: the fraction is .5.
                    format!("{}.5", thousands(g.median_words.trunc() as u64))
                },
                thousands(g.mean_tokens_before.round() as u64),
                g.mean_reduction
                    .map_or("-".to_owned(), |r| format!("{r:.2}")),
                // Without a window, no re-read could occur: both re-read columns show "-".
                g.zero_reread_share
                    .map_or("-".to_owned(), |_| format!("{:.2}", g.rereads_per_100)),
                g.zero_reread_share.map_or("-".to_owned(), |s| {
                    format!("{}%", (s * 100.0).round() as u64)
                }),
                format!("${:.2}", g.mean_summary_cost),
            ]
        })
        .collect();
    out.push_str(&columns(&head, rows));
    out.push('\n');
    out.push_str(REREADS_NOTE);
    out.push('\n');
    out
}

/// A JSON number: a whole number without a fraction, else a float.
fn number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9.0e15 {
        json!(value as i64)
    } else {
        json!(value)
    }
}

/// The JSON object of one session, with the keys of quality-measure.py and the new keys of the tool.
pub fn session_json(
    file: &Path,
    s: &SessionValues,
    c: &[CompactionValues],
    t: &[ToolCallValues],
) -> Value {
    json!({
        "file": file.to_string_lossy(),
        "requests": s.requests,
        "compactions": s.compactions,
        "notes": s.notes,
        "toolCalls": s.tool_calls,
        "meanContext": s.mean_context,
        "cacheShare": s.cache_share,
        "cost": s.cost,
        "costPerRequest": s.cost_per_request,
        "thinkingDropped": s.thinking_dropped,
        "summaryCost": s.summary_cost,
        "summaryCacheShare": s.summary_cache_share,
        "cacheWarm": { "requests": s.cache_warm.requests, "cost": s.cache_warm.cost },
        "totalCost": s.total_cost,
        "toolCallsDetail": t.iter().map(|x| json!({
            "time": x.time,
            "context": x.context,
            "keepWords": x.keep_words,
            "result": x.result,
        })).collect::<Vec<_>>(),
        "compactionsDetail": c.iter().map(|x| json!({
            "time": x.time,
            "source": x.source,
            "tokensBefore": x.tokens_before.map(number),
            "after": x.after,
            "reduction": x.reduction,
            "notes": x.notes,
            "noteTokens": x.note_tokens,
            "summary": {
                "words": x.summary.words,
                "cost": x.summary.cost,
                "cacheShare": x.summary.cache_share,
                "input": x.summary.input,
                "output": x.summary.output,
            },
            "rereads": { "calls": x.rereads.calls, "paths": x.rereads.paths, "tokens": x.rereads.tokens },
            "summarySource": x.summary_source,
            "fromHook": x.from_hook,
            "window": x.window,
            "lost": x.lost,
            "headings": x.headings,
            "style": x.style,
            "group": group_of(x),
            "cachedAttemptReason": x.cached_attempt_reason,
        })).collect::<Vec<_>>(),
    })
}

/// The text of the prune report.
pub fn prune_text(r: &PruneReport) -> String {
    let count = |arm: &str| {
        r.rows
            .iter()
            .find(|x| x.arm == arm)
            .map_or(0, |x| x.windows)
    };
    let mut out = format!(
        "Prune report: {} sessions, {} windows (on {}, off {}, none {}).\n\n",
        thousands(r.sessions as u64),
        thousands(r.windows as u64),
        thousands(count("on") as u64),
        thousands(count("off") as u64),
        thousands(count("none") as u64),
    );
    let head = [
        "Arm",
        "Windows",
        "Requests",
        "Mean context",
        "Request cost",
        "Warm-ping cost",
    ];
    let rows: Vec<Vec<String>> = r
        .rows
        .iter()
        .map(|x| {
            vec![
                x.arm.to_owned(),
                thousands(x.windows as u64),
                thousands(x.requests as u64),
                x.mean_context
                    .map_or("-".to_owned(), |c| thousands(c.round() as u64)),
                money(x.request_cost),
                money(x.warm_cost),
            ]
        })
        .collect();
    out.push_str(&columns(&head, rows));
    out.push('\n');
    let cause = |c: &CauseCount| format!("{} ({})", thousands(c.count as u64), money(c.cost));
    out.push_str(&format!(
        "Cold requests: post-compaction {}, idle {}, other {}. Idle means more than {IDLE_SECONDS} s since the last request or warm ping.\n",
        cause(&r.cold.post_compaction),
        cause(&r.cold.idle),
        cause(&r.cold.other),
    ));
    out.push_str(&format!(
        "Prunes: {} records, {} items, {} characters (compaction {}, idle {}). Shadow: {} records, {} items.\n",
        thousands(r.prunes.records as u64),
        thousands(r.prunes.items as u64),
        thousands(r.prunes.chars),
        thousands(r.prunes.compaction as u64),
        thousands(r.prunes.idle as u64),
        thousands(r.shadow.records as u64),
        thousands(r.shadow.items as u64),
    ));
    out.push_str(&format!(
        "Wrong cold guesses: {} of {} prune requests (a cache write below 50% and a cache read of 50% or more of the context).\n",
        thousands(r.wrong_guesses as u64),
        thousands(r.prune_requests as u64),
    ));
    let reuse = |x: &Reuse| {
        format!(
            "{} of {} items ({})",
            thousands(x.reused as u64),
            thousands(x.items as u64),
            x.share()
                .map_or("-".to_owned(), |p| format!("{:.1}%", p * 100.0)),
        )
    };
    out.push_str(&format!(
        "Re-use: applied {}, shadow {}.\n",
        reuse(&r.reuse_applied),
        reuse(&r.reuse_shadow),
    ));
    out.push_str(&format!(
        "Carried stubs: {} windows start with {} stubs from earlier windows (from on {}, from off {}).\n\n",
        thousands(r.carried.windows as u64),
        thousands(r.carried.stubs as u64),
        thousands(r.carried.from_on as u64),
        thousands(r.carried.from_off as u64),
    ));
    let head = [
        "Arm",
        "Windows",
        "Requests",
        "Cost per request",
        "Mean context",
        "Requests per window",
        "Re-reads per 100",
        "Recalls per 100",
        "Lost warming",
    ];
    let dash = |v: Option<f64>, f: &dyn Fn(f64) -> String| v.map_or("-".to_owned(), f);
    let rows: Vec<Vec<String>> = r
        .arms
        .iter()
        .map(|x| {
            vec![
                x.arm.to_owned(),
                thousands(x.windows as u64),
                thousands(x.requests as u64),
                dash(x.cost_per_request, &money),
                dash(x.mean_context, &|c| thousands(c.round() as u64)),
                dash(x.requests_per_window, &|v| format!("{v:.1}")),
                dash(x.rereads_per_100, &|v| format!("{v:.2}")),
                dash(x.recalls_per_100, &|v| format!("{v:.2}")),
                format!(
                    "{} ({})",
                    thousands(x.lost_warming.gaps as u64),
                    money(x.lost_warming.cost)
                ),
            ]
        })
        .collect();
    out.push_str(&columns(&head, rows));
    out.push('\n');
    let x = &r.saving;
    out.push_str(&format!(
        "Saving: gross {}, re-use cost {}, extra re-use {}, lost warming with trigger off {}, net {} ({}).\n",
        money(x.gross),
        money(x.reuse_cost),
        money(x.extra_reuse_cost),
        money(x.lost_warming_cost),
        money(x.net),
        x.share.map_or("no windows with an arm record".to_owned(), |s| {
            format!("{:.1}% of the request cost of the windows with an arm record", s * 100.0)
        }),
    ));
    match &r.arm_check {
        None => out.push_str(&format!("{}\n", no_arm_check(r.arm_check_reason))),
        Some(c) => out.push_str(&format!(
            "{} Without the windows with carried stubs: {}\n",
            arm_check_text(c),
            match (
                &r.arm_check_without_carried,
                r.arm_check_without_carried_reason
            ) {
                (Some(c), _) => arm_check_text(c)["Arm check: ".len()..].to_owned(),
                (None, Some(NoArmCheck::NoOffCost)) => {
                    format!("cannot compute: {}.", NoArmCheck::NoOffCost.reason())
                }
                (None, _) => "an arm has no window.".to_owned(),
            },
        )),
    }
    if r.arm_records {
        let check = r
            .arm_check
            .as_ref()
            .ok_or(r.arm_check_reason.unwrap_or(NoArmCheck::NoWindows));
        let (reuse, saving) = verdicts(&r.reuse_applied, &r.reuse_shadow, &r.saving, check);
        out.push_str(&format!("\n{reuse}\n{saving}\n"));
    }
    out
}

/// The arm check text when the check cannot run: "Arm check: no test-mode windows." without test-mode on windows or off
/// windows, else "Arm check: cannot compute: <reason>.".
fn no_arm_check(reason: Option<NoArmCheck>) -> String {
    match reason.unwrap_or(NoArmCheck::NoWindows) {
        NoArmCheck::NoWindows => "Arm check: no test-mode windows.".to_owned(),
        r => format!("Arm check: cannot compute: {}.", r.reason()),
    }
}
/// The applied items that the verdict lines need (spec 7.3).
const MIN_APPLIED: usize = 100;
/// The shadow items that the extra re-use verdict needs (oracle O15).
const MIN_SHADOW: usize = 50;
/// The stop rule: the extra re-use in percentage points.
const STOP_POINTS: i128 = 15;

/// A percent with a sign and 1 decimal, for example "+3.2%".
fn signed(value: f64) -> String {
    format!("{value:+.1}%")
}

/// "Arm check: on <±x.x>% vs off, 95% interval [<lo>%, <hi>%]."
fn arm_check_text(c: &ArmCheck) -> String {
    format!(
        "Arm check: on {} vs off, 95% interval [{}, {}].",
        signed(c.percent),
        signed(c.lo),
        signed(c.hi)
    )
}

/// The extra re-use in percentage points, and true when it is above the 15-point stop rule. The comparison uses whole
/// numbers, so exactly 15 points is not above the rule. None below 100 applied or below 50 shadow items.
fn extra_reuse(applied: &Reuse, shadow: &Reuse) -> Option<(f64, bool)> {
    if applied.items < MIN_APPLIED || shadow.items < MIN_SHADOW {
        return None;
    }
    let (n, m) = (applied.items as i128, shadow.items as i128);
    // (reused_a / n − reused_s / m) × 100 = (reused_a × m − reused_s × n) × 100 / (n × m).
    let diff = applied.reused as i128 * m - shadow.reused as i128 * n;
    let points = diff as f64 * 100.0 / (n * m) as f64;
    Some((points, diff * 100 > STOP_POINTS * n * m))
}

/// The two verdict lines of spec 6.9 and 7.3: the extra re-use against the stop rule, and the measured saving with the arm
/// check.
pub fn verdicts(
    applied: &Reuse,
    shadow: &Reuse,
    saving: &Saving,
    check: Result<&ArmCheck, NoArmCheck>,
) -> (String, String) {
    let reuse = match extra_reuse(applied, shadow) {
        Some((points, above)) => format!(
            "Extra re-use: {points:.1} points ({} applied items, {} shadow items) - {} the 15-point stop rule.",
            thousands(applied.items as u64),
            thousands(shadow.items as u64),
            if above { "above" } else { "below" },
        ),
        None => format!(
            "Extra re-use: not enough data yet ({} of 100 applied, {} of 50 shadow items).",
            thousands(applied.items as u64),
            thousands(shadow.items as u64),
        ),
    };
    let cost = if applied.items < MIN_APPLIED {
        format!(
            "Measured saving: not enough data yet ({} of 100 applied items).",
            thousands(applied.items as u64)
        )
    } else {
        format!(
            "Measured saving: {} ({:.1}% of request cost) after re-use - {}. {}",
            money(saving.net),
            saving.share.unwrap_or(0.0) * 100.0,
            if saving.net > 0.0 {
                "above 0"
            } else {
                "not above 0"
            },
            check.map_or_else(|e| no_arm_check(Some(e)), arm_check_text),
        )
    };
    (reuse, cost)
}

/// A cost for the JSON output: rounded to 6 decimals (a millionth of a dollar), a whole number without a fraction.
fn cost(value: f64) -> Value {
    number((value * 1e6).round() / 1e6)
}

/// The JSON object of an arm check.
fn arm_check_json(c: &ArmCheck) -> Value {
    json!({ "percent": c.percent, "lo": c.lo, "hi": c.hi })
}

/// The JSON object of the prune report, with the same values as the text. Costs have 6 decimals at most; shares,
/// percentages and means are not rounded.
pub fn prune_json(r: &PruneReport) -> Value {
    let cause = |c: &CauseCount| json!({ "count": c.count, "cost": cost(c.cost) });
    let reuse = |x: &Reuse| json!({ "items": x.items, "reused": x.reused, "share": x.share() });
    let lost = |x: &LostWarming| json!({ "gaps": x.gaps, "cost": cost(x.cost) });
    let arm = |name: &str| r.arms.iter().find(|x| x.arm == name);
    let count = |arm: &str| {
        r.rows
            .iter()
            .find(|x| x.arm == arm)
            .map_or(0, |x| x.windows)
    };
    json!({
        "sessions": r.sessions,
        "windows": {
            "count": r.windows,
            "on": count("on"),
            "off": count("off"),
            "none": count("none"),
            "rows": r.rows.iter().map(|x| json!({
                "arm": x.arm,
                "windows": x.windows,
                "requests": x.requests,
                "meanContext": x.mean_context,
                "requestCost": cost(x.request_cost),
                "warmPingCost": cost(x.warm_cost),
            })).collect::<Vec<_>>(),
        },
        "coldRequests": {
            "idleSeconds": number(IDLE_SECONDS),
            "postCompaction": cause(&r.cold.post_compaction),
            "idle": cause(&r.cold.idle),
            "other": cause(&r.cold.other),
        },
        "prunes": {
            "records": r.prunes.records,
            "items": r.prunes.items,
            "characters": r.prunes.chars,
            "compaction": r.prunes.compaction,
            "idle": r.prunes.idle,
        },
        "shadow": { "records": r.shadow.records, "items": r.shadow.items },
        "wrongGuesses": { "count": r.wrong_guesses, "of": r.prune_requests },
        "reuse": { "applied": reuse(&r.reuse_applied), "shadow": reuse(&r.reuse_shadow) },
        "carried": {
            "windows": r.carried.windows,
            "stubs": r.carried.stubs,
            "fromOn": r.carried.from_on,
            "fromOff": r.carried.from_off,
        },
        "lostWarming": {
            "on": lost(&arm("on").map(|x| x.lost_warming).unwrap_or_default()),
            "off": lost(&arm("off").map(|x| x.lost_warming).unwrap_or_default()),
        },
        "arms": r.arms.iter().map(|x| json!({
            "arm": x.arm,
            "windows": x.windows,
            "requests": x.requests,
            "costPerRequest": x.cost_per_request.map(cost),
            "meanContext": x.mean_context,
            "requestsPerWindow": x.requests_per_window,
            "reReadsPer100": x.rereads_per_100.map(number),
            "recallsPer100": x.recalls_per_100.map(number),
            "lostWarming": lost(&x.lost_warming),
        })).collect::<Vec<_>>(),
        "saving": {
            "gross": cost(r.saving.gross),
            "reuseCost": cost(r.saving.reuse_cost),
            "extraReuseCost": cost(r.saving.extra_reuse_cost),
            "lostWarmingCost": cost(r.saving.lost_warming_cost),
            "net": cost(r.saving.net),
            "requestCost": cost(r.saving.request_cost),
            "share": r.saving.share,
        },
        "armCheck": r.arm_check.as_ref().map(|c| {
            let mut v = arm_check_json(c);
            v["draws"] = json!(DRAWS);
            v["seed"] = json!(SEED);
            v["withoutCarried"] = r.arm_check_without_carried.as_ref().map_or(Value::Null, arm_check_json);
            v["withoutCarriedReason"] = json!(r.arm_check_without_carried_reason.map(NoArmCheck::reason));
            v
        }),
        "armCheckReason": r.arm_check_reason.map(NoArmCheck::reason),
        "verdicts": r.arm_records.then(|| {
            let extra = extra_reuse(&r.reuse_applied, &r.reuse_shadow);
            json!({
                "extraReuse": match extra {
                    None => "not enough data",
                    Some((_, true)) => "above",
                    Some((_, false)) => "below",
                },
                "extraReusePoints": extra.map(|(p, _)| p),
                "saving": if r.reuse_applied.items < MIN_APPLIED {
                    "not enough data"
                } else if r.saving.net > 0.0 {
                    "above 0"
                } else {
                    "not above 0"
                },
            })
        }),
    })
}

/// The text of the prune replay.
pub fn replay_text(r: &ReplayReport) -> String {
    let mut out = format!(
        "Prune replay: {} sessions, {} windows, {} requests, spend {}. Left out: {} windows with arm on or with placeholders.\n",
        thousands(r.sessions as u64),
        thousands(r.windows as u64),
        thousands(r.requests as u64),
        money(r.spend),
        thousands(r.left_out as u64),
    );
    let Some(b) = &r.break_even else {
        out.push_str(if r.windows == 0 {
            "No window to replay.\n"
        } else {
            "These sessions have no cost, so the replay has nothing to compare.\n"
        });
        return out;
    };
    let head = [
        "Policy", "Prunes", "Warm", "Items", "Saved", "Rewrite", "Re-use", "Net", "Share",
    ];
    let rows = r
        .rows
        .iter()
        .map(|row| {
            let o = &row.total;
            vec![
                row.policy.name().to_owned(),
                thousands(o.sweeps as u64),
                thousands(o.warm_sweeps as u64),
                thousands(o.items as u64),
                money(o.saved),
                money(o.rewrite),
                money(o.reuse),
                money(o.net()),
                format!("{:.1}%", 100.0 * o.net() / r.spend),
            ]
        })
        .collect();
    out.push('\n');
    out.push_str(&columns(&head, rows));
    out.push_str(&format!(
        "\nBreak-even against cold points only: {:+.2}% of the spend, 95% interval [{:+.2}%, {:+.2}%].\n",
        b.percent, b.lo, b.hi
    ));
    out.push_str(
        "The replay is an estimate: it does not change what the model does after a prune.\n",
    );
    out
}

/// The JSON object of the prune replay, with the same values as the text.
pub fn replay_json(r: &ReplayReport) -> Value {
    json!({
        "sessions": r.sessions,
        "windows": r.windows,
        "leftOut": r.left_out,
        "requests": r.requests,
        "spend": cost(r.spend),
        "policies": r.rows.iter().map(|row| {
            let o = &row.total;
            json!({
                "policy": row.policy.name(),
                "prunes": o.sweeps,
                "warmPrunes": o.warm_sweeps,
                "items": o.items,
                "saved": cost(o.saved),
                "rewrite": cost(o.rewrite),
                "reuse": cost(o.reuse),
                "net": cost(o.net()),
                "share": (r.spend > 0.0).then(|| o.net() / r.spend),
            })
        }).collect::<Vec<_>>(),
        "breakEven": r.break_even.map(|b| json!({ "percent": b.percent, "lo": b.lo, "hi": b.hi })),
    })
}
