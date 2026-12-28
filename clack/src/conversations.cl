// Persistent conversation transcripts (~/.carl/sessions/<sanitized>/transcript.json)
// compatible with Carl Web App (/carl/conversations/*), host-compatibility /api/sessions/*,
// and existing ~/.carl/sessions/.

use crate::util;
use crate::config;

pub fn is_valid_key(key: String) -> bool {
    let n = key.len() as i64;
    if n < 1 || n > 160 {
        return false;
    }
    let allowed = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_.:@-";
    let mut i: i64 = 0;
    while i < n {
        let ch = key.slice(i, i + 1);
        if !allowed.contains(ch) {
            return false;
        }
        i = i + 1;
    }
    true
}

pub fn sanitize_key(key: String) -> String {
    let n = key.len() as i64;
    let allowed = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_.-";
    let mut out = String::new();
    let mut i: i64 = 0;
    while i < n {
        let ch = key.slice(i, i + 1);
        if allowed.contains(ch.clone()) {
            out = format!("{}{}", out, ch);
        } else {
            out = format!("{}_", out);
        }
        i = i + 1;
    }
    if out.is_empty() { "web_main" } else { out }
}

pub fn telegram_key(chat_id: String, chat_type: String) -> String {
    if chat_type == "group" || chat_type == "supergroup" {
        return format!("telegram:group:{}", chat_id);
    }
    format!("telegram:dm:{}", chat_id)
}

pub fn session_dir_for(key: String) -> String {
    std::path::join(config::sessions_dir(), sanitize_key(key))
}

fn transcript_path(key: String) -> String {
    std::path::join(session_dir_for(key), "transcript.json")
}

fn transcript_messages_array(raw: String) -> String {
    let t = util::trim(raw);
    if t.starts_with("[") && util::jarr_len(t.clone()) >= 0 {
        return t;
    }
    if t.starts_with("{") {
        let arr = util::jsub(t, "messages");
        if util::jarr_len(arr.clone()) >= 0 {
            return arr;
        }
    }
    "[]"
}

fn ts_to_secs(ts: i64) -> i64 {
    if ts > 10000000000 {
        return ts / 1000;
    }
    if ts < 0 {
        return 0;
    }
    ts
}

fn key_for_dir(full: String, dir: String) -> String {
    let kf = std::path::join(full, "key");
    if std::fs::is_file(kf.clone()) {
        let kr = std::fs::read_to_string(kf);
        if kr.is_ok() {
            let kt = util::trim(kr.unwrap());
            if !kt.is_empty() {
                return kt;
            }
        }
    }
    if dir.starts_with("telegram_dm_") {
        return format!("telegram:dm:{}", dir.slice(12, dir.len() as i64));
    }
    if dir.starts_with("telegram_group_") {
        return format!("telegram:group:{}", dir.slice(15, dir.len() as i64));
    }
    dir
}

fn source_for_key(key: String) -> String {
    if key.starts_with("telegram:") {
        return "telegram";
    }
    if key.starts_with("schedule:") {
        return "cron";
    }
    if key.starts_with("api:") {
        return "api_server";
    }
    if key.starts_with("web:") {
        return "web";
    }
    "cli"
}

pub fn open_count() -> i64 {
    let r = std::fs::read_dir(config::sessions_dir());
    if r.is_err() {
        return 0;
    }
    let mut n: i64 = 0;
    for name in r.unwrap() {
        if !name.starts_with(".") && name != "inspect" {
            let full = std::path::join(config::sessions_dir(), name);
            if std::fs::is_dir(full) {
                n = n + 1;
            }
        }
    }
    n
}

