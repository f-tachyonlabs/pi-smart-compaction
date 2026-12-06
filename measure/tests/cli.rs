use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use pi_compaction_measure::groups::{median, rereads_per_100};

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

/// Run the binary without the pi environment variables of the user, and with HOME in a new empty folder.
fn run(args: &[&str], env: &[(&str, &Path)]) -> Output {
    let home = temp("home");
    let mut command = Command::new(env!("CARGO_BIN_EXE_pi-compaction-measure"));
    command
        .args(args)
        .env_remove("PI_CODING_AGENT_DIR")
        .env_remove("PI_CODING_AGENT_SESSION_DIR")
        .env("HOME", &home)
        .env("USERPROFILE", &home);
    for (key, value) in env {
        command.env(key, value);
    }
    command.output().expect("the binary runs")
}

/// A new empty folder for one test.
fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "pcm-{}-{}-{}",
        name,
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8(bytes.to_vec()).unwrap()
}

fn main_and_limit() -> [String; 2] {
    [
        fixtures().join("main.jsonl").to_string_lossy().into_owned(),
        fixtures()
            .join("limit.jsonl")
            .to_string_lossy()
            .into_owned(),
    ]
}

#[test]
fn the_table_of_the_two_fixtures_is_the_hand_table() {
    let [main, limit] = main_and_limit();
    let out = run(&[&main, &limit], &[]);
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(
        text(&out.stdout),
        fs::read_to_string(fixtures().join("expected-table.txt")).unwrap()
    );
}

#[test]
fn json_gives_one_line_for_each_session_with_the_hand_values() {
    let [main, limit] = main_and_limit();
    let out = run(&["--json", &main, &limit], &[]);
    assert_eq!(out.status.code(), Some(0));
    let stdout = text(&out.stdout);
    let lines: Vec<&str> = stdout.lines().collect();
    assert_eq!(lines.len(), 2);
    let first: serde_json::Value = serde_json::from_str(lines[0]).unwrap();
    assert_eq!(first["file"], main.as_str());
    assert_eq!(first["requests"], 6);
    assert_eq!(first["notes"], 2);
    assert_eq!(first["meanContext"], 918);
    assert_eq!(first["cacheWarm"]["requests"], 1);
    assert_eq!(first["toolCallsDetail"][0]["keepWords"], 5);
    let k1 = &first["compactionsDetail"][0];
    assert_eq!(k1["group"], "cached summary, plain");
    assert_eq!(k1["source"], "tool");
    assert_eq!(k1["tokensBefore"], 1340);
    assert_eq!(k1["after"], 450);
    assert_eq!(k1["noteTokens"], serde_json::json!([1100, 1200]));
    assert_eq!(k1["summary"]["words"], 32);
    assert_eq!(
        k1["rereads"],
        serde_json::json!({"calls": 0, "paths": 0, "tokens": 0})
    );
    assert_eq!(k1["summarySource"], "cache");
    assert_eq!(k1["fromHook"], true);
    assert_eq!(
        (
            k1["window"].clone(),
            k1["lost"].clone(),
            k1["headings"].clone()
        ),
        (2.into(), 1.into(), 6.into())
    );
    assert_eq!(k1["style"], "plain");
    assert_eq!(k1["cachedAttemptReason"], serde_json::Value::Null);
    let second: serde_json::Value = serde_json::from_str(lines[1]).unwrap();
    assert_eq!(
        second["compactionsDetail"][1]["group"],
        "pi summary (no package)"
    );
    assert_eq!(
        second["compactionsDetail"][1]["after"],
        serde_json::Value::Null
    );
}

#[test]
fn an_empty_folder_gives_exit_2_and_the_code() {
    let empty = temp("empty");
    let out = run(&[empty.to_str().unwrap()], &[]);
    assert_eq!(out.status.code(), Some(2));
    let stderr = text(&out.stderr);
    assert!(
        stderr.starts_with("pi-compaction-measure: no session files in "),
        "{stderr}"
    );
    assert!(
        stderr.trim_end().ends_with("(SC_MEASURE_NO_SESSIONS)"),
        "{stderr}"
    );
    assert!(out.stdout.is_empty());
}

