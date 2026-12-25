// Persistent interval schedules + waste audit + Web App Schedules API.
// Compatible with existing ~/.carl/schedules.json {"jobs":[...]} format.

use crate::util;
use crate::config;
use crate::runner;
use crate::approvals;

#[ensures(result >= 10)]
pub fn clamp_interval(secs: i64) -> i64 {
    if secs < 10 { return 10; }
    if secs > 2592000 { return 2592000; }
    secs
}

pub fn parse_when_secs(when: String) -> i64 {
    let mut s = util::trim(when.clone()).to_lower();
    if s.starts_with("every ") {
        s = util::trim(s.slice(6, s.len()));
    }
    if s.is_empty() {
        return 3600;
    }
    let n = s.len() as i64;
    let last = s.slice(n - 1, n);
    if last == "s" && n > 1 {
        let r = util::trim(s.slice(0, n - 1)).parse_i64();
        if r.is_ok() { return clamp_interval(r.unwrap()); }
    }
    if last == "m" && n > 1 {
        let r = util::trim(s.slice(0, n - 1)).parse_i64();
        if r.is_ok() {
            let v = util::clamp_i64(r.unwrap(), 1, 43200);
            return clamp_interval(v * 60);
        }
    }
    if last == "h" && n > 1 {
        let r = util::trim(s.slice(0, n - 1)).parse_i64();
        if r.is_ok() {
            let v = util::clamp_i64(r.unwrap(), 1, 720);
            return clamp_interval(v * 3600);
        }
    }
    if last == "d" && n > 1 {
        let r = util::trim(s.slice(0, n - 1)).parse_i64();
        if r.is_ok() {
            let v = util::clamp_i64(r.unwrap(), 1, 30);
            return clamp_interval(v * 86400);
        }
    }
    let plain = s.parse_i64();
    if plain.is_ok() {
        return clamp_interval(plain.unwrap());
    }
    3600
}

pub fn load_all() -> String {
    let p = config::schedules_file();
    if !std::fs::is_file(p.clone()) {
        return "[]";
    }
    let r = std::fs::read_to_string(p);
    if r.is_err() {
        return "[]";
    }
    let txt = util::trim(r.unwrap());
    if txt.is_empty() {
        return "[]";
    }
    if txt.starts_with("[") && util::jarr_len(txt.clone()) >= 0 {
        return txt;
    }
    let jobs = util::jsub(txt, "jobs");
    if util::jarr_len(jobs.clone()) >= 0 {
        return jobs;
    }
    "[]"
}

pub fn save_all(json_arr: String) -> bool {
    let _ = std::fs::create_dir_all(config::carl_home());
    util::write_private(config::schedules_file(), format!("{{\"jobs\":{}}}\n", json_arr))
}

pub fn count() -> i64 {
    let n = util::jarr_len(load_all());
    if n < 0 { 0 } else { n }
}

fn make_job_id(name: String) -> String {
    let mut clean = String::new();
    let n = name.len() as i64;
    let allowed = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";
    let mut i: i64 = 0;
    while i < n && (clean.len() as i64) < 32 {
        let ch = name.slice(i, i + 1);
        if allowed.contains(ch.clone()) {
            clean = format!("{}{}", clean, ch);
        } else {
            clean = format!("{}-", clean);
        }
        i = i + 1;
    }
    if clean.is_empty() {
        clean = format!("j-{}", std::time::unix_secs());
    }
    clean
}

fn build_job_json(
    id: String,
    name: String,
    when: String,
    every_secs: i64,
    prompt: String,
    command: String,
    deliver: String,
    enabled: bool,
    runs: i64,
    noop_runs: i64,
    next_run_ms: i64,
    last_run_ms: i64,
    last_status: String,
    last_error: String,
) -> String {
    let en = if enabled { "true" } else { "false" };
    let next_f = if next_run_ms > 0 { format!("{}", next_run_ms) } else { "null" };
    let last_f = if last_run_ms > 0 { format!("{}", last_run_ms) } else { "null" };
    let status_f = if last_status.is_empty() { "null" } else { util::jq(last_status) };
    let err_f = if last_error.is_empty() { "null" } else { util::jq(last_error) };
    format!(
        "{{\"id\":{},\"name\":{},\"when\":{},\"every_secs\":{},\"prompt\":{},\"command\":{},\"deliver\":{},\"enabled\":{},\"builtin\":false,\"runs\":{},\"noop_runs\":{},\"nextRunAt\":{},\"lastRunAt\":{},\"lastStatus\":{},\"lastError\":{}}}",
        util::jq(id),
        util::jq(name),
        util::jq(when),
        every_secs,
        util::jq(prompt),
        util::jq(command),
        util::jq(deliver),
        en,
        runs,
        noop_runs,
        next_f,
        last_f,
        status_f,
        err_f
    )
}