pub fn list_json() -> String {
    let root = config::sessions_dir();
    let r = std::fs::read_dir(root.clone());
    if r.is_err() {
        return "{\"data\":[]}";
    }
    let mut out = "{\"data\":[";
    let mut first = true;
    let mut count: i64 = 0;
    for dir in r.unwrap() {
        if count >= 100 || dir.starts_with(".") || dir == "inspect" {
            continue;
        }
        let full = std::path::join(root.clone(), dir.clone());
        if !std::fs::is_dir(full.clone()) {
            continue;
        }
        let key = key_for_dir(full.clone(), dir);
        let mut updated = String::new();
        let uf = std::path::join(full, "updatedAt");
        if std::fs::is_file(uf.clone()) {
            let ur = std::fs::read_to_string(uf);
            if ur.is_ok() { updated = util::trim(ur.unwrap()); }
        }
        if !first { out = format!("{},", out); }
        let up_field = if updated.is_empty() { "null" } else { util::jq(updated) };
        out = format!("{}{{\"key\":{},\"updatedAt\":{},\"busy\":false}}", out, util::jq(key), up_field);
        first = false;
        count = count + 1;
    }
    format!("{}]}}", out)
}

fn extract_content_text(msg: String) -> String {
    let direct = util::js(msg.clone(), "content");
    if !direct.is_empty() {
        return direct;
    }
    let parts = util::jsub(msg, "content");
    let n = util::jarr_len(parts.clone());
    if n <= 0 {
        return "";
    }
    let mut acc = String::new();
    let mut i: i64 = 0;
    while i < n {
        let item = util::jarr_item(parts.clone(), i);
        let kind = util::js(item.clone(), "type");
        if kind == "text" {
            let t = util::js(item, "text");
            if !t.is_empty() {
                if !acc.is_empty() { acc = format!("{}\n", acc); }
                acc = format!("{}{}", acc, t);
            }
        }
        i = i + 1;
    }
    acc
}

fn latest_message_ts_secs(full: String) -> i64 {
    let p = std::path::join(full, "transcript.json");
    if !std::fs::is_file(p.clone()) {
        return 0;
    }
    let r = std::fs::read_to_string(p);
    if r.is_err() {
        return 0;
    }
    let arr = transcript_messages_array(r.unwrap());
    let total = util::jarr_len(arr.clone());
    let mut latest: i64 = 0;
    let mut i: i64 = 0;
    while i < total {
        let m = util::jarr_item(arr.clone(), i);
        let role = util::js(m.clone(), "role");
        if role == "user" || role == "assistant" {
            let ts = ts_to_secs(util::ji(m, "timestamp", 0));
            if ts > latest {
                latest = ts;
            }
        }
        i = i + 1;
    }
    latest
}

pub fn latest_telegram_key() -> String {
    let root = config::sessions_dir();
    let r = std::fs::read_dir(root.clone());
    let mut best_key = String::new();
    let mut best_ts: i64 = -1;
    let mut best_updated = String::new();
    if r.is_ok() {
        for dir in r.unwrap() {
            if dir.starts_with(".") || dir == "inspect" {
                continue;
            }
            let full = std::path::join(root.clone(), dir.clone());
            if !std::fs::is_dir(full.clone()) {
                continue;
            }
            let key = key_for_dir(full.clone(), dir);
            if !key.starts_with("telegram:") {
                continue;
            }
            let ts = latest_message_ts_secs(full.clone());
            let mut updated = String::new();
            let uf = std::path::join(full, "updatedAt");
            if std::fs::is_file(uf.clone()) {
                let ur = std::fs::read_to_string(uf);
                if ur.is_ok() {
                    updated = util::trim(ur.unwrap());
                }
            }
            let newer = if best_key.is_empty() {
                true
            } else if ts != best_ts {
                ts > best_ts
            } else {
                updated > best_updated
            };
            if newer {
                best_key = key;
                best_ts = ts;
                best_updated = updated;
            }
        }
    }
    if !best_key.is_empty() {
        return best_key;
    }
    let home_chat = config::telegram_home_chat();
    if !home_chat.is_empty() {
        return format!("telegram:dm:{}", home_chat);
    }
    ""
}