#[test]
fn without_a_path_the_tool_reads_the_session_dir_variable() {
    let out = run(&[], &[("PI_CODING_AGENT_SESSION_DIR", &fixtures())]);
    assert_eq!(out.status.code(), Some(0));
    let stdout = text(&out.stdout);
    let first = stdout.lines().next().unwrap();
    assert_eq!(
        first,
        format!(
            "Sessions: 2 files in {}. Compactions: 3.",
            fixtures().display()
        )
    );
}

#[test]
fn a_session_dir_in_settings_that_the_run_did_not_read_gives_a_warning() {
    let agent = temp("agent");
    let other = temp("other");
    fs::create_dir_all(agent.join("sessions/project")).unwrap();
    fs::copy(
        fixtures().join("main.jsonl"),
        agent.join("sessions/project/main.jsonl"),
    )
    .unwrap();
    fs::write(
        agent.join("settings.json"),
        serde_json::json!({ "sessionDir": other }).to_string(),
    )
    .unwrap();
    let out = run(&[], &[("PI_CODING_AGENT_DIR", &agent)]);
    assert_eq!(out.status.code(), Some(0));
    let stderr = text(&out.stderr);
    assert!(
        stderr.contains(&format!(
            "settings.json sets sessionDir to {}, but this run read {}.",
            other.display(),
            agent.join("sessions").display()
        )),
        "{stderr}"
    );
    assert!(
        stderr.contains(&format!(
            "Run: pi-compaction-measure {} (SC_MEASURE_SESSION_DIR)",
            other.display()
        )),
        "{stderr}"
    );
    assert!(text(&out.stdout).starts_with(&format!(
        "Sessions: 1 file in {}. Compactions: 1.",
        agent.join("sessions").display()
    )));
}

#[test]
fn the_line_that_is_not_json_is_reported_with_the_file_name() {
    let [main, _] = main_and_limit();
    let out = run(&[&main], &[]);
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(
        text(&out.stderr),
        "pi-compaction-measure: skipped 1 line that is not valid JSON in main.jsonl.\n"
    );
}

#[test]
fn since_and_until_select_the_compactions_by_their_time() {
    let [main, limit] = main_and_limit();
    let late = run(&["--since", "2099-01-01", &main, &limit], &[]);
    assert_eq!(late.status.code(), Some(0));
    assert!(text(&late.stdout).starts_with("Sessions: 2 files in the given paths. Compactions: 0."));
    let first_day = run(&["--until", "2026-12-01", &main, &limit], &[]);
    assert!(text(&first_day.stdout)
        .starts_with("Sessions: 2 files in the given paths. Compactions: 1."));
    let second_day = run(
        &[
            "--since",
            "2026-12-02",
            "--until",
            "2026-12-02",
            &main,
            &limit,
        ],
        &[],
    );
    assert!(text(&second_day.stdout)
        .starts_with("Sessions: 2 files in the given paths. Compactions: 2."));
}

#[test]
fn a_date_that_is_not_yyyy_mm_dd_is_a_usage_error() {
    let [main, _] = main_and_limit();
    let out = run(&["--since", "12/01/2026", &main], &[]);
    assert_eq!(out.status.code(), Some(2));
}

#[test]
fn the_median_and_the_rereads_rate() {
    assert_eq!(median(&[1.0, 2.0, 3.0, 4.0]), 2.5);
    assert_eq!(median(&[3.0, 1.0, 2.0]), 2.0);
    assert_eq!(rereads_per_100(5, 0), 0.0);
    assert_eq!(rereads_per_100(2, 40), 5.0);
}

#[test]
fn the_header_shows_the_home_folder_as_a_tilde() {
    let home = temp("home-tilde");
    fs::create_dir_all(home.join("sessions")).unwrap();
    fs::copy(
        fixtures().join("limit.jsonl"),
        home.join("sessions/limit.jsonl"),
    )
    .unwrap();
    let out = run(
        &[],
        &[
            ("HOME", &home),
            ("USERPROFILE", &home),
            ("PI_CODING_AGENT_SESSION_DIR", &home.join("sessions")),
        ],
    );
    assert_eq!(out.status.code(), Some(0));
    let first = text(&out.stdout).lines().next().unwrap().to_owned();
    assert_eq!(
        first,
        format!(
            "Sessions: 1 file in ~{}sessions. Compactions: 2.",
            std::path::MAIN_SEPARATOR
        )
    );
}

