// Persistent interval schedules + waste audit + Web App Schedules API.
// Compatible with existing ~/.carl/schedules.json {"jobs":[...]} format.

use crate::util;
use crate::config;
use crate::runner;
use crate::approvals;
use crate::channels;
use crate::feedback;
use crate::psyche;
use crate::hooks;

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

fn running_dir() -> String {
    std::path::join(util::state_dir(), "running-schedules")
}

fn safe_file_key(id: String) -> String {
    let allowed = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";
    let n = id.len() as i64;
    let mut out = String::new();
    let mut i: i64 = 0;
    while i < n && (out.len() as i64) < 64 {
        let ch = id.slice(i, i + 1);
        if allowed.contains(ch.clone()) {
            out = format!("{}{}", out, ch);
        } else {
            out = format!("{}_", out);
        }
        i = i + 1;
    }
    if out.is_empty() { "job".to_string() } else { out }
}

fn running_path(id: String) -> String {
    std::path::join(running_dir(), format!("{}.json", safe_file_key(id)))
}

fn pid_alive(pid: i64) -> bool {
    if pid <= 1 {
        return false;
    }
    if pid == util::self_pid() {
        return true;
    }
    let mut args: Vec<String> = Vec::new();
    args.push("-o");
    args.push("pid=");
    args.push("-p");
    args.push(format!("{}", pid));
    let r = std::process::run_timeout("/bin/ps", args, "", 2000);
    r.ok && !util::trim(r.stdout_str).is_empty()
}

fn sched_owned_by_self() -> bool {
    util::env_i64("CARL_SCHED_PID", 0) == util::self_pid()
}

fn sched_queue_handle() -> i64 {
    if !sched_owned_by_self() {
        return 0;
    }
    util::env_i64("CARL_SCHED_QUEUE", 0)
}

fn sched_lock(on: bool) {
    if !sched_owned_by_self() {
        return;
    }
    let l = util::env_i64("CARL_SCHED_LOCK", 0);
    if l > 0 {
        if on { std::sync::mutex_lock(l); } else { std::sync::mutex_unlock(l); }
    }
}

fn write_running_marker(id: String, started_ms: i64) -> bool {
    let _ = std::fs::create_dir_all(running_dir());
    let body = format!(
        "{{\"id\":{},\"startedAt\":{},\"pid\":{}}}\n",
        util::jq(id.clone()),
        started_ms,
        util::self_pid()
    );
    util::write_private(running_path(id), body)
}

pub fn mark_running(id: String, started_ms: i64) {
    if id.is_empty() {
        return;
    }
    sched_lock(true);
    let _ = write_running_marker(id, started_ms);
    sched_lock(false);
}

pub fn try_claim_running(id: String, started_ms: i64) -> bool {
    if id.is_empty() {
        return false;
    }
    sched_lock(true);
    let existing = running_started_ms(id.clone());
    if existing > 0 {
        sched_lock(false);
        return false;
    }
    let ok = write_running_marker(id, started_ms);
    sched_lock(false);
    ok
}

pub fn clear_running(id: String) {
    if id.is_empty() {
        return;
    }
    sched_lock(true);
    let p = running_path(id);
    if std::fs::is_file(p.clone()) {
        let _ = std::fs::remove_file(p);
    }
    sched_lock(false);
}

pub fn clear_running_if_owned(id: String, started_ms: i64) {
    if id.is_empty() {
        return;
    }
    sched_lock(true);
    let p = running_path(id);
    if std::fs::is_file(p.clone()) {
        let raw = std::fs::read_to_string(p.clone()).unwrap_or("");
        let owner_ms = util::ji(raw, "startedAt", 0);
        if started_ms <= 0 || owner_ms == started_ms {
            let _ = std::fs::remove_file(p);
        }
    }
    sched_lock(false);
}

pub fn running_started_ms(id: String) -> i64 {
    if id.is_empty() {
        return 0;
    }
    let p = running_path(id);
    if !std::fs::is_file(p.clone()) {
        return 0;
    }
    let raw = std::fs::read_to_string(p.clone()).unwrap_or("");
    let pid = util::ji(raw.clone(), "pid", 0);
    let started = util::ji(raw, "startedAt", 0);
    if started <= 0 || !pid_alive(pid) {
        let _ = std::fs::remove_file(p);
        return 0;
    }
    started
}

pub fn sweep_running() {
    let dir = running_dir();
    if !std::fs::is_dir(dir.clone()) {
        return;
    }
    let entries = std::fs::read_dir(dir.clone());
    if entries.is_err() {
        return;
    }
    for name in entries.unwrap() {
        if !name.ends_with(".json") {
            continue;
        }
        let p = std::path::join(dir.clone(), name);
        let raw = std::fs::read_to_string(p.clone()).unwrap_or("");
        let pid = util::ji(raw, "pid", 0);
        if pid == util::self_pid() || !pid_alive(pid) {
            let _ = std::fs::remove_file(p);
        }
    }
}

pub fn running_count() -> i64 {
    let dir = running_dir();
    if !std::fs::is_dir(dir.clone()) {
        return 0;
    }
    let entries = std::fs::read_dir(dir.clone());
    if entries.is_err() {
        return 0;
    }
    let mut n: i64 = 0;
    for name in entries.unwrap() {
        if !name.ends_with(".json") {
            continue;
        }
        let p = std::path::join(dir.clone(), name);
        let raw = std::fs::read_to_string(p.clone()).unwrap_or("");
        let pid = util::ji(raw.clone(), "pid", 0);
        let started = util::ji(raw, "startedAt", 0);
        if started > 0 && pid_alive(pid) {
            n = n + 1;
        } else {
            let _ = std::fs::remove_file(p);
        }
    }
    n
}

fn ms_to_iso_json(ms: i64) -> String {
    if ms <= 0 {
        return "null".to_string();
    }
    util::jq(util::iso_from_secs(ms / 1000))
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
    let mut last_status = util::js(item.clone(), "lastStatus");
    let last_err = util::js(item.clone(), "lastError");
    let streak = util::ji(item.clone(), "failureStreak", 0);
    let stored_retrying = util::jtrue(item.clone(), "retrying");
    let stored_retry_ms = util::ji(item.clone(), "retryAt", 0);
    let retrying_since_ms = util::ji(item.clone(), "retryingSince", 0);
    let last_triage_ms = util::ji(item.clone(), "lastTriageAt", 0);
    let max_retries = max_fast_retries(item);
    let run_ms = running_started_ms(id.clone());
    let is_running = run_ms > 0;
    let is_retrying = enabled && (if is_running {
        stored_retrying || (streak > 0 && streak <= max_retries)
    } else {
        stored_retrying && last_status != "deferred" && streak <= max_retries
    });
    let eff_retry_ms = if is_retrying && !is_running { if stored_retry_ms > 0 { stored_retry_ms } else { next_ms } } else { 0 };
    let state = if is_running { "running" } else if !enabled { "disabled" } else { "scheduled" };
    if is_running {
        last_status = "running".to_string();
    }
    let mut obj = build_job_json(id, name, when, every, prompt, command, deliver, enabled, runs, noops, next_ms, last_ms, last_status, last_err);
    obj = util::json_set_field(obj, "state", util::jq(state.to_string()));
    obj = util::json_set_field(obj, "running", if is_running { "true" } else { "false" });
    obj = util::json_set_field(obj, "runningSince", if is_running { format!("{}", run_ms) } else { "null" });
    obj = util::json_set_field(obj, "failureStreak", format!("{}", streak));
    obj = util::json_set_field(obj, "retrying", if is_retrying { "true" } else { "false" });
    obj = util::json_set_field(obj, "retryAt", if eff_retry_ms > 0 { format!("{}", eff_retry_ms) } else { "null" });
    obj = util::json_set_field(obj, "retryingSince", if is_retrying && retrying_since_ms > 0 { format!("{}", retrying_since_ms) } else { "null" });
    obj = util::json_set_field(obj, "lastTriageAt", if last_triage_ms > 0 { format!("{}", last_triage_ms) } else { "null" });
    obj
}

