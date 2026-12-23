//! The prune report: the windows of each session, the cold requests and their cause, the prune records, the wrong cold
//! guesses, the re-use of pruned and shadow items, the carried stubs, the lost warming, the arm rows, the measured saving,
//! and the arm check.
//!
//! A window is the part of a branch path between two compactions. The tool finds the window of each entry from the `parentId`
//! chain, not from the file order: a file can hold several branches, and an entry of one branch can come after a compaction
//! of another branch (oracle O8).

use std::collections::{HashMap, HashSet};

use crate::compaction::{compaction_values, CompactionValues};
use crate::groups::rereads_per_100;
use crate::reader::{ArmRec, Rec, ToolCall, Usage, RECALL_TOOL};

/// A request is cold when its cache write is this share of its context or more (decision D5).
pub const COLD_SHARE: f64 = 0.5;
/// The idle time in seconds after which the report gives the idle cause: the 5-minute cache plus the 30 s margin (D5).
pub const IDLE_SECONDS: f64 = 330.0;
/// The key of the window before the first compaction of a branch.
pub const ROOT: &str = "root";
/// The maximum idle time in seconds of a lost-warming gap: 30 minutes (spec 6.9).
pub const LOST_WARMING_MAX_SECONDS: f64 = 1_800.0;
/// The draws of the bootstrap of the arm check (spec 6.9).
pub const DRAWS: usize = 2_000;
/// The seed of the splitmix64 generator of the bootstrap. The same data gives the same interval.
pub const SEED: u64 = 20_261_207;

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
pub(crate) fn is_request(rec: &Rec) -> bool {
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

/// True when the request is cold: its cache write is 50% of its context or more (D5), or its cache read is below 50% of
/// its context. The second test covers providers that report no cache write (Venice, Gemini, Copilot): there a cold
/// request is plain input, and a warm request reads almost the whole context. A request without context is not cold.
pub fn is_cold(u: &Usage) -> bool {
    let context = u.context();
    context > 0.0 && (u.cache_write >= COLD_SHARE * context || u.cache_read < COLD_SHARE * context)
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
pub(crate) fn last_touch(recs: &[Rec], parents: &[Option<usize>], index: usize) -> Option<f64> {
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

/// The request that carried the stubs of a record: the nearest request with a usage, unless the request before it on the
/// path is a cold aborted one. An aborted request sends the stubbed prompt and pays its cache write; the retry after it is
/// warm, and the record follows the retry. An older abort of the window stays out. None when the window has no request.
fn request_ancestor(
    recs: &[Rec],
    parents: &[Option<usize>],
    window_of: &[usize],
    index: usize,
) -> Option<usize> {
    let has_usage = |i: usize| {
        recs[i].is_assistant() && recs[i].usage.as_ref().is_some_and(|u| u.total() > 0.0)
    };
    let mut at = parents[index];
    let mut nearest = None;
    while let Some(i) = at.filter(|&i| window_of[i] == window_of[index]) {
        if has_usage(i) {
            let Some(first) = nearest else {
                nearest = Some(i);
                at = parents[i];
                continue;
            };
            let carried = recs[i].stop_reason.as_deref() == Some("aborted")
                && recs[i].usage.as_ref().is_some_and(is_cold);
            return Some(if carried { i } else { first });
        }
        at = parents[i];
    }
    nearest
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
    /// The arm name ("on", "off", or "none") of the window of each record. The filter does not change this value.
    pub record_arm: Vec<&'static str>,
    /// The values of each compaction of the session (file order).
    pub compactions: Vec<CompactionValues>,
}

impl SessionPrune {
    /// The prune values of a session. keep selects the windows (for example by the time of their first entry).
    pub fn new(recs: Vec<Rec>, session: usize, keep: impl Fn(&Window) -> bool) -> Self {
        let parents = parents(&recs);
        let (all, all_of) = assign(&recs, &parents, session);
        let compactions = compaction_values(&recs);
        let mut index: Vec<Option<usize>> = vec![None; all.len()];
        let mut windows = Vec::new();
        for (i, w) in all.iter().enumerate() {
            if !w.requests.is_empty() && keep(w) {
                index[i] = Some(windows.len());
                windows.push(w.clone());
            }
        }
        let window_of: Vec<Option<usize>> = all_of.iter().map(|&w| index[w]).collect();
        let arms: Vec<&'static str> = all.iter().map(arm_name).collect();
        let record_arm = all_of.iter().map(|&w| arms[w]).collect();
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
            record_arm,
            compactions,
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
    /// The prune requests (applied and shadow) that are not cold: a wrong cold guess (oracle O3).
    pub wrong_guesses: usize,
    /// The different prune requests of the applied and shadow records.
    pub prune_requests: usize,
    /// The re-use of the applied items.
    pub reuse_applied: Reuse,
    /// The re-use of the shadow items (each entry id one time per window).
    pub reuse_shadow: Reuse,
    /// The applied and shadow items of all sessions, with their first re-use event.
    pub reuse_items: Vec<ReuseItem>,
    /// The stubs that the windows get from earlier windows.
    pub carried: Carried,
    /// The arm rows "on" and "off" of the test-mode windows, in this order.
    pub arms: Vec<ArmRow>,
    /// True when one or more windows have an arm record. Only then does the text have the verdict lines.
    pub arm_records: bool,
    /// The measured saving of the applied prunes (eng R1).
    pub saving: Saving,
    /// The arm check of the test-mode windows. None when the check cannot run (see `arm_check_reason`).
    pub arm_check: Option<ArmCheck>,
    /// Why the arm check cannot run. None when `arm_check` has a value.
    pub arm_check_reason: Option<NoArmCheck>,
    /// The arm check without the windows that start with carried stubs (oracle O11). None when the check cannot run.
    pub arm_check_without_carried: Option<ArmCheck>,
    /// Why the arm check without the windows with carried stubs cannot run. None when it has a value.
    pub arm_check_without_carried_reason: Option<NoArmCheck>,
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
            .filter(|u| !is_cold(u))
            .count();
    }
    for (row, context) in rows.iter_mut().zip(contexts) {
        row.mean_context = (row.requests > 0).then(|| context / row.requests as f64);
    }
    r.rows = rows;
    (r.reuse_applied, r.reuse_shadow) = reuse(sessions);
    r.reuse_items = sessions.iter().flat_map(reuse_items).collect();
    r.carried = carried(sessions);
    r.arms = arm_rows(sessions, false);
    r.arm_records = sessions
        .iter()
        .any(|s| s.windows.iter().any(|w| w.arm.is_some()));
    r.saving = saving(sessions);
    (r.arm_check, r.arm_check_reason) = split(arm_check(sessions, false));
    (
        r.arm_check_without_carried,
        r.arm_check_without_carried_reason,
    ) = split(arm_check(sessions, true));
    r
}

/// The count of items and the count of the items with a re-use event.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Reuse {
    pub items: usize,
    pub reused: usize,
}

impl Reuse {
    /// The share (0 to 1) of the items with a re-use event. None without items.
    pub fn share(&self) -> Option<f64> {
        (self.items > 0).then(|| self.reused as f64 / self.items as f64)
    }
}

/// The first re-use event of an item.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ReuseEvent {
    /// The record index of the request with the call.
    pub request: usize,
    /// The tool of the call: "recall_output", "bash", or "read".
    pub tool: String,
    /// The characters of the result of the call. None when the session has no result for the call.
    pub result_chars: Option<usize>,
}

/// One applied or shadow item of a prune record, and its first re-use event.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ReuseItem {
    /// The index of the session in the report.
    pub session: usize,
    /// The index of the window in `SessionPrune.windows`.
    pub window: usize,
    /// The record index of the prune record. For a shadow item, this is the first record of the window with the item.
    pub record: usize,
    pub applied: bool,
    /// The id of the tool result entry.
    pub entry_id: String,
    /// The characters of the tool result.
    pub chars: f64,
    /// The `charsPerToken` of the prune record.
    pub chars_per_token: f64,
    /// The first re-use event. None when the item has no re-use event.
    pub event: Option<ReuseEvent>,
}