pub fn messages_json(key: String, limit: i64) -> String {
    let cap = util::clamp_i64(limit, 1, 1000);
    let p = transcript_path(key.clone());
    if !std::fs::is_file(p.clone()) {
        return format!("{{\"key\":{},\"data\":[]}}", util::jq(key));
    }
    let r = std::fs::read_to_string(p);
    if r.is_err() {
        return format!("{{\"key\":{},\"data\":[]}}", util::jq(key));
    }
    let arr = transcript_messages_array(r.unwrap());
    let total = util::jarr_len(arr.clone());
    if total <= 0 {
        return format!("{{\"key\":{},\"data\":[]}}", util::jq(key));
    }
    let start = if total > cap { total - cap } else { 0 };
    let mut out = format!("{{\"key\":{},\"data\":[", util::jq(key));
    let mut first = true;
    let mut i = start;
    while i < total {
        let m = util::jarr_item(arr.clone(), i);
        let role = util::js(m.clone(), "role");
        let text = extract_content_text(m.clone());
        let at = util::ji(m.clone(), "timestamp", 0);
        let model = util::js(m, "model");
        if (role == "user" || role == "assistant") && !text.is_empty() {
            if !first { out = format!("{},", out); }
            if role == "assistant" && !model.is_empty() {
                out = format!("{}{{\"role\":\"assistant\",\"text\":{},\"at\":{},\"model\":{}}}", out, util::jq(text), at, util::jq(model));
            } else {
                out = format!("{}{{\"role\":{},\"text\":{},\"at\":{}}}", out, util::jq(role), util::jq(text), at);
            }
            first = false;
        }
        i = i + 1;
    }
    format!("{}]}}", out)
}

// Host-compatibility list of sessions for GET /api/sessions?limit=N.
pub fn compat_sessions_json(limit: i64) -> String {
    let cap = util::clamp_i64(limit, 1, 200);
    let root = config::sessions_dir();
    let r = std::fs::read_dir(root.clone());
    if r.is_err() {
        return "{\"object\":\"list\",\"data\":[]}";
    }
    let mut rows: Vec<String> = Vec::new();
    let mut scores: Vec<i64> = Vec::new();
    let default_model = util::js(config::read_config_text(), "model");
    for dir in r.unwrap() {
        if (rows.len() as i64) >= 200 || dir.starts_with(".") || dir == "inspect" {
            continue;
        }
        let full = std::path::join(root.clone(), dir.clone());
        if !std::fs::is_dir(full.clone()) {
            continue;
        }
        let key = key_for_dir(full.clone(), dir);
        let src = source_for_key(key.clone());
        let p = std::path::join(full, "transcript.json");
        let mut msg_count: i64 = 0;
        let mut first_ts: i64 = 0;
        let mut last_ts: i64 = 0;
        let mut model = default_model.clone();
        let mut preview = String::new();
        if std::fs::is_file(p.clone()) {
            let rr = std::fs::read_to_string(p);
            if rr.is_ok() {
                let arr = transcript_messages_array(rr.unwrap());
                let total = util::jarr_len(arr.clone());
                let mut i: i64 = 0;
                while i < total {
                    let m = util::jarr_item(arr.clone(), i);
                    let role = util::js(m.clone(), "role");
                    if role == "user" || role == "assistant" {
                        let text = extract_content_text(m.clone());
                        if !text.is_empty() {
                            msg_count = msg_count + 1;
                            let ts = ts_to_secs(util::ji(m.clone(), "timestamp", 0));
                            if ts > 0 {
                                if first_ts == 0 || ts < first_ts { first_ts = ts; }
                                if ts > last_ts { last_ts = ts; }
                            }
                            let mm = util::js(m, "model");
                            if !mm.is_empty() {
                                model = mm;
                            }
                            preview = util::truncate_utf8(text, 160);
                        }
                    }
                    i = i + 1;
                }
            }
        }
        let model_json = if model.is_empty() { "null" } else { util::jq(model) };
        let preview_json = if preview.is_empty() { "null" } else { util::jq(preview) };
        let started_json = if first_ts > 0 { format!("{}", first_ts) } else { "null" };
        let active_json = if last_ts > 0 { format!("{}", last_ts) } else { "null" };
        let row = format!(
            "{{\"id\":{},\"source\":{},\"title\":{},\"model\":{},\"preview\":{},\"started_at\":{},\"last_activity_at\":{},\"last_active\":{},\"ended_at\":null,\"end_reason\":null,\"message_count\":{},\"tool_call_count\":0,\"pinned\":false}}",
            util::jq(key),
            util::jq(src),
            util::jq(dir_title_or_blank(preview_json.clone())),
            model_json,
            preview_json,
            started_json,
            active_json,
            active_json,
            msg_count
        );
        rows.push(row);
        scores.push(last_ts);
    }
    // Sort newest-first by last_ts.
    let n = rows.len() as i64;
    let mut used: Vec<i64> = Vec::new();
    let mut ui: i64 = 0;
    while ui < n {
        used.push(0);
        ui = ui + 1;
    }
    let mut out = "{\"object\":\"list\",\"data\":[";
    let mut emitted: i64 = 0;
    while emitted < cap && emitted < n {
        let mut best: i64 = -1;
        let mut best_score: i64 = -1;
        let mut j: i64 = 0;
        while j < n {
            if used[j as usize] == 0 && scores[j as usize] > best_score {
                best_score = scores[j as usize];
                best = j;
            }
            j = j + 1;
        }
        if best < 0 {
            break;
        }
        used[best as usize] = 1;
        if emitted > 0 {
            out = format!("{},", out);
        }
        out = format!("{}{}", out, rows[best as usize]);
        emitted = emitted + 1;
    }
    format!("{}]}}", out)
}