pub fn api_job_json(item: String) -> String {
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
    let mut deliver = util::js(item.clone(), "deliver");
    if deliver.is_empty() { deliver = "home"; }
    let enabled = util::jbool(item.clone(), "enabled", true);
    let runs = util::ji(item.clone(), "runs", 0);
    let next_ms = util::ji(item.clone(), "nextRunAt", 0);
    let last_ms = util::ji(item.clone(), "lastRunAt", 0);
    let stored_status = util::js(item.clone(), "lastStatus");
    let last_err = util::js(item.clone(), "lastError");
    let streak = util::ji(item.clone(), "failureStreak", 0);
    let stored_retrying = util::jtrue(item.clone(), "retrying");
    let stored_retry_ms = util::ji(item.clone(), "retryAt", 0);
    let retrying_since_ms = util::ji(item.clone(), "retryingSince", 0);
    let last_triage_ms = util::ji(item.clone(), "lastTriageAt", 0);
    let paused_reason = util::js(item, "pausedReason");
    let run_ms = running_started_ms(id.clone());
    let is_running = run_ms > 0;
    let state = if is_running { "running" } else if !enabled { "disabled" } else { "scheduled" };
    let last_status_f = if is_running {
        util::jq("running".to_string())
    } else if stored_status.is_empty() {
        "null".to_string()
    } else {
        util::jq(stored_status)
    };
    let last_run_f = if is_running { ms_to_iso_json(run_ms) } else { ms_to_iso_json(last_ms) };
    let now_ms = std::time::unix_ms();
    let ref_ms = if now_ms > run_ms { now_ms } else { run_ms };
    let eff_next_ms = if is_running && next_ms <= ref_ms { compute_next_run_ms(when.clone(), ref_ms) } else { next_ms };
    let is_retrying = enabled && (if is_running { stored_retrying || streak > 0 } else { stored_retrying });
    let eff_retry_ms = if is_retrying && !is_running { if stored_retry_ms > 0 { stored_retry_ms } else { eff_next_ms } } else { 0 };
    let next_run_f = ms_to_iso_json(eff_next_ms);
    let run_since_f = ms_to_iso_json(run_ms);
    let retry_at_f = ms_to_iso_json(eff_retry_ms);
    let retrying_since_f = ms_to_iso_json(if is_retrying { retrying_since_ms } else { 0 });
    let last_triage_f = ms_to_iso_json(last_triage_ms);
    let err_f = if last_err.is_empty() { "null".to_string() } else { util::jq(last_err) };
    let paused_f = if paused_reason.is_empty() { "null".to_string() } else { util::jq(paused_reason) };
    let no_agent = if util::trim(prompt).is_empty() { "true" } else { "false" };
    let en = if enabled { "true" } else { "false" };
    let running_f = if is_running { "true" } else { "false" };
    let retrying_f = if is_retrying { "true" } else { "false" };
    format!(
        "{{\"id\":{},\"name\":{},\"schedule_display\":{},\"state\":{},\"enabled\":{},\"running\":{},\"running_since\":{},\"retrying\":{},\"retry_at\":{},\"retrying_since\":{},\"last_triage_at\":{},\"next_run_at\":{},\"last_run_at\":{},\"last_status\":{},\"last_error\":{},\"failure_streak\":{},\"deliver\":{},\"no_agent\":{},\"paused_reason\":{},\"repeat\":{{\"completed\":{}}}}}",
        util::jq(id),
        util::jq(name),
        util::jq(when),
        util::jq(state.to_string()),
        en,
        running_f,
        run_since_f,
        retrying_f,
        retry_at_f,
        retrying_since_f,
        last_triage_f,
        next_run_f,
        last_run_f,
        last_status_f,
        err_f,
        streak,
        util::jq(deliver),
        no_agent,
        paused_f,
        runs
    )
}

pub fn api_jobs_json(include_disabled: bool) -> String {
    let arr = load_all();
    let len = util::jarr_len(arr.clone());
    let mut out = "{\"jobs\":[";
    let mut first = true;
    let mut i: i64 = 0;
    while i < len {
        let item = util::jarr_item(arr.clone(), i);
        let enabled = util::jbool(item.clone(), "enabled", true);
        if include_disabled || enabled {
            if !first { out = format!("{},", out); }
            out = format!("{}{}", out, api_job_json(item));
            first = false;
        }
        i = i + 1;
    }
    format!("{}]}}", out)
}

pub fn api_job_by_id_json(id: String) -> String {
    let arr = load_all();
    let len = util::jarr_len(arr.clone());
    let mut i: i64 = 0;
    while i < len {
        let item = util::jarr_item(arr.clone(), i);
        if util::js(item.clone(), "id") == id {
            return api_job_json(item);
        }
        i = i + 1;
    }
    "null".to_string()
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
    let next_ms = compute_next_run_ms(when.clone(), now_ms);
    let del = if util::trim(deliver.clone()).is_empty() { "home" } else { util::trim(deliver.clone()) };
    let new_item = build_job_json(
        id.clone(), name, when, every, prompt, command, del, true, 0, 0, next_ms, 0, "", ""
    );
    sched_lock(true);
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
    sched_lock(false);
    new_item
}

pub fn set_enabled(id: String, enabled: bool) -> bool {
    sched_lock(true);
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
            let en_str = if enabled { "true" } else { "false" };
            let mut updated = util::json_set_field(item.clone(), "enabled", en_str);
            if !enabled {
                updated = util::json_set_field(updated, "retrying", "false");
                updated = util::json_set_field(updated, "retryAt", "null");
                updated = util::json_set_field(updated, "retryingSince", "null");
            } else {
                let st = util::js(item.clone(), "lastStatus");
                let streak = util::ji(item.clone(), "failureStreak", 0);
                if st == "error" || streak > 0 {
                    let now_ms = std::time::unix_ms();
                    updated = util::json_set_field(updated, "retrying", "true");
                    updated = util::json_set_field(updated, "retryAt", format!("{}", now_ms));
                    updated = util::json_set_field(updated, "nextRunAt", format!("{}", now_ms));
                    if util::ji(item, "retryingSince", 0) <= 0 {
                        updated = util::json_set_field(updated, "retryingSince", format!("{}", now_ms));
                    }
                }
            }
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
    sched_lock(false);
    found
}

pub fn remove_by_id(id: String) -> bool {
    sched_lock(true);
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
    sched_lock(false);
    found
}

// ---- Local-time 5-field cron evaluator ----

fn local_tz_offset_secs() -> i64 {
    let cached = util::env_or("CARL_TZ_OFFSET_SECS", "");
    if !cached.is_empty() {
        let p = cached.parse_i64();
        if p.is_ok() {
            return p.unwrap();
        }
    }
    let mut args: Vec<String> = Vec::new();
    args.push("+%z");
    let r = std::process::run_timeout("/bin/date", args, "", 3000);
    if r.ok {
        let s = util::trim(r.stdout_str);
        if (s.len() as i64) == 5 {
            let sign: i64 = if s.starts_with("-") { -1 } else { 1 };
            let hh = s.slice(1, 3).parse_i64().unwrap_or(0);
            let mm = s.slice(3, 5).parse_i64().unwrap_or(0);
            let off = sign * (hh * 3600 + mm * 60);
            std::env::set_var("CARL_TZ_OFFSET_SECS", format!("{}", off));
            return off;
        }
    }
    0
}

fn cron_field_matches(field: String, val: i64, is_dow: bool) -> bool {
    let f = util::trim(field);
    if f == "*" {
        return true;
    }
    for part in f.split(",") {
        let p = util::trim(part.clone());
        if p.is_empty() {
            continue;
        }
        let mut range_part = p.clone();
        let mut step: i64 = 1;
        let sl = p.find("/");
        if sl >= 0 {
            range_part = p.slice(0, sl);
            step = p.slice(sl + 1, p.len() as i64).parse_i64().unwrap_or(1);
            if step <= 0 { step = 1; }
        }
        if range_part == "*" {
            if val % step == 0 {
                return true;
            }
            continue;
        }
        let dash = range_part.find("-");
        if dash >= 0 {
            let lo = range_part.slice(0, dash).parse_i64().unwrap_or(-1);
            let hi = range_part.slice(dash + 1, range_part.len() as i64).parse_i64().unwrap_or(-1);
            if lo >= 0 && hi >= lo {
                let mut check = val;
                if is_dow && check == 0 && hi == 7 && lo <= 7 {
                    check = 7;
                }
                if check >= lo && check <= hi && ((check - lo) % step == 0) {
                    return true;
                }
                if val >= lo && val <= hi && ((val - lo) % step == 0) {
                    return true;
                }
            }
        } else {
            let exact = range_part.parse_i64().unwrap_or(-1);
            if exact >= 0 {
                if exact == val || (is_dow && exact == 7 && val == 0) {
                    return true;
                }
            }
        }
    }
    false
}

fn expand_cron_macro(when: String) -> String {
    let s = util::trim(when).to_lower();
    if s == "@hourly" { return "0 * * * *"; }
    if s == "@daily" || s == "@midnight" { return "0 0 * * *"; }
    if s == "@weekly" { return "0 0 * * 0"; }
    if s == "@monthly" { return "0 0 1 * *"; }
    s
}

pub fn is_cron_expr(when: String) -> bool {
    let s = expand_cron_macro(when);
    let mut count: i64 = 0;
    for tok in s.split(" ") {
        if !util::trim(tok.clone()).is_empty() {
            count = count + 1;
        }
    }
    count == 5
}

pub fn next_cron_ms(when: String, after_secs: i64, tz_offset_secs: i64) -> i64 {
    let s = expand_cron_macro(when);
    let mut fields: Vec<String> = Vec::new();
    for tok in s.split(" ") {
        let t = util::trim(tok.clone());
        if !t.is_empty() {
            fields.push(t);
        }
    }
    if fields.len() != 5 {
        return (after_secs + 3600) * 1000;
    }
    let f_min = fields[0].clone();
    let f_hr = fields[1].clone();
    let f_dom = fields[2].clone();
    let f_mon = fields[3].clone();
    let f_dow = fields[4].clone();

    let mut cur_min = ((after_secs + tz_offset_secs) / 60) + 1;
    let limit = cur_min + 527040; // up to 366 days
    while cur_min <= limit {
        let days = if cur_min >= 0 { cur_min / 1440 } else { (cur_min - 1439) / 1440 };
        let day_min = cur_min - days * 1440;
        let hh = day_min / 60;
        let mm = day_min % 60;
        let mut dow = (days + 4) % 7;
        if dow < 0 { dow = dow + 7; }

        let z = days + 719468;
        let era = if z >= 0 { z / 146097 } else { (z - 146096) / 146097 };
        let doe = z - era * 146097;
        let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let dom = doy - (153 * mp + 2) / 5 + 1;
        let mon = if mp < 10 { mp + 3 } else { mp - 9 };

        if !cron_field_matches(f_mon.clone(), mon, false) || !cron_field_matches(f_dom.clone(), dom, false) || !cron_field_matches(f_dow.clone(), dow, true) {
            cur_min = (days + 1) * 1440;
            continue;
        }
        if !cron_field_matches(f_hr.clone(), hh, false) {
            cur_min = days * 1440 + (hh + 1) * 60;
            continue;
        }
        if cron_field_matches(f_min.clone(), mm, false) {
            return (cur_min * 60 - tz_offset_secs) * 1000;
        }
        cur_min = cur_min + 1;
    }
    (after_secs + 86400) * 1000
}

