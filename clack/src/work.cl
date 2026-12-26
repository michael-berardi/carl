// Work module: the operator's fixed commands (argv from carl.json) get a request as JSON on stdin. Nothing from a
// chat or a feed chooses what runs. Also keeps Carl's record of queued work and finds the files of a message.

use crate::util;
use crate::config;
use serde_json::{json, Value};

fn argv(key: String) -> Vec<String> {
    let cfg: Value = serde_json::from_str(&config::read_config_text()).unwrap_or(Value::Null);
    let mut out: Vec<String> = Vec::new();
    if let Some(list) = cfg["work"][key.as_str()].as_array() {
        for item in list {
            match item.as_str() {
                Some(s) => out.push(s.to_string()),
                None => return Vec::new(),
            }
        }
    }
    if !out.is_empty() && out[0].is_empty() {
        return Vec::new();
    }
    out
}

pub fn has_command() -> bool {
    !argv("command").is_empty()
}

pub fn has_stop_command() -> bool {
    !argv("stopCommand").is_empty()
}

fn answer(ok: bool, output: String, error: String) -> String {
    json!({"ok": ok, "output": output, "error": error}).to_string()
}

// Runs `cmd` with `payload` on stdin. The shell only redirects a private file to stdin: the arguments are passed
// on as they are ("$@"), so none of them is ever read as shell text.
fn run_with_input(cmd: Vec<String>, payload: String, timeout_ms: i64) -> Result<(bool, i64, String, String), String> {
    if cmd.is_empty() {
        return Err("not set");
    }
    if !std::fs::is_file(cmd[0].clone()) {
        return Err(format!("{} does not exist", cmd[0]));
    }
    let dir = util::state_dir();
    let _ = std::fs::create_dir_all(dir.clone());
    let tag = std::crypto::sha256::str(&format!("{}:{}", std::time::monotonic_ns(), payload));
    let input = std::path::join(dir, format!("work-{}.json", tag.slice(0, 20)));
    if !util::write_private(input.clone(), payload) {
        return Err("the request could not be written to the state directory");
    }
    let mut args: Vec<String> = Vec::new();
    args.push("-c");
    args.push("f=$1; shift; exec \"$@\" < \"$f\"");
    args.push("carl");
    args.push(input.clone());
    for a in cmd {
        args.push(a);
    }
    let o = std::process::run_timeout("/bin/sh", args, "", timeout_ms);
    let _ = std::fs::remove_file(input);
    Ok((o.ok, o.exit_code as i64, o.stdout_str.clone(), o.stderr_str.clone()))
}

fn queue_with(cmd: Vec<String>, payload: String, timeout_ms: i64) -> String {
    let name = if cmd.is_empty() { "(empty)".to_string() } else { cmd[0].clone() };
    match run_with_input(cmd, payload, timeout_ms) {
        Err(e) => answer(false, "", format!("work.command {}", e)),
        Ok((ok, code, out, err)) => {
            if ok {
                return answer(true, util::truncate_utf8(util::trim(out), 2000), "");
            }
            let mut said = util::trim(if err.is_empty() { out } else { err });
            if said.is_empty() {
                said = format!("exit {} or no answer within {} s", code, timeout_ms / 1000);
            }
            answer(false, "", format!("queueing failed ({}): {}", name, util::truncate_utf8(said, 800)))
        }
    }
}

// {"ok":bool,"output":"...","error":"..."}; output is the command's trimmed stdout.
pub fn run_work_command(payload_json: String, timeout_ms: i64) -> String {
    queue_with(argv("command"), payload_json, timeout_ms)
}

// The same shape. ok means the work is halted; otherwise `output` says why not, and `error` is set only when the
// command could not answer at all.
fn stop_with(cmd: Vec<String>, payload: String, timeout_ms: i64) -> String {
    let name = if cmd.is_empty() { "(empty)".to_string() } else { cmd[0].clone() };
    match run_with_input(cmd, payload, timeout_ms) {
        Err(e) => answer(false, "", format!("work.stopCommand {}", e)),
        Ok((ok, code, out, err)) => {
            let text = util::truncate_utf8(util::trim(format!("{}\n{}", util::trim(out), util::trim(err))), 2000);
            if ok {
                return answer(true, if text.is_empty() { "stopped (the stop command printed nothing)".to_string() } else { text }, "");
            }
            if code <= 0 {
                return answer(false, text, format!("the stop command did not answer within {} s or could not run, so whether the work stopped is unknown ({})", timeout_ms / 1000, name));
            }
            answer(false, if text.is_empty() { format!("the stop command exited {} without saying why ({})", code, name) } else { text }, "")
        }
    }
}

pub fn run_stop_command(payload_json: String, timeout_ms: i64) -> String {
    stop_with(argv("stopCommand"), payload_json, timeout_ms)
}