fn normalize_job(item: String) -> String {
    let id = util::js(item.clone(), "id");
    let mut name = util::js(item.clone(), "name");
    if name.is_empty() { name = id.clone(); }
    let mut when = util::js(item.clone(), "when");
    let mut every = util::ji(item.clone(), "every_secs", 0);
    if every <= 0 {
        every = if when.is_empty() { 3600 } else { parse_when_secs(when.clone()) };
    }
    if when.is_empty() {
        when = format!("every {}s", every);
    }
    let prompt = util::js(item.clone(), "prompt");
    let command = util::js(item.clone(), "command");
    let mut deliver = util::js(item.clone(), "deliver");
    if deliver.is_empty() { deliver = "home"; }
    let enabled = util::jbool(item.clone(), "enabled", true);
    let runs = util::ji(item.clone(), "runs", 0);
    let noops = util::ji(item.clone(), "noop_runs", 0);
    let next_ms = util::ji(item.clone(), "nextRunAt", 0);
    let last_ms = util::ji(item.clone(), "lastRunAt", 0);
    let last_status = util::js(item.clone(), "lastStatus");
    let last_err = util::js(item, "lastError");
    build_job_json(id, name, when, every, prompt, command, deliver, enabled, runs, noops, next_ms, last_ms, last_status, last_err)
}

pub fn portal_list_json() -> String {
    let arr = load_all();
    let len = util::jarr_len(arr.clone());
    let mut out = "{\"data\":[";
    let mut first = true;
    let mut i: i64 = 0;
    while i < len {
        let item = util::jarr_item(arr.clone(), i);
        if !first { out = format!("{},", out); }
        out = format!("{}{}", out, normalize_job(item));
        first = false;
        i = i + 1;
    }
    format!("{}]}}", out)
}

pub fn add_job(name: String, when: String, prompt: String, command: String, deliver: String) -> String {
    let id = make_job_id(name.clone());
    let every = parse_when_secs(when.clone());
    let now_ms = std::time::unix_ms();
    let next_ms = now_ms + every * 1000;
    let del = if util::trim(deliver.clone()).is_empty() { "home" } else { util::trim(deliver.clone()) };
    let new_item = build_job_json(
        id.clone(), name, when, every, prompt, command, del, true, 0, 0, next_ms, 0, "", ""
    );
    let arr = load_all();
    let len = util::jarr_len(arr.clone());
    let mut out = "[";
    let mut first = true;
    let mut i: i64 = 0;
    while i < len {
        let item = util::jarr_item(arr.clone(), i);
        if util::js(item.clone(), "id") != id {
            if !first { out = format!("{},", out); }
            out = format!("{}{}", out, item);
            first = false;
        }
        i = i + 1;
    }
    if !first { out = format!("{},", out); }
    out = format!("{}{}]", out, new_item);
    let _ = save_all(out);
    new_item
}

pub fn set_enabled(id: String, enabled: bool) -> bool {
    let arr = load_all();
    let len = util::jarr_len(arr.clone());
    let mut out = "[";
    let mut first = true;
    let mut found = false;
    let mut i: i64 = 0;
    while i < len {
        let item = util::jarr_item(arr.clone(), i);
        if !first { out = format!("{},", out); }
        if util::js(item.clone(), "id") == id {
            found = true;
            let norm = normalize_job(item);
            let updated = build_job_json(
                util::js(norm.clone(), "id"),
                util::js(norm.clone(), "name"),
                util::js(norm.clone(), "when"),
                util::ji(norm.clone(), "every_secs", 3600),
                util::js(norm.clone(), "prompt"),
                util::js(norm.clone(), "command"),
                util::js(norm.clone(), "deliver"),
                enabled,
                util::ji(norm.clone(), "runs", 0),
                util::ji(norm.clone(), "noop_runs", 0),
                util::ji(norm.clone(), "nextRunAt", 0),
                util::ji(norm.clone(), "lastRunAt", 0),
                util::js(norm.clone(), "lastStatus"),
                util::js(norm, "lastError"),
            );
            out = format!("{}{}", out, updated);
        } else {
            out = format!("{}{}", out, item);
        }
        first = false;
        i = i + 1;
    }
    out = format!("{}]", out);
    if found {
        let _ = save_all(out);
    }
    found
}

pub fn remove_by_id(id: String) -> bool {
    let arr = load_all();
    let len = util::jarr_len(arr.clone());
    let mut out = "[";
    let mut first = true;
    let mut found = false;
    let mut i: i64 = 0;
    while i < len {
        let item = util::jarr_item(arr.clone(), i);
        if util::js(item.clone(), "id") == id || util::js(item.clone(), "name") == id {
            found = true;
        } else {
            if !first { out = format!("{},", out); }
            out = format!("{}{}", out, item);
            first = false;
        }
        i = i + 1;
    }
    out = format!("{}]", out);
    if found {
        let _ = save_all(out);
    }
    found
}