/// True when the record `index` is `anchor`, or `anchor` is among its ancestors.
fn descends_from(parents: &[Option<usize>], index: usize, anchor: usize) -> bool {
    let mut at = Some(index);
    while let Some(i) = at {
        if i == anchor {
            return true;
        }
        if i < anchor {
            return false;
        }
        at = parents[i];
    }
    false
}

/// True when the call is a re-use of the item: a `recall_output` call with the entry id of the item, a `bash` call with the
/// command of the original call, or a `read` call with the path of the original call.
pub(crate) fn is_reuse(call: &ToolCall, entry_id: &str, original: Option<&ToolCall>) -> bool {
    if call.name == RECALL_TOOL {
        return call.recall_id.as_deref() == Some(entry_id);
    }
    let Some(original) = original.filter(|o| o.name == call.name) else {
        return false;
    };
    match call.name.as_str() {
        "bash" => call.command.is_some() && call.command == original.command,
        "read" => call.path.is_some() && call.path == original.path,
        _ => false,
    }
}

/// The applied and shadow items of a session, with their first re-use event (oracle O7). The search starts at the prune
/// request: the first request that sent the stub. It continues in the later requests of the same window that descend from the
/// prune request. Without a prune request, the search uses the requests that descend from the prune record. A shadow entry id
/// counts one time per window, from its first record (oracle O10). An applied item counts one time for each record.
pub fn reuse_items(s: &SessionPrune) -> Vec<ReuseItem> {
    let calls: HashMap<&str, &ToolCall> = s
        .recs
        .iter()
        .filter(|r| r.is_assistant())
        .flat_map(|r| r.tool_calls.iter())
        .filter_map(|c| c.id.as_deref().map(|id| (id, c)))
        .collect();
    let results: HashMap<&str, usize> = s
        .recs
        .iter()
        .filter_map(|r| r.tool_result.as_ref())
        .filter_map(|t| t.tool_call_id.as_deref().map(|id| (id, t.text_len)))
        .collect();
    let mut shadow_seen: HashSet<(usize, &str)> = HashSet::new();
    let mut out = Vec::new();
    for e in &s.events {
        let p = s.recs[e.record].prune.as_ref().expect("a prune record");
        let anchor = e.request.unwrap_or(e.record);
        let window = &s.windows[e.window];
        for item in &p.items {
            if !p.applied && !shadow_seen.insert((e.window, item.entry_id.as_str())) {
                continue;
            }
            let original = calls.get(item.tool_call_id.as_str()).copied();
            let event = window
                .requests
                .iter()
                .filter(|&&q| descends_from(&s.parents, q, anchor))
                .find_map(|&q| {
                    let call = s.recs[q]
                        .tool_calls
                        .iter()
                        .find(|c| is_reuse(c, &item.entry_id, original))?;
                    Some(ReuseEvent {
                        request: q,
                        tool: call.name.clone(),
                        result_chars: call.id.as_deref().and_then(|id| results.get(id).copied()),
                    })
                });
            out.push(ReuseItem {
                session: window.session,
                window: e.window,
                record: e.record,
                applied: p.applied,
                entry_id: item.entry_id.clone(),
                chars: item.chars,
                chars_per_token: p.chars_per_token,
                event,
            });
        }
    }
    out
}

