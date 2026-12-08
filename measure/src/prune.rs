//! The prune report: the windows of each session, the cold requests and their cause, the prune records, and the wrong cold
//! guesses.
//!
//! A window is the part of a branch path between two compactions. The tool finds the window of each entry from the `parentId`
//! chain, not from the file order: a file can hold several branches, and an entry of one branch can come after a compaction
//! of another branch (oracle O8).

use std::collections::HashMap;

use crate::reader::{ArmRec, Rec, Usage};

/// A request is cold when its cache write is this share of its context or more (decision D5).
pub const COLD_SHARE: f64 = 0.5;
/// The idle time in seconds after which the report gives the idle cause: the 5-minute cache plus the 30 s margin (D5).
pub const IDLE_SECONDS: f64 = 330.0;
/// The key of the window before the first compaction of a branch.
pub const ROOT: &str = "root";

/// One window of a session.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Window {
    /// The index of the session in the report.
    pub session: usize,
    /// The id of the compaction that starts the window, or "root".
    pub key: String,
    /// The first arm record of the window (file order). None when the window has no arm record.
    pub arm: Option<ArmRec>,
    /// The record indexes of the requests (good requests, see `is_request`), in file order.
    pub requests: Vec<usize>,
    /// The time of the first entry of the window (file order).
    pub first_time: Option<String>,
    /// The record indexes of the `cache_warm` usage entries, in file order.
    pub warm_pings: Vec<usize>,
    /// The record index of the compaction that starts the window. None for the root window.
    pub start: Option<usize>,
}

/// The cause of a cold request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cause {
    /// The first request after a compaction on its branch.
    PostCompaction,
    /// More than 330 s since the last request or warm ping on its branch.
    Idle,
    /// All other cold requests, for example the first request of a session.
    Other,
}

/// One prune record (applied or shadow) in a window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PruneEvent {
    /// The index of the window in `SessionPrune.windows`.
    pub window: usize,
    /// The record index of the prune record.
    pub record: usize,
    /// The record index of the nearest request among the ancestors of the record: the prune request.
    pub request: Option<usize>,
}

/// The parent index of each record. A `parentId` that names an earlier entry gives that entry. A null `parentId` gives no
/// parent (the root of the tree). A missing `parentId`, a value of a wrong type, or an id that no earlier entry has gives the
/// entry before it in the file (old pi files have no `parentId`). So each parent index is less than the index of the record.
pub fn parents(recs: &[Rec]) -> Vec<Option<usize>> {
    let mut ids: HashMap<&str, usize> = HashMap::new();
    let mut out = Vec::with_capacity(recs.len());
    for (i, rec) in recs.iter().enumerate() {
        let parent = if rec.parent_null {
            None
        } else {
            match rec.parent_id.as_deref().and_then(|p| ids.get(p).copied()) {
                Some(p) => Some(p),
                None => i.checked_sub(1),
            }
        };
        out.push(parent);
        if let Some(id) = rec.id.as_deref().filter(|id| !id.is_empty()) {
            ids.insert(id, i);
        }
    }
    out
}

/// True when the record is a request of the report. The report uses one rule for all requests: the window lists, the causes,
/// the last touch and the prune requests. The rule is `Rec::is_good_request`, the rule of the compaction table. Thus a failed
/// attempt (stop reason "error" or "aborted") or a usage of 0 tokens is not a request, and it is not a touch of the cache.
fn is_request(rec: &Rec) -> bool {
    rec.is_good_request()
}

/// True for a `cache_warm` usage entry of pi.
fn is_warm_ping(rec: &Rec) -> bool {
    rec.entry_type == "usage" && rec.usage_kind.as_deref() == Some("cache_warm")
}