#[test]
fn a_line_that_is_not_utf8_is_skipped_and_the_other_lines_count() {
    let dir = temp("utf8");
    let mut bytes = fs::read(fixtures().join("main.jsonl")).unwrap();
    // A line with a byte that is not valid UTF-8, in the middle of the file.
    let first = bytes.iter().position(|&b| b == b'\n').unwrap() + 1;
    bytes.splice(
        first..first,
        b"{\"type\":\"x\",\"a\":\"\xff\"}\n".iter().copied(),
    );
    fs::write(dir.join("bad.jsonl"), &bytes).unwrap();
    let good = run(
        &["--json", &fixtures().join("main.jsonl").to_string_lossy()],
        &[],
    );
    let bad = run(&["--json", &dir.join("bad.jsonl").to_string_lossy()], &[]);
    assert_eq!(bad.status.code(), Some(0));
    assert_eq!(
        text(&bad.stderr),
        "pi-compaction-measure: skipped 2 lines that are not valid JSON in bad.jsonl.\n"
    );
    let compactions = |out: &Output| {
        let line: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        line["compactionsDetail"].as_array().unwrap().len()
    };
    assert_eq!(compactions(&bad), compactions(&good));
    assert!(compactions(&good) > 0);
}

#[cfg(unix)]
#[test]
fn when_no_file_can_be_read_the_exit_code_is_2() {
    use std::os::unix::fs::PermissionsExt;
    let dir = temp("unreadable");
    let file = dir.join("closed.jsonl");
    fs::copy(fixtures().join("main.jsonl"), &file).unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).unwrap();
    // The root user can read the file in each case. Then this test has nothing to check.
    if fs::File::open(&file).is_ok() {
        return;
    }
    let out = run(&[&file.to_string_lossy()], &[]);
    assert_eq!(out.status.code(), Some(2));
    let err = text(&out.stderr);
    assert!(err.contains("cannot read closed.jsonl"), "{err}");
    assert!(err.contains("(SC_MEASURE_NO_SESSIONS)"), "{err}");
    assert!(out.stdout.is_empty());
}

#[test]
fn a_path_that_does_not_exist_gives_a_warning_and_the_other_paths_count() {
    let [main, _] = main_and_limit();
    let alone = run(&[&main], &[]);
    let out = run(&[&main, "/no/such/path"], &[]);
    assert_eq!(out.status.code(), Some(0));
    let stderr = text(&out.stderr);
    assert!(
        stderr.contains("/no/such/path: no such file or folder"),
        "{stderr}"
    );
    assert_eq!(text(&out.stdout), text(&alone.stdout));
    // No path gives a session file: the old exit code 2 and the code.
    let none = run(&["/no/such/path"], &[]);
    assert_eq!(none.status.code(), Some(2));
    assert!(text(&none.stderr).contains("(SC_MEASURE_NO_SESSIONS)"));
}

#[test]
fn a_session_file_that_two_arguments_name_counts_one_time() {
    let folder = fixtures().to_string_lossy().into_owned();
    let main = fixtures().join("main.jsonl").to_string_lossy().into_owned();
    let once = run(&[&folder], &[]);
    let twice = run(&[&folder, &main], &[]);
    assert_eq!(twice.status.code(), Some(0));
    assert_eq!(text(&twice.stdout), text(&once.stdout));
    let json = run(&["--json", &main, &main], &[]);
    assert_eq!(text(&json.stdout).lines().count(), 1);
}

#[test]
fn a_date_that_the_calendar_does_not_have_is_a_usage_error() {
    let [main, _] = main_and_limit();
    for date in ["2026-02-31", "2026-02-29", "2100-02-29", "2026-04-31"] {
        let out = run(&["--since", date, &main], &[]);
        assert_eq!(out.status.code(), Some(2), "{date}");
    }
    for date in ["2028-02-29", "2000-02-29"] {
        let out = run(&["--since", date, &main], &[]);
        assert_eq!(out.status.code(), Some(0), "{date}");
    }
}