/// The re-use of the applied items and of the shadow items of the sessions (see `reuse_items`).
pub fn reuse(sessions: &[SessionPrune]) -> (Reuse, Reuse) {
    let (mut applied, mut shadow) = (Reuse::default(), Reuse::default());
    for item in sessions.iter().flat_map(reuse_items) {
        let r = if item.applied {
            &mut applied
        } else {
            &mut shadow
        };
        r.items += 1;
        r.reused += usize::from(item.event.is_some());
    }
    (applied, shadow)
}

/// The stubs that windows get from earlier windows (oracle O11).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Carried {
    /// The windows that start with 1 or more stubs from earlier windows.
    pub windows: usize,
    pub stubs: usize,
    /// The stubs that an "on" window wrote.
    pub from_on: usize,
    /// The stubs that an "off" window wrote.
    pub from_off: usize,
}

/// One stub that a window gets from an earlier window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CarriedStub {
    /// The record index of the entry with the stub.
    pub target: usize,
    /// The record index of the `context_edit` entry.
    pub edit: usize,
    /// The arm of the window of the edit: "on", "off", or "none".
    pub from: &'static str,
}

/// The stubs that the window `window` (an index in `SessionPrune.windows`) gets from earlier windows. The kept part of the
/// compaction is the ancestor path of the compaction from `firstKeptEntryId` to the compaction. A stub is carried when the
/// last `context_edit` of an entry of the kept part, on the ancestor path of the compaction, is an own stub. When the path has
/// no entry with the `firstKeptEntryId`, the kept part is empty. The root window gets no stubs.
pub fn carried_stubs(s: &SessionPrune, window: usize) -> Vec<CarriedStub> {
    let Some(start) = s.windows[window].start else {
        return Vec::new();
    };
    let first_kept = s.recs[start]
        .compaction
        .as_ref()
        .and_then(|c| c.first_kept_entry_id.as_deref());
    let mut path = Vec::new();
    let mut at = s.parents[start];
    while let Some(i) = at {
        path.push(i);
        at = s.parents[i];
    }
    let kept: HashSet<usize> = match path
        .iter()
        .position(|&i| first_kept.is_some() && s.recs[i].id.as_deref() == first_kept)
    {
        Some(end) => path[..=end].iter().copied().collect(),
        None => HashSet::new(),
    };
    let ids: HashMap<&str, usize> = kept
        .iter()
        .filter_map(|&i| s.recs[i].id.as_deref().map(|id| (id, i)))
        .collect();
    let mut seen: HashSet<&str> = HashSet::new();
    let mut out = Vec::new();
    // The path goes from the compaction to the root, so the first edit of a target is its last edit.
    for &i in &path {
        let Some(edit) = s.recs[i].edit.as_ref() else {
            continue;
        };
        if !seen.insert(edit.target_id.as_str()) || !edit.own_stub {
            continue;
        }
        if let Some(&target) = ids.get(edit.target_id.as_str()) {
            out.push(CarriedStub {
                target,
                edit: i,
                from: s.record_arm[i],
            });
        }
    }
    out.sort_by_key(|c| c.target);
    out
}

