//! The prune replay: what each prune timing would save on recorded sessions.
//!
//! A tool result is old by the prune rule of the package. An old result costs a cache read in each request. A prune on a
//! warm cache writes all that it keeps again. The break-even rule waits until the reads that it paid reach the price of that
//! write (LazySweep, arXiv 2612.28038). The replay does not change what the model does.

use std::collections::{HashMap, HashSet};

use crate::prune::{
    arm_name, carried_stubs, is_cold, is_request, is_reuse, iso_ms, last_touch, price_per_token,
    SessionPrune, SplitMix64, DRAWS, IDLE_SECONDS, SEED,
};
use crate::reader::{Rec, ToolCall};

/// The prune rule of the package: more than this number of answers come after the tool result (`pruneAfterRequests`).
pub const AFTER_ANSWERS: usize = 5;
/// The prune rule of the package: the tool result has this number of characters or more (`pruneMinChars`).
pub const MIN_CHARS: usize = 2_200;
/// The characters of a placeholder.
pub const STUB_CHARS: f64 = 220.0;
/// The characters for each token, as in the prune records of the package. Only for a model without a measured rate.
pub const CHARS_PER_TOKEN: f64 = 2.2;
/// The steps that a measured token rate needs.
const MIN_RATE_STEPS: usize = 20;
/// A request that reads at most this share of the front has nothing of the messages in the cache.
const FRONT_MARGIN: f64 = 1.1;

/// One request of a window.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Step {
    /// input + cache read + cache write.
    pub context: f64,
    pub cache_read: f64,
    /// The price of one token from the cache.
    pub read_price: f64,
    /// The price of one token that is not in the cache.
    pub write_price: f64,
    /// The request had no message in the cache.
    pub cold: bool,
    /// The package expects a cold cache here: after a compaction, or after an idle gap in a synthetic context.
    pub point: bool,
    /// The context has a summary or a custom message. In another context, an edit stops the cache warming of pi (#10956).
    pub synthetic: bool,
    /// The answers in the context.
    pub answers: usize,
    /// The read price of each warm ping between this request and the next one.
    pub pings: Vec<f64>,
}

/// One large tool result of a window.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Item {
    /// The tokens that a prune removes.
    pub tokens: f64,
    pub full_tokens: f64,
    /// The first request with this result.
    pub first: usize,
    /// The answers in the context before this result.
    pub answers: usize,
    /// The requests whose answer uses the result again.
    pub reuse: Vec<usize>,
}

/// One window without placeholders, ready for the replay. The items have the order of the context.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Track {
    pub steps: Vec<Step>,
    pub items: Vec<Item>,
    /// The tokens of the system prompt and the tools. They stay in the cache after a prune.
    pub front: f64,
    /// The recorded cost: requests, warm pings, and the summary at the end.
    pub spend: f64,
}

impl Track {
    /// The requests in which the item was old, up to and with `step`. 0 when it is not old.
    fn old_requests(&self, item: &Item, step: usize) -> usize {
        if step < item.first {
            return 0;
        }
        self.steps[step]
            .answers
            .saturating_sub(item.answers + AFTER_ANSWERS)
    }

    /// True when the prune rule of the package accepts the item in this request.
    pub fn is_old(&self, item: &Item, step: usize) -> bool {
        self.old_requests(item, step) > 0
    }

    /// The count of the old items. An earlier item gets old first, so these are the first items.
    fn old(&self, step: usize) -> usize {
        self.items
            .iter()
            .take_while(|i| self.is_old(i, step))
            .count()
    }

    /// The tokens that a prune of the first `items` items removes.
    fn removed(&self, items: usize) -> f64 {
        self.items[..items].iter().map(|i| i.tokens).sum()
    }

    /// The saving of one request, and of its warm pings, with `removed` tokens less.
    fn saved(&self, step: usize, removed: f64) -> f64 {
        let s = &self.steps[step];
        let price = if s.cold { s.write_price } else { s.read_price };
        removed * (price + s.pings.iter().sum::<f64>())
    }

