//! The groups of compactions, and the values of each group.

use std::collections::HashSet;

use crate::compaction::CompactionValues;

/// The 4 groups, in the order of the table.
pub const GROUPS: [&str; 4] = [
    "pi summary (no package)",
    "package summary, threshold",
    "package summary, compact_context",
    "cached summary",
];

/// The group of a compaction, without the style. The first rule that applies gives the group.
pub fn group_base(c: &CompactionValues) -> &'static str {
    if c.summary_source == "cache" {
        GROUPS[3]
    } else if !c.from_hook {
        GROUPS[0]
    } else if c.source == "tool" {
        GROUPS[2]
    } else {
        GROUPS[1]
    }
}

/// The group of a compaction. When the compaction has a style marker, the name ends with ", <style>".
pub fn group_of(c: &CompactionValues) -> String {
    match &c.style {
        Some(style) => format!("{}, {}", group_base(c), style),
        None => group_base(c).to_owned(),
    }
}

/// The values of one group.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct GroupValues {
    pub name: String,
    pub count: usize,
    /// The session files with a compaction in this group.
    pub sessions: usize,
    pub median_words: f64,
    pub mean_tokens_before: f64,
    /// The mean over the compactions with a reduction. None when no compaction has one.
    pub mean_reduction: Option<f64>,
    pub rereads_per_100: f64,
    /// The share (0 to 1) of the compactions with 0 re-reads, over the compactions with a window of 1 or more assistant
    /// messages. None when no compaction of the group has such a window.
    pub zero_reread_share: Option<f64>,
    pub mean_summary_cost: f64,
}

/// The standard median: the middle value, or the mean of the two middle values for an even count. 0 for no values.
pub fn median(values: &[f64]) -> f64 {
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    let n = sorted.len();
    match n {
        0 => 0.0,
        _ if n % 2 == 1 => sorted[n / 2],
        _ => (sorted[n / 2 - 1] + sorted[n / 2]) / 2.0,
    }
}

/// The re-reads for each 100 requests in the windows: calls / window × 100. 0 when the windows have no request.
pub fn rereads_per_100(calls: usize, window: usize) -> f64 {
    if window == 0 {
        0.0
    } else {
        calls as f64 / window as f64 * 100.0
    }
}

fn mean(values: &[f64]) -> Option<f64> {
    (!values.is_empty()).then(|| values.iter().sum::<f64>() / values.len() as f64)
}

/// The sort key of a group name: the order of GROUPS, then no style before a style, then the style.
fn order(name: &str) -> (usize, String) {
    let base = GROUPS
        .iter()
        .position(|g| name == *g || name.starts_with(&format!("{g}, ")))
        .unwrap_or(GROUPS.len());
    let style = GROUPS.get(base).map_or(name, |g| &name[g.len()..]);
    (base, style.to_owned())
}

/// The values of each group. Each item is (session index, compaction). The groups come in the order of GROUPS.
pub fn group_values(items: &[(usize, &CompactionValues)]) -> Vec<GroupValues> {
    let mut names: Vec<String> = items
        .iter()
        .map(|(_, c)| group_of(c))
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    names.sort_by_key(|name| order(name));
    names
        .into_iter()
        .map(|name| {
            let members: Vec<&(usize, &CompactionValues)> =
                items.iter().filter(|(_, c)| group_of(c) == name).collect();
            let count = members.len();
            let words: Vec<f64> = members
                .iter()
                .map(|(_, c)| c.summary.words as f64)
                .collect();
            let before: Vec<f64> = members
                .iter()
                .filter_map(|(_, c)| c.tokens_before)
                .collect();
            let reductions: Vec<f64> = members.iter().filter_map(|(_, c)| c.reduction).collect();
            let costs: Vec<f64> = members.iter().map(|(_, c)| c.summary.cost).collect();
            let calls: usize = members.iter().map(|(_, c)| c.rereads.calls).sum();
            let window: usize = members.iter().map(|(_, c)| c.window).sum();
            // A compaction at the end of a session has no window: no request could read a file again.
            let measured: Vec<&&(usize, &CompactionValues)> =
                members.iter().filter(|(_, c)| c.window > 0).collect();
            GroupValues {
                sessions: members
                    .iter()
                    .map(|(s, _)| *s)
                    .collect::<HashSet<_>>()
                    .len(),
                median_words: median(&words),
                mean_tokens_before: mean(&before).unwrap_or(0.0),
                mean_reduction: mean(&reductions),
                rereads_per_100: rereads_per_100(calls, window),
                zero_reread_share: (!measured.is_empty()).then(|| {
                    measured
                        .iter()
                        .filter(|(_, c)| c.rereads.calls == 0)
                        .count() as f64
                        / measured.len() as f64
                }),
                mean_summary_cost: mean(&costs).unwrap_or(0.0),
                name,
                count,
            }
        })
        .collect()
}
