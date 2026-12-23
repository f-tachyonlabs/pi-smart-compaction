//! pi-compaction-measure: measure the compactions in pi session files.
//!
//! The tool reads local files only. It makes no network request, and it prints no summary text.
//! File paths appear only in the --json output and in the header line (the folder only, with the home folder as "~").

use std::collections::HashSet;
use std::env;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use clap::Parser;
use pi_compaction_measure::compaction::{compaction_values, tool_call_values, CompactionValues};
use pi_compaction_measure::groups::group_values;
use pi_compaction_measure::output::{
    prune_json, prune_text, replay_json, replay_text, session_json, table,
};
use pi_compaction_measure::prune::{report, SessionPrune};
use pi_compaction_measure::reader::read_session;
use pi_compaction_measure::replay::replay_report;
use pi_compaction_measure::session::session_values;

const NAME: &str = "pi-compaction-measure";

/// Measure the compactions in pi session files: summary sources, sizes, costs, and re-reads after each compaction.
#[derive(Parser)]
#[command(name = NAME, version, about)]
struct Args {
    /// Give one JSON object for each session file, one on each line, and no table.
    #[arg(long)]
    json: bool,
    /// Use only the compactions on this day or later (YYYY-MM-DD).
    #[arg(long, value_name = "YYYY-MM-DD", value_parser = parse_date)]
    since: Option<String>,
    /// Use only the compactions on this day or earlier (YYYY-MM-DD).
    #[arg(long, value_name = "YYYY-MM-DD", value_parser = parse_date)]
    until: Option<String>,
    /// Give only the prune report (windows, cold requests, prunes) and no compaction table. --since and --until then select
    /// the windows by the time of their first entry. With --json: one JSON object.
    #[arg(long)]
    prune: bool,
    /// Give only the prune replay: what each prune timing would save on these sessions. --since and --until select the
    /// windows as with --prune. With --json: one JSON object.
    #[arg(long, conflicts_with = "prune")]
    replay: bool,
    /// Session files, or folders to search for *.jsonl files. The default is PI_CODING_AGENT_SESSION_DIR, else the sessions
    /// folder of the pi agent directory (PI_CODING_AGENT_DIR, else ~/.pi/agent).
    paths: Vec<PathBuf>,
}

/// The days of a month of the Gregorian calendar. A leap year divides by 4, except a year that divides by 100 and not by 400.
fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Accept only a date of the form YYYY-MM-DD that the calendar has.
fn parse_date(value: &str) -> Result<String, String> {
    let ok = value.len() == 10
        && value.char_indices().all(|(i, c)| {
            if i == 4 || i == 7 {
                c == '-'
            } else {
                c.is_ascii_digit()
            }
        })
        && {
            let year = value[..4].parse::<u32>().unwrap_or(0);
            let month = value[5..7].parse::<u32>().unwrap_or(0);
            let day = value[8..10].parse::<u32>().unwrap_or(0);
            (1..=12).contains(&month) && (1..=days_in_month(year, month)).contains(&day)
        };
    if ok {
        Ok(value.to_owned())
    } else {
        Err(format!("\"{value}\" is not a date of the form YYYY-MM-DD"))
    }
}

/// The home folder, from HOME (or USERPROFILE on Windows).
fn home() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
}

/// Replace a "~" or "~/" at the start of a path with the home folder, as pi does.
fn expand_tilde(path: &str) -> PathBuf {
    if path == "~" {
        return home().unwrap_or_else(|| PathBuf::from(path));
    }
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        if let Some(h) = home() {
            return h.join(rest);
        }
    }
    PathBuf::from(path)
}

/// The path for the table header: a path in the home folder starts with "~", so that a pasted table does not show the user name.
fn short_path(path: &Path) -> String {
    match home().and_then(|h| path.strip_prefix(&h).ok().map(Path::to_path_buf)) {
        Some(rest) if rest.as_os_str().is_empty() => "~".to_owned(),
        Some(rest) => format!("~{}{}", std::path::MAIN_SEPARATOR, rest.display()),
        None => path.display().to_string(),
    }
}

/// A non-empty environment variable.
fn env_value(name: &str) -> Option<String> {
    env::var(name).ok().filter(|v| !v.is_empty())
}

/// The pi agent directory: PI_CODING_AGENT_DIR, else ~/.pi/agent.
fn agent_dir() -> PathBuf {
    match env_value("PI_CODING_AGENT_DIR") {
        Some(dir) => expand_tilde(&dir),
        None => home().unwrap_or_default().join(".pi").join("agent"),
    }
}

/// Add each *.jsonl file under a folder, in name order. A link to a folder is not followed, so a loop cannot occur.
fn collect_folder(dir: &Path, files: &mut Vec<PathBuf>) {
    let Ok(read) = fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<PathBuf> = read.filter_map(Result::ok).map(|e| e.path()).collect();
    entries.sort();
    for path in entries {
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.is_dir() {
            collect_folder(&path, files);
        } else if path.extension().is_some_and(|e| e == "jsonl")
            && fs::metadata(&path).is_ok_and(|m| m.is_file())
        {
            files.push(path);
        }
    }
}

/// The session files of the given paths. A file is used as it is; a folder is searched. A file that two paths name counts
/// one time (the same canonical path). A path that does not exist gives a warning.
fn collect(paths: &[PathBuf], warn: impl Fn(String)) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for path in paths {
        if path.is_dir() {
            collect_folder(path, &mut found);
        } else if path.is_file() {
            found.push(path.clone());
        } else if fs::symlink_metadata(path).is_err() {
            warn(format!("{}: no such file or folder.", path.display()));
        }
    }
    let mut seen = HashSet::new();
    found
        .into_iter()
        .filter(|file| seen.insert(fs::canonicalize(file).unwrap_or_else(|_| file.clone())))
        .collect()
}

