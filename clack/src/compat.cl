// Optional host-compatibility integration: writes periodic gateway_state.json
// heartbeats to a configured compatibility home directory and handles decision
// button callbacks when a control binary is configured. Off unless configured
// in carl.json ("compat" or legacy "ultraterm" section with "home").

use crate::util;
use crate::config;
use crate::telegram;

fn compat_obj() -> String {
    let cfg = config::read_config_text();
    let c = util::jsub(cfg.clone(), "compat");
    if c != "null" && c.starts_with("{") {
        return c;
    }
    let u = util::jsub(cfg, "ultraterm");
    if u != "null" && u.starts_with("{") {
        return u;
    }
    "{}"
}

pub fn home_dir() -> String {
    let raw = util::js(compat_obj(), "home");
    if raw.is_empty() {
        return "";
    }
    util::expand_tilde(raw)
}

pub fn enabled() -> bool {
    !home_dir().is_empty()
}

pub fn control_bin() -> String {
    let raw = util::js(compat_obj(), "controlBin");
    if raw.is_empty() {
        return "";
    }
    util::expand_tilde(raw)
}

fn ensure_start_centisecs() -> i64 {
    let cached = util::env_i64("CARL_START_CENTISECS", 0);
    if cached > 0 {
        return cached;
    }
    let v = std::time::unix_secs() * 100;
    std::env::set_var("CARL_START_CENTISECS", format!("{}", v));
    v
}

pub fn init_start_time() {
    let _ = util::self_pid();
    // Fixed at startup: an update moves the link this program was started by, and the state must name the one running.
    std::env::set_var("CARL_SELF_BIN", util::self_bin_canonical());
    let _ = ensure_start_centisecs();
}

pub fn set_telegram_status(state: String, err: String) {
    std::env::set_var("CARL_TG_STATE", state);
    std::env::set_var("CARL_TG_ERR", err);
    std::env::set_var("CARL_TG_UPDATED_AT", util::iso_now());
    if enabled() {
        write_current_state(true, "");
    }
}

fn platform_json(state: String, err: String, updated: String, extra: String) -> String {
    let mut mapped = "retrying";
    if state == "connected" {
        mapped = "connected";
    } else if state == "fatal" {
        mapped = "fatal";
    } else if state == "off" || state == "disabled" {
        mapped = "disabled";
    } else if state == "stopped" || state == "disconnected" {
        mapped = "disconnected";
    }
    let err_code = if mapped == "connected" || err.is_empty() { "null" } else { "\"carl_error\"" };
    let err_msg = if mapped == "connected" || err.is_empty() { "null" } else { util::jq(err) };
    let needs = if mapped == "fatal" { "true" } else { "false" };
    let retry_since = if mapped == "retrying" { util::jq(updated.clone()) } else { "null" };
    format!(
        "{{\"state\":{},\"error_code\":{},\"error_message\":{},\"updated_at\":{},\"needs_attention\":{},\"retrying_since\":{}{}}}",
        util::jq(mapped), err_code, err_msg, util::jq(updated), needs, retry_since, extra
    )
}