/// The carried stubs of all windows of the sessions.
pub fn carried(sessions: &[SessionPrune]) -> Carried {
    let mut c = Carried::default();
    for s in sessions {
        for w in 0..s.windows.len() {
            let stubs = carried_stubs(s, w);
            if stubs.is_empty() {
                continue;
            }
            c.windows += 1;
            c.stubs += stubs.len();
            c.from_on += stubs.iter().filter(|x| x.from == "on").count();
            c.from_off += stubs.iter().filter(|x| x.from == "off").count();
        }
    }
    c
}

/// The idle gaps after a final answer with no warm ping, and their cache-write cost.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct LostWarming {
    pub gaps: usize,
    pub cost: f64,
}

/// The lost warming of the window `window` (an index in `SessionPrune.windows`). A gap is a final answer (a request with stop
/// reason "stop"), then the next request on its path in the same window, with more than 330 s and at most 1,800 s from the
/// entry time of the answer to the `message.timestamp` of the next request, and no `cache_warm` entry between them on the
/// path. When a time is missing, the other time of the same entry replaces it. The cost of a gap is the `cost.cacheWrite` of
/// the next request.
pub fn lost_warming(s: &SessionPrune, window: usize) -> LostWarming {
    let w = &s.windows[window];
    let entry_ms = |r: &Rec| r.timestamp.as_deref().and_then(iso_ms);
    let mut lost = LostWarming::default();
    for &next in &w.requests {
        let mut at = s.parents[next];
        let mut pinged = false;
        let answer = loop {
            let Some(i) = at else { break None };
            if s.window_of[i] != s.window_of[next] {
                break None;
            }
            if is_request(&s.recs[i]) {
                break Some(i);
            }
            pinged |= is_warm_ping(&s.recs[i]);
            at = s.parents[i];
        };
        let Some(answer) = answer.filter(|&a| s.recs[a].stop_reason.as_deref() == Some("stop"))
        else {
            continue;
        };
        if pinged {
            continue;
        }
        let a = &s.recs[answer];
        let n = &s.recs[next];
        let from = entry_ms(a).or(a.message_time_ms);
        let to = n.message_time_ms.or_else(|| entry_ms(n));
        let Some(gap) = from.zip(to).map(|(f, t)| (t - f) / 1000.0) else {
            continue;
        };
        if gap > IDLE_SECONDS && gap <= LOST_WARMING_MAX_SECONDS {
            lost.gaps += 1;
            lost.cost += n.usage.as_ref().map_or(0.0, |u| u.cost_cache_write);
        }
    }
    lost
}