pub fn compute_next_run_ms(when: String, now_ms: i64) -> i64 {
    if is_cron_expr(when.clone()) {
        return next_cron_ms(when, now_ms / 1000, local_tz_offset_secs());
    }
    now_ms + parse_when_secs(when) * 1000
}

// Bounded exponential retry backoff for failed enabled schedules (1m -> 2m -> 5m -> 10m -> 15m).
// Keeps retrying regularly until the job succeeds and resumes its normal schedule.
pub fn max_fast_retries(item: String) -> i64 {
    let custom = util::ji(item, "maxRetries", 0);
    if custom > 0 {
        return util::clamp_i64(custom, 1, 100);
    }
    let env_max = util::env_i64("CARL_SCHED_MAX_RETRIES", 0);
    if env_max > 0 {
        return util::clamp_i64(env_max, 1, 100);
    }
    5
}

pub fn compute_retry_delay_secs(streak: i64, item: String) -> i64 {
    let base_override = util::env_i64("CARL_SCHED_RETRY_BASE_SECS", 0);
    if base_override > 0 {
        let mult: i64 = if streak <= 1 { 1 } else if streak == 2 { 2 } else if streak == 3 { 4 } else if streak == 4 { 8 } else { 15 };
        return util::clamp_i64(base_override * mult, 1, 900);
    }
    let custom_mins = util::ji(item, "retryMinutes", 0);
    if custom_mins > 0 {
        return util::clamp_i64(custom_mins, 1, 60) * 60;
    }
    if streak <= 1 { return 60; }
    if streak == 2 { return 120; }
    if streak == 3 { return 300; }
    if streak == 4 { return 600; }
    900
}

pub fn compute_retry_next_ms(when: String, now_ms: i64, streak: i64, item: String) -> i64 {
    let normal_ms = compute_next_run_ms(when, now_ms);
    let delay_ms = compute_retry_delay_secs(streak, item) * 1000;
    let candidate = now_ms + delay_ms;
    if normal_ms > now_ms && normal_ms < candidate {
        return normal_ms;
    }
    candidate
}

fn format_retry_delay(delay_ms: i64) -> String {
    let secs = if delay_ms > 0 { delay_ms / 1000 } else { 0 };
    if secs < 60 {
        return format!("{}s", if secs > 0 { secs } else { 1 });
    }
    let mins = (secs + 59) / 60;
    format!("{}m", mins)
}

fn is_progress_exit(item: String, code: i64) -> bool {
    let w = util::jsub(item, "waste");
    if w == "null" || !w.starts_with("{") {
        return false;
    }
    let arr = util::jsub(w, "progressExitCodes");
    let n = util::jarr_len(arr.clone());
    let mut i: i64 = 0;
    while i < n {
        let v = util::jarr_item(arr.clone(), i).parse_i64().unwrap_or(-999);
        if v == code {
            return true;
        }
        i = i + 1;
    }
    false
}

fn run_shell_command(command: String, unsandboxed: bool, timeout_ms: i64) -> String {
    if !unsandboxed {
        return approvals::execute(command);
    }
    let mut args: Vec<String> = Vec::new();
    args.push("-c");
    args.push(command);
    let r = std::process::run_timeout("/bin/sh", args, "", timeout_ms);
    let mut combined = r.stdout_str.clone();
    if !r.stderr_str.is_empty() {
        combined = if combined.is_empty() { r.stderr_str.clone() } else { format!("{}\n{}", combined, r.stderr_str) };
    }
    let code: i64 = r.code as i64;
    let err = if code == 0 { "" } else { format!("exit {}: {}", code, util::truncate_utf8(util::trim(combined.clone()), 500)) };
    format!(
        "{{\"executed\":true,\"exit_code\":{},\"output\":{},\"error\":{}}}",
        code, util::jq(combined), util::jq(err)
    )
}

fn update_job_fields(
    orig: String,
    runs: i64,
    noops: i64,
    next_ms: i64,
    last_ms: i64,
    status: String,
    err_msg: String,
    defer_retry_ms: i64,
) -> String {
    let mut obj = orig;
    obj = util::json_set_field(obj, "runs", format!("{}", runs));
    obj = util::json_set_field(obj, "noop_runs", format!("{}", noops));
    if next_ms > 0 {
        obj = util::json_set_field(obj, "nextRunAt", format!("{}", next_ms));
    }
    if last_ms > 0 {
        obj = util::json_set_field(obj, "lastRunAt", format!("{}", last_ms));
    }
    if !status.is_empty() {
        obj = util::json_set_field(obj, "lastStatus", util::jq(status.clone()));
    }
    if err_msg.is_empty() {
        obj = util::json_set_field(obj, "lastError", "null");
        if status == "ok" {
            obj = util::json_set_field(obj, "failureStreak", "0");
        }
    } else {
        obj = util::json_set_field(obj, "lastError", util::jq(err_msg));
        let prev_streak = util::ji(obj.clone(), "failureStreak", 0);
        obj = util::json_set_field(obj, "failureStreak", format!("{}", prev_streak + 1));
    }
    if defer_retry_ms > 0 {
        obj = util::json_set_field(obj, "deferRetryAt", format!("{}", defer_retry_ms));
    } else if util::ji(obj.clone(), "deferRetryAt", 0) > 0 {
        obj = util::json_set_field(obj, "deferRetryAt", "null");
    }
    obj
}

fn apply_retry_fields(
    orig: String,
    retrying: bool,
    retry_at_ms: i64,
    retrying_since_ms: i64,
    last_triage_ms: i64,
    triage_count: i64,
) -> String {
    let mut obj = orig;
    obj = util::json_set_field(obj, "retrying", if retrying { "true" } else { "false" });
    obj = util::json_set_field(obj, "retryAt", if retry_at_ms > 0 { format!("{}", retry_at_ms) } else { "null" });
    obj = util::json_set_field(obj, "retryingSince", if retrying_since_ms > 0 { format!("{}", retrying_since_ms) } else { "null" });
    obj = util::json_set_field(obj, "lastTriageAt", if last_triage_ms > 0 { format!("{}", last_triage_ms) } else { "null" });
    obj = util::json_set_field(obj, "triageCount", format!("{}", triage_count));
    obj
}

