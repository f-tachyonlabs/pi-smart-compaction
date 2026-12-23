//! Read a pi session file one line at a time, and keep only the values that the measure needs.
//!
//! Each line is one JSON entry. The reader parses each line into a small struct: serde skips the fields that the measure does
//! not use (for example the system prompt of a compaction entry). A line that is not valid JSON is counted and skipped. A field
//! with an unexpected type counts as missing. An entry of an unknown type is kept with only its type, id, and time, so that the
//! positions and the ids of the entries stay correct.

use std::collections::HashSet;
use std::fs::File;
use std::io::{self, BufRead, BufReader};
use std::path::Path;

use serde::{Deserialize, Deserializer};
use serde_json::Value;

/// The custom message types of the context notes (the old package name and the new one).
pub const NOTE_TYPES: [&str; 2] = ["global-defaults:context", "smart-compaction:context"];
/// The custom message types of a failure message of the compact_context tool.
pub const TOOL_FAILURE_TYPES: [&str; 2] = ["global-defaults:compact", "smart-compaction:compact"];
/// The name of the tool of the package.
pub const COMPACT_TOOL: &str = "compact_context";
/// The custom type of a prune record of the package.
pub const PRUNE_TYPE: &str = "smart-compaction:prune";
/// The custom type of the arm record of a window.
pub const ARM_TYPE: &str = "smart-compaction:prune-arm";
/// The name of the tool that shows a pruned tool output again.
pub const RECALL_TOOL: &str = "recall_output";
/// The start of the text of a stub of the package.
pub const STUB_PREFIX: &str = "[smart-compaction: tool output removed";
/// The headings of a pi summary.
pub const HEADINGS: [&str; 6] = [
    "## Goal",
    "## Constraints & Preferences",
    "## Progress",
    "## Key Decisions",
    "## Next Steps",
    "## Critical Context",
];

/// The token counts and the cost of one request.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Usage {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    pub total_tokens: f64,
    /// `cost.total`.
    pub cost: f64,
    /// `cost.cacheRead`.
    pub cost_cache_read: f64,
    /// `cost.cacheWrite`.
    pub cost_cache_write: f64,
    /// `cost.input`. The price of a cold request on a provider that reports no cache write.
    pub cost_input: f64,
    /// The reasoning part of `output`.
    pub reasoning: f64,
}

impl Usage {
    /// The context of the request: input + cacheRead + cacheWrite.
    pub fn context(&self) -> f64 {
        self.input + self.cache_read + self.cache_write
    }

    /// totalTokens, or the context plus the output when totalTokens is 0.
    pub fn total(&self) -> f64 {
        if self.total_tokens != 0.0 {
            self.total_tokens
        } else {
            self.context() + self.output
        }
    }
}

/// One tool call in an assistant message.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ToolCall {
    pub id: Option<String>,
    pub name: String,
    /// The `path` argument, else the `file_path` argument.
    pub path: Option<String>,
    /// The `keep` argument. Only for compact_context.
    pub keep: Option<String>,
    /// The `command` argument. Only for bash.
    pub command: Option<String>,
    /// The `id` argument. Only for recall_output.
    pub recall_id: Option<String>,
}

/// One tool result message.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ToolResult {
    pub tool_call_id: Option<String>,
    pub is_error: bool,
    /// The characters of the text of the result.
    pub text_len: usize,
    /// The text of the result. Only for compact_context.
    pub text: Option<String>,
    /// The result has an image block.
    pub has_image: bool,
}

/// The values of a compaction entry.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CompactionRec {
    pub first_kept_entry_id: Option<String>,
    pub tokens_before: Option<f64>,
    pub from_hook: bool,
    /// `details.summarySource`.
    pub summary_source: Option<String>,
    /// `details.cachedAttempt.reason`.
    pub cached_attempt_reason: Option<String>,
    /// `details.smartCompaction.style`.
    pub style: Option<String>,
    /// The words of the summary without the file lists that pi appends.
    pub words: usize,
    /// The count of the 6 pi headings in the summary.
    pub headings: usize,
}

/// One item of a prune record: one tool result.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PruneItemRec {
    /// The id of the tool result entry.
    pub entry_id: String,
    pub tool_call_id: String,
    pub tool: String,
    /// The characters of the tool result.
    pub chars: f64,
}