/// True when the two paths name the same folder.
fn same_folder(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => a == b,
    }
}

/// The sessionDir of <agent dir>/settings.json, when the file has one. A relative path resolves from the working directory.
fn settings_session_dir(agent: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(agent.join("settings.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    let dir = value
        .get("sessionDir")?
        .as_str()
        .filter(|d| !d.is_empty())?;
    let path = expand_tilde(dir);
    Some(if path.is_absolute() {
        path
    } else {
        env::current_dir().ok()?.join(path)
    })
}

/// The time is in the range of --since and --until. Without a time, it is in the range only without a range.
fn in_range(time: Option<&str>, since: Option<&str>, until: Option<&str>) -> bool {
    if since.is_none() && until.is_none() {
        return true;
    }
    let Some(time) = time else {
        return false;
    };
    since.is_none_or(|s| time >= s)
        && until.is_none_or(|u| time.get(..10).is_some_and(|day| day <= u))
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

fn main() -> ExitCode {
    let args = Args::parse();
    let stderr = |text: String| eprintln!("{NAME}: {text}");

    // The input: the given paths, else the session folder of pi.
    let given = !args.paths.is_empty();
    let (inputs, label) = if given {
        (args.paths.clone(), "the given paths".to_owned())
    } else {
        let folder = match env_value("PI_CODING_AGENT_SESSION_DIR") {
            Some(dir) => expand_tilde(&dir),
            None => {
                let agent = agent_dir();
                let folder = agent.join("sessions");
                // pi uses the sessionDir of settings.json when the variable is not set. Then this run reads another folder.
                if let Some(dir) = settings_session_dir(&agent).filter(|d| !same_folder(d, &folder))
                {
                    stderr(format!(
                        "settings.json sets sessionDir to {}, but this run read {}.",
                        dir.display(),
                        folder.display()
                    ));
                    eprintln!("Run: {NAME} {} (SC_MEASURE_SESSION_DIR)", dir.display());
                }
                folder
            }
        };
        let label = short_path(&folder);
        (vec![folder], label)
    };

    let files = collect(&inputs, stderr);
    if files.is_empty() {
        let searched: Vec<String> = inputs.iter().map(|p| p.display().to_string()).collect();
        stderr(format!("no session files in {}.", searched.join(", ")));
        eprintln!("Pass a folder, or set PI_CODING_AGENT_SESSION_DIR. (SC_MEASURE_NO_SESSIONS)");
        return ExitCode::from(2);
    }

    let mut stdout = io::stdout().lock();
    let mut sessions = Vec::new();
    let mut prunes: Vec<SessionPrune> = Vec::new();
    let mut unread = 0;
    for file in &files {
        let name = file.file_name().map_or_else(
            || file.display().to_string(),
            |n| n.to_string_lossy().into_owned(),
        );
        let (recs, skipped) = match read_session(file) {
            Ok(read) => read,
            Err(err) => {
                stderr(format!("cannot read {name}: {err}."));
                unread += 1;
                continue;
            }
        };
        if skipped > 0 {
            let lines = if skipped == 1 {
                "line that is"
            } else {
                "lines that are"
            };
            stderr(format!(
                "skipped {skipped} {lines} not valid JSON in {name}."
            ));
        }
        if args.prune || args.replay {
            let keep = |w: &pi_compaction_measure::prune::Window| {
                in_range(
                    w.first_time.as_deref(),
                    args.since.as_deref(),
                    args.until.as_deref(),
                )
            };
            prunes.push(SessionPrune::new(recs, prunes.len(), keep));
            continue;
        }
        let compactions: Vec<CompactionValues> = compaction_values(&recs)
            .into_iter()
            .filter(|c| {
                in_range(
                    c.time.as_deref(),
                    args.since.as_deref(),
                    args.until.as_deref(),
                )
            })
            .collect();
        if args.json {
            let line = session_json(
                file,
                &session_values(&recs),
                &compactions,
                &tool_call_values(&recs),
            );
            if writeln!(stdout, "{line}").is_err() {
                return ExitCode::SUCCESS;
            }
        }
        sessions.push(compactions);
    }
    // No file could be read: the same result as no session files.
    if unread == files.len() {
        eprintln!("No session file could be read. Check the permissions of the files. (SC_MEASURE_NO_SESSIONS)");
        return ExitCode::from(2);
    }
    if args.replay {
        let r = replay_report(&prunes);
        // A closed stdout (for example "| head") is not an error.
        let _ = if args.json {
            writeln!(stdout, "{}", replay_json(&r))
        } else {
            write!(stdout, "{}", replay_text(&r))
        };
        return ExitCode::SUCCESS;
    }
    if args.prune {
        let r = report(&prunes);
        // A closed stdout (for example "| head") is not an error.
        let _ = if args.json {
            writeln!(stdout, "{}", prune_json(&r))
        } else {
            write!(stdout, "{}", prune_text(&r))
        };
        return ExitCode::SUCCESS;
    }
    if args.json {
        return ExitCode::SUCCESS;
    }

    let items: Vec<(usize, &CompactionValues)> = sessions
        .iter()
        .enumerate()
        .flat_map(|(i, cs)| cs.iter().map(move |c| (i, c)))
        .collect();
    let header = format!(
        "Sessions: {} in {}. Compactions: {}.",
        plural(sessions.len(), "file", "files"),
        label,
        items.len()
    );
    // A closed stdout (for example "| head") is not an error.
    let _ = write!(stdout, "{}", table(&group_values(&items), &header));
    ExitCode::SUCCESS
}