/// The values of the test-mode windows of one arm.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ArmRow {
    /// "on" or "off".
    pub arm: &'static str,
    pub windows: usize,
    pub requests: usize,
    /// The request cost / the requests. None without requests.
    pub cost_per_request: Option<f64>,
    /// The mean context of the requests. None without requests.
    pub mean_context: Option<f64>,
    /// The requests / the windows. None without windows.
    pub requests_per_window: Option<f64>,
    /// The re-read calls for each 100 requests, from the compaction values of the windows (the existing metric). None when
    /// no window has a compaction with a re-read window of 1 or more assistant messages.
    pub rereads_per_100: Option<f64>,
    /// The `recall_output` calls for each 100 requests. None without requests.
    pub recalls_per_100: Option<f64>,
    pub lost_warming: LostWarming,
}

/// The arm rows "on" and "off" (in this order) of the windows whose arm record has mode "test". With `without_carried`, the
/// rows do not use the windows that start with carried stubs (oracle O11).
pub fn arm_rows(sessions: &[SessionPrune], without_carried: bool) -> Vec<ArmRow> {
    ["on", "off"]
        .into_iter()
        .map(|arm| {
            let mut row = ArmRow {
                arm,
                ..ArmRow::default()
            };
            let (mut cost, mut context, mut recalls) = (0.0, 0.0, 0_usize);
            let (mut calls, mut seen) = (0_usize, 0_usize);
            for s in sessions {
                for (wi, w) in s.windows.iter().enumerate() {
                    let test = w.arm.as_ref().is_some_and(|a| a.mode == "test");
                    if !test || arm_name(w) != arm {
                        continue;
                    }
                    if without_carried && !carried_stubs(s, wi).is_empty() {
                        continue;
                    }
                    row.windows += 1;
                    for &i in &w.requests {
                        let rec = &s.recs[i];
                        let u = rec.usage.as_ref().expect("a request has a usage");
                        row.requests += 1;
                        cost += u.cost;
                        context += u.context();
                        recalls += rec
                            .tool_calls
                            .iter()
                            .filter(|c| c.name == RECALL_TOOL)
                            .count();
                    }
                    if let Some(c) = s
                        .compactions
                        .iter()
                        .find(|c| w.start.is_some() && c.id.as_deref() == Some(w.key.as_str()))
                    {
                        calls += c.rereads.calls;
                        seen += c.window;
                    }
                    let lost = lost_warming(s, wi);
                    row.lost_warming.gaps += lost.gaps;
                    row.lost_warming.cost += lost.cost;
                }
            }
            let requests = row.requests as f64;
            row.cost_per_request = (row.requests > 0).then(|| cost / requests);
            row.mean_context = (row.requests > 0).then(|| context / requests);
            row.requests_per_window = (row.windows > 0).then(|| requests / row.windows as f64);
            row.rereads_per_100 = (seen > 0).then(|| rereads_per_100(calls, seen));
            row.recalls_per_100 = (row.requests > 0).then(|| recalls as f64 / requests * 100.0);
            row
        })
        .collect()
}

