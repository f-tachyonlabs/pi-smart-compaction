//! The values of each compaction and of each compact_context call in a session.
//!
//! The rules are those of `measure.sh` v2 and `quality-measure.py` (2026-12-05). The values use the file order of the entries,
//! not the session tree.

use std::collections::{HashMap, HashSet};

use crate::reader::{Rec, ToolResult, COMPACT_TOOL, NOTE_TYPES, TOOL_FAILURE_TYPES};

/// The count of assistant messages after a compaction in which the re-reads count.
pub const WINDOW: usize = 40;

/// The values of the summary request of a compaction.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SummaryValues {
    /// The words of the summary without the file lists that pi appends.
    pub words: usize,
    pub cost: f64,
    pub cache_share: f64,
    pub input: u64,
    pub output: u64,
}

/// The read calls after a compaction (in the window) on a path that the compaction lost.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Rereads {
    pub calls: usize,
    pub paths: usize,
    /// The characters of the results divided by 4, rounded down.
    pub tokens: usize,
}

/// The values of one compaction.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CompactionValues {
    /// The id of the compaction entry.
    pub id: Option<String>,
    pub time: Option<String>,
    /// "tool" when the last assistant message before the compaction has a compact_context call with a result that is not an
    /// error; else "pi". A failure message of the tool or an earlier compaction between them gives "pi".
    pub source: &'static str,
    pub tokens_before: Option<f64>,
    /// The context of the first good request after the compaction, before the next compaction.
    pub after: Option<u64>,
    /// tokens_before / after.
    pub reduction: Option<f64>,
    /// The context notes after the previous compaction and before this one.
    pub notes: usize,
    /// The token count in each note, when the note has one.
    pub note_tokens: Vec<Option<u64>>,
    pub summary: SummaryValues,
    pub rereads: Rereads,
    /// "cache" or "pi" (`details.summarySource`; "pi" when the key does not exist).
    pub summary_source: String,
    /// True when an extension wrote the summary.
    pub from_hook: bool,
    /// The assistant messages in the window after the compaction (at most 40).
    pub window: usize,
    /// The count of the lost paths.
    pub lost: usize,
    /// The count of the 6 pi headings in the summary.
    pub headings: usize,
    /// `details.smartCompaction.style`.
    pub style: Option<String>,
    /// `details.cachedAttempt.reason`.
    pub cached_attempt_reason: Option<String>,
}

/// The values of one compact_context call.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ToolCallValues {
    pub time: Option<String>,
    /// totalTokens of the request with the call: the value that the tool measures.
    pub context: u64,
    pub keep_words: usize,
    /// "planned", "no result", or "error: <text>".
    pub result: String,
}

/// The tool results by toolCallId. A later result with the same id replaces an earlier one. A result without an id (or with
/// an empty id) matches no call, so it is not in the map.
fn results_by_id(recs: &[Rec]) -> HashMap<&str, &ToolResult> {
    recs.iter()
        .filter_map(|r| r.tool_result.as_ref())
        .filter_map(|t| {
            t.tool_call_id
                .as_deref()
                .filter(|id| !id.is_empty())
                .map(|id| (id, t))
        })
        .collect()
}

/// The result of a call id. A call without an id has no result.
fn result_of<'a>(
    results: &HashMap<&str, &'a ToolResult>,
    id: Option<&str>,
) -> Option<&'a ToolResult> {
    id.and_then(|id| results.get(id).copied())
}

/// The values of each compact_context call.
pub fn tool_call_values(recs: &[Rec]) -> Vec<ToolCallValues> {
    let results = results_by_id(recs);
    let mut out = Vec::new();
    for rec in recs.iter().filter(|r| r.is_assistant()) {
        for call in rec.tool_calls.iter().filter(|c| c.name == COMPACT_TOOL) {
            let result = match result_of(&results, call.id.as_deref()) {
                None => "no result".to_owned(),
                Some(r) if r.is_error => format!("error: {}", r.text.as_deref().unwrap_or("")),
                Some(_) => "planned".to_owned(),
            };
            out.push(ToolCallValues {
                time: rec.timestamp.clone(),
                context: rec.usage.as_ref().map_or(0.0, |u| u.total()) as u64,
                keep_words: call
                    .keep
                    .as_deref()
                    .map_or(0, |k| k.split_whitespace().count()),
                result,
            });
        }
    }
    out
}

/// The token count in a context note: the number after "the context has " and before " tokens", without commas.
pub fn note_tokens(text: &str) -> Option<u64> {
    const START: &str = "the context has ";
    for (at, _) in text.match_indices(START) {
        let rest = &text[at + START.len()..];
        let digits = rest
            .find(|c: char| !(c.is_ascii_digit() || c == ','))
            .unwrap_or(rest.len());
        if digits > 0 && rest[digits..].starts_with(" tokens") {
            let number: String = rest[..digits].chars().filter(|c| *c != ',').collect();
            return number.parse().ok();
        }
    }
    None
}

