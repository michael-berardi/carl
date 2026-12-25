// Carl's psyche: Self, Persona, Shadow, Lessons (integrated.md), and Decisions.
// Compatible with existing ~/.carl/psyche/ files and the Carl Web App Psyche view.

use crate::util;
use crate::config;

#[ensures(result >= 0)]
pub fn approx_tokens(chars: i64) -> i64 {
    if chars <= 0 {
        return 0;
    }
    if chars > 1000000000 {
        return 250000000;
    }
    (chars + 3) / 4
}

pub fn read_layer(lower_name: String, upper_fallback: String) -> String {
    let pd = config::psyche_dir();
    let p1 = std::path::join(pd.clone(), lower_name);
    if std::fs::is_file(p1.clone()) {
        let r = std::fs::read_to_string(p1);
        if r.is_ok() {
            return r.unwrap();
        }
    }
    if !upper_fallback.is_empty() {
        let p2 = std::path::join(pd, upper_fallback);
        if std::fs::is_file(p2.clone()) {
            let r = std::fs::read_to_string(p2);
            if r.is_ok() {
                return r.unwrap();
            }
        }
    }
    ""
}

pub fn save_portal_layer(which: String, text: String) -> String {
    let file_name = if which == "self" { "self.md" } else { "persona.md" };
    let _ = std::fs::create_dir_all(config::psyche_dir());
    let path = std::path::join(config::psyche_dir(), file_name);
    let _ = util::write_private(path, text);
    format!(
        "{{\"saved\":{},\"note\":\"New conversations use it; open ones keep their prompt until /new.\"}}",
        util::jq(file_name)
    )
}

pub fn lesson_count() -> i64 {
    let txt = read_layer("integrated.md", "LESSONS.md");
    let mut n: i64 = 0;
    for l in txt.split("\n") {
        if util::trim(l.clone()).starts_with("-") {
            n = n + 1;
        }
    }
    n
}

fn read_jsonl_reversed(filename: String, limit: i64) -> String {
    let p = std::path::join(config::psyche_dir(), filename);
    if !std::fs::is_file(p.clone()) {
        return "[]";
    }
    let r = std::fs::read_to_string(p);
    if r.is_err() {
        return "[]";
    }
    let mut rows: Vec<String> = Vec::new();
    for raw in r.unwrap().split("\n") {
        let t = util::trim(raw.clone());
        if t.starts_with("{") && t.ends_with("}") {
            let parsed = std::json::parse(t.clone());
            if parsed.is_ok() && parsed.unwrap().is_object() {
                rows.push(t);
            }
        }
    }
    let total = rows.len() as i64;
    let take = if total > limit { limit } else { total };
    let mut out = "[";
    let mut first = true;
    let mut k: i64 = 0;
    while k < take {
        let idx = total - 1 - k;
        if idx >= 0 && idx < total {
            if !first { out = format!("{},", out); }
            out = format!("{}{}", out, rows[idx as usize]);
            first = false;
        }
        k = k + 1;
    }
    format!("{}]", out)
}

pub fn last_individuation_json() -> String {
    let p = std::path::join(config::psyche_dir(), "last-individuation");
    if std::fs::is_file(p.clone()) {
        let r = std::fs::read_to_string(p);
        if r.is_ok() {
            let t = util::trim(r.unwrap());
            if !t.is_empty() {
                return util::jq(t);
            }
        }
    }
    "null"
}

pub fn portal_psyche_json() -> String {
    let self_txt = read_layer("self.md", "SELF.md");
    let persona_txt = read_layer("persona.md", "PERSONA.md");
    let lessons_txt = read_layer("integrated.md", "LESSONS.md");
    let last_ind = last_individuation_json();
    let shadow = read_jsonl_reversed("shadow.jsonl", 60);
    let decisions = read_jsonl_reversed("decisions.jsonl", 60);
    format!(
        "{{\"self\":{},\"persona\":{},\"lessons\":{},\"lastIndividuation\":{},\"shadow\":{},\"decisions\":{}}}",
        util::jq(self_txt),
        util::jq(persona_txt),
        util::jq(lessons_txt),
        last_ind,
        shadow,
        decisions
    )
}

pub fn assemble_prompt() -> String {
    let mut out = "You are Carl, a private, neutral agent gateway running locally on the operator's machine.\n\n";
    let s = util::trim(read_layer("self.md", "SELF.md"));
    if !s.is_empty() { out = format!("{}{}\n\n", out, s); }
    let p = util::trim(read_layer("persona.md", "PERSONA.md"));
    if !p.is_empty() { out = format!("{}{}\n\n", out, p); }
    let l = util::trim(read_layer("integrated.md", "LESSONS.md"));
    if !l.is_empty() { out = format!("{}{}\n\n", out, l); }
    out
}

pub fn active_sections() -> String {
    let mut secs = "preamble";
    if !util::trim(read_layer("self.md", "SELF.md")).is_empty() { secs = format!("{}, self", secs); }
    if !util::trim(read_layer("persona.md", "PERSONA.md")).is_empty() { secs = format!("{}, persona", secs); }
    if !util::trim(read_layer("integrated.md", "LESSONS.md")).is_empty() { secs = format!("{}, lessons", secs); }
    secs
}