    /// The price of a prune in this request: the part of the cache read that it must write again.
    fn rewrite(&self, step: usize, removed: f64) -> f64 {
        let s = &self.steps[step];
        // A cold request reads nothing of the messages, so the removed tokens are not in its cache read.
        let removed = if s.cold { 0.0 } else { removed };
        (s.write_price - s.read_price).max(0.0) * (s.cache_read - removed - self.front).max(0.0)
    }

    /// The cost of the first re-use after a prune in `step`: the next request writes the result, the later ones read it.
    fn reuse(&self, item: &Item, step: usize) -> f64 {
        let Some(&call) = item.reuse.iter().find(|&&r| r >= step) else {
            return 0.0;
        };
        let prices = self.steps.iter().skip(call + 1).enumerate();
        item.full_tokens
            * prices
                .map(|(n, s)| {
                    if n == 0 || s.cold {
                        s.write_price
                    } else {
                        s.read_price
                    }
                })
                .sum::<f64>()
    }
}

/// One prune: from request `step` on, the first `items` items are placeholders.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sweep {
    pub step: usize,
    pub items: usize,
}

/// The result of a policy, in dollars and counts.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Outcome {
    pub sweeps: usize,
    /// The prunes in a request that had messages in the cache.
    pub warm_sweeps: usize,
    pub items: usize,
    pub saved: f64,
    pub rewrite: f64,
    pub reuse: f64,
}

impl Outcome {
    pub fn net(&self) -> f64 {
        self.saved - self.rewrite - self.reuse
    }

    fn add(&mut self, o: &Outcome) {
        self.sweeps += o.sweeps;
        self.warm_sweeps += o.warm_sweeps;
        self.items += o.items;
        self.saved += o.saved;
        self.rewrite += o.rewrite;
        self.reuse += o.reuse;
    }
}

/// The value of a schedule. The sweeps have rising steps and rising item counts.
pub fn evaluate(t: &Track, plan: &[Sweep]) -> Outcome {
    let mut out = Outcome::default();
    let mut plan = plan.iter().peekable();
    let (mut items, mut removed) = (0, 0.0);
    for step in 0..t.steps.len() {
        if let Some(s) = plan.next_if(|s| s.step == step) {
            removed = t.removed(s.items);
            out.sweeps += 1;
            out.warm_sweeps += usize::from(!t.steps[step].cold);
            out.rewrite += t.rewrite(step, removed);
            out.reuse += t.items[items..s.items]
                .iter()
                .map(|i| t.reuse(i, step))
                .sum::<f64>();
            items = s.items;
        }
        out.saved += t.saved(step, removed);
    }
    out.items = items;
    out
}

/// When to prune.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Policy {
    /// At the cold points: the `prune` switch of the package.
    Cold,
    /// At the cold points, and on a warm cache when the reads of the old results reach the price of the rewrite.
    BreakEven,
    /// In the first request in which a result is old.
    Eager,
    /// The best schedule, with knowledge of the whole window.
    Best,
}

/// The policies in the order of the report.
pub const POLICIES: [Policy; 4] = [Policy::Cold, Policy::BreakEven, Policy::Eager, Policy::Best];

impl Policy {
    pub fn name(self) -> &'static str {
        match self {
            Policy::Cold => "cold points",
            Policy::BreakEven => "cold points + break-even",
            Policy::Eager => "each old output at once",
            Policy::Best => "best in hindsight",
        }
    }
}

/// True when the reads that the old items paid since they got old reach the price of a prune now. The rule uses only values
/// that an extension knows before the request: the size of the last request, and the prices.
fn breaks_even(t: &Track, step: usize, done: usize, old: usize) -> bool {
    let s = &t.steps[step];
    if step == 0 || !s.synthetic || s.read_price <= 0.0 || s.write_price <= s.read_price {
        return false;
    }
    let rent: f64 = t.items[done..old]
        .iter()
        .map(|i| i.tokens * t.old_requests(i, step) as f64)
        .sum();
    let kept = (t.steps[step - 1].context - t.removed(old)).max(0.0);
    rent * s.read_price >= (s.write_price - s.read_price) * kept
}

