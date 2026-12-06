//! The plain table and the JSON line of a session.

use std::path::Path;

use serde_json::{json, Value};

use crate::compaction::{CompactionValues, ToolCallValues};
use crate::groups::{group_of, GroupValues};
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
    out.push_str(&line(head.iter().map(|h| h.to_string()).collect()));
    for row in rows {
        out.push_str(&line(row));
    }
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