fn execute_job_once(item: String, preclaimed_ms: i64, manual: bool) -> String {
    let id = util::js(item.clone(), "id");
    let name = util::js(item.clone(), "name");
    let when = util::js(item.clone(), "when");
    let prompt = util::js(item.clone(), "prompt");
    let command = util::js(item.clone(), "command");
    let builtin = util::js(item.clone(), "builtin");
    let mut deliver = util::js(item.clone(), "deliver");
    if deliver.is_empty() { deliver = "home"; }
    let only_if_output = util::jtrue(item.clone(), "onlyIfOutput");
    let unsandboxed = util::jtrue(item.clone(), "unsandboxed");
    let timeout_mins = util::clamp_i64(util::ji(item.clone(), "timeoutMinutes", 10), 1, 1440);
    let timeout_ms = timeout_mins * 60000;
    let prev_runs = util::ji(item.clone(), "runs", 0);
    let prev_streak = util::ji(item.clone(), "failureStreak", 0);
    let prev_retrying = util::jtrue(item.clone(), "retrying");
    let prev_retrying_since = util::ji(item.clone(), "retryingSince", 0);
    let prev_triage_ms = util::ji(item.clone(), "lastTriageAt", 0);
    let prev_triage_count = util::ji(item.clone(), "triageCount", 0);
    let mut noops = util::ji(item.clone(), "noop_runs", 0);
    let now_ms = std::time::unix_ms();

    // Check deferUnless gate on scheduled ticks; explicit manual runs bypass deferUnless so operators
    // and repair verification can run and clear recovery state without getting bounced by idle gates.
    if !manual {
        let defer_obj = util::jsub(item.clone(), "deferUnless");
        if defer_obj != "null" && defer_obj.starts_with("{") {
            let gate_cmd = util::js(defer_obj.clone(), "command");
            if !gate_cmd.is_empty() {
                let gate_unsandboxed = util::jtrue(defer_obj.clone(), "unsandboxed");
                let gr = run_shell_command(gate_cmd, gate_unsandboxed, 60000);
                if util::ji(gr, "exit_code", 1) != 0 {
                    let gate_done_ms = std::time::unix_ms();
                    let retry_mins = util::clamp_i64(util::ji(defer_obj, "retryMinutes", 20), 1, 1440);
                    let retry_ms = gate_done_ms + retry_mins * 60000;
                    let prev_last = util::ji(item.clone(), "lastRunAt", 0);
                    let prev_err = util::js(item.clone(), "lastError");
                    let mut upd = update_job_fields(item, prev_runs, noops, retry_ms, prev_last, "deferred", "", retry_ms);
                    if prev_streak > 0 {
                        if !prev_err.is_empty() {
                            upd = util::json_set_field(upd, "lastError", util::jq(prev_err));
                        }
                        upd = util::json_set_field(upd, "failureStreak", format!("{}", prev_streak));
                    }
                    // Deferred waiting on gate is not actively retrying; clear retrying so UI never gets stuck.
                    return apply_retry_fields(upd, false, 0, 0, prev_triage_ms, prev_triage_count);
                }
            }
        }
    }

    // Check skipUnless gate before running the job.
    let skip_obj = util::jsub(item.clone(), "skipUnless");
    if skip_obj != "null" && skip_obj.starts_with("{") {
        let gate_cmd = util::js(skip_obj.clone(), "command");
        if !gate_cmd.is_empty() {
            let gate_unsandboxed = util::jtrue(skip_obj, "unsandboxed");
            let gr = run_shell_command(gate_cmd, gate_unsandboxed, 60000);
            if util::ji(gr, "exit_code", 1) != 0 {
                let done_ms = std::time::unix_ms();
                let next_ms = compute_next_run_ms(when, done_ms);
                let mut upd = update_job_fields(item, prev_runs, noops + 1, next_ms, done_ms, "skipped", "", 0);
                upd = util::json_set_field(upd, "failureStreak", "0");
                return apply_retry_fields(upd, false, 0, 0, prev_triage_ms, prev_triage_count);
            }
        }
    }

    let runs = prev_runs + 1;
    let mut prog_exit = false;
    let mut status = "ok";
    let mut err_msg = String::new();
    let mut out_text = String::new();

    let _ = preclaimed_ms;

    if builtin == "feedback" {
        out_text = util::trim(feedback::tick());
    } else if builtin == "individuation" {
        // Lightweight periodic psyche reflection check
        let _ = psyche::last_individuation_json();
        noops = noops + 1;
    } else if !command.is_empty() {
        let res = run_shell_command(command.clone(), unsandboxed, timeout_ms);
        let code = util::ji(res.clone(), "exit_code", 1);
        prog_exit = code != 0 && is_progress_exit(item.clone(), code);
        let ok = util::jtrue(res.clone(), "executed") && (code == 0 || prog_exit);
        out_text = util::trim(util::js(res.clone(), "output"));
        if !ok {
            status = "error";
            err_msg = util::js(res, "error");
            if err_msg.is_empty() { err_msg = format!("command exited {}", code); }
        } else if out_text.is_empty() {
            noops = noops + 1;
        }
    } else if !prompt.is_empty() {
        let res = runner::run_prompt(prompt.clone(), "");
        if !util::jtrue(res.clone(), "ok") {
            status = "error";
            err_msg = util::js(res, "error");
        } else {
            out_text = util::trim(util::js(res, "text"));
            if out_text.is_empty() || out_text == "NO_REPLY" || out_text == "OK" {
                noops = noops + 1;
                out_text = String::new();
            }
        }
    }

    // Measure retry backoff, next normal run, and triage cooldown from completion time (never run start).
    let done_ms = std::time::unix_ms();
    let mut defer_retry_ms: i64 = 0;
    let mut next_ms = compute_next_run_ms(when.clone(), done_ms);
    if prog_exit {
        defer_retry_ms = done_ms + 20 * 60000;
        next_ms = defer_retry_ms;
    }

    let mut retrying = false;
    let mut retry_at_ms: i64 = 0;
    let mut retrying_since_ms: i64 = 0;
    let mut last_triage_ms: i64 = prev_triage_ms;
    let mut triage_count: i64 = prev_triage_count;

    if status == "error" {
        let live_now = find_job_by_id(id.clone());
        let is_enabled = if !live_now.is_empty() { util::jbool(live_now, "enabled", true) } else { util::jbool(item.clone(), "enabled", true) };
        let new_streak = prev_streak + 1;
        let max_retries = max_fast_retries(item.clone());
        let retry_ms = compute_retry_next_ms(when.clone(), done_ms, new_streak, item.clone());
        if is_enabled && new_streak <= max_retries {
            next_ms = retry_ms;
            retrying = true;
            retry_at_ms = retry_ms;
            retrying_since_ms = if prev_retrying_since > 0 { prev_retrying_since } else { done_ms };
        } else if is_enabled {
            // Fast retries exhausted: stop claiming active retry so clients escalate honestly to failed,
            // while keeping a slow recovery check (hourly or normal schedule, whichever is sooner).
            let slow_ms = done_ms + 60 * 60000;
            if next_ms <= done_ms || next_ms > slow_ms {
                next_ms = slow_ms;
            }
            retrying = false;
            retry_at_ms = 0;
            retrying_since_ms = 0;
        }

        let retry_label = if retrying {
            util::iso_from_secs(retry_ms / 1000)
        } else if is_enabled {
            format!("failed-next:{}", util::iso_from_secs(next_ms / 1000))
        } else {
            "paused".to_string()
        };
        config::append_schedule_error(format!(
            "{} ERROR [schedule:{}] {} (streak={}, retry_at={}): {}\n",
            util::iso_from_secs(done_ms / 1000),
            id,
            name,
            new_streak,
            retry_label,
            util::truncate_utf8(err_msg.clone(), 800)
        ));
        let log_tail = if retrying {
            format!("retrying in {}", format_retry_delay(retry_ms - done_ms))
        } else if is_enabled {
            format!("fast retries exhausted (max {}); marked failed, next check in {}", max_retries, format_retry_delay(next_ms - done_ms))
        } else {
            "paused; not auto-retrying".to_string()
        };
        config::append_log("warn", format!(
            "schedule {} ({}) failed (streak {}); {}",
            name,
            id,
            new_streak,
            log_tail
        ));

        // Only spawn async triage hook inside the owning gateway process (never inherit handles or drop threads on CLI exit).
        if is_enabled && sched_queue_handle() > 0 {
            let triage_payload = format!(
                "{{\"id\":{},\"name\":{},\"when\":{},\"command\":{},\"prompt\":{},\"failureStreak\":{},\"lastError\":{},\"lastOutput\":{},\"retryAt\":{},\"retryingSince\":{},\"runs\":{}}}",
                util::jq(id.clone()),
                util::jq(name.clone()),
                util::jq(when.clone()),
                util::jq(command.clone()),
                util::jq(util::truncate_utf8(prompt.clone(), 1200)),
                new_streak,
                util::jq(util::truncate_utf8(err_msg.clone(), 1200)),
                util::jq(util::truncate_utf8(out_text.clone(), 2000)),
                if retry_at_ms > 0 { format!("{}", retry_at_ms) } else { "null".to_string() },
                if retrying_since_ms > 0 { format!("{}", retrying_since_ms) } else { "null".to_string() },
                runs
            );
            let triaged_ms = hooks::trigger_schedule_failure(triage_payload, new_streak, prev_triage_ms, done_ms);
            if triaged_ms > 0 {
                last_triage_ms = triaged_ms;
                triage_count = prev_triage_count + 1;
                config::append_log("info", format!(
                    "schedule {} ({}) dispatched schedule-failure triage hook (streak {}, triage #{})",
                    name, id, new_streak, triage_count
                ));
            }
        }

        // Suppress chat spam on the first two transient retries; notify on persistent failure (streak 3, then every 12 retries).
        if deliver != "none" && !err_msg.is_empty() && (new_streak == 3 || (new_streak > 3 && (new_streak - 3) % 12 == 0)) {
            let chat_msg = if retrying {
                format!(
                    "Schedule {} failed ({}x in a row, retrying in {}): {}",
                    name,
                    new_streak,
                    format_retry_delay(retry_ms - done_ms),
                    util::truncate_utf8(err_msg.clone(), 3000)
                )
            } else if is_enabled {
                format!(
                    "Schedule {} failed ({}x in a row, next check in {}): {}",
                    name,
                    new_streak,
                    format_retry_delay(next_ms - done_ms),
                    util::truncate_utf8(err_msg.clone(), 3000)
                )
            } else {
                format!(
                    "Schedule {} failed ({}x in a row, paused): {}",
                    name,
                    new_streak,
                    util::truncate_utf8(err_msg.clone(), 3000)
                )
            };
            let _ = channels::send_target(deliver, chat_msg);
        }
    } else {
        if prev_streak > 0 {
            config::append_log("info", format!(
                "schedule {} ({}) recovered after {} failure(s); resumed normal schedule",
                name, id, prev_streak
            ));
        }
        if deliver != "none" {
            if !out_text.is_empty() || (!only_if_output && !command.is_empty()) {
                if !out_text.is_empty() {
                    let _ = channels::send_target(deliver, format!("{}\n\n{}", name, util::truncate_utf8(out_text, 3500)));
                }
            } else if prev_streak >= 3 {
                let _ = channels::send_target(deliver, format!(
                    "Schedule {} recovered after {} failures and resumed its normal schedule.",
                    name, prev_streak
                ));
            }
        }
    }

    let upd = update_job_fields(item, runs, noops, next_ms, done_ms, status, err_msg, defer_retry_ms);
    apply_retry_fields(upd, retrying, retry_at_ms, retrying_since_ms, last_triage_ms, triage_count)
}