pub fn build_state_json(running: bool, exit_reason: String, tg_state: String, tg_err: String, port: i64, active_runs: i64) -> String {
    let now = util::iso_now();
    let pid_val = if running { format!("{}", util::self_pid()) } else { "null" };
    let gw_state = if running { "running" } else { "stopped" };
    let reason_val = if running {
        "null"
    } else if exit_reason.is_empty() {
        "\"stopped\""
    } else {
        util::jq(exit_reason)
    };
    let bin = util::env_or("CARL_SELF_BIN", util::self_bin_canonical());
    let argv_json = format!("[{},\"gateway\"]", util::jq(bin));
    let tg_upd = util::env_or("CARL_TG_UPDATED_AT", now.clone());
    let tg_eff = if !running { "stopped" } else { tg_state };
    let api_eff = if !running { "stopped" } else { "connected" };
    let api_upd = util::env_or("CARL_STARTED_AT_ISO", now.clone());
    let base_extra = format!(",\"listener_base\":{}", util::jq(format!("http://127.0.0.1:{}", port)));
    let tg_obj = platform_json(tg_eff, tg_err, tg_upd, "");
    let api_obj = platform_json(api_eff, "", api_upd, base_extra);
    let ver = format!("carl {}", util::version());
    format!(
        "{{\"pid\":{},\"kind\":\"carl-gateway\",\"argv\":{},\"start_time\":{},\"hermes_home\":{},\"gateway_state\":{},\"exit_reason\":{},\"restart_requested\":false,\"active_agents\":{},\"platforms\":{{\"telegram\":{},\"api_server\":{}}},\"updated_at\":{},\"code_version\":{},\"code_sha\":{}}}",
        pid_val,
        argv_json,
        ensure_start_centisecs(),
        util::jq(home_dir()),
        util::jq(gw_state),
        reason_val,
        active_runs,
        tg_obj,
        api_obj,
        util::jq(now),
        util::jq(ver),
        util::jq(util::commit())
    )
}

pub fn write_current_state(running: bool, exit_reason: String) {
    let h = home_dir();
    if h.is_empty() {
        return;
    }
    let _ = std::fs::create_dir_all(h.clone());
    let tg_on = util::env_or("CARL_TELEGRAM_ACTIVE", "0") == "1";
    let default_tg = if tg_on { "retrying" } else { "off" };
    let tg_state = util::env_or("CARL_TG_STATE", default_tg);
    let tg_err = util::env_or("CARL_TG_ERR", "");
    let port = util::env_i64("CARL_ACTIVE_PORT", config::api_port());
    let active = util::env_i64("CARL_ACTIVE_RUNS", 0);
    let body = build_state_json(running, exit_reason, tg_state, tg_err, port, active);
    let target = std::path::join(h, "gateway_state.json");
    let _ = util::write_private(target, body);
}

pub fn heartbeat_loop(_arg: i64) -> i64 {
    write_current_state(true, "");
    while true {
        std::time::sleep_ms(15000);
        write_current_state(true, "");
    }
    0
}

fn is_digits(s: String) -> bool {
    if s.is_empty() {
        return false;
    }
    let digits = "0123456789";
    let n = s.len() as i64;
    let mut i: i64 = 0;
    while i < n {
        if !digits.contains(s.slice(i, i + 1)) {
            return false;
        }
        i = i + 1;
    }
    true
}

// Handles Telegram inline decision callbacks formatted as `utd:<D-id>:<choice>`.
// Returns true if the callback was consumed (prefix `utd:`).
pub fn handle_decision_callback(
    cb_id: String,
    chat_id: String,
    chat_type: String,
    message_id: i64,
    original_text: String,
    user_id: String,
    data: String,
) -> bool {
    if !data.starts_with("utd:") {
        return false;
    }
    let parts = data.split(":");
    if parts.len() != 3 || !parts[1].starts_with("D-") || !is_digits(parts[2].clone()) {
        let _ = telegram::answer_callback_query(cb_id, "That button is malformed; nothing was sent.", true);
        return true;
    }
    if chat_type != "private" {
        let _ = telegram::answer_callback_query(cb_id, "Answer decision questions in your direct chat with the bot.", true);
        return true;
    }
    let bin = control_bin();
    if bin.is_empty() || !std::fs::is_file(bin.clone()) {
        let _ = telegram::answer_callback_query(cb_id, "Decision buttons need controlBin in carl.json; nothing was sent.", true);
        return true;
    }
    let mut args: Vec<String> = Vec::new();
    args.push("decision-answer");
    args.push("--id");
    args.push(parts[1].clone());
    args.push("--choice");
    args.push(parts[2].clone());
    args.push("--user");
    args.push(user_id);
    args.push("--callback");
    args.push(cb_id.clone());
    let r = std::process::run_timeout(bin, args, "", 60000);
    let mut text = String::new();
    let mut accepted = false;
    let mut replay = false;
    if !r.ok {
        let mut reason = util::truncate_utf8(util::trim(r.stderr_str.clone()), 160);
        let parsed_err = util::js(r.stderr_str, "error");
        if !parsed_err.is_empty() {
            reason = parsed_err;
        }
        if reason.is_empty() {
            reason = "command failed";
        }
        text = format!("Refused the answer: {}. Nothing was sent.", reason);
    } else {
        let parsed_res = util::js(r.stdout_str.clone(), "result");
        if parsed_res.is_empty() && std::json::parse(r.stdout_str.clone()).is_err() {
            text = "Control binary answered in an unexpected format.";
        } else {
            text = if parsed_res.is_empty() { "Done." } else { parsed_res };
            accepted = util::jtrue(r.stdout_str.clone(), "accepted");
            replay = util::jtrue(r.stdout_str, "replay");
        }
    }
    let _ = telegram::answer_callback_query(cb_id, util::truncate_utf8(text.clone(), 190), !accepted && !replay);
    if !replay && message_id > 0 && !original_text.is_empty() {
        let icon = if accepted { "OK" } else { "NO" };
        let _ = telegram::edit_message_text(chat_id, message_id, format!("{}\n\n[{}] {}", original_text, icon, text));
    }
    true
}