/// The values of a prune record (a custom entry of `PRUNE_TYPE`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PruneRec {
    /// True for a prune that the package applied. False for a shadow record (an "off" window).
    pub applied: bool,
    /// "compaction" or "idle".
    pub trigger: String,
    /// The idle time before the prune request. Null or missing gives None.
    pub idle_seconds: Option<f64>,
    /// "on" or "off".
    pub arm: String,
    pub items: Vec<PruneItemRec>,
    pub chars_per_token: f64,
}

/// The values of an arm record (a custom entry of `ARM_TYPE`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ArmRec {
    /// "on" or "off".
    pub arm: String,
    /// "test" or "on": the value of the prune switch.
    pub mode: String,
    /// "on" or "off": the value of the trigger switch.
    pub trigger: String,
}

/// The values of a `context_edit` entry.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct EditRec {
    /// The id of the entry that the edit changes.
    pub target_id: String,
    /// True when the new content is a stub of the package (its text starts with `STUB_PREFIX`).
    pub own_stub: bool,
}

/// One entry of a session file, with only the values that the measure needs.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Rec {
    /// The entry type, for example "message", "compaction", "custom_message", or "usage".
    pub entry_type: String,
    pub id: Option<String>,
    /// The `parentId` of the entry. None when the key does not exist, when it is null, or when it is not a string.
    pub parent_id: Option<String>,
    /// True when `parentId` is null: the entry is the start of a branch at the root of the tree.
    pub parent_null: bool,
    pub timestamp: Option<String>,
    /// `message.timestamp` of a message entry (milliseconds since 1970).
    pub message_time_ms: Option<f64>,
    /// The role of a message entry.
    pub role: Option<String>,
    /// The stop reason of an assistant message.
    pub stop_reason: Option<String>,
    /// The provider, the API, and the model of an assistant message.
    pub provider: Option<String>,
    pub api: Option<String>,
    pub model: Option<String>,
    /// The usage of an assistant message (present when the message has a usage), of a compaction, or of a usage entry.
    pub usage: Option<Usage>,
    /// The tool calls of an assistant message.
    pub tool_calls: Vec<ToolCall>,
    /// The thinking_dropped diagnostics of an assistant message.
    pub thinking_dropped: usize,
    /// The values of a tool result message.
    pub tool_result: Option<ToolResult>,
    /// The custom type of a custom message.
    pub custom_type: Option<String>,
    /// The text of a context note. Only for the note types.
    pub note_text: Option<String>,
    /// The kind of a usage entry, for example "cache_warm".
    pub usage_kind: Option<String>,
    /// The values of a compaction entry.
    pub compaction: Option<CompactionRec>,
    /// The values of a prune record.
    pub prune: Option<PruneRec>,
    /// The values of an arm record.
    pub arm: Option<ArmRec>,
    /// The values of a `context_edit` entry.
    pub edit: Option<EditRec>,
}

impl Rec {
    /// True for an assistant message.
    pub fn is_assistant(&self) -> bool {
        self.entry_type == "message" && self.role.as_deref() == Some("assistant")
    }

    /// True for a good request: an assistant message with a usage of more than 0 tokens (`Usage::total`), and a stop reason
    /// that is not "error" or "aborted". pi also writes a usage for a failed attempt. A failed attempt is not a good request.
    pub fn is_good_request(&self) -> bool {
        self.is_assistant()
            && !matches!(self.stop_reason.as_deref(), Some("error" | "aborted"))
            && self.usage.as_ref().is_some_and(|u| u.total() > 0.0)
    }
}

/// A string field. A value of another type counts as missing.
fn opt_string<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(match Value::deserialize(d)? {
        Value::String(s) => Some(s),
        _ => None,
    })
}

/// A field that can be null: a null value gives Some(Value::Null), and only a missing key gives None.
fn present<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}