/// The schedule of a policy.
pub fn sweeps(t: &Track, policy: Policy) -> Vec<Sweep> {
    if policy == Policy::Best {
        return best(t);
    }
    let mut plan = Vec::new();
    let mut done = 0;
    for step in 0..t.steps.len() {
        let old = t.old(step);
        let now = old > done
            && match policy {
                Policy::Eager => true,
                Policy::Cold => t.steps[step].point,
                _ => t.steps[step].point || breaks_even(t, step, done, old),
            };
        if now {
            plan.push(Sweep { step, items: old });
            done = old;
        }
    }
    plan
}

/// The schedule with the highest net value. Each prune takes all old items, so the state is only the count of the pruned
/// items. The program goes from the last request to the first one.
fn best(t: &Track) -> Vec<Sweep> {
    let old: Vec<usize> = (0..t.steps.len()).map(|j| t.old(j)).collect();
    let mut counts = old.clone();
    counts.push(0);
    counts.sort_unstable();
    counts.dedup();
    let removed: Vec<f64> = counts.iter().map(|&c| t.removed(c)).collect();
    // value[i]: the best value of the later requests when counts[i] items are pruned.
    let mut value = vec![0.0_f64; counts.len()];
    let mut choice = vec![vec![false; counts.len()]; t.steps.len()];
    for j in (0..t.steps.len()).rev() {
        let to = counts.binary_search(&old[j]).expect("a count of the list");
        let stay: Vec<f64> = value
            .iter()
            .zip(&removed)
            .map(|(v, &r)| v + t.saved(j, r))
            .collect();
        let price = t.rewrite(j, removed[to]);
        value.clone_from(&stay);
        let mut reuse = 0.0;
        for i in (0..to).rev() {
            reuse += t.items[counts[i]..counts[i + 1]]
                .iter()
                .map(|x| t.reuse(x, j))
                .sum::<f64>();
            let swept = stay[to] - price - reuse;
            if swept > stay[i] {
                value[i] = swept;
                choice[j][i] = true;
            }
        }
    }
    let mut plan = Vec::new();
    let mut at = 0;
    for (j, chosen) in choice.iter().enumerate() {
        if chosen[at] {
            plan.push(Sweep {
                step: j,
                items: old[j],
            });
            at = counts.binary_search(&old[j]).expect("a count of the list");
        }
    }
    plan
}

fn median(mut values: Vec<f64>) -> Option<f64> {
    values.sort_by(f64::total_cmp);
    values.get(values.len() / 2).copied()
}

/// The entries of a path, from the record `from` up to `stop` (not included), in the order of the context.
fn path(s: &SessionPrune, from: Option<usize>, stop: impl Fn(usize) -> bool) -> Vec<usize> {
    let mut out: Vec<usize> = std::iter::successors(from, |&i| s.parents[i])
        .take_while(|&i| !stop(i))
        .collect();
    out.reverse();
    out
}

/// The kept part of the compaction `start`: the entries from `firstKeptEntryId` to the compaction. Empty without that entry.
fn kept(s: &SessionPrune, start: usize) -> Vec<usize> {
    let first = s.recs[start]
        .compaction
        .as_ref()
        .and_then(|c| c.first_kept_entry_id.as_deref());
    let before = path(s, s.parents[start], |_| false);
    match before
        .iter()
        .position(|&i| first.is_some() && s.recs[i].id.as_deref() == first)
    {
        Some(at) => before[at..].to_vec(),
        None => Vec::new(),
    }
}