fn find_job_by_id(id: String) -> String {
    let arr = load_all();
    let len = util::jarr_len(arr.clone());
    let mut i: i64 = 0;
    while i < len {
        let item = util::jarr_item(arr.clone(), i);
        if util::js(item.clone(), "id") == id {
            return item;
        }
        i = i + 1;
    }
    String::new()
}

fn merge_run_outcome(latest: String, outcome: String) -> String {
    let mut obj = latest;
    obj = util::json_set_field(obj, "runs", format!("{}", util::ji(outcome.clone(), "runs", 0)));
    obj = util::json_set_field(obj, "noop_runs", format!("{}", util::ji(outcome.clone(), "noop_runs", 0)));
    let next_ms = util::ji(outcome.clone(), "nextRunAt", 0);
    if next_ms > 0 {
        obj = util::json_set_field(obj, "nextRunAt", format!("{}", next_ms));
    }
    let last_ms = util::ji(outcome.clone(), "lastRunAt", 0);
    if last_ms > 0 {
        obj = util::json_set_field(obj, "lastRunAt", format!("{}", last_ms));
    }
    let status = util::js(outcome.clone(), "lastStatus");
    if !status.is_empty() {
        obj = util::json_set_field(obj, "lastStatus", util::jq(status));
    }
    let err = util::js(outcome.clone(), "lastError");
    if err.is_empty() {
        obj = util::json_set_field(obj, "lastError", "null");
    } else {
        obj = util::json_set_field(obj, "lastError", util::jq(err));
    }
    obj = util::json_set_field(obj, "failureStreak", format!("{}", util::ji(outcome.clone(), "failureStreak", 0)));
    let defer_ms = util::ji(outcome.clone(), "deferRetryAt", 0);
    if defer_ms > 0 {
        obj = util::json_set_field(obj, "deferRetryAt", format!("{}", defer_ms));
    } else if util::ji(obj.clone(), "deferRetryAt", 0) > 0 {
        obj = util::json_set_field(obj, "deferRetryAt", "null");
    }
    let latest_enabled = util::jbool(obj.clone(), "enabled", true);
    let out_status = util::js(outcome.clone(), "lastStatus");
    let out_streak = util::ji(outcome.clone(), "failureStreak", 0);
    let mut retrying = util::jtrue(outcome.clone(), "retrying");
    let mut retry_at = util::ji(outcome.clone(), "retryAt", 0);
    let mut retrying_since = util::ji(outcome.clone(), "retryingSince", 0);
    if !latest_enabled {
        retrying = false;
        retry_at = 0;
        retrying_since = 0;
    } else if out_status == "error" && !retrying {
        let eff_streak = if out_streak > 0 { out_streak } else { 1 };
        if eff_streak <= max_fast_retries(obj.clone()) {
            let ref_ms = if last_ms > 0 { last_ms } else { std::time::unix_ms() };
            let when = util::js(obj.clone(), "when");
            let computed = compute_retry_next_ms(when, ref_ms, eff_streak, obj.clone());
            obj = util::json_set_field(obj, "nextRunAt", format!("{}", computed));
            retrying = true;
            retry_at = computed;
            if retrying_since <= 0 { retrying_since = ref_ms; }
        }
    }
    let prev_lt = util::ji(obj.clone(), "lastTriageAt", 0);
    let out_lt = util::ji(outcome.clone(), "lastTriageAt", 0);
    let last_triage = if out_lt > prev_lt { out_lt } else { prev_lt };
    let prev_tc = util::ji(obj.clone(), "triageCount", 0);
    let out_tc = util::ji(outcome, "triageCount", 0);
    let triage_count = if out_tc > prev_tc { out_tc } else { prev_tc };
    apply_retry_fields(obj, retrying, retry_at, retrying_since, last_triage, triage_count)
}

fn clear_marker_unlocked(id: String, started_ms: i64) {
    let p = running_path(id);
    if std::fs::is_file(p.clone()) {
        let raw = std::fs::read_to_string(p.clone()).unwrap_or("");
        let owner_ms = util::ji(raw, "startedAt", 0);
        if started_ms <= 0 || owner_ms == started_ms {
            let _ = std::fs::remove_file(p);
        }
    }
}

fn save_updated_job_and_release(id: String, updated: String, claimed_ms: i64) {
    sched_lock(true);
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
            // Merge only run-outcome fields onto the latest on-disk job so concurrent edits stay intact.
            out = format!("{}{}", out, merge_run_outcome(item, updated.clone()));
        } else {
            out = format!("{}{}", out, item);
        }
        first = false;
        i = i + 1;
    }
    out = format!("{}]", out);
    let saved = if found { save_all(out) } else { true };
    if saved {
        // Persist outcome BEFORE releasing the running marker so no concurrent caller reads stale nextRunAt.
        clear_marker_unlocked(id, claimed_ms);
    } else {
        config::append_log("error", format!("schedule {}: failed to save schedules.json; keeping running marker to prevent duplicate execution", id));
    }
    sched_lock(false);
}

// Atomically validate existence + claim under sched_lock. Returns:
// "" if not found, "BUSY" if already running or marker unwritable, else the fresh job JSON.
fn try_claim_job_locked(id: String, started_ms: i64, require_due: bool) -> String {
    sched_lock(true);
    let item = find_job_by_id(id.clone());
    if item.is_empty() {
        sched_lock(false);
        return String::new();
    }
    if require_due {
        let enabled = util::jbool(item.clone(), "enabled", true);
        let next_ms = util::ji(item.clone(), "nextRunAt", 0);
        if !enabled || next_ms <= 0 || started_ms < next_ms {
            sched_lock(false);
            return "BUSY".to_string();
        }
    }
    if running_started_ms(id.clone()) > 0 {
        sched_lock(false);
        return "BUSY".to_string();
    }
    if !write_running_marker(id, started_ms) {
        sched_lock(false);
        return "BUSY".to_string();
    }
    sched_lock(false);
    item
}

fn execute_claimed_id(id: String, claimed_ms: i64, manual: bool) {
    let item = find_job_by_id(id.clone());
    if item.is_empty() {
        clear_running_if_owned(id, claimed_ms);
        return;
    }
    let updated = execute_job_once(item, claimed_ms, manual);
    save_updated_job_and_release(id, updated, claimed_ms);
}

pub fn run_worker_loop(queue: i64) -> i64 {
    while true {
        match std::sync::channel_recv(queue) {
            Some(payload) => {
                let id = util::js(payload.clone(), "id");
                let claimed_ms = util::ji(payload.clone(), "startedAt", 0);
                let manual = util::jtrue(payload, "manual");
                if !id.is_empty() {
                    execute_claimed_id(id, claimed_ms, manual);
                }
            }
            None => {
                break;
            }
        }
    }
    0
}

pub fn run_by_id_status(id: String) -> i64 {
    let now_ms = std::time::unix_ms();
    let item = try_claim_job_locked(id.clone(), now_ms, false);
    if item.is_empty() {
        return 0;
    }
    if item == "BUSY" {
        return 1;
    }
    let updated = execute_job_once(item, now_ms, true);
    save_updated_job_and_release(id, updated, now_ms);
    2
}

pub fn run_by_id(id: String) -> bool {
    run_by_id_status(id) > 0
}

// Asynchronous manual trigger for HTTP endpoints: claims the running marker atomically
// and dispatches to CARL_SCHED_QUEUE when running inside the gateway so long jobs never
// time out the caller's HTTP request.
pub fn trigger_run_by_id(id: String) -> bool {
    let now_ms = std::time::unix_ms();
    let item = try_claim_job_locked(id.clone(), now_ms, false);
    if item.is_empty() {
        return false;
    }
    if item == "BUSY" {
        return true;
    }
    let q = sched_queue_handle();
    if q > 0 {
        let payload = format!("{{\"id\":{},\"startedAt\":{},\"manual\":true}}", util::jq(id), now_ms);
        let _ = std::sync::channel_send(q, payload);
        return true;
    }
    let updated = execute_job_once(item, now_ms, true);
    save_updated_job_and_release(id, updated, now_ms);
    true
}