/// The windows of all records, and the window index of each record. A window has the index of its first entry (file order).
fn assign(recs: &[Rec], parents: &[Option<usize>], session: usize) -> (Vec<Window>, Vec<usize>) {
    let mut windows: Vec<Window> = Vec::new();
    let mut root: Option<usize> = None;
    let mut window_of: Vec<usize> = Vec::with_capacity(recs.len());
    for (i, rec) in recs.iter().enumerate() {
        let w = if rec.compaction.is_some() {
            windows.push(Window {
                session,
                key: rec.id.clone().unwrap_or_default(),
                start: Some(i),
                ..Window::default()
            });
            windows.len() - 1
        } else if let Some(p) = parents[i] {
            window_of[p]
        } else {
            *root.get_or_insert_with(|| {
                windows.push(Window {
                    session,
                    key: ROOT.to_owned(),
                    ..Window::default()
                });
                windows.len() - 1
            })
        };
        window_of.push(w);
        let window = &mut windows[w];
        if window.first_time.is_none() {
            window.first_time = rec.timestamp.clone();
        }
        if is_request(rec) {
            window.requests.push(i);
        }
        if is_warm_ping(rec) {
            window.warm_pings.push(i);
        }
        if window.arm.is_none() {
            window.arm = rec.arm.clone();
        }
    }
    (windows, window_of)
}

/// The windows of a session that have one or more requests, in the order of their first entry.
pub fn windows(recs: &[Rec], session: usize) -> Vec<Window> {
    let (all, _) = assign(recs, &parents(recs), session);
    all.into_iter().filter(|w| !w.requests.is_empty()).collect()
}

/// True when the request is cold: its cache write is 50% of its context or more (D5). A request without context is not cold.
pub fn is_cold(u: &Usage) -> bool {
    let context = u.context();
    context > 0.0 && u.cache_write >= COLD_SHARE * context
}

/// The days from 1970-01-01 to a date of the Gregorian calendar.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// The milliseconds since 1970 of a UTC time of the form YYYY-MM-DDTHH:MM:SS[.fff]Z. Another form gives None.
pub fn iso_ms(time: &str) -> Option<f64> {
    let b = time.as_bytes();
    if b.len() < 20 || !time.ends_with('Z') || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' {
        return None;
    }
    let field = |from: usize, to: usize| time.get(from..to)?.parse::<i64>().ok();
    let (year, month, day) = (field(0, 4)?, field(5, 7)?, field(8, 10)?);
    let (hour, minute, second) = (field(11, 13)?, field(14, 16)?, field(17, 19)?);
    let fraction = &time[19..time.len() - 1];
    let millis = match fraction.strip_prefix('.') {
        None if fraction.is_empty() => 0.0,
        Some(digits) if !digits.is_empty() && digits.bytes().all(|c| c.is_ascii_digit()) => {
            format!("0.{digits}").parse::<f64>().ok()? * 1000.0
        }
        _ => return None,
    };
    let days = days_from_civil(year, month, day);
    let seconds = days * 86_400 + hour * 3_600 + minute * 60 + second;
    Some(seconds as f64 * 1000.0 + millis)
}

/// The time of the last touch of the cache before a record, on its ancestor path: the `message.timestamp` of the nearest
/// request, or the time of a nearer `cache_warm` usage entry. When the nearest request has no `message.timestamp`, use its
/// entry `timestamp`. None when the path has no touch with a time.
fn last_touch(recs: &[Rec], parents: &[Option<usize>], index: usize) -> Option<f64> {
    let mut at = parents[index];
    while let Some(i) = at {
        let rec = &recs[i];
        if is_request(rec) {
            return rec
                .message_time_ms
                .or_else(|| rec.timestamp.as_deref().and_then(iso_ms));
        }
        if is_warm_ping(rec) {
            if let Some(ms) = rec.timestamp.as_deref().and_then(iso_ms) {
                return Some(ms);
            }
        }
        at = parents[i];
    }
    None
}

/// The nearest request among the ancestors of a record, in the same window. None when the window has no such request.
fn request_ancestor(
    recs: &[Rec],
    parents: &[Option<usize>],
    window_of: &[usize],
    index: usize,
) -> Option<usize> {
    let mut at = parents[index];
    while let Some(i) = at {
        if window_of[i] != window_of[index] {
            return None;
        }
        if is_request(&recs[i]) {
            return Some(i);
        }
        at = parents[i];
    }
    None
}