/// The tokens of one character of a tool result, by model: the median over the steps with large results. A fixed rate is wrong
/// by up to 2 times between models, and then a prune seems to remove more than the context has.
/// In a step, the context grows by the last answer and its results. An Anthropic request also loses the reasoning of the
/// answer before (the package removes it). A step with other new text, for example a user message, does not count.
pub fn token_rates(sessions: &[SessionPrune]) -> HashMap<String, f64> {
    let mut samples: HashMap<&str, Vec<f64>> = HashMap::new();
    for s in sessions {
        // For each record: the last request and the one before it in the window, and the characters of the results after it.
        // None after other new text.
        let mut last: Vec<(Option<usize>, Option<usize>, Option<usize>)> = Vec::new();
        for (i, rec) in s.recs.iter().enumerate() {
            let above = s.parents[i].filter(|&p| s.window_of[p] == s.window_of[i]);
            let (request, before, chars) = above.map_or((None, None, None), |p| last[p]);
            if !is_request(rec) {
                let result = rec.tool_result.as_ref().map(|r| r.text_len);
                let other = rec.entry_type.ends_with("message") && result.is_none();
                let chars = chars.filter(|_| !other).map(|c| c + result.unwrap_or(0));
                last.push((request, before, chars));
                continue;
            }
            last.push((Some(i), request, Some(0)));
            let (Some(b), Some(a), Some(chars)) = (request, before, chars) else {
                continue;
            };
            let Some(model) = rec.model.as_deref() else {
                continue;
            };
            let usage = |i: usize| s.recs[i].usage.as_ref().expect("a request has a usage");
            let mut growth = usage(i).context() - usage(b).context() - usage(b).output;
            if rec.api.as_deref() == Some("anthropic-messages") {
                growth += usage(a).reasoning;
            }
            let same = [a, b].iter().all(|&x| s.recs[x].model == rec.model);
            if same && chars >= MIN_CHARS && growth > 0.0 {
                samples
                    .entry(model)
                    .or_default()
                    .push(growth / chars as f64);
            }
        }
    }
    samples
        .into_iter()
        .filter(|(_, v)| v.len() >= MIN_RATE_STEPS)
        .filter_map(|(m, v)| Some((m.to_owned(), median(v)?)))
        .collect()
}

/// The track of a window: the path to its last request. `front` is the value for a window without a cold request.
fn track(
    s: &SessionPrune,
    window: usize,
    front: f64,
    calls: &HashMap<&str, &ToolCall>,
    rates: &HashMap<String, f64>,
) -> Track {
    let w = &s.windows[window];
    let in_window = |i: usize| s.window_of[i] == Some(window) && w.start != Some(i);
    let own = path(s, w.requests.last().copied(), |i| !in_window(i));
    let first_request = own.iter().copied().find(|&i| is_request(&s.recs[i]));
    let after_compaction = |i: usize| w.start.is_some() && Some(i) == first_request;
    let reads = own
        .iter()
        .filter(|&&i| is_request(&s.recs[i]))
        .filter_map(|&i| {
            let u = s.recs[i].usage.as_ref()?;
            (u.cache_read > 0.0 && (is_cold(u) || after_compaction(i))).then_some(u.cache_read)
        });
    let mut t = Track {
        front: median(reads.collect()).unwrap_or(front),
        ..Track::default()
    };
    let rate = first_request
        .and_then(|i| rates.get(s.recs[i].model.as_deref()?))
        .copied()
        .unwrap_or(1.0 / CHARS_PER_TOKEN);
    let mut answers = 0;
    let mut synthetic = w.start.is_some();
    let mut requests = Vec::new();
    let mut originals: Vec<(&str, Option<&ToolCall>)> = Vec::new();
    let context = w.start.map_or_else(Vec::new, |start| kept(s, start));
    // The package does not prune a result whose call id is empty or repeated.
    let mut ids: HashMap<&str, usize> = HashMap::new();
    for &i in context.iter().chain(&own) {
        if let Some(id) = call_id(&s.recs[i]) {
            *ids.entry(id).or_default() += 1;
        }
    }
    let mut pings: Vec<f64> = Vec::new();
    for &i in context.iter().chain(&own) {
        let rec = &s.recs[i];
        synthetic |= rec.entry_type == "custom_message";
        if let Some(r) = &rec.tool_result {
            let id = call_id(rec).filter(|id| ids[id] == 1);
            if r.text_len >= MIN_CHARS && !r.has_image && id.is_some() {
                t.items.push(Item {
                    tokens: (r.text_len as f64 - STUB_CHARS) * rate,
                    full_tokens: r.text_len as f64 * rate,
                    first: t.steps.len(),
                    answers,
                    reuse: Vec::new(),
                });
                let call = id.and_then(|id| calls.get(id));
                originals.push((rec.id.as_deref().unwrap_or(""), call.copied()));
            }
        }
        if rec.entry_type == "usage" {
            pings.extend(time_of(rec));
        }
        if !is_request(rec) {
            continue;
        }
        if in_window(i) {
            let point = after_compaction(i) || (synthetic && idle(s, i, &pings));
            t.steps.push(Step {
                point,
                synthetic,
                answers,
                ..step(s, i, after_compaction(i), t.front)
            });
            requests.push(i);
        }
        answers += 1;
    }
    // A result after the last request is in no request.
    let steps = t.steps.len();
    t.items.retain(|x| x.first < steps);
    for (item, (id, original)) in t.items.iter_mut().zip(&originals) {
        item.reuse = (item.first..steps)
            .filter(|&j| {
                let calls = &s.recs[requests[j]].tool_calls;
                calls.iter().any(|c| is_reuse(c, id, *original))
            })
            .collect();
    }
    prices(&mut t.steps);
    let cost = |r: &Rec| r.usage.as_ref().map_or(0.0, |u| u.cost);
    t.spend = requests.iter().map(|&i| cost(&s.recs[i])).sum();
    for &ping in &w.warm_pings {
        let u = s.recs[ping].usage.clone().unwrap_or_default();
        t.spend += u.cost;
        // pi writes a ping during a long answer before the entry of that answer, so the time gives the request.
        let at = time_of(&s.recs[ping]);
        let started = |i: usize| {
            at.zip(time_of(&s.recs[i]))
                .map_or(i < ping, |(p, r)| r <= p)
        };
        if let Some(j) = requests.iter().rposition(|&i| started(i)) {
            t.steps[j].pings.push(price_per_token(&u, false));
        }
    }
    // The compactions that end this window.
    t.spend += (0..s.recs.len())
        .filter(|&i| s.recs[i].compaction.is_some())
        .filter(|&i| s.parents[i].is_some_and(|p| s.window_of[p] == Some(window)))
        .map(|i| cost(&s.recs[i]))
        .sum::<f64>();
    t
}