// Put any enabled schedule that is sitting in a failed state (e.g. from before a restart or upgrade)
// straight into automatic retry mode so it retries immediately once its backoff has elapsed.
pub fn recover_failed_schedules() -> i64 {
    sched_lock(true);
    let arr = load_all();
    let len = util::jarr_len(arr.clone());
    if len <= 0 {
        sched_lock(false);
        return 0;
    }
    let now_ms = std::time::unix_ms();
    let mut out = "[";
    let mut first = true;
    let mut recovered: i64 = 0;
    let mut i: i64 = 0;
    while i < len {
        let item = util::jarr_item(arr.clone(), i);
        if !first { out = format!("{},", out); }
        let id = util::js(item.clone(), "id");
        let enabled = util::jbool(item.clone(), "enabled", true);
        let st = util::js(item.clone(), "lastStatus");
        let streak = util::ji(item.clone(), "failureStreak", 0);
        let already_retrying = util::jtrue(item.clone(), "retrying");
        let retry_at = util::ji(item.clone(), "retryAt", 0);
        let next_ms = util::ji(item.clone(), "nextRunAt", 0);
        let last_ms = util::ji(item.clone(), "lastRunAt", 0);
        let defer_ms = util::ji(item.clone(), "deferRetryAt", 0);
        let is_failed = st == "error" || streak > 0;
        if enabled && is_failed && running_started_ms(id) == 0 {
            let eff_streak = if streak > 0 { streak } else { 1 };
            let max_retries = max_fast_retries(item.clone());
            let is_deferred_wait = st == "deferred" && defer_ms > now_ms;
            if is_deferred_wait || eff_streak > max_retries {
                let rs_prev = util::ji(item.clone(), "retryingSince", 0);
                if already_retrying || retry_at > 0 || rs_prev > 0 {
                    let lt = util::ji(item.clone(), "lastTriageAt", 0);
                    let tc = util::ji(item.clone(), "triageCount", 0);
                    let upd = apply_retry_fields(item, false, 0, 0, lt, tc);
                    out = format!("{}{}", out, upd);
                    recovered = recovered + 1;
                } else {
                    out = format!("{}{}", out, item);
                }
            } else {
                let delay_ms = compute_retry_delay_secs(eff_streak, item.clone()) * 1000;
                let base_ms = if last_ms > 0 { last_ms } else { now_ms };
                let mut target_ms = base_ms + delay_ms;
                if target_ms < now_ms {
                    target_ms = now_ms;
                }
                if defer_ms > target_ms {
                    target_ms = defer_ms;
                }
                if defer_ms <= now_ms && next_ms > 0 && next_ms < target_ms {
                    target_ms = next_ms;
                }
                if !already_retrying || next_ms <= 0 || next_ms > target_ms || retry_at <= 0 {
                    let rs_prev = util::ji(item.clone(), "retryingSince", 0);
                    let rs = if rs_prev > 0 { rs_prev } else if last_ms > 0 { last_ms } else { now_ms };
                    let lt = util::ji(item.clone(), "lastTriageAt", 0);
                    let tc = util::ji(item.clone(), "triageCount", 0);
                    let mut upd = util::json_set_field(item, "nextRunAt", format!("{}", target_ms));
                    upd = apply_retry_fields(upd, true, target_ms, rs, lt, tc);
                    out = format!("{}{}", out, upd);
                    recovered = recovered + 1;
                } else {
                    out = format!("{}{}", out, item);
                }
            }
        } else {
            out = format!("{}{}", out, item);
        }
        first = false;
        i = i + 1;
    }
    out = format!("{}]", out);
    let mut saved_recovered: i64 = 0;
    if recovered > 0 {
        if save_all(out) {
            saved_recovered = recovered;
            config::append_log("info", format!("recovered {} failed schedule(s) into automatic retry mode", recovered));
        } else {
            config::append_log("error", "recover_failed_schedules: failed to save schedules.json".to_string());
        }
    }
    sched_lock(false);
    saved_recovered
}