/// The values of each compaction.
pub fn compaction_values(recs: &[Rec]) -> Vec<CompactionValues> {
    let results = results_by_id(recs);
    // The index of each id. A later entry with the same id replaces an earlier one.
    let ids: HashMap<&str, usize> = recs
        .iter()
        .enumerate()
        .filter_map(|(i, r)| {
            r.id.as_deref()
                .filter(|id| !id.is_empty())
                .map(|id| (id, i))
        })
        .collect();
    let indexes: Vec<usize> = recs
        .iter()
        .enumerate()
        .filter(|(_, r)| r.compaction.is_some())
        .map(|(i, _)| i)
        .collect();

    // (path, call id) for each read call with a path in recs[start..end]. A read call without a path is not a lost path.
    let reads = |start: usize, end: usize| -> Vec<(&str, Option<&str>)> {
        recs.iter()
            .take(end)
            .skip(start)
            .filter(|r| r.is_assistant())
            .flat_map(|r| r.tool_calls.iter().filter(|c| c.name == "read"))
            .filter_map(|c| c.path.as_deref().map(|p| (p, c.id.as_deref())))
            .collect()
    };

    let source_of = |index: usize| -> &'static str {
        for rec in recs[..index].iter().rev() {
            if rec.compaction.is_some() {
                return "pi";
            }
            if rec.entry_type == "custom_message"
                && rec
                    .custom_type
                    .as_deref()
                    .is_some_and(|t| TOOL_FAILURE_TYPES.contains(&t))
            {
                return "pi";
            }
            if rec.is_assistant() {
                let planned = rec
                    .tool_calls
                    .iter()
                    .filter(|c| c.name == COMPACT_TOOL)
                    .any(|c| result_of(&results, c.id.as_deref()).is_some_and(|r| !r.is_error));
                return if planned { "tool" } else { "pi" };
            }
        }
        "pi"
    };

    let mut out = Vec::new();
    let (mut previous_index, mut previous_kept): (Option<usize>, usize) = (None, 0);
    for (n, &index) in indexes.iter().enumerate() {
        let rec = &recs[index];
        let c = rec.compaction.as_ref().expect("a compaction record");
        let next_index = indexes.get(n + 1).copied().unwrap_or(recs.len());

        let after = recs[index + 1..next_index]
            .iter()
            .filter(|r| {
                r.is_assistant() && !matches!(r.stop_reason.as_deref(), Some("error" | "aborted"))
            })
            .filter_map(|r| r.usage.as_ref())
            .find(|u| u.total() > 0.0)
            .map(|u| u.context());

        let start = previous_index.map_or(0, |i| i + 1);
        let notes: Vec<&Rec> = recs[start..index]
            .iter()
            .filter(|r| {
                r.entry_type == "custom_message"
                    && r.custom_type
                        .as_deref()
                        .is_some_and(|t| NOTE_TYPES.contains(&t))
            })
            .collect();

        let kept = c
            .first_kept_entry_id
            .as_deref()
            .and_then(|id| ids.get(id).copied())
            .unwrap_or(index);
        let before_kept: HashSet<&str> = reads(previous_kept, kept)
            .into_iter()
            .map(|(p, _)| p)
            .collect();
        let in_kept: HashSet<&str> = reads(kept, index).into_iter().map(|(p, _)| p).collect();
        let lost: HashSet<&str> = before_kept.difference(&in_kept).copied().collect();

        let (mut window_end, mut seen) = (index + 1, 0);
        while window_end < next_index && seen < WINDOW {
            if recs[window_end].is_assistant() {
                seen += 1;
            }
            window_end += 1;
        }
        let again: Vec<(&str, Option<&str>)> = reads(index + 1, window_end)
            .into_iter()
            .filter(|(p, _)| lost.contains(p))
            .collect();
        let reread_chars: usize = again
            .iter()
            .filter_map(|(_, id)| result_of(&results, *id))
            .map(|r| r.text_len)
            .sum();

        let usage = rec.usage.clone().unwrap_or_default();
        out.push(CompactionValues {
            id: rec.id.clone(),
            time: rec.timestamp.clone(),
            source: source_of(index),
            tokens_before: c.tokens_before,
            after: after.map(|a| a as u64),
            reduction: match (c.tokens_before, after) {
                (Some(before), Some(a)) if a != 0.0 => Some(before / a),
                _ => None,
            },
            notes: notes.len(),
            note_tokens: notes
                .iter()
                .map(|r| note_tokens(r.note_text.as_deref().unwrap_or("")))
                .collect(),
            summary: SummaryValues {
                words: c.words,
                cost: usage.cost,
                cache_share: usage.cache_read / usage.context().max(1.0),
                input: usage.input as u64,
                output: usage.output as u64,
            },
            rereads: Rereads {
                calls: again.len(),
                paths: again.iter().map(|(p, _)| *p).collect::<HashSet<_>>().len(),
                tokens: reread_chars / 4,
            },
            summary_source: c.summary_source.clone().unwrap_or_else(|| "pi".to_owned()),
            from_hook: c.from_hook,
            window: seen,
            lost: lost.len(),
            headings: c.headings,
            style: c.style.clone(),
            cached_attempt_reason: c.cached_attempt_reason.clone(),
        });
        previous_index = Some(index);
        previous_kept = kept;
    }
    out
}
