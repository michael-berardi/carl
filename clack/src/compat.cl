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
    let bin = util::self_bin_canonical();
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

#[test]
fn test_compat_state_json_fields() {
    let body = build_state_json(true, "", "connected", "", 8642, 0);
    assert_eq!(util::js(body.clone(), "kind"), "carl-gateway");
    assert_eq!(util::js(body.clone(), "gateway_state"), "running");
    assert_eq!(util::js(util::jsub(util::jsub(body.clone(), "platforms"), "telegram"), "state"), "connected");
    assert_eq!(util::js(util::jsub(util::jsub(body, "platforms"), "api_server"), "listener_base"), "http://127.0.0.1:8642");
}