fn is_safe_log_label(s: String) -> bool {
    let n = s.len() as i64;
    if n <= 0 || n > 128 {
        return false;
    }
    let first = s.slice(0, 1);
    let alnum = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    if !alnum.contains(first) {
        return false;
    }
    let allowed = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.:-";
    let mut i: i64 = 0;
    while i < n {
        if !allowed.contains(s.slice(i, i + 1)) {
            return false;
        }
        i = i + 1;
    }
    true
}

fn is_safe_log_id_list(s: String) -> bool {
    let n = s.len() as i64;
    if n <= 0 || n > 512 {
        return false;
    }
    let mut parts: i64 = 0;
    for part in s.split(",") {
        if !is_safe_log_label(part) {
            return false;
        }
        parts = parts + 1;
    }
    parts > 0
}

fn user_home_dir() -> String {
    util::trim(util::env_or("HOME", ""))
}

pub fn message_log_dir() -> String {
    let ov = util::trim(util::env_or("CARL_MESSAGE_LOG_DIR", ""));
    if !ov.is_empty() {
        return util::expand_tilde(ov);
    }
    if enabled() || !util::trim(util::env_or("ULTRABOT_LOG_SOURCE", "")).is_empty() {
        let uh = user_home_dir();
        if uh.is_empty() {
            return "";
        }
        return std::path::join(std::path::join(std::path::join(uh, ".ultraterm"), "logs"), "ultrabot-messages");
    }
    ""
}

// Portable POSIX symlink check: returns true if symlink OR if the check cannot run (fail closed).
fn path_is_symlink_or_uncheckable(path: String) -> bool {
    let mut args: Vec<String> = Vec::new();
    args.push("-c");
    args.push("if [ -L \"$1\" ]; then echo SYMLINK; else echo OK; fi");
    args.push("sh");
    args.push(path);
    let r = std::process::run("/bin/sh", args, ".");
    if !r.ok {
        return true;
    }
    util::trim(r.stdout_str) != "OK"
}

fn is_word_char(ch: String) -> bool {
    let word = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_";
    !ch.is_empty() && word.contains(ch)
}