fn execute_job_once(item: String) -> String {
    let norm = normalize_job(item);
    let every = clamp_interval(util::ji(norm.clone(), "every_secs", 3600));
    let prompt = util::js(norm.clone(), "prompt");
    let command = util::js(norm.clone(), "command");
    let runs = util::ji(norm.clone(), "runs", 0) + 1;
    let mut noops = util::ji(norm.clone(), "noop_runs", 0);
    let now_ms = std::time::unix_ms();
    let next_ms = now_ms + every * 1000;
    let mut status = "ok";
    let mut err_msg = String::new();

    if !command.is_empty() {
        let res = approvals::execute(command.clone());
        let ok = util::jtrue(res.clone(), "executed") && util::ji(res.clone(), "exit_code", 1) == 0;
        let out_txt = util::trim(util::js(res.clone(), "output"));
        if !ok {
            status = "error";
            err_msg = util::js(res, "error");
            if err_msg.is_empty() { err_msg = "command exited non-zero"; }
        } else if out_txt.is_empty() {
            noops = noops + 1;
        }
    } else if !prompt.is_empty() {
        let res = runner::run_prompt(prompt.clone(), "");
        if !util::jtrue(res.clone(), "ok") {
            status = "error";
            err_msg = util::js(res, "error");
        } else {
            let txt = util::trim(util::js(res, "text"));
            if txt.is_empty() || txt == "NO_REPLY" || txt == "OK" {
                noops = noops + 1;
            }
        }
    }

    build_job_json(
        util::js(norm.clone(), "id"),
        util::js(norm.clone(), "name"),
        util::js(norm.clone(), "when"),
        every,
        prompt,
        command,
        util::js(norm.clone(), "deliver"),
        util::jbool(norm, "enabled", true),
        runs,
        noops,
        next_ms,
        now_ms,
        status,
        err_msg,
    )
}

pub fn run_by_id(id: String) -> bool {
    let arr = load_all();
    let len = util::jarr_len(arr.clone());
    let mut out = "[";
    let mut first = true;
    let mut found = false;
    let mut i: i64 = 0;
    while i < len {
        let item = util::jarr_item(arr.clone(), i);
        if !first { out = format!("{},", out); }
        if util::js(item.clone(), "id") == id {
            found = true;
            out = format!("{}{}", out, execute_job_once(item));
        } else {
            out = format!("{}{}", out, item);
        }
        first = false;
        i = i + 1;
    }
    out = format!("{}]", out);
    if found {
        let _ = save_all(out);
    }
    found
}

pub fn tick_due() -> i64 {
    let arr = load_all();
    let len = util::jarr_len(arr.clone());
    if len <= 0 {
        return 0;
    }
    let now_ms = std::time::unix_ms();
    let mut ran: i64 = 0;
    let mut out = "[";
    let mut first = true;
    let mut i: i64 = 0;
    while i < len {
        let item = util::jarr_item(arr.clone(), i);
        if !first { out = format!("{},", out); }
        let enabled = util::jbool(item.clone(), "enabled", true);
        let next_ms = util::ji(item.clone(), "nextRunAt", 0);
        if enabled && next_ms > 0 && now_ms >= next_ms {
            out = format!("{}{}", out, execute_job_once(item));
            ran = ran + 1;
        } else {
            out = format!("{}{}", out, item);
        }
        first = false;
        i = i + 1;
    }
    out = format!("{}]", out);
    if ran > 0 {
        let _ = save_all(out);
    }
    ran
}

pub fn tick_loop(_arg: i64) -> i64 {
    while true {
        let _ = tick_due();
        std::time::sleep_ms(10000);
    }
    0
}