fn mark_in(home: String, chat_id: String, msg_id: i64, job_ref: String) -> bool {
    if !util::is_chat_id(chat_id.clone()) {
        return false;
    }
    let dir = std::path::join(std::path::join(home, "groups"), chat_id);
    if std::fs::create_dir_all(dir.clone()).is_err() {
        return false;
    }
    let file = std::path::join(dir, "work.json");
    let cur: Value = serde_json::from_str(&std::fs::read_to_string(file.clone()).unwrap_or("".to_string())).unwrap_or(Value::Null);
    let mut jobs: Vec<Value> = Vec::new();
    if let Some(list) = cur["jobs"].as_array() {
        let skip = if list.len() >= 200 { list.len() - 199 } else { 0 };
        let mut i: usize = 0;
        for j in list {
            if i >= skip {
                jobs.push(j.clone());
            }
            i = i + 1;
        }
    }
    let mut ids: Vec<i64> = Vec::new();
    let mut last: Value = if cur["lastQueuedId"].as_i64().is_some() { cur["lastQueuedId"].clone() } else { Value::Null };
    if msg_id > 0 {
        ids.push(msg_id);
        if msg_id > last.as_i64().unwrap_or(0) {
            last = json!(msg_id);
        }
    }
    jobs.push(json!({"job": job_ref, "ids": ids, "at": util::iso_now()}));
    let mut record = json!({"jobs": jobs});
    if !last.is_null() {
        record = json!({"lastQueuedId": last, "jobs": jobs});
    }
    util::write_private(file, serde_json::to_string_pretty(&record).unwrap_or("{}".to_string()))
}

// Records a queued job in $CARL_HOME/groups/<chat>/work.json. A msg_id of 0 means no particular message.
pub fn mark_queued(chat_id: String, msg_id: i64, job_ref: String) -> bool {
    mark_in(config::carl_home(), chat_id, msg_id, job_ref)
}

fn files_in(home: String, chat_id: String, msg_id: i64) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let dir = std::path::join(home, "media");
    let prefix = format!("{}-{}-", chat_id, msg_id);
    let mut names = std::fs::read_dir(dir.clone()).unwrap_or(Vec::new());
    names.sort();
    for name in names {
        if name.starts_with(prefix.as_str()) {
            let path = std::path::join(dir.clone(), name);
            if std::fs::is_file(path.clone()) && !std::fs::is_symlink(path.clone()) {
                out.push(path);
            }
        }
    }
    out
}

// Regular files Carl saved for a message: $CARL_HOME/media/<chat>-<id>-*.
pub fn files_for_message(chat_id: String, msg_id: i64) -> Vec<String> {
    files_in(config::carl_home(), chat_id, msg_id)
}

fn scratch(name: String) -> String {
    let dir = std::path::join(std::env::var("TMPDIR").unwrap_or("/tmp".to_string()), format!("carl-{}-{}", name, std::time::monotonic_ns()));
    let _ = std::fs::create_dir_all(dir.clone());
    dir
}

#[test]
fn test_commands_get_stdin_without_shell() {
    let mut cat: Vec<String> = Vec::new();
    cat.push("/bin/cat");
    let r: Value = serde_json::from_str(&queue_with(cat, "{\"a\":1}", 5000)).unwrap();
    assert_eq!(r["output"].as_str().unwrap_or(""), "{\"a\":1}");
    let mut echo: Vec<String> = Vec::new();
    echo.push("/bin/echo");
    echo.push("$(id); x");
    let e: Value = serde_json::from_str(&queue_with(echo, "{}", 5000)).unwrap();
    assert_eq!(e["output"].as_str().unwrap_or(""), "$(id); x");
    let mut fails: Vec<String> = Vec::new();
    fails.push("/usr/bin/false");
    if !std::fs::is_file("/usr/bin/false") {
        fails[0] = "/bin/false".to_string();
    }
    let f: Value = serde_json::from_str(&stop_with(fails, "{}", 5000)).unwrap();
    assert!(!f["ok"].as_bool().unwrap_or(true));
    assert_eq!(f["error"].as_str().unwrap_or("x"), "");
    let m: Value = serde_json::from_str(&queue_with(Vec::new(), "{}", 100)).unwrap();
    assert!(!m["ok"].as_bool().unwrap_or(true));
}

#[test]
fn test_ledger_and_files() {
    let home = scratch("work");
    assert!(mark_in(home.clone(), "-5", 9, "J-1"));
    assert!(mark_in(home.clone(), "-5", 0, "J-2"));
    let v: Value = serde_json::from_str(&std::fs::read_to_string(std::path::join(home.clone(), "groups/-5/work.json")).unwrap()).unwrap();
    assert_eq!(v["lastQueuedId"].as_i64().unwrap_or(0), 9);
    assert_eq!(v["jobs"].as_array().unwrap().len(), 2);
    assert!(!mark_in(home.clone(), "../x", 1, "J-3"));
    let media = std::path::join(home.clone(), "media");
    let _ = std::fs::create_dir_all(media.clone());
    let _ = std::fs::write_atomic(std::path::join(media.clone(), "-5-9-b.txt"), "b");
    let _ = std::fs::write_atomic(std::path::join(media.clone(), "-5-9-a.txt"), "a");
    let _ = std::fs::write_atomic(std::path::join(media.clone(), "-5-90-c.txt"), "c");
    let found = files_in(home.clone(), "-5", 9);
    assert_eq!(found.len(), 2);
    assert!(found[0].ends_with("-a.txt"));
    let _ = std::fs::remove_dir_all(home);
}