/// The cause of a cold request. Post-compaction: the request is in a window of a compaction, and no other request of the
/// window is among its ancestors. Idle: more than 330 s from the last touch (the last request or warm ping on the ancestor
/// path) to the `message.timestamp` of the request. Else other.
pub fn cause(recs: &[Rec], parents: &[Option<usize>], window: &Window, index: usize) -> Cause {
    if let Some(start) = window.start {
        // Each entry of the window has the compaction among its ancestors. Walk up to it, and stop at the first request.
        let mut at = parents[index];
        while let Some(i) = at.filter(|&i| i != start && !is_request(&recs[i])) {
            at = parents[i];
        }
        if at == Some(start) {
            return Cause::PostCompaction;
        }
    }
    let now = recs[index].message_time_ms;
    match (now, last_touch(recs, parents, index)) {
        (Some(now), Some(then)) if (now - then) / 1000.0 > IDLE_SECONDS => Cause::Idle,
        _ => Cause::Other,
    }
}

/// The prune values of one session.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SessionPrune {
    pub recs: Vec<Rec>,
    /// The parent index of each record (see `parents`).
    pub parents: Vec<Option<usize>>,
    /// The windows with one or more requests that the filter keeps, in the order of their first entry.
    pub windows: Vec<Window>,
    /// The index in `windows` of the window of each record. None when the filter does not keep the window.
    pub window_of: Vec<Option<usize>>,
    /// The prune records (applied and shadow) in the kept windows, in file order.
    pub events: Vec<PruneEvent>,
}

impl SessionPrune {
    /// The prune values of a session. keep selects the windows (for example by the time of their first entry).
    pub fn new(recs: Vec<Rec>, session: usize, keep: impl Fn(&Window) -> bool) -> Self {
        let parents = parents(&recs);
        let (all, all_of) = assign(&recs, &parents, session);
        let mut index: Vec<Option<usize>> = vec![None; all.len()];
        let mut windows = Vec::new();
        for (i, w) in all.into_iter().enumerate() {
            if !w.requests.is_empty() && keep(&w) {
                index[i] = Some(windows.len());
                windows.push(w);
            }
        }
        let window_of: Vec<Option<usize>> = all_of.iter().map(|&w| index[w]).collect();
        let events = recs
            .iter()
            .enumerate()
            .filter(|(_, r)| r.prune.is_some())
            .filter_map(|(i, _)| {
                Some(PruneEvent {
                    window: window_of[i]?,
                    record: i,
                    request: request_ancestor(&recs, &parents, &all_of, i),
                })
            })
            .collect();
        SessionPrune {
            recs,
            parents,
            windows,
            window_of,
            events,
        }
    }
}

/// The values of the windows of one arm.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ArmWindows {
    /// "on", "off", or "none" (no arm record).
    pub arm: &'static str,
    pub windows: usize,
    pub requests: usize,
    /// The mean context of the requests. None without requests.
    pub mean_context: Option<f64>,
    /// The cost of the requests.
    pub request_cost: f64,
    /// The cost of the `cache_warm` usage entries.
    pub warm_cost: f64,
}

/// The count and the cost of the cold requests of one cause.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CauseCount {
    pub count: usize,
    pub cost: f64,
}

/// The cold requests by cause.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ColdRequests {
    pub post_compaction: CauseCount,
    pub idle: CauseCount,
    pub other: CauseCount,
}

/// The applied prune records.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Prunes {
    pub records: usize,
    pub items: usize,
    /// The characters of the items, rounded.
    pub chars: u64,
    /// The records with trigger "compaction".
    pub compaction: usize,
    /// The records with trigger "idle".
    pub idle: usize,
}

/// The shadow records (`applied` false).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Shadow {
    pub records: usize,
    pub items: usize,
}

/// The prune report of all sessions.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PruneReport {
    pub sessions: usize,
    pub windows: usize,
    /// The rows "on", "off", and "none", in this order.
    pub rows: Vec<ArmWindows>,
    pub cold: ColdRequests,
    pub prunes: Prunes,
    pub shadow: Shadow,
    /// The prune requests (applied and shadow) with a cache write below 50% of the context (oracle O3).
    pub wrong_guesses: usize,
    /// The different prune requests of the applied and shadow records.
    pub prune_requests: usize,
}