pub fn cmd_schedules(args: Vec<String>) -> i64 {
    let _ = config::init_home();
    let n = args.len() as i64;
    let sub = if n >= 3 { args[2].clone() } else { "list" };

    if sub == "list" {
        let arr = load_all();
        let len = util::jarr_len(arr.clone());
        if len <= 0 {
            println!("No schedules configured in {}.", config::schedules_file());
            return 0;
        }
        let mut i: i64 = 0;
        while i < len {
            let item = normalize_job(util::jarr_item(arr.clone(), i));
            let en = if util::jbool(item.clone(), "enabled", true) { "on" } else { "paused" };
            println!(
                "{}  [{}]  when={}  runs={}  status={}",
                util::js(item.clone(), "name"),
                en,
                util::js(item.clone(), "when"),
                util::ji(item.clone(), "runs", 0),
                util::js(item, "lastStatus")
            );
            i = i + 1;
        }
        return 0;
    }

    if sub == "add" {
        if n < 4 {
            util::note("usage: carl schedules add <name> <when> <prompt> | --every <secs> --prompt <text>");
            return 2;
        }
        let name = args[3].clone();
        let mut when = String::new();
        let mut prompt = String::new();
        let mut command = String::new();
        let mut deliver = "home";
        let mut i: i64 = 4;
        while i < n {
            let a = args[i as usize].clone();
            if a == "--every" && i + 1 < n {
                when = format!("every {}s", clamp_interval(args[(i + 1) as usize].parse_i64().unwrap_or(3600)));
                i = i + 1;
            } else if a == "--when" && i + 1 < n {
                when = args[(i + 1) as usize].clone();
                i = i + 1;
            } else if a == "--prompt" && i + 1 < n {
                prompt = args[(i + 1) as usize].clone();
                i = i + 1;
            } else if a == "--command" && i + 1 < n {
                command = args[(i + 1) as usize].clone();
                i = i + 1;
            } else if a == "--deliver" && i + 1 < n {
                deliver = args[(i + 1) as usize].clone();
                i = i + 1;
            } else if when.is_empty() {
                when = a;
            } else if prompt.is_empty() {
                prompt = a;
            } else {
                prompt = format!("{} {}", prompt, a);
            }
            i = i + 1;
        }
        if when.is_empty() { when = "every 3600s"; }
        if prompt.is_empty() && command.is_empty() {
            util::note("pass a prompt or --command");
            return 2;
        }
        let saved = add_job(name.clone(), when.clone(), prompt, command, deliver);
        println!("Saved schedule '{}' ({}).", util::js(saved, "name"), when);
        return 0;
    }

    if sub == "remove" {
        if n < 4 {
            util::note("usage: carl schedules remove <id>");
            return 2;
        }
        let target = args[3].clone();
        if !remove_by_id(target.clone()) {
            util::note(format!("schedule '{}' not found", target));
            return 1;
        }
        println!("removed schedule '{}'.", target);
        return 0;
    }

    if sub == "audit" {
        let mut as_json = false;
        for a in args {
            if a == "--json" { as_json = true; }
        }
        let arr = load_all();
        let len = util::jarr_len(arr.clone());
        let mut wasteful: i64 = 0;
        let mut items_json = "[";
        let mut first = true;
        let mut idx: i64 = 0;
        while idx < len {
            let item = normalize_job(util::jarr_item(arr.clone(), idx));
            let id = util::js(item.clone(), "id");
            let name = util::js(item.clone(), "name");
            let runs = util::clamp_i64(util::ji(item.clone(), "runs", 0), 0, 10000000);
            let noops = util::clamp_i64(util::ji(item, "noop_runs", 0), 0, 10000000);
            let is_wasteful = runs >= 3 && (noops * 100 / runs) >= 80;
            if is_wasteful { wasteful = wasteful + 1; }
            if !first { items_json = format!("{},", items_json); }
            let wf = if is_wasteful { "true" } else { "false" };
            items_json = format!("{}{{\"id\":{},\"name\":{},\"runs\":{},\"noop_runs\":{},\"wasteful\":{}}}", items_json, util::jq(id), util::jq(name), runs, noops, wf);
            first = false;
            idx = idx + 1;
        }
        items_json = format!("{}]", items_json);
        if as_json {
            println!("{{\"total\":{},\"wasteful\":{},\"schedules\":{}}}", len, wasteful, items_json);
            return 0;
        }
        println!("Schedule waste audit: {} total, {} flagged (>=80% no-op).", len, wasteful);
        return 0;
    }

    util::note(format!("unknown schedules subcommand '{}'; try list, add, remove, or audit", sub));
    2
}

#[test]
fn test_schedules_clamp_and_store() {
    assert_eq!(clamp_interval(1), 10);
    assert_eq!(clamp_interval(60), 60);
    assert_eq!(parse_when_secs("every 30m"), 1800);
    assert_eq!(parse_when_secs("every 2h"), 7200);
    let tmp = std::path::join(std::env::temp_dir(), format!("carl-sch-test-{}", std::time::monotonic_ns()));
    std::env::set_var("CARL_HOME", tmp.clone());
    assert!(config::init_home());
    let _ = add_job("heartbeat", "every 60s", "ping", "", "home");
    assert_eq!(count(), 1);
    assert!(portal_list_json().contains("heartbeat"));
    assert!(set_enabled("heartbeat", false));
    assert!(remove_by_id("heartbeat"));
    assert_eq!(count(), 0);
    let _ = std::fs::remove_dir_all(tmp);
    std::env::set_var("CARL_HOME", "");
}