/// The top-level fields of an entry that the measure reads. serde skips all other fields.
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct RawEntry {
    #[serde(rename = "type", deserialize_with = "opt_string")]
    entry_type: Option<String>,
    #[serde(deserialize_with = "opt_string")]
    id: Option<String>,
    #[serde(deserialize_with = "present")]
    parent_id: Option<Value>,
    #[serde(deserialize_with = "opt_string")]
    timestamp: Option<String>,
    message: Option<Value>,
    usage: Option<Value>,
    #[serde(deserialize_with = "opt_string")]
    kind: Option<String>,
    #[serde(deserialize_with = "opt_string")]
    custom_type: Option<String>,
    content: Option<Value>,
    #[serde(deserialize_with = "opt_string")]
    summary: Option<String>,
    #[serde(deserialize_with = "opt_string")]
    first_kept_entry_id: Option<String>,
    tokens_before: Option<Value>,
    from_hook: Option<Value>,
    details: Option<Value>,
    data: Option<Value>,
    #[serde(deserialize_with = "opt_string")]
    target_id: Option<String>,
    replacement: Option<Value>,
}

fn num(value: Option<&Value>) -> f64 {
    value.and_then(Value::as_f64).unwrap_or(0.0)
}

fn string(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).map(str::to_owned)
}

/// The truth value of a JSON value, as in Python: false, null, 0, "", [], and {} are false.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::Object(o)) => !o.is_empty(),
    }
}

/// The usage of a request. A value that is not an object gives zeros.
fn usage_of(value: &Value) -> Usage {
    Usage {
        input: num(value.get("input")),
        output: num(value.get("output")),
        cache_read: num(value.get("cacheRead")),
        cache_write: num(value.get("cacheWrite")),
        total_tokens: num(value.get("totalTokens")),
        cost: num(value.get("cost").and_then(|c| c.get("total"))),
        cost_cache_read: num(value.get("cost").and_then(|c| c.get("cacheRead"))),
        cost_cache_write: num(value.get("cost").and_then(|c| c.get("cacheWrite"))),
        cost_input: num(value.get("cost").and_then(|c| c.get("input"))),
        reasoning: num(value.get("reasoning")),
    }
}

/// The text of a message: a string content, or the joined text blocks of a content list.
fn text_of(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect(),
        _ => String::new(),
    }
}

/// True when a content list has an image block.
fn has_image(content: Option<&Value>) -> bool {
    content.and_then(Value::as_array).is_some_and(|blocks| {
        blocks
            .iter()
            .any(|b| b.get("type").and_then(Value::as_str) == Some("image"))
    })
}

/// The tool calls of a content list.
fn tool_calls_of(content: Option<&Value>) -> Vec<ToolCall> {
    let Some(Value::Array(blocks)) = content else {
        return Vec::new();
    };
    blocks
        .iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("toolCall"))
        .map(|b| {
            let name = string(b.get("name")).unwrap_or_default();
            let args = b.get("arguments");
            // As in Python: args.get("path") or args.get("file_path"). An empty path gives the file_path value.
            let path = match string(args.and_then(|a| a.get("path"))) {
                Some(p) if !p.is_empty() => Some(p),
                _ => string(args.and_then(|a| a.get("file_path"))),
            };
            let keep = if name == COMPACT_TOOL {
                string(args.and_then(|a| a.get("keep")))
            } else {
                None
            };
            let command = if name == "bash" {
                string(args.and_then(|a| a.get("command")))
            } else {
                None
            };
            let recall_id = if name == RECALL_TOOL {
                string(args.and_then(|a| a.get("id")))
            } else {
                None
            };
            ToolCall {
                id: string(b.get("id")),
                name,
                path,
                keep,
                command,
                recall_id,
            }
        })
        .collect()
}

/// The thinking_dropped items in the diagnostics of a message.
fn thinking_dropped_of(message: &Value) -> usize {
    let Some(Value::Array(diagnostics)) = message.get("diagnostics") else {
        return 0;
    };
    diagnostics
        .iter()
        .filter(|d| {
            d.get("type").and_then(Value::as_str) == Some("anthropic_input_transformations")
        })
        .filter_map(|d| {
            d.get("details")
                .and_then(|x| x.get("transformations"))
                .and_then(Value::as_array)
        })
        .flatten()
        .filter(|t| t.get("type").and_then(Value::as_str) == Some("thinking_dropped"))
        .count()
}