pub fn tick_due() -> i64 {
    let arr = load_all();
    let len = util::jarr_len(arr.clone());
    if len <= 0 {
        return 0;
    }
    let mut ids: Vec<String> = Vec::new();
    let mut idx: i64 = 0;
    while idx < len {
        let item = util::jarr_item(arr.clone(), idx);
        let id = util::js(item, "id");
        if !id.is_empty() {
            ids.push(id);
        }
        idx = idx + 1;
    }
    let q = sched_queue_handle();
    let mut ran: i64 = 0;
    for id in ids {
        let now_ms = std::time::unix_ms();
        // Atomically reload, revalidate enabled+due, and claim exclusive ownership under sched_lock.
        let item = try_claim_job_locked(id.clone(), now_ms, true);
        if item.is_empty() || item == "BUSY" {
            continue;
        }
        if q > 0 {
            let payload = format!("{{\"id\":{},\"startedAt\":{},\"manual\":false}}", util::jq(id), now_ms);
            let _ = std::sync::channel_send(q, payload);
        } else {
            let updated = execute_job_once(item, now_ms, false);
            save_updated_job_and_release(id, updated, now_ms);
        }
        ran = ran + 1;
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

fn resolve_schedule_id(target: String) -> String {
    let arr = load_all();
    let len = util::jarr_len(arr.clone());
    let mut by_name = String::new();
    let mut i: i64 = 0;
    while i < len {
        let it = util::jarr_item(arr.clone(), i);
        let id = util::js(it.clone(), "id");
        if id == target {
            return id;
        }
        if by_name.is_empty() && util::js(it, "name") == target {
            by_name = id;
        }
        i = i + 1;
    }
    by_name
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
            let st = util::js(item.clone(), "lastStatus");
            let retry_tag = if util::jtrue(item.clone(), "retrying") {
                format!(" retrying(streak={})", util::ji(item.clone(), "failureStreak", 0))
            } else {
                String::new()
            };
            println!(
                "{}  [{}]  when={}  runs={}  status={}{}",
                util::js(item.clone(), "name"),
                en,
                util::js(item.clone(), "when"),
                util::ji(item.clone(), "runs", 0),
                st,
                retry_tag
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

    if sub == "run" {
        if n < 4 {
            util::note("usage: carl schedules run <id-or-name>");
            return 2;
        }
        let target = args[3].clone();
        let resolved = resolve_schedule_id(target.clone());
        if resolved.is_empty() {
            util::note(format!("schedule '{}' not found", target));
            return 1;
        }
        let rc = run_by_id_status(resolved.clone());
        if rc == 0 {
            util::note(format!("schedule '{}' could not be started", target));
            return 1;
        }
        if rc == 1 {
            println!("schedule '{}' is already running", target);
            return 0;
        }
        let after = find_job_by_id(resolved.clone());
        let st = util::js(after.clone(), "lastStatus");
        let err = util::js(after.clone(), "lastError");
        let is_retrying = util::jtrue(after.clone(), "retrying");
        let is_enabled = util::jbool(after, "enabled", true);
        if st == "error" {
            if is_retrying {
                println!("schedule '{}' failed (auto-retry scheduled): {}", target, err);
            } else if !is_enabled {
                println!("schedule '{}' failed (paused; not auto-retrying): {}", target, err);
            } else {
                println!("schedule '{}' failed (fast retries exhausted; marked failed): {}", target, err);
            }
            return 1;
        }
        println!("schedule '{}' finished: {}", target, if st.is_empty() { "ok" } else { st.as_str() });
        return 0;
    }

    if sub == "pause" || sub == "resume" {
        if n < 4 {
            util::note(format!("usage: carl schedules {} <id-or-name>", sub));
            return 2;
        }
        let target = args[3].clone();
        let resolved = resolve_schedule_id(target.clone());
        if resolved.is_empty() {
            util::note(format!("schedule '{}' not found", target));
            return 1;
        }
        let enable = sub == "resume";
        if !set_enabled(resolved, enable) {
            util::note(format!("schedule '{}' not found", target));
            return 1;
        }
        println!("{}d schedule '{}'.", sub, target);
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

    util::note(format!("unknown schedules subcommand '{}'; try list, add, run, pause, resume, remove, or audit", sub));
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

#[test]
fn test_cron_and_field_preservation() {
    assert!(is_cron_expr("15 5,11,17,23 * * *"));
    assert!(is_cron_expr("0 10 4-8 * *"));
    assert!(is_cron_expr("@daily"));
    assert!(!is_cron_expr("every 15m"));
    // 2026-01-01 00:00:00 UTC = 1767225600
    let next = next_cron_ms("15 5,11,17,23 * * *", 1767225600, 0);
    // Expected: 2026-01-01 05:15:00 UTC = 1767225600 + 5*3600 + 15*60 = 1767244500 -> *1000
    assert_eq!(next, 1767244500000);
    let orig = "{\"id\":\"j-1\",\"name\":\"demo\",\"when\":\"0 5 * * *\",\"onlyIfOutput\":true,\"unsandboxed\":true,\"adaptiveQuiet\":{\"slot\":\"window_start\"}}";
    let upd = update_job_fields(orig, 2, 1, 999000, 888000, "ok", "", 0);
    assert!(util::jtrue(upd.clone(), "onlyIfOutput"));
    assert!(util::jtrue(upd.clone(), "unsandboxed"));
    assert_eq!(util::js(util::jsub(upd.clone(), "adaptiveQuiet"), "slot"), "window_start");
    assert_eq!(util::ji(upd, "runs", 0), 2);
}

#[test]
fn test_api_jobs_and_running_state() {
    let prev_home = util::env_or("CARL_HOME", "");
    let prev_state = util::env_or("CARL_STATE_DIR", "");
    let tmp = std::path::join(std::env::temp_dir(), format!("carl-api-jobs-{}", std::time::monotonic_ns()));
    let state = std::path::join(tmp.clone(), "state");
    std::env::set_var("CARL_HOME", tmp.clone());
    std::env::set_var("CARL_STATE_DIR", state);
    assert!(config::init_home());
    let _ = add_job("sync-job", "every 300s", "", "/bin/echo ok", "home");
    let before = api_jobs_json(true);
    assert!(before.starts_with("{\"jobs\":["));
    assert!(before.contains("\"name\":\"sync-job\""));
    assert!(before.contains("\"state\":\"scheduled\""));
    assert!(before.contains("\"no_agent\":true"));
    assert!(before.contains("\"schedule_display\":\"every 300s\""));
    assert!(try_claim_running("sync-job", 1767225600000));
    assert!(!try_claim_running("sync-job", 1767225605000));
    assert_eq!(running_count(), 1);
    let active = api_jobs_json(true);
    assert!(active.contains("\"state\":\"running\""));
    assert!(active.contains("\"last_status\":\"running\""));
    assert!(active.contains("\"running\":true"));
    assert!(active.contains("\"running_since\":\"2026-01-01T00:00:00.000Z\""));
    assert!(portal_list_json().contains("\"state\":\"running\""));
    clear_running_if_owned("sync-job", 1767225605000);
    assert_eq!(running_count(), 1);
    clear_running_if_owned("sync-job", 1767225600000);
    assert_eq!(running_count(), 0);
    assert!(set_enabled("sync-job", false));
    assert_eq!(api_jobs_json(false), "{\"jobs\":[]}");
    assert!(api_jobs_json(true).contains("\"state\":\"disabled\""));

    // Concurrent non-blocking dispatch: a slow job must not block a fast due job on CARL_SCHED_QUEUE.
    let lock = std::sync::mutex_new();
    let q = std::sync::channel_new();
    std::env::set_var("CARL_SCHED_PID", format!("{}", util::self_pid()));
    std::env::set_var("CARL_SCHED_LOCK", format!("{}", lock));
    std::env::set_var("CARL_SCHED_QUEUE", format!("{}", q));
    let _ = std::thread::spawn(run_worker_loop, q);
    let _ = std::thread::spawn(run_worker_loop, q);
    let past = std::time::unix_ms() - 60000;
    let slow = format!(
        "{{\"id\":\"j-slow\",\"name\":\"slow-job\",\"when\":\"every 3600s\",\"command\":\"/bin/sleep 2\",\"deliver\":\"none\",\"enabled\":true,\"unsandboxed\":true,\"runs\":0,\"noop_runs\":0,\"nextRunAt\":{},\"lastRunAt\":null,\"lastStatus\":null,\"lastError\":null}}",
        past
    );
    let fast = format!(
        "{{\"id\":\"j-fast\",\"name\":\"fast-job\",\"when\":\"every 3600s\",\"command\":\"/bin/echo ok\",\"deliver\":\"none\",\"enabled\":true,\"unsandboxed\":true,\"runs\":0,\"noop_runs\":0,\"nextRunAt\":{},\"lastRunAt\":null,\"lastStatus\":null,\"lastError\":null,\"deferRetryAt\":{}}}",
        past, past
    );
    assert!(save_all(format!("[{},{}]", slow, fast)));
    let t0 = std::time::unix_ms();
    let dispatched = tick_due();
    let dt = std::time::unix_ms() - t0;
    assert_eq!(dispatched, 2);
    assert!(dt < 1000);
    let mut fast_done_while_slow_running = false;
    let mut tries: i64 = 0;
    while tries < 40 {
        std::time::sleep_ms(50);
        let fj = find_job_by_id("j-fast");
        if util::ji(fj.clone(), "runs", 0) == 1 && running_started_ms("j-slow") > 0 {
            assert_eq!(util::js(fj.clone(), "lastStatus"), "ok");
            assert_eq!(util::ji(fj, "deferRetryAt", 0), 0);
            fast_done_while_slow_running = true;
            break;
        }
        tries = tries + 1;
    }
    assert!(fast_done_while_slow_running);
    let mut wait_slow: i64 = 0;
    while wait_slow < 80 && running_count() > 0 {
        std::time::sleep_ms(50);
        wait_slow = wait_slow + 1;
    }
    assert_eq!(running_count(), 0);
    assert_eq!(util::ji(find_job_by_id("j-slow"), "runs", 0), 1);

    std::env::set_var("CARL_SCHED_PID", "");
    std::env::set_var("CARL_SCHED_QUEUE", "");
    std::env::set_var("CARL_SCHED_LOCK", "");
    std::env::set_var("CARL_HOME", prev_home);
    std::env::set_var("CARL_STATE_DIR", prev_state);
    let _ = std::fs::remove_dir_all(tmp);
}

#[test]
fn test_failure_retry_backoff_and_recovery() {
    let prev_home = util::env_or("CARL_HOME", "");
    let prev_state = util::env_or("CARL_STATE_DIR", "");
    let prev_base = util::env_or("CARL_SCHED_RETRY_BASE_SECS", "");
    let tmp = std::path::join(std::env::temp_dir(), format!("carl-retry-test-{}", std::time::monotonic_ns()));
    let state = std::path::join(tmp.clone(), "state");
    let flag = std::path::join(tmp.clone(), "ok.flag");
    std::env::set_var("CARL_HOME", tmp.clone());
    std::env::set_var("CARL_STATE_DIR", state);
    std::env::set_var("CARL_SCHED_RETRY_BASE_SECS", "");
    assert!(config::init_home());

    // Default backoff progression: 1m, 2m, 5m, 10m, 15m (capped).
    assert_eq!(compute_retry_delay_secs(1, "{}"), 60);
    assert_eq!(compute_retry_delay_secs(2, "{}"), 120);
    assert_eq!(compute_retry_delay_secs(3, "{}"), 300);
    assert_eq!(compute_retry_delay_secs(4, "{}"), 600);
    assert_eq!(compute_retry_delay_secs(5, "{}"), 900);
    assert_eq!(compute_retry_delay_secs(12, "{}"), 900);

    // Failing command schedule enters automatic retry with short backoff instead of waiting 1h.
    let cmd = format!("test -f '{}' || (echo temp-fail >&2; exit 1)", flag);
    let past = std::time::unix_ms() - 5000;
    let job = format!(
        "{{\"id\":\"j-retry\",\"name\":\"flaky-sync\",\"when\":\"every 60m\",\"command\":{},\"deliver\":\"none\",\"enabled\":true,\"unsandboxed\":true,\"runs\":0,\"noop_runs\":0,\"nextRunAt\":{},\"lastRunAt\":null,\"lastStatus\":null,\"lastError\":null}}",
        util::jq(cmd),
        past
    );
    assert!(save_all(format!("[{}]", job)));
    assert!(run_by_id("j-retry"));
    let j1 = find_job_by_id("j-retry");
    assert_eq!(util::js(j1.clone(), "lastStatus"), "error");
    assert_eq!(util::ji(j1.clone(), "failureStreak", 0), 1);
    assert!(util::jtrue(j1.clone(), "retrying"));
    let r1 = util::ji(j1.clone(), "retryAt", 0);
    let last1 = util::ji(j1.clone(), "lastRunAt", 0);
    assert!(r1 > last1 && r1 - last1 <= 65000);
    assert_eq!(util::ji(j1, "nextRunAt", 0), r1);
    let api1 = api_job_by_id_json("j-retry");
    assert!(api1.contains("\"retrying\":true"));
    assert!(!api1.contains("\"retry_at\":null"));
    assert!(portal_list_json().contains("\"retryingSince\":"));
    assert!(std::fs::is_file(config::schedule_errors_file()));
    // set_enabled is ID-only (must not match by name).
    assert!(!set_enabled("flaky-sync", false));

    // Second failure increases backoff to 2m.
    assert!(run_by_id("j-retry"));
    let j2 = find_job_by_id("j-retry");
    assert_eq!(util::ji(j2.clone(), "failureStreak", 0), 2);
    assert!(util::jtrue(j2.clone(), "retrying"));
    let r2 = util::ji(j2.clone(), "retryAt", 0);
    let last2 = util::ji(j2, "lastRunAt", 0);
    assert!(r2 - last2 >= 115000 && r2 - last2 <= 125000);

    // Once the underlying condition clears, the next retry succeeds and resumes normal 60m schedule.
    assert!(std::fs::write(flag.clone(), "ok").is_ok());
    assert!(run_by_id("j-retry"));
    let j3 = find_job_by_id("j-retry");
    assert_eq!(util::js(j3.clone(), "lastStatus"), "ok");
    assert_eq!(util::ji(j3.clone(), "failureStreak", 0), 0);
    assert!(!util::jtrue(j3.clone(), "retrying"));
    assert_eq!(util::ji(j3.clone(), "retryAt", 0), 0);
    let next3 = util::ji(j3.clone(), "nextRunAt", 0);
    let last3 = util::ji(j3, "lastRunAt", 0);
    assert!(next3 - last3 >= 3590000);
    let api3 = api_job_by_id_json("j-retry");
    assert!(api3.contains("\"retrying\":false"));
    assert!(api3.contains("\"retry_at\":null"));

    // Backoff is measured from completion time (not start time), and lastTriageAt survives recovery.
    let slow_fail = format!(
        "{{\"id\":\"j-slowfail\",\"name\":\"slow-fail\",\"when\":\"every 60m\",\"command\":\"/bin/sleep 2; exit 1\",\"deliver\":\"none\",\"enabled\":true,\"unsandboxed\":true,\"runs\":0,\"noop_runs\":0,\"lastTriageAt\":1700000000000,\"triageCount\":1,\"nextRunAt\":{},\"lastRunAt\":null,\"lastStatus\":null,\"lastError\":null}}",
        past
    );
    std::env::set_var("CARL_SCHED_RETRY_BASE_SECS", "1");
    assert!(save_all(format!("[{}]", slow_fail)));
    assert!(run_by_id("j-slowfail"));
    let sf_after = find_job_by_id("j-slowfail");
    assert!(util::ji(sf_after.clone(), "retryAt", 0) > std::time::unix_ms());
    assert_eq!(util::ji(sf_after, "lastTriageAt", 0), 1700000000000);
    // Success preserves lastTriageAt cooldown.
    let recover_ok = format!(
        "{{\"id\":\"j-rec\",\"name\":\"rec-ok\",\"when\":\"every 60m\",\"command\":\"/bin/echo ok\",\"deliver\":\"none\",\"enabled\":true,\"unsandboxed\":true,\"runs\":1,\"noop_runs\":0,\"failureStreak\":2,\"retrying\":true,\"lastStatus\":\"error\",\"lastError\":\"boom\",\"lastTriageAt\":1700000000000,\"triageCount\":1,\"nextRunAt\":{}}}",
        past
    );
    assert!(save_all(format!("[{}]", recover_ok)));
    assert!(run_by_id("j-rec"));
    let rec_after = find_job_by_id("j-rec");
    assert_eq!(util::js(rec_after.clone(), "lastStatus"), "ok");
    assert!(!util::jtrue(rec_after.clone(), "retrying"));
    assert_eq!(util::ji(rec_after, "lastTriageAt", 0), 1700000000000);
    std::env::set_var("CARL_SCHED_RETRY_BASE_SECS", "");

    // Startup recovery moves pre-existing failed jobs into immediate retry, while clearing stuck retrying on deferred/exhausted jobs.
    let stale_last = std::time::unix_ms() - 120000;
    let stale_next = std::time::unix_ms() + 3400000;
    let future_defer = std::time::unix_ms() + 600000;
    let legacy = format!(
        "{{\"id\":\"j-legacy\",\"name\":\"legacy-fail\",\"when\":\"every 60m\",\"command\":\"/bin/echo ok\",\"deliver\":\"none\",\"enabled\":true,\"unsandboxed\":true,\"runs\":1,\"noop_runs\":0,\"failureStreak\":1,\"lastStatus\":\"error\",\"lastError\":\"dns failed\",\"lastRunAt\":{},\"nextRunAt\":{}}}",
        stale_last,
        stale_next
    );
    let deferred = format!(
        "{{\"id\":\"j-def\",\"name\":\"def-fail\",\"when\":\"0 9 * * *\",\"command\":\"/bin/echo ok\",\"deliver\":\"none\",\"enabled\":true,\"unsandboxed\":true,\"runs\":1,\"noop_runs\":0,\"failureStreak\":2,\"retrying\":true,\"retryAt\":{},\"retryingSince\":{},\"lastStatus\":\"deferred\",\"lastError\":\"prev\",\"deferRetryAt\":{},\"lastRunAt\":{},\"nextRunAt\":{}}}",
        future_defer,
        stale_last,
        future_defer,
        stale_last,
        future_defer
    );
    assert!(save_all(format!("[{},{}]", legacy, deferred)));
    assert_eq!(recover_failed_schedules(), 2);
    let jl = find_job_by_id("j-legacy");
    assert!(util::jtrue(jl.clone(), "retrying"));
    assert!(util::ji(jl, "nextRunAt", 0) <= std::time::unix_ms() + 1000);
    let jd = find_job_by_id("j-def");
    assert!(!util::jtrue(jd.clone(), "retrying"));
    assert_eq!(util::ji(jd.clone(), "retryAt", 0), 0);
    assert_eq!(util::ji(jd, "nextRunAt", 0), future_defer);

    // Scheduled tick blocked by deferUnless clears retrying instead of getting stuck retrying forever;
    // manual run_by_id bypasses deferUnless and progressExitCodes clears prior failure state.
    let gated_due = std::time::unix_ms() - 5000;
    let gated_job = format!(
        "{{\"id\":\"j-gated\",\"name\":\"gated-job\",\"when\":\"0 11 * * *\",\"command\":\"exit 75\",\"deliver\":\"none\",\"enabled\":true,\"unsandboxed\":true,\"runs\":1,\"noop_runs\":0,\"failureStreak\":2,\"retrying\":true,\"retryAt\":{},\"retryingSince\":{},\"lastStatus\":\"error\",\"lastError\":\"exit 126\",\"nextRunAt\":{},\"deferUnless\":{{\"command\":\"exit 1\",\"retryMinutes\":20,\"unsandboxed\":true}},\"waste\":{{\"progressExitCodes\":[75]}}}}",
        gated_due,
        stale_last,
        gated_due
    );
    assert!(save_all(format!("[{}]", gated_job)));
    assert_eq!(tick_due(), 1);
    let gd = find_job_by_id("j-gated");
    assert_eq!(util::js(gd.clone(), "lastStatus"), "deferred");
    assert!(!util::jtrue(gd.clone(), "retrying"));
    assert_eq!(util::ji(gd.clone(), "retryAt", 0), 0);
    assert_eq!(util::ji(gd.clone(), "failureStreak", 0), 2);
    assert_eq!(util::js(gd, "lastError"), "exit 126");
    // Manual run bypasses deferUnless; progress exit 75 counts as ok and clears failureStreak/lastError/retrying.
    assert!(run_by_id("j-gated"));
    let gm = find_job_by_id("j-gated");
    assert_eq!(util::js(gm.clone(), "lastStatus"), "ok");
    assert!(!util::jtrue(gm.clone(), "retrying"));
    assert_eq!(util::ji(gm.clone(), "failureStreak", 0), 0);
    assert_eq!(util::js(gm, "lastError"), "");

    // Bounded fast retries: once streak exceeds maxRetries, retrying flips false so UI escalates to failed.
    let perm_job = format!(
        "{{\"id\":\"j-perm\",\"name\":\"perm-fail\",\"when\":\"0 9 * * *\",\"command\":\"echo broken >&2; exit 1\",\"deliver\":\"none\",\"enabled\":true,\"unsandboxed\":true,\"maxRetries\":2,\"runs\":0,\"noop_runs\":0,\"nextRunAt\":{},\"lastRunAt\":null,\"lastStatus\":null,\"lastError\":null}}",
        past
    );
    assert!(save_all(format!("[{}]", perm_job)));
    assert!(run_by_id("j-perm"));
    assert!(util::jtrue(find_job_by_id("j-perm"), "retrying"));
    assert!(run_by_id("j-perm"));
    assert!(util::jtrue(find_job_by_id("j-perm"), "retrying"));
    assert!(run_by_id("j-perm"));
    let jp = find_job_by_id("j-perm");
    assert_eq!(util::ji(jp.clone(), "failureStreak", 0), 3);
    assert_eq!(util::js(jp.clone(), "lastStatus"), "error");
    assert!(!util::jtrue(jp.clone(), "retrying"));
    assert_eq!(util::ji(jp.clone(), "retryAt", 0), 0);
    assert!(util::ji(jp, "nextRunAt", 0) <= std::time::unix_ms() + 3660000);
    let api_perm = api_job_by_id_json("j-perm");
    assert!(api_perm.contains("\"retrying\":false"));
    // Mid-run pause clears retrying/retryAt/retryingSince; mid-run resume activates short backoff retry.
    let paused_latest = "{\"id\":\"j-mid\",\"name\":\"mid\",\"when\":\"every 60m\",\"enabled\":false}";
    let failed_outcome = "{\"runs\":1,\"noop_runs\":0,\"lastRunAt\":1700000000000,\"nextRunAt\":1700000060000,\"lastStatus\":\"error\",\"lastError\":\"boom\",\"failureStreak\":1,\"retrying\":true,\"retryAt\":1700000060000,\"retryingSince\":1700000000000,\"lastTriageAt\":null,\"triageCount\":0}";
    let m_paused = merge_run_outcome(paused_latest.to_string(), failed_outcome.to_string());
    assert!(!util::jtrue(m_paused.clone(), "retrying"));
    assert_eq!(util::ji(m_paused.clone(), "retryAt", 0), 0);
    assert_eq!(util::ji(m_paused, "retryingSince", 0), 0);
    let resumed_latest = "{\"id\":\"j-mid\",\"name\":\"mid\",\"when\":\"every 60m\",\"enabled\":true}";
    let paused_outcome = "{\"runs\":1,\"noop_runs\":0,\"lastRunAt\":1700000000000,\"nextRunAt\":1700003600000,\"lastStatus\":\"error\",\"lastError\":\"boom\",\"failureStreak\":1,\"retrying\":false,\"retryAt\":null,\"retryingSince\":null,\"lastTriageAt\":null,\"triageCount\":0}";
    let m_resumed = merge_run_outcome(resumed_latest.to_string(), paused_outcome.to_string());
    assert!(util::jtrue(m_resumed.clone(), "retrying"));
    assert_eq!(util::ji(m_resumed.clone(), "retryAt", 0), 1700000060000);
    assert_eq!(util::ji(m_resumed, "nextRunAt", 0), 1700000060000);

    // add_job computes first nextRunAt using cron expression (not default 1h).
    let cron_job = add_job("cron-check", "0 9 * * *", "ping", "", "none");
    let expected_cron = compute_next_run_ms("0 9 * * *", std::time::unix_ms() - 1000);
    assert!((util::ji(cron_job, "nextRunAt", 0) - expected_cron) <= 60000);

    std::env::set_var("CARL_SCHED_RETRY_BASE_SECS", prev_base);
    std::env::set_var("CARL_HOME", prev_home);
    std::env::set_var("CARL_STATE_DIR", prev_state);
    let _ = std::fs::remove_dir_all(tmp);
}