/// The call id of a tool result. None for an empty id.
fn call_id(rec: &Rec) -> Option<&str> {
    let id = rec.tool_result.as_ref()?.tool_call_id.as_deref()?;
    (!id.is_empty()).then_some(id)
}

/// The start of a request, or the time of another entry, in milliseconds.
fn time_of(rec: &Rec) -> Option<f64> {
    rec.message_time_ms
        .or_else(|| rec.timestamp.as_deref().and_then(iso_ms))
}

/// The idle rule of the package. pi has a cache lifetime only for the models of the provider `anthropic`. `pings` has the
/// times of the warm pings before this entry.
fn idle(s: &SessionPrune, i: usize, pings: &[f64]) -> bool {
    let rec = &s.recs[i];
    let Some(now) = time_of(rec).filter(|_| rec.provider.as_deref() == Some("anthropic")) else {
        return false;
    };
    let touch = last_touch(&s.recs, &s.parents, i).into_iter();
    let touches = touch.chain(pings.iter().copied().filter(|&p| p <= now));
    touches
        .reduce(f64::max)
        .is_some_and(|t| (now - t) / 1_000.0 > IDLE_SECONDS)
}

/// The usage values of the request `i`. A price that the request does not show is 0 (see `prices`).
fn step(s: &SessionPrune, i: usize, first: bool, front: f64) -> Step {
    let u = s.recs[i].usage.as_ref().expect("a request has a usage");
    let ratio = |cost: f64, tokens: f64| if tokens > 0.0 { cost / tokens } else { 0.0 };
    Step {
        context: u.context(),
        cache_read: u.cache_read,
        read_price: ratio(u.cost_cache_read, u.cache_read),
        write_price: if u.cache_write > 0.0 {
            ratio(u.cost_cache_write, u.cache_write)
        } else {
            ratio(u.cost_input, u.input)
        },
        cold: first || is_cold(u) || u.cache_read <= FRONT_MARGIN * front,
        ..Step::default()
    }
}

/// Fill each price of 0 with the median of the window.
fn prices(steps: &mut [Step]) {
    let known = |get: fn(&Step) -> f64| {
        median(steps.iter().map(get).filter(|&p| p > 0.0).collect()).unwrap_or(0.0)
    };
    let (read, write) = (known(|s| s.read_price), known(|s| s.write_price));
    for s in steps {
        if s.read_price == 0.0 {
            s.read_price = read;
        }
        if s.write_price == 0.0 {
            s.write_price = write;
        }
    }
}