fn mask_secret_tokens(text: String) -> String {
    let mut out = text;
    let tok = telegram::token();
    if !tok.is_empty() {
        out = util::redact(out, tok);
    }
    let api_tok = util::env_or("CARL_API_TOKEN", "");
    if !api_tok.is_empty() {
        out = util::redact(out, api_tok);
    }
    let token_chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
    // Redact prefixed API keys only at non-word boundaries (so "disk-cleanup-..." is never touched).
    let prefixes = ["sk-ant-", "sk-or-v1-", "sk-proj-", "sk-", "ghp_", "github_pat_", "xoxb-", "xoxp-"];
    for pref in prefixes {
        let plen = pref.len() as i64;
        let mut cursor: i64 = 0;
        while cursor < (out.len() as i64) {
            let tail = out.slice(cursor, out.len() as i64);
            let pos = tail.find(pref);
            if pos < 0 {
                break;
            }
            let start = cursor + pos;
            if start > 0 && is_word_char(out.slice(start - 1, start)) {
                cursor = start + plen;
                continue;
            }
            let mut end = start + plen;
            while end < (out.len() as i64) && token_chars.contains(out.slice(end, end + 1)) {
                end = end + 1;
            }
            if end - start >= plen + 12 {
                let before = out.slice(0, start);
                let after = out.slice(end, out.len() as i64);
                out = format!("{}[REDACTED]{}", before, after);
                cursor = start + 10;
            } else {
                cursor = end;
            }
        }
    }
    // Redact Telegram bot tokens: <digits>:<20+ token chars> (optional "bot" prefix).
    let digits = "0123456789";
    let mut c2: i64 = 0;
    while c2 < (out.len() as i64) {
        let tail = out.slice(c2, out.len() as i64);
        let col = tail.find(":");
        if col < 0 {
            break;
        }
        let colon = c2 + col;
        let mut dstart = colon;
        while dstart > 0 && digits.contains(out.slice(dstart - 1, dstart)) {
            dstart = dstart - 1;
        }
        let dlen = colon - dstart;
        let mut tend = colon + 1;
        while tend < (out.len() as i64) && token_chars.contains(out.slice(tend, tend + 1)) {
            tend = tend + 1;
        }
        let tlen = tend - (colon + 1);
        if dlen >= 6 && tlen >= 20 {
            let mut rstart = dstart;
            if rstart >= 3 && out.slice(rstart - 3, rstart).to_lower() == "bot" {
                rstart = rstart - 3;
            }
            let before = out.slice(0, rstart);
            let after = out.slice(tend, out.len() as i64);
            out = format!("{}[REDACTED]{}", before, after);
            c2 = rstart + 10;
        } else {
            c2 = colon + 1;
        }
    }
    // Redact Bearer <token> (case-insensitive prefix "Bearer ").
    let bearer_chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-+/=";
    let mut c3: i64 = 0;
    while c3 < (out.len() as i64) {
        let tail_low = out.slice(c3, out.len() as i64).to_lower();
        let bpos = tail_low.find("bearer ");
        if bpos < 0 {
            break;
        }
        let bstart = c3 + bpos;
        if bstart > 0 && is_word_char(out.slice(bstart - 1, bstart)) {
            c3 = bstart + 7;
            continue;
        }
        let mut tstart = bstart + 7;
        while tstart < (out.len() as i64) && out.slice(tstart, tstart + 1) == " " {
            tstart = tstart + 1;
        }
        let mut tend = tstart;
        while tend < (out.len() as i64) && bearer_chars.contains(out.slice(tend, tend + 1)) {
            tend = tend + 1;
        }
        if tend - tstart >= 12 {
            let before = out.slice(0, tstart);
            let after = out.slice(tend, out.len() as i64);
            out = format!("{}[REDACTED]{}", before, after);
            c3 = tstart + 10;
        } else {
            c3 = tend;
        }
    }
    out
}

