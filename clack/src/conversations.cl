// Persistent conversation transcripts (~/.carl/sessions/<sanitized>/transcript.json)
// compatible with Carl Web App (/carl/conversations/*) and existing ~/.carl/sessions/.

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

pub fn session_dir_for(key: String) -> String {
    std::path::join(config::sessions_dir(), sanitize_key(key))
}

fn transcript_path(key: String) -> String {
    std::path::join(session_dir_for(key), "transcript.json")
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
        let mut key = dir;
        let kf = std::path::join(full.clone(), "key");
        if std::fs::is_file(kf.clone()) {
            let kr = std::fs::read_to_string(kf);
            if kr.is_ok() {
                let kt = util::trim(kr.unwrap());
                if !kt.is_empty() { key = kt; }
            }
        }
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
    let raw = util::trim(r.unwrap());
    let arr = if raw.starts_with("[") { raw } else { util::jsub(raw, "messages") };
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
            let txt = util::trim(r.unwrap());
            if txt.starts_with("[") && util::jarr_len(txt.clone()) >= 0 {
                items = txt;
            }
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
    assert!(is_valid_key("telegram:4242"));
    assert!(!is_valid_key("../etc/passwd"));
    assert_eq!(sanitize_key("web:main"), "web_main");
    let tmp = std::path::join(std::env::temp_dir(), format!("carl-conv-test-{}", std::time::monotonic_ns()));
    std::env::set_var("CARL_HOME", tmp.clone());
    assert!(config::init_home());
    record_turn("web:main", "hi carl", "hello operator", "test-model");
    let list = list_json();
    assert!(list.contains("web:main"));
    let msgs = messages_json("web:main", 20);
    assert!(msgs.contains("hi carl"));
    assert!(msgs.contains("hello operator"));
    reset_key("web:main");
    assert!(!messages_json("web:main", 20).contains("hi carl"));
    let _ = std::fs::remove_dir_all(tmp);
    std::env::set_var("CARL_HOME", "");
}
