//! The values of one session: the requests, their context and cost, the summaries, and the cache-warm requests.

use crate::reader::{Rec, COMPACT_TOOL, NOTE_TYPES};

/// The count and the cost of the cache-warm requests of pi.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CacheWarm {
    pub requests: usize,
    pub cost: f64,
}

/// The values of one session file.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SessionValues {
    /// Assistant messages with a usage.
    pub requests: usize,
    pub compactions: usize,
    /// Context notes of both package names.
    pub notes: usize,
    /// compact_context calls.
    pub tool_calls: usize,
    /// The mean of input + cacheRead + cacheWrite of the requests, rounded down.
    pub mean_context: u64,
    /// The sum of cacheRead divided by the sum of the request context.
    pub cache_share: f64,
    /// The cost of the requests.
    pub cost: f64,
    pub cost_per_request: f64,
    /// thinking_dropped diagnostics.
    pub thinking_dropped: usize,
    /// The cost of the summary requests (the usage of the compaction entries).
    pub summary_cost: f64,
    pub summary_cache_share: f64,
    pub cache_warm: CacheWarm,
    /// cost + summary_cost + the cost of the cache-warm requests.
    pub total_cost: f64,
}

/// The values of a session from its records.
pub fn session_values(recs: &[Rec]) -> SessionValues {
    let requests: Vec<_> = recs
        .iter()
        .filter(|r| r.is_assistant())
        .filter_map(|r| r.usage.as_ref())
        .collect();
    let context: f64 = requests.iter().map(|u| u.context()).sum();
    let cost: f64 = requests.iter().map(|u| u.cost).sum();
    let compactions: Vec<_> = recs
        .iter()
        .filter(|r| r.entry_type == "compaction")
        .collect();
    let summaries: Vec<_> = compactions
        .iter()
        .map(|r| r.usage.clone().unwrap_or_default())
        .collect();
    let summary_cost: f64 = summaries.iter().map(|u| u.cost).sum();
    let summary_context: f64 = summaries.iter().map(|u| u.context()).sum();
    let warm: Vec<_> = recs
        .iter()
        .filter(|r| r.entry_type == "usage" && r.usage_kind.as_deref() == Some("cache_warm"))
        .map(|r| r.usage.clone().unwrap_or_default())
        .collect();
    let cache_warm = CacheWarm {
        requests: warm.len(),
        cost: warm.iter().map(|u| u.cost).sum(),
    };
    SessionValues {
        requests: requests.len(),
        compactions: compactions.len(),
        notes: recs
            .iter()
            .filter(|r| {
                r.entry_type == "custom_message"
                    && r.custom_type
                        .as_deref()
                        .is_some_and(|t| NOTE_TYPES.contains(&t))
            })
            .count(),
        tool_calls: recs
            .iter()
            .filter(|r| r.is_assistant())
            .map(|r| {
                r.tool_calls
                    .iter()
                    .filter(|c| c.name == COMPACT_TOOL)
                    .count()
            })
            .sum(),
        mean_context: if requests.is_empty() {
            0
        } else {
            (context / requests.len() as f64).floor() as u64
        },
        cache_share: requests.iter().map(|u| u.cache_read).sum::<f64>() / context.max(1.0),
        cost,
        cost_per_request: if requests.is_empty() {
            0.0
        } else {
            cost / requests.len() as f64
        },
        thinking_dropped: recs
            .iter()
            .filter(|r| r.is_assistant() && r.usage.is_some())
            .map(|r| r.thinking_dropped)
            .sum(),
        summary_cost,
        summary_cache_share: summaries.iter().map(|u| u.cache_read).sum::<f64>()
            / summary_context.max(1.0),
        total_cost: cost + summary_cost + cache_warm.cost,
        cache_warm,
    }
}