/// The tracks of a session, and the count of the windows that the replay leaves out: windows with arm "on", and windows with
/// placeholders of the package. Their recorded requests are already smaller. `rates` comes from `token_rates`.
pub fn tracks(s: &SessionPrune, rates: &HashMap<String, f64>) -> (Vec<Track>, usize) {
    let stubbed: HashSet<usize> = (0..s.recs.len())
        .filter(|&i| s.recs[i].edit.as_ref().is_some_and(|e| e.own_stub))
        .filter_map(|i| s.window_of[i])
        .collect();
    let calls: HashMap<&str, &ToolCall> = s
        .recs
        .iter()
        .flat_map(|r| &r.tool_calls)
        .filter_map(|c| c.id.as_deref().map(|id| (id, c)))
        .collect();
    let reads = s.recs.iter().filter(|r| is_request(r)).filter_map(|r| {
        let u = r.usage.as_ref()?;
        (u.cache_read > 0.0 && is_cold(u)).then_some(u.cache_read)
    });
    let front = median(reads.collect()).unwrap_or(0.0);
    let mut out = Vec::new();
    let mut left_out = 0;
    for (i, w) in s.windows.iter().enumerate() {
        if arm_name(w) == "on" || stubbed.contains(&i) || !carried_stubs(s, i).is_empty() {
            left_out += 1;
        } else {
            out.push(track(s, i, front, &calls, rates));
        }
    }
    (out, left_out)
}

/// The row of a policy.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Row {
    pub policy: Policy,
    pub total: Outcome,
}

/// The net of break-even minus the net of the cold points, in percent of the spend, with the 95% interval.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Increment {
    pub percent: f64,
    pub lo: f64,
    pub hi: f64,
}

/// The replay of all sessions.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ReplayReport {
    pub sessions: usize,
    pub windows: usize,
    pub left_out: usize,
    pub requests: usize,
    pub spend: f64,
    /// One row for each policy of `POLICIES`.
    pub rows: Vec<Row>,
    /// None without spend.
    pub break_even: Option<Increment>,
}

/// The bootstrap of a ratio over sessions (value, spend): 2,000 draws, splitmix64 with the seed of the arm check. The windows
/// of one session are alike, so a draw takes whole sessions.
fn increment(sessions: &[(f64, f64)]) -> Option<Increment> {
    let percent = |it: &mut dyn Iterator<Item = &(f64, f64)>| {
        let (value, spend) = it.fold((0.0, 0.0), |(v, s), w| (v + w.0, s + w.1));
        (spend > 0.0).then(|| 100.0 * value / spend)
    };
    let all = percent(&mut sessions.iter())?;
    let n = sessions.len() as u64;
    let mut rng = SplitMix64(SEED);
    let mut draws: Vec<f64> = (0..DRAWS)
        .filter_map(|_| percent(&mut (0..n).map(|_| &sessions[(rng.next_u64() % n) as usize])))
        .collect();
    draws.sort_by(f64::total_cmp);
    let at = |i: usize| draws.get(i * draws.len() / DRAWS).copied().unwrap_or(all);
    Some(Increment {
        percent: all,
        lo: at(50),
        hi: at(1_949),
    })
}

/// Replay each policy on the windows of the sessions.
pub fn replay_report(sessions: &[SessionPrune]) -> ReplayReport {
    let mut r = ReplayReport {
        sessions: sessions.len(),
        ..ReplayReport::default()
    };
    let mut totals = [Outcome::default(); POLICIES.len()];
    let mut differences = Vec::new();
    let rates = token_rates(sessions);
    for s in sessions {
        let (tracks, left_out) = tracks(s, &rates);
        r.left_out += left_out;
        let mut difference = (0.0, 0.0);
        for t in &tracks {
            r.windows += 1;
            r.requests += t.steps.len();
            r.spend += t.spend;
            let one = POLICIES.map(|p| evaluate(t, &sweeps(t, p)));
            for (total, o) in totals.iter_mut().zip(&one) {
                total.add(o);
            }
            difference.0 += one[1].net() - one[0].net();
            difference.1 += t.spend;
        }
        differences.push(difference);
    }
    r.rows = POLICIES
        .into_iter()
        .zip(totals)
        .map(|(policy, total)| Row { policy, total })
        .collect();
    r.break_even = increment(&differences);
    r
}