/// The per-token price that a request paid for its prefix. The first stubbed request (`first`) and each cold request (D5):
/// `cost.cacheWrite` / `cacheWrite`. A warm request: `cost.cacheRead` / `cacheRead`. 0 when the token count is 0.
pub fn price_per_token(u: &Usage, first: bool) -> f64 {
    let (cost, tokens) = if first || is_cold(u) {
        (u.cost_cache_write, u.cache_write)
    } else {
        (u.cost_cache_read, u.cache_read)
    };
    if tokens > 0.0 {
        cost / tokens
    } else if (first || is_cold(u)) && u.input > 0.0 {
        // A provider that reports no cache write: the prompt paid the input price.
        u.cost_input / u.input
    } else {
        0.0
    }
}

/// The measured saving of the applied prunes (eng R1, oracle O12, O13, decision D4).
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Saving {
    /// For each applied record: Σ of its item characters / `charsPerToken`, times Σ of the per-token prefix prices of the
    /// prune request (the first stubbed request) and of the later requests of the window that descend from it.
    pub gross: f64,
    /// `C_applied` of D4: for the first re-use event of each applied item, its result characters / `charsPerToken`, times
    /// Σ of the per-token prefix prices of the later requests of the window that descend from the event request. The
    /// first of these requests on a path sends the new result, so it has the cache-write price; the requests after it have
    /// the price of their own state (see `reuse_prices`).
    pub reuse_cost: f64,
    /// D4: `C_applied × max(0, (a − s) / a)`, with `a` and `s` the re-use shares of the applied and the shadow items. 0 when
    /// `a` is 0. Without shadow items, `s` is 0.
    pub extra_reuse_cost: f64,
    /// The lost-warming cost of the windows whose arm record has `trigger` "off" (oracle O13).
    pub lost_warming_cost: f64,
    /// gross − extra re-use cost − lost-warming cost.
    pub net: f64,
    /// The request cost of the windows with an arm record.
    pub request_cost: f64,
    /// net / request cost. None when the request cost is 0.
    pub share: Option<f64>,
}

/// Σ of the per-token prefix prices of the good requests of the window `w` that descend from `anchor`, in file order. With
/// `first`, the request `anchor` itself has the price of the first stubbed request; else it does not count.
fn prefix_prices(s: &SessionPrune, w: &Window, anchor: usize, first: bool) -> f64 {
    w.requests
        .iter()
        .filter(|&&q| descends_from(&s.parents, q, anchor))
        .filter(|&&q| first || q != anchor)
        .map(|&q| {
            let u = s.recs[q].usage.as_ref().expect("a request has a usage");
            price_per_token(u, first && q == anchor)
        })
        .sum()
}

/// Σ of the per-token prefix prices of the good requests of the window `w` that descend from the re-use request `event`,
/// without `event`. A request whose nearest request ancestor is `event` is the first request after the re-use on its path:
/// the result of the re-use is new, uncached suffix there, so it has the cache-write price (`first`). Each later request has
/// the price of its own state (cold or warm).
fn reuse_prices(s: &SessionPrune, w: &Window, event: usize) -> f64 {
    w.requests
        .iter()
        .filter(|&&q| q != event && descends_from(&s.parents, q, event))
        .map(|&q| {
            let u = s.recs[q].usage.as_ref().expect("a request has a usage");
            let mut at = s.parents[q];
            while let Some(i) = at.filter(|&i| i != event && !is_request(&s.recs[i])) {
                at = s.parents[i];
            }
            price_per_token(u, at == Some(event))
        })
        .sum()
}

/// Tokens from characters. A `charsPerToken` of 0 or less gives 0 tokens.
fn tokens(chars: f64, chars_per_token: f64) -> f64 {
    if chars_per_token > 0.0 {
        chars / chars_per_token
    } else {
        0.0
    }
}