/// The strings of a list in the details. A missing list or an item that is not a string gives no string.
fn string_list(details: Option<&Value>, key: &str) -> Vec<String> {
    details
        .and_then(|d| d.get(key))
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

/// The summary without the block of file lists that pi appends (formatFileOperations of pi, built from details).
pub fn without_file_lists<'a>(
    summary: &'a str,
    read_files: &[String],
    modified_files: &[String],
) -> &'a str {
    let mut sections = Vec::new();
    if !read_files.is_empty() {
        sections.push(format!(
            "<read-files>\n{}\n</read-files>",
            read_files.join("\n")
        ));
    }
    if !modified_files.is_empty() {
        sections.push(format!(
            "<modified-files>\n{}\n</modified-files>",
            modified_files.join("\n")
        ));
    }
    if sections.is_empty() {
        return summary;
    }
    let block = format!("\n\n{}", sections.join("\n\n"));
    summary.strip_suffix(block.as_str()).unwrap_or(summary)
}

fn compaction_of(raw: &RawEntry) -> CompactionRec {
    let details = raw.details.as_ref().filter(|d| d.is_object());
    let summary = raw.summary.as_deref().unwrap_or("");
    let text = without_file_lists(
        summary,
        &string_list(details, "readFiles"),
        &string_list(details, "modifiedFiles"),
    );
    CompactionRec {
        first_kept_entry_id: raw.first_kept_entry_id.clone(),
        tokens_before: raw.tokens_before.as_ref().and_then(Value::as_f64),
        from_hook: truthy(raw.from_hook.as_ref()),
        summary_source: string(details.and_then(|d| d.get("summarySource"))),
        cached_attempt_reason: string(
            details
                .and_then(|d| d.get("cachedAttempt"))
                .and_then(|a| a.get("reason")),
        ),
        style: string(
            details
                .and_then(|d| d.get("smartCompaction"))
                .and_then(|m| m.get("style")),
        ),
        words: text.split_whitespace().count(),
        headings: HEADINGS.iter().filter(|h| text.contains(*h)).count(),
    }
}

/// The values of a prune record. A field with a wrong type, or an item with a bad field, gives None.
fn prune_of(data: &Value) -> Option<PruneRec> {
    let items = data
        .get("items")?
        .as_array()?
        .iter()
        .map(|item| {
            Some(PruneItemRec {
                entry_id: string(item.get("entryId"))?,
                tool_call_id: string(item.get("toolCallId"))?,
                tool: string(item.get("tool"))?,
                chars: item.get("chars")?.as_f64()?,
            })
        })
        .collect::<Option<Vec<_>>>()?;
    let idle_seconds = match data.get("idleSeconds") {
        None | Some(Value::Null) => None,
        Some(v) => Some(v.as_f64()?),
    };
    Some(PruneRec {
        applied: data.get("applied")?.as_bool()?,
        trigger: string(data.get("trigger"))?,
        idle_seconds,
        arm: string(data.get("arm"))?,
        items,
        chars_per_token: data.get("charsPerToken")?.as_f64()?,
    })
}

/// The values of an arm record. A field with a wrong type gives None.
fn arm_of(data: &Value) -> Option<ArmRec> {
    Some(ArmRec {
        arm: string(data.get("arm"))?,
        mode: string(data.get("mode"))?,
        trigger: string(data.get("trigger"))?,
    })
}

/// True when the content is a stub of the package: a string, or a list with a first text block, that starts with STUB_PREFIX.
fn is_own_stub(content: Option<&Value>) -> bool {
    match content {
        Some(Value::String(s)) => s.starts_with(STUB_PREFIX),
        Some(Value::Array(blocks)) => blocks.first().is_some_and(|b| {
            b.get("type").and_then(Value::as_str) == Some("text")
                && b.get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|t| t.starts_with(STUB_PREFIX))
        }),
        _ => false,
    }
}