/// The arm row of a window: "on", "off", or "none" (no arm record, or an arm of another value).
pub fn arm_name(window: &Window) -> &'static str {
    match window.arm.as_ref().map(|a| a.arm.as_str()) {
        Some("on") => "on",
        Some("off") => "off",
        _ => "none",
    }
}

/// The prune report of the sessions.
pub fn report(sessions: &[SessionPrune]) -> PruneReport {
    let mut rows: Vec<ArmWindows> = ["on", "off", "none"]
        .into_iter()
        .map(|arm| ArmWindows {
            arm,
            ..ArmWindows::default()
        })
        .collect();
    let mut contexts = [0.0_f64; 3];
    let mut r = PruneReport {
        sessions: sessions.len(),
        ..PruneReport::default()
    };
    for s in sessions {
        for w in &s.windows {
            r.windows += 1;
            let row = match arm_name(w) {
                "on" => 0,
                "off" => 1,
                _ => 2,
            };
            rows[row].windows += 1;
            for &i in &w.requests {
                let u = s.recs[i].usage.as_ref().expect("a request has a usage");
                rows[row].requests += 1;
                contexts[row] += u.context();
                rows[row].request_cost += u.cost;
                if is_cold(u) {
                    let count = match cause(&s.recs, &s.parents, w, i) {
                        Cause::PostCompaction => &mut r.cold.post_compaction,
                        Cause::Idle => &mut r.cold.idle,
                        Cause::Other => &mut r.cold.other,
                    };
                    count.count += 1;
                    count.cost += u.cost;
                }
            }
            rows[row].warm_cost += w
                .warm_pings
                .iter()
                .filter_map(|&i| s.recs[i].usage.as_ref())
                .map(|u| u.cost)
                .sum::<f64>();
        }
        let mut requests: Vec<usize> = Vec::new();
        let mut chars = 0.0;
        for e in &s.events {
            let p = s.recs[e.record].prune.as_ref().expect("a prune record");
            if p.applied {
                r.prunes.records += 1;
                r.prunes.items += p.items.len();
                chars += p.items.iter().map(|i| i.chars).sum::<f64>();
                match p.trigger.as_str() {
                    "compaction" => r.prunes.compaction += 1,
                    "idle" => r.prunes.idle += 1,
                    _ => {}
                }
            } else {
                r.shadow.records += 1;
                r.shadow.items += p.items.len();
            }
            if let Some(q) = e.request.filter(|q| !requests.contains(q)) {
                requests.push(q);
            }
        }
        r.prunes.chars += chars.round() as u64;
        r.prune_requests += requests.len();
        r.wrong_guesses += requests
            .iter()
            .filter_map(|&q| s.recs[q].usage.as_ref())
            .filter(|u| u.cache_write < COLD_SHARE * u.context())
            .count();
    }
    for (row, context) in rows.iter_mut().zip(contexts) {
        row.mean_context = (row.requests > 0).then(|| context / row.requests as f64);
    }
    r.rows = rows;
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usage(read: f64, write: f64) -> Usage {
        Usage {
            input: 10.0,
            cache_read: read,
            cache_write: write,
            ..Usage::default()
        }
    }

    fn rec(id: &str, parent: Option<&str>) -> Rec {
        Rec {
            entry_type: "message".to_owned(),
            id: Some(id.to_owned()),
            parent_id: parent.map(str::to_owned),
            parent_null: parent.is_none(),
            ..Rec::default()
        }
    }

    fn request(id: &str, parent: Option<&str>, seconds: f64, u: Usage) -> Rec {
        Rec {
            role: Some("assistant".to_owned()),
            usage: Some(u),
            message_time_ms: Some(seconds * 1000.0),
            ..rec(id, parent)
        }
    }

    /// A failed attempt: an assistant message with a usage of 5 tokens and the stop reason `reason`.
    fn failed(id: &str, parent: Option<&str>, seconds: f64, reason: &str) -> Rec {
        Rec {
            stop_reason: Some(reason.to_owned()),
            ..request(id, parent, seconds, usage(0.0, 0.0).with_total(5.0))
        }
    }

    fn compaction(id: &str, parent: &str) -> Rec {
        Rec {
            entry_type: "compaction".to_owned(),
            id: Some(id.to_owned()),
            parent_id: Some(parent.to_owned()),
            compaction: Some(crate::reader::CompactionRec::default()),
            ..Rec::default()
        }
    }

    trait WithTotal {
        fn with_total(self, total: f64) -> Self;
    }

    impl WithTotal for Usage {
        fn with_total(self, total: f64) -> Self {
            Usage {
                total_tokens: total,
                ..self
            }
        }
    }

    #[test]
    fn a_failed_attempt_after_a_compaction_does_not_hide_the_post_compaction_cause() {
        let recs = vec![
            request("a", None, 0.0, usage(0.0, 100.0)),
            compaction("K", "a"),
            failed("e", Some("K"), 10.0, "error"),
            request("c", Some("e"), 20.0, usage(0.0, 100.0)),
        ];
        let p = parents(&recs);
        let w = windows(&recs, 0);
        assert_eq!(w[1].key, "K");
        assert_eq!(cause(&recs, &p, &w[1], 3), Cause::PostCompaction);
    }

    #[test]
    fn a_failed_attempt_is_not_a_touch_of_the_cache() {
        // The case of the ruling: the final answer, an error attempt 10 s later, a cold request 600 s after the answer.
        let recs = vec![
            request("a", None, 0.0, usage(0.0, 100.0)),
            failed("e", Some("a"), 10.0, "error"),
            request("c", Some("e"), 600.0, usage(0.0, 100.0)),
        ];
        let p = parents(&recs);
        assert_eq!(cause(&recs, &p, &windows(&recs, 0)[0], 2), Cause::Idle);
        // An aborted attempt 300 s after the answer: 300 s to the cold request, but 600 s since the last good request.
        let recs = vec![
            request("a", None, 0.0, usage(0.0, 100.0)),
            failed("e", Some("a"), 300.0, "aborted"),
            request("c", Some("e"), 600.0, usage(0.0, 100.0)),
        ];
        let p = parents(&recs);
        assert_eq!(cause(&recs, &p, &windows(&recs, 0)[0], 2), Cause::Idle);
    }

    #[test]
    fn a_failed_attempt_or_an_empty_usage_is_not_a_request_of_the_window() {
        let empty = Rec {
            stop_reason: Some("stop".to_owned()),
            ..request("z", Some("x"), 3.0, Usage::default())
        };
        let recs = vec![
            request("a", None, 0.0, usage(0.0, 100.0)),
            failed("e", Some("a"), 1.0, "error"),
            failed("x", Some("e"), 2.0, "aborted"),
            empty,
            request("c", Some("z"), 4.0, usage(100.0, 0.0)),
        ];
        let w = windows(&recs, 0);
        assert_eq!(w.len(), 1);
        assert_eq!(w[0].requests, [0, 4]);
        let r = report(&[SessionPrune::new(recs, 0, |_| true)]);
        assert_eq!(r.rows[2].requests, 2);
        assert_eq!(r.rows[2].mean_context, Some(110.0));
    }

    #[test]
    fn the_prune_request_is_the_nearest_good_request() {
        let prune = Rec {
            entry_type: "custom".to_owned(),
            prune: Some(crate::reader::PruneRec::default()),
            ..rec("p", Some("e"))
        };
        let recs = vec![
            request("a", None, 0.0, usage(0.0, 100.0)),
            failed("e", Some("a"), 1.0, "error"),
            prune,
        ];
        let s = SessionPrune::new(recs, 0, |_| true);
        assert_eq!(s.events.len(), 1);
        assert_eq!(s.events[0].request, Some(0));
    }

    #[test]
    fn a_request_without_a_message_time_uses_its_entry_time_as_the_touch() {
        let a = Rec {
            message_time_ms: None,
            timestamp: Some("1970-01-01T00:00:00.000Z".to_owned()),
            ..request("a", None, 0.0, usage(0.0, 100.0))
        };
        let recs = vec![a, request("c", Some("a"), 600.0, usage(0.0, 100.0))];
        let p = parents(&recs);
        assert_eq!(cause(&recs, &p, &windows(&recs, 0)[0], 1), Cause::Idle);
    }

    #[test]
    fn a_request_is_cold_from_half_of_the_context() {
        assert!(is_cold(&usage(0.0, 10.0)));
        assert!(is_cold(&usage(490.0, 500.0)));
        assert!(!is_cold(&usage(491.0, 499.0)));
        assert!(!is_cold(&Usage::default()));
    }

    #[test]
    fn iso_times_give_milliseconds() {
        assert_eq!(iso_ms("1970-01-01T00:00:00.000Z"), Some(0.0));
        assert_eq!(iso_ms("1970-01-02T00:00:01Z"), Some(86_401_000.0));
        assert_eq!(
            iso_ms("2026-12-06T09:00:00.000Z"),
            Some(1_796_547_600_000.0)
        );
        assert_eq!(iso_ms("2026-12-06T09:00:00.5Z"), Some(1_796_547_600_500.0));
        assert_eq!(iso_ms("2026-12-06T09:00:00+01:00"), None);
        assert_eq!(iso_ms("2026-12-06"), None);
        assert_eq!(iso_ms("2026-12-06T09:00:00.Z"), None);
    }

    #[test]
    fn a_warm_ping_on_the_path_is_a_touch() {
        let ping = Rec {
            entry_type: "usage".to_owned(),
            id: Some("w".to_owned()),
            parent_id: Some("a".to_owned()),
            usage_kind: Some("cache_warm".to_owned()),
            timestamp: Some("1970-01-01T00:05:00.000Z".to_owned()),
            usage: Some(Usage::default()),
            ..Rec::default()
        };
        let recs = vec![
            request("a", None, 0.0, usage(0.0, 100.0)),
            ping,
            request("b", Some("w"), 600.0, usage(0.0, 100.0)),
            // A sibling of the ping: its last touch is the request "a".
            request("c", Some("a"), 600.0, usage(0.0, 100.0)),
        ];
        let p = parents(&recs);
        let w = &windows(&recs, 0)[0];
        assert_eq!(cause(&recs, &p, w, 2), Cause::Other);
        assert_eq!(cause(&recs, &p, w, 3), Cause::Idle);
        assert_eq!(cause(&recs, &p, w, 0), Cause::Other);
    }

    #[test]
    fn a_parent_id_that_no_earlier_entry_has_gives_the_entry_before() {
        let recs = vec![
            rec("a", None),
            rec("b", Some("a")),
            rec("c", Some("zzz")),
            rec("d", Some("e")),
            rec("e", Some("a")),
        ];
        assert_eq!(parents(&recs), [None, Some(0), Some(1), Some(2), Some(0)]);
    }

    #[test]
    fn the_second_request_after_a_compaction_is_not_post_compaction() {
        let compaction = Rec {
            entry_type: "compaction".to_owned(),
            id: Some("K".to_owned()),
            parent_id: Some("a".to_owned()),
            compaction: Some(crate::reader::CompactionRec::default()),
            ..Rec::default()
        };
        let recs = vec![
            request("a", None, 0.0, usage(0.0, 100.0)),
            compaction,
            request("b", Some("K"), 10.0, usage(0.0, 100.0)),
            request("c", Some("b"), 20.0, usage(0.0, 100.0)),
            // A second branch from the compaction: its first request is post-compaction too.
            request("d", Some("K"), 30.0, usage(0.0, 100.0)),
        ];
        let p = parents(&recs);
        let w = windows(&recs, 0);
        assert_eq!(w[1].key, "K");
        assert_eq!(cause(&recs, &p, &w[1], 2), Cause::PostCompaction);
        assert_eq!(cause(&recs, &p, &w[1], 3), Cause::Other);
        assert_eq!(cause(&recs, &p, &w[1], 4), Cause::PostCompaction);
    }
}