/// The measured saving of the sessions (see `Saving`). Without a prune request, the gross saving uses the requests that
/// descend from the prune record, each at the price of its own state (cold or warm).
pub fn saving(sessions: &[SessionPrune]) -> Saving {
    let mut out = Saving::default();
    for s in sessions {
        for e in &s.events {
            let p = s.recs[e.record].prune.as_ref().expect("a prune record");
            if !p.applied {
                continue;
            }
            let chars: f64 = p.items.iter().map(|i| i.chars).sum();
            let w = &s.windows[e.window];
            let prices = match e.request {
                Some(q) => prefix_prices(s, w, q, true),
                None => prefix_prices(s, w, e.record, false),
            };
            out.gross += tokens(chars, p.chars_per_token) * prices;
        }
        for item in reuse_items(s).iter().filter(|i| i.applied) {
            let Some(event) = &item.event else { continue };
            let chars = event.result_chars.unwrap_or(0) as f64;
            let prices = reuse_prices(s, &s.windows[item.window], event.request);
            out.reuse_cost += tokens(chars, item.chars_per_token) * prices;
        }
        for (wi, w) in s.windows.iter().enumerate() {
            let Some(arm) = &w.arm else { continue };
            out.request_cost += w
                .requests
                .iter()
                .filter_map(|&i| s.recs[i].usage.as_ref())
                .map(|u| u.cost)
                .sum::<f64>();
            if arm.trigger == "off" {
                out.lost_warming_cost += lost_warming(s, wi).cost;
            }
        }
    }
    let (applied, shadow) = reuse(sessions);
    let a = applied.share().unwrap_or(0.0);
    let b = shadow.share().unwrap_or(0.0);
    if a > 0.0 {
        out.extra_reuse_cost = out.reuse_cost * ((a - b) / a).max(0.0);
    }
    out.net = out.gross - out.extra_reuse_cost - out.lost_warming_cost;
    out.share = (out.request_cost != 0.0).then(|| out.net / out.request_cost);
    out
}

/// The arm check: the change of the cost per request of the on windows against the off windows, in percent, and its 95%
/// bootstrap interval.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct ArmCheck {
    /// (cost per request on / cost per request off − 1) × 100.
    pub percent: f64,
    /// The draw 50 of the 2,000 sorted draws.
    pub lo: f64,
    /// The draw 1,949 of the 2,000 sorted draws.
    pub hi: f64,
}

/// Why the arm check cannot run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoArmCheck {
    /// No test-mode on window or no test-mode off window.
    NoWindows,
    /// The off windows have no request cost, so the cost per request of the off windows is 0 and the percent is not defined.
    NoOffCost,
}

impl NoArmCheck {
    /// The reason in the text and in the JSON output.
    pub fn reason(self) -> &'static str {
        match self {
            NoArmCheck::NoWindows => "no test-mode windows",
            NoArmCheck::NoOffCost => "the off windows have no request cost",
        }
    }
}

/// The check and its reason as two options: one of them has a value.
fn split(check: Result<ArmCheck, NoArmCheck>) -> (Option<ArmCheck>, Option<NoArmCheck>) {
    match check {
        Ok(c) => (Some(c), None),
        Err(e) => (None, Some(e)),
    }
}

/// The splitmix64 generator.
pub(crate) struct SplitMix64(pub(crate) u64);

impl SplitMix64 {
    pub(crate) fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
}

/// The cost per request of windows (request cost, requests). None without requests.
fn cost_per_request<'a>(windows: impl Iterator<Item = &'a (f64, usize)>) -> Option<f64> {
    let (cost, requests) = windows.fold((0.0, 0_usize), |(c, n), w| (c + w.0, n + w.1));
    (requests > 0).then(|| cost / requests as f64)
}

/// The percent of the cost per request of the on windows against the off windows. None when a value does not exist or the
/// off value is 0.
fn percent(on: Option<f64>, off: Option<f64>) -> Option<f64> {
    let (on, off) = (on?, off?);
    (off != 0.0).then(|| (on / off - 1.0) * 100.0)
}