fn dir_title_or_blank(preview_json: String) -> String {
    if preview_json == "null" {
        return "";
    }
    let parsed = std::json::parse(preview_json);
    if parsed.is_ok() {
        let j: Json = parsed.unwrap();
        if j.is_str() {
            return util::truncate_utf8(j.as_str(), 80);
        }
    }
    ""
}

// Host-compatibility messages list for GET /api/sessions/<id>/messages?limit=N&order=latest.
pub fn compat_messages_json(key: String, limit: i64) -> String {
    let cap = util::clamp_i64(limit, 1, 500);
    let p = transcript_path(key.clone());
    if !std::fs::is_file(p.clone()) {
        return format!("{{\"object\":\"list\",\"session_id\":{},\"data\":[]}}", util::jq(key));
    }
    let r = std::fs::read_to_string(p);
    if r.is_err() {
        return format!("{{\"object\":\"list\",\"session_id\":{},\"data\":[]}}", util::jq(key));
    }
    let arr = transcript_messages_array(r.unwrap());
    let total = util::jarr_len(arr.clone());
    let mut items: Vec<String> = Vec::new();
    let mut i: i64 = 0;
    while i < total {
        let m = util::jarr_item(arr.clone(), i);
        let role = util::js(m.clone(), "role");
        if role == "user" || role == "assistant" {
            let text = extract_content_text(m.clone());
            if !text.is_empty() {
                let ts = ts_to_secs(util::ji(m, "timestamp", 0));
                let row_id = (items.len() as i64) + 1;
                items.push(format!(
                    "{{\"id\":{},\"role\":{},\"content\":{},\"tool_name\":null,\"tool_call_id\":null,\"tool_calls\":null,\"timestamp\":{}}}",
                    row_id,
                    util::jq(role),
                    util::jq(text),
                    ts
                ));
            }
        }
        i = i + 1;
    }
    let count = items.len() as i64;
    let start = if count > cap { count - cap } else { 0 };
    let mut out = format!("{{\"object\":\"list\",\"session_id\":{},\"data\":[", util::jq(key));
    let mut first = true;
    let mut j = start;
    while j < count {
        if !first {
            out = format!("{},", out);
        }
        out = format!("{}{}", out, items[j as usize]);
        first = false;
        j = j + 1;
    }
    format!("{}]}}", out)
}