/// Make the record of one entry. compact_calls has the ids of the compact_context calls before this entry.
fn rec_of(raw: RawEntry, compact_calls: &mut HashSet<String>) -> Rec {
    let entry_type = raw.entry_type.clone().unwrap_or_default();
    let mut rec = Rec {
        entry_type,
        id: raw.id.clone(),
        parent_id: string(raw.parent_id.as_ref()),
        parent_null: raw.parent_id.as_ref().is_some_and(Value::is_null),
        timestamp: raw.timestamp.clone(),
        ..Rec::default()
    };
    match rec.entry_type.as_str() {
        "message" => {
            let Some(message) = raw.message.as_ref() else {
                return rec;
            };
            rec.role = string(message.get("role"));
            rec.message_time_ms = message.get("timestamp").and_then(Value::as_f64);
            match rec.role.as_deref() {
                Some("assistant") => {
                    rec.stop_reason = string(message.get("stopReason"));
                    rec.provider = string(message.get("provider"));
                    rec.api = string(message.get("api"));
                    rec.model = string(message.get("model"));
                    // A request is an assistant message with a usage that is not null.
                    rec.usage = message.get("usage").filter(|u| !u.is_null()).map(usage_of);
                    rec.tool_calls = tool_calls_of(message.get("content"));
                    rec.thinking_dropped = thinking_dropped_of(message);
                    for call in rec.tool_calls.iter().filter(|c| c.name == COMPACT_TOOL) {
                        if let Some(id) = &call.id {
                            compact_calls.insert(id.clone());
                        }
                    }
                }
                Some("toolResult") => {
                    let tool_call_id = string(message.get("toolCallId"));
                    let text = text_of(message.get("content"));
                    let compact = message.get("toolName").and_then(Value::as_str)
                        == Some(COMPACT_TOOL)
                        || tool_call_id
                            .as_ref()
                            .is_some_and(|id| compact_calls.contains(id));
                    rec.tool_result = Some(ToolResult {
                        tool_call_id,
                        is_error: truthy(message.get("isError")),
                        text_len: text.chars().count(),
                        text: compact.then_some(text),
                        has_image: has_image(message.get("content")),
                    });
                }
                _ => {}
            }
        }
        "custom_message" => {
            rec.custom_type = raw.custom_type.clone();
            if rec
                .custom_type
                .as_deref()
                .is_some_and(|t| NOTE_TYPES.contains(&t))
            {
                rec.note_text = Some(
                    raw.content
                        .as_ref()
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                );
            }
        }
        "usage" => {
            rec.usage_kind = raw.kind.clone();
            rec.usage = raw.usage.as_ref().filter(|u| !u.is_null()).map(usage_of);
        }
        "compaction" => {
            rec.usage = raw.usage.as_ref().filter(|u| !u.is_null()).map(usage_of);
            rec.compaction = Some(compaction_of(&raw));
        }
        "custom" => {
            rec.custom_type = raw.custom_type.clone();
            let data = raw.data.as_ref().filter(|d| d.is_object());
            match rec.custom_type.as_deref() {
                Some(PRUNE_TYPE) => rec.prune = data.and_then(prune_of),
                Some(ARM_TYPE) => rec.arm = data.and_then(arm_of),
                _ => {}
            }
        }
        "context_edit" => {
            rec.edit = raw.target_id.clone().map(|target_id| EditRec {
                target_id,
                own_stub: is_own_stub(raw.replacement.as_ref().and_then(|r| r.get("content"))),
            });
        }
        _ => {}
    }
    rec
}

/// Read a session file. The result is the records of the valid lines and the count of the lines that are not valid JSON.
/// A line that is not valid UTF-8 is not valid JSON, so it is skipped and counted too. Empty lines are not counted.
pub fn read_session(path: &Path) -> io::Result<(Vec<Rec>, usize)> {
    let mut reader = BufReader::new(File::open(path)?);
    let mut recs = Vec::new();
    let mut skipped = 0;
    let mut compact_calls = HashSet::new();
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        if reader.read_until(b'\n', &mut bytes)? == 0 {
            break;
        }
        let Ok(line) = std::str::from_utf8(&bytes) else {
            skipped += 1;
            continue;
        };
        if line.trim().is_empty() {
            continue;
        }
        // Each field of RawEntry accepts any JSON value, so the parse fails only for a line that is not a JSON object.
        match serde_json::from_str::<RawEntry>(line) {
            Ok(raw) => recs.push(rec_of(raw, &mut compact_calls)),
            Err(_) => skipped += 1,
        }
    }
    Ok((recs, skipped))
}