// Flatten inline_keyboard button labels into a JSON array of masked strings (matching audit contract).
fn button_labels_json(reply_markup: String) -> String {
    if reply_markup.is_empty() {
        return "null";
    }
    let kb = util::jsub(reply_markup, "inline_keyboard");
    if kb == "null" || !kb.starts_with("[") {
        return "null";
    }
    let rows = util::jarr_len(kb.clone());
    let mut out = String::new();
    let mut count: i64 = 0;
    let mut r: i64 = 0;
    while r < rows {
        let row = util::jarr_item(kb.clone(), r);
        let cols = util::jarr_len(row.clone());
        let mut c: i64 = 0;
        while c < cols {
            let btn = util::jarr_item(row.clone(), c);
            let label = util::js(btn, "text");
            if !label.is_empty() {
                let safe = mask_secret_tokens(label);
                if count > 0 {
                    out = format!("{},{}", out, util::jq(safe));
                } else {
                    out = util::jq(safe);
                }
                count = count + 1;
            }
            c = c + 1;
        }
        r = r + 1;
    }
    if count == 0 {
        return "null";
    }
    format!("[{}]", out)
}

fn portable_file_size(file: String) -> i64 {
    let mut args: Vec<String> = Vec::new();
    args.push("-c");
    args.push("wc -c < \"$1\"");
    args.push("sh");
    args.push(file);
    let r = std::process::run("/bin/sh", args, ".");
    if !r.ok {
        return 0;
    }
    util::trim(r.stdout_str).parse::<i64>().unwrap_or(0)
}

fn chmod_mode(mode: String, path: String) {
    let mut args: Vec<String> = Vec::new();
    args.push("-c");
    args.push("chmod \"$1\" \"$2\"");
    args.push("sh");
    args.push(mode);
    args.push(path);
    let _ = std::process::run("/bin/sh", args, ".");
}

fn rotate_message_log_if_needed(dir: String, file: String) {
    if !std::fs::is_file(file.clone()) {
        return;
    }
    if portable_file_size(file.clone()) < 10485760 {
        return;
    }
    let mut n: i64 = 4;
    while n >= 1 {
        let src = std::path::join(dir.clone(), format!("hermes.jsonl.{}", n));
        let dst = std::path::join(dir.clone(), format!("hermes.jsonl.{}", n + 1));
        if std::fs::is_file(src.clone()) {
            let _ = std::fs::rename(src, dst);
        }
        n = n - 1;
    }
    let _ = std::fs::rename(file, std::path::join(dir, "hermes.jsonl.1"));
}