/// The arm check of windows (request cost, requests). Each draw resamples the on windows and then the off windows, with
/// replacement and the same counts (index `next_u64() % n`), and gives the percent of the pooled samples. splitmix64 with the
/// seed 20261207, 2,000 draws, sorted: `lo = draws[50]`, `hi = draws[1949]`. `NoWindows` without on windows or off windows.
/// `NoOffCost` when the off windows have no cost (the percent is not defined). A draw without a value (off cost 0) does not
/// count; with fewer than 2,000 draws, the interval uses the same shares of the sorted draws.
pub fn bootstrap(on: &[(f64, usize)], off: &[(f64, usize)]) -> Result<ArmCheck, NoArmCheck> {
    if on.is_empty() || off.is_empty() {
        return Err(NoArmCheck::NoWindows);
    }
    let percent_all = percent(cost_per_request(on.iter()), cost_per_request(off.iter()))
        .ok_or(NoArmCheck::NoOffCost)?;
    let mut rng = SplitMix64(SEED);
    let mut draws: Vec<f64> = Vec::with_capacity(DRAWS);
    for _ in 0..DRAWS {
        let mut sample = |windows: &[(f64, usize)]| {
            let n = windows.len() as u64;
            let picks: Vec<&(f64, usize)> = (0..n)
                .map(|_| &windows[(rng.next_u64() % n) as usize])
                .collect();
            cost_per_request(picks.into_iter())
        };
        let on_value = sample(on);
        let off_value = sample(off);
        if let Some(p) = percent(on_value, off_value) {
            draws.push(p);
        }
    }
    if draws.is_empty() {
        return Err(NoArmCheck::NoOffCost);
    }
    draws.sort_by(f64::total_cmp);
    let at = |i: usize| draws[i * draws.len() / DRAWS];
    Ok(ArmCheck {
        percent: percent_all,
        lo: at(50),
        hi: at(1_949),
    })
}

/// The arm check of the test-mode windows of the sessions (see `bootstrap`). With `without_carried`, the check does not use
/// the windows that start with carried stubs (oracle O11).
pub fn arm_check(sessions: &[SessionPrune], without_carried: bool) -> Result<ArmCheck, NoArmCheck> {
    let (mut on, mut off) = (Vec::new(), Vec::new());
    for s in sessions {
        for (wi, w) in s.windows.iter().enumerate() {
            if !w.arm.as_ref().is_some_and(|a| a.mode == "test") {
                continue;
            }
            if without_carried && !carried_stubs(s, wi).is_empty() {
                continue;
            }
            let cost: f64 = w
                .requests
                .iter()
                .filter_map(|&i| s.recs[i].usage.as_ref())
                .map(|u| u.cost)
                .sum();
            match arm_name(w) {
                "on" => on.push((cost, w.requests.len())),
                "off" => off.push((cost, w.requests.len())),
                _ => {}
            }
        }
    }
    bootstrap(&on, &off)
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
    fn splitmix64_gives_the_published_values() {
        // The first 3 values for the seed 0 (the reference implementation of splitmix64).
        let mut r = SplitMix64(0);
        assert_eq!(r.next_u64(), 0xE220_A839_7B1D_CDAF);
        assert_eq!(r.next_u64(), 0x6E78_9E6A_A1B9_65F4);
        assert_eq!(r.next_u64(), 0x06C4_5D18_8009_454F);
        // The first value for the seed of the report (an independent Python implementation).
        assert_eq!(SplitMix64(SEED).next_u64(), 5_136_735_609_204_658_477);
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
    fn the_prune_request_is_the_nearest_request_with_a_usage() {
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
        // The failed attempt sent the prompt too, so it is the prune request.
        assert_eq!(s.events[0].request, Some(1));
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
        // The read test: below half of the context, also with a write below half (a provider without cache write).
        assert!(is_cold(&usage(491.0, 499.0)));
        assert!(!is_cold(&usage(501.0, 489.0)));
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