pub fn cmd_prompt(args: Vec<String>) -> i64 {
    let mut full = false;
    for a in args {
        if a == "--full" {
            full = true;
        }
    }
    let prompt = assemble_prompt();
    let chars = prompt.len() as i64;
    let tok = approx_tokens(chars);
    let schema_chars: i64 = 2940;
    let schema_tok = approx_tokens(schema_chars);

    println!("system prompt: {} chars (~{} tokens); sections: {}", chars, tok, active_sections());
    println!("tools: 6 active, {} chars of schema (~{} tokens)", schema_chars, schema_tok);
    println!("  bash                         362 chars  (policy-guarded + Seatbelt)");
    println!("  read                         349 chars");
    println!("  send_message                 636 chars");
    println!("  schedule                     748 chars");
    println!("  shadow_note                  490 chars");
    println!("  policy_check                 355 chars");
    println!("fixed overhead per call: ~{} tokens", tok + schema_tok);
    if full {
        println!("\n--- full system prompt ---\n{}", prompt);
    }
    0
}

fn pending_file() -> String {
    std::path::join(config::psyche_dir(), "pending-lessons.json")
}

fn load_pending() -> String {
    let p = pending_file();
    if !std::fs::is_file(p.clone()) {
        return "[]";
    }
    let r = std::fs::read_to_string(p);
    if r.is_err() {
        return "[]";
    }
    let txt = util::trim(r.unwrap());
    if txt.is_empty() { "[]" } else { txt }
}

fn save_pending(json_arr: String) -> bool {
    let _ = std::fs::create_dir_all(config::psyche_dir());
    util::write_private(pending_file(), format!("{}\n", json_arr))
}

pub fn reflect_portal_json() -> String {
    let _ = config::init_home();
    let ts = util::iso_now();
    let _ = util::write_private(std::path::join(config::psyche_dir(), "last-individuation"), format!("{}\n", ts));
    let lessons = read_layer("integrated.md", "LESSONS.md");
    let shadow = read_jsonl_reversed("shadow.jsonl", 20);
    let sc = util::jarr_len(shadow);
    let report = if sc <= 0 {
        "No new shadow entries to integrate."
    } else {
        format!("Reviewed {} recent shadow entry(ies) at {}.", sc, ts)
    };
    format!("{{\"report\":{},\"lessons\":{}}}", util::jq(report), util::jq(lessons))
}

pub fn cmd_reflect(args: Vec<String>) -> i64 {
    let _ = config::init_home();
    let n = args.len() as i64;
    let mode = if n >= 3 { args[2].clone() } else { "run" };

    if mode == "--pending" || mode == "pending" {
        let arr = load_pending();
        let len = util::jarr_len(arr.clone());
        if len <= 0 {
            println!("No pending reflection lessons.");
            return 0;
        }
        let mut i: i64 = 0;
        while i < len {
            let item = util::jarr_item(arr.clone(), i);
            println!("  {}  [{}]  {}", util::js(item.clone(), "id"), util::js(item.clone(), "status"), util::js(item, "text"));
            i = i + 1;
        }
        return 0;
    }

    if mode == "--approve" || mode == "approve" {
        if n < 4 {
            util::note("usage: carl reflect --approve <id>");
            return 2;
        }
        let id = args[3].clone();
        let arr = load_pending();
        let len = util::jarr_len(arr.clone());
        let mut kept = "[";
        let mut first = true;
        let mut approved_text = String::new();
        let mut i: i64 = 0;
        while i < len {
            let item = util::jarr_item(arr.clone(), i);
            if util::js(item.clone(), "id") == id {
                approved_text = util::js(item, "text");
            } else {
                if !first { kept = format!("{},", kept); }
                kept = format!("{}{}", kept, item);
                first = false;
            }
            i = i + 1;
        }
        kept = format!("{}]", kept);
        if approved_text.is_empty() {
            util::note(format!("pending lesson '{}' not found", id));
            return 1;
        }
        let _ = save_pending(kept);
        let lp = std::path::join(config::psyche_dir(), "integrated.md");
        let prev = read_layer("integrated.md", "LESSONS.md");
        let next = format!("{}\n- [{}] {}\n", util::trim(prev.clone()), id, approved_text);
        let _ = util::write_private(lp, next);
        println!("Approved lesson '{}' into integrated.md.", id);
        return 0;
    }

    if mode == "--decline" || mode == "decline" || mode == "--revert" || mode == "revert" {
        if n < 4 {
            util::note("usage: carl reflect --decline <id>");
            return 2;
        }
        let id = args[3].clone();
        let arr = load_pending();
        let len = util::jarr_len(arr.clone());
        let mut kept = "[";
        let mut first = true;
        let mut found = false;
        let mut i: i64 = 0;
        while i < len {
            let item = util::jarr_item(arr.clone(), i);
            if util::js(item.clone(), "id") == id {
                found = true;
            } else {
                if !first { kept = format!("{},", kept); }
                kept = format!("{}{}", kept, item);
                first = false;
            }
            i = i + 1;
        }
        kept = format!("{}]", kept);
        if !found {
            util::note(format!("pending lesson '{}' not found", id));
            return 1;
        }
        let _ = save_pending(kept);
        println!("Removed lesson '{}' from pending queue.", id);
        return 0;
    }

    let r = reflect_portal_json();
    println!("{}", util::js(r, "report"));
    0
}

#[test]
fn test_psyche_tokens_and_reflect() {
    assert_eq!(approx_tokens(0), 0);
    assert_eq!(approx_tokens(400), 100);
    let tmp = std::path::join(std::env::temp_dir(), format!("carl-psy-test-{}", std::time::monotonic_ns()));
    std::env::set_var("CARL_HOME", tmp.clone());
    assert!(config::init_home());
    let prompt = assemble_prompt();
    assert!(prompt.contains("Carl"));
    assert!(prompt.contains("Tell the truth"));
    let pj = portal_psyche_json();
    assert!(pj.contains("\"self\":"));
    assert!(pj.contains("\"persona\":"));
    assert!(pj.contains("\"shadow\":["));
    let _ = std::fs::remove_dir_all(tmp);
    std::env::set_var("CARL_HOME", "");
}