// outcome_status: "delivered" (ok:true), "failed" (ok:false), "unknown" (ok:null)
pub fn record_telegram_delivery(
    chat_id: String,
    text: String,
    reply_markup: String,
    message_id: i64,
    outcome_status: String,
    error: String
) {
    let dir = message_log_dir();
    if dir.is_empty() {
        return;
    }
    if path_is_symlink_or_uncheckable(dir.clone()) {
        util::note(format!("message log refused symlink or uncheckable dir: {}", dir));
        return;
    }
    let _ = std::fs::create_dir_all(dir.clone());
    chmod_mode("700", dir.clone());
    let file = std::path::join(dir.clone(), "hermes.jsonl");
    if path_is_symlink_or_uncheckable(file.clone()) {
        util::note(format!("message log refused symlink or uncheckable file: {}", file));
        return;
    }
    rotate_message_log_if_needed(dir, file.clone());
    if !std::fs::is_file(file.clone()) {
        let _ = util::write_private(file.clone(), "");
    }
    chmod_mode("600", file.clone());
    let raw_src = util::trim(util::env_or("ULTRABOT_LOG_SOURCE", ""));
    let source = if is_safe_log_label(raw_src.clone()) { raw_src } else { "telegram" };
    let raw_kind = util::trim(util::env_or("ULTRABOT_LOG_KIND", ""));
    let kind = if is_safe_log_label(raw_kind.clone()) { raw_kind } else { "sendMessage" };
    let raw_job = util::trim(util::env_or("ULTRABOT_LOG_JOB", ""));
    let job_json = if is_safe_log_id_list(raw_job.clone()) { util::jq(raw_job) } else { "null" };
    let raw_alert = util::trim(util::env_or("ULTRABOT_LOG_ALERT", ""));
    let alert_json = if is_safe_log_id_list(raw_alert.clone()) { util::jq(raw_alert) } else { "null" };
    let mid_json = if message_id > 0 { format!("{}", message_id) } else { "null" };
    let ok_json = if outcome_status == "delivered" {
        "true"
    } else if outcome_status == "failed" {
        "false"
    } else {
        "null"
    };
    let masked_err = if outcome_status == "delivered" || error.is_empty() { String::new() } else { mask_secret_tokens(error) };
    let err_json = if masked_err.is_empty() { "null" } else { util::jq(masked_err) };
    let masked_text = mask_secret_tokens(text.clone());
    let buttons_json = button_labels_json(reply_markup.clone());
    let is_masked = masked_text != text || buttons_json.contains("[REDACTED]");
    let masked_json = if is_masked { "true" } else { "false" };
    let exact_json = if is_masked { "false" } else { "true" };
    let seq = util::env_i64("CARL_MSG_LOG_SEQ", 0) + 1;
    std::env::set_var("CARL_MSG_LOG_SEQ", format!("{}", seq));
    let req_id = format!("carl-{}-{}-{}-{}", std::time::unix_secs(), util::self_pid(), message_id, seq);
    let line = format!(
        "{{\"v\":1,\"ts\":{},\"writer\":\"hermes\",\"gateway\":\"carl\",\"source\":{},\"kind\":{},\"method\":\"sendMessage\",\"chatId\":{},\"messageId\":{},\"text\":{},\"buttons\":{},\"file\":null,\"job\":{},\"alert\":{},\"ok\":{},\"error\":{},\"status\":{},\"requestId\":{},\"masked\":{},\"exact\":{}}}\n",
        util::jq(util::iso_now()),
        util::jq(source),
        util::jq(kind),
        util::jq(chat_id),
        mid_json,
        util::jq(masked_text),
        buttons_json,
        job_json,
        alert_json,
        ok_json,
        err_json,
        util::jq(outcome_status),
        util::jq(req_id),
        masked_json,
        exact_json
    );
    let wr = std::fs::append_str(file.clone(), line);
    if wr.is_err() {
        util::note(format!("message log append failed for {}", file));
    }
}

#[test]
fn test_compat_state_json_fields() {
    let body = build_state_json(true, "", "connected", "", 8642, 0);
    assert_eq!(util::js(body.clone(), "kind"), "carl-gateway");
    assert_eq!(util::js(body.clone(), "gateway_state"), "running");
    assert_eq!(util::js(util::jsub(util::jsub(body.clone(), "platforms"), "telegram"), "state"), "connected");
    assert_eq!(util::js(util::jsub(util::jsub(body, "platforms"), "api_server"), "listener_base"), "http://127.0.0.1:8642");
    assert!(is_safe_log_label("alert"));
    assert!(is_safe_log_label("done-close-stalled"));
    assert!(!is_safe_log_label(""));
    assert!(!is_safe_log_label("../bad"));
    assert!(!is_safe_log_label("has space"));
    assert!(is_safe_log_id_list("J-1,J-2"));
    assert!(is_safe_log_id_list("a1,a2,a3"));
    assert!(!is_safe_log_id_list("J-1,"));
    assert!(!is_safe_log_id_list("J-1,../bad"));
    assert_eq!(mask_secret_tokens("token sk-proj-abcdef0123456789xyz end"), "token [REDACTED] end");
    assert_eq!(mask_secret_tokens("disk-cleanup-keep-only-necessary and task-management-board"), "disk-cleanup-keep-only-necessary and task-management-board");
    assert_eq!(mask_secret_tokens("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret ok"), "Authorization: Bearer [REDACTED] ok");
    assert_eq!(mask_secret_tokens("url bot99887766:AAH1234567890abcdefghijk_XYZ/send"), "url [REDACTED]/send");
    assert_eq!(button_labels_json("{\"inline_keyboard\":[[{\"text\":\"Run once\",\"callback_data\":\"approve:1\"},{\"text\":\"Deny\",\"callback_data\":\"deny:1\"}]]}"), "[\"Run once\",\"Deny\"]");
}