pub fn record_turn(key: String, user_text: String, assistant_text: String, model_name: String) {
    let dir = session_dir_for(key.clone());
    let _ = std::fs::create_dir_all(dir.clone());
    let _ = util::write_private(std::path::join(dir.clone(), "key"), format!("{}\n", key));
    let _ = util::write_private(std::path::join(dir.clone(), "updatedAt"), format!("{}\n", util::iso_now()));

    let p = std::path::join(dir, "transcript.json");
    let mut items: String = "[]";
    if std::fs::is_file(p.clone()) {
        let r = std::fs::read_to_string(p.clone());
        if r.is_ok() {
            items = transcript_messages_array(r.unwrap());
        }
    }
    let now_ms = std::time::unix_ms();
    let u_msg = format!("{{\"role\":\"user\",\"content\":{},\"timestamp\":{}}}", util::jq(user_text), now_ms);
    let a_msg = format!("{{\"role\":\"assistant\",\"content\":{},\"timestamp\":{},\"model\":{}}}", util::jq(assistant_text), now_ms, util::jq(model_name));

    let len = util::jarr_len(items.clone());
    let keep_from = if len > 198 { len - 198 } else { 0 };
    let mut out = "[";
    let mut first = true;
    let mut i = keep_from;
    while i < len {
        let it = util::jarr_item(items.clone(), i);
        if !first { out = format!("{},", out); }
        out = format!("{}{}", out, it);
        first = false;
        i = i + 1;
    }
    if !first { out = format!("{},", out); }
    out = format!("{}{},{}]", out, u_msg, a_msg);
    let _ = util::write_private(p, format!("{}\n", out));
}

pub fn reset_key(key: String) {
    let p = transcript_path(key.clone());
    if std::fs::is_file(p.clone()) {
        let _ = std::fs::remove_file(p);
    }
    let dir = session_dir_for(key.clone());
    let _ = std::fs::create_dir_all(dir.clone());
    let _ = util::write_private(std::path::join(dir, "updatedAt"), format!("{}\n", util::iso_now()));
}

#[test]
fn test_conversations_store() {
    assert!(is_valid_key("web:main"));
    assert!(is_valid_key("telegram:dm:4242"));
    assert!(!is_valid_key("../etc/passwd"));
    assert_eq!(sanitize_key("web:main"), "web_main");
    assert_eq!(telegram_key("4242", "private"), "telegram:dm:4242");
    assert_eq!(telegram_key("-100123", "supergroup"), "telegram:group:-100123");
    let tmp = std::path::join(std::env::temp_dir(), format!("carl-conv-test-{}", std::time::monotonic_ns()));
    std::env::set_var("CARL_HOME", tmp.clone());
    assert!(config::init_home());
    // Seed a legacy object-wrapped transcript and verify record_turn preserves prior messages.
    let tg_dir = session_dir_for("telegram:dm:4242");
    let _ = std::fs::create_dir_all(tg_dir.clone());
    let _ = util::write_private(std::path::join(tg_dir.clone(), "key"), "telegram:dm:4242\n");
    let _ = util::write_private(
        std::path::join(tg_dir, "transcript.json"),
        "{\"version\":1,\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"earlier msg\"}],\"timestamp\":1700000001000}]}\n"
    );
    record_turn("telegram:dm:4242", "hi carl", "hello operator", "test-model");
    let list = list_json();
    assert!(list.contains("telegram:dm:4242"));
    assert_eq!(latest_telegram_key(), "telegram:dm:4242");
    let msgs = messages_json("telegram:dm:4242", 20);
    assert!(msgs.contains("earlier msg"));
    assert!(msgs.contains("hi carl"));
    assert!(msgs.contains("hello operator"));
    let cs = compat_sessions_json(20);
    assert!(cs.contains("\"object\":\"list\""));
    assert!(cs.contains("\"id\":\"telegram:dm:4242\""));
    assert!(cs.contains("\"source\":\"telegram\""));
    let cm = compat_messages_json("telegram:dm:4242", 20);
    assert!(cm.contains("\"session_id\":\"telegram:dm:4242\""));
    assert!(cm.contains("\"content\":\"earlier msg\""));
    assert!(cm.contains("\"content\":\"hello operator\""));
    assert!(cm.contains("\"timestamp\":1700000001"));
    reset_key("telegram:dm:4242");
    assert!(!messages_json("telegram:dm:4242", 20).contains("hi carl"));
    let _ = std::fs::remove_dir_all(tmp);
    std::env::set_var("CARL_HOME", "");
}
