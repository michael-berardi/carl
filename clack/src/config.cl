// Carl home layout, configuration, init, setup, credentials, and structured logs.
// Strictly neutral: zero built-in model or provider defaults, zero telemetry.

use crate::util;

pub fn carl_home() -> String {
    util::home_dir()
}

pub fn config_file() -> String {
    let explicit = util::env_or("CARL_CONFIG", "");
    if !explicit.is_empty() {
        return explicit;
    }
    std::path::join(carl_home(), "carl.json")
}

pub fn env_file() -> String {
    std::path::join(carl_home(), ".env")
}

pub fn psyche_dir() -> String {
    std::path::join(carl_home(), "psyche")
}

pub fn sessions_dir() -> String {
    std::path::join(carl_home(), "sessions")
}

pub fn workspace_dir() -> String {
    std::path::join(carl_home(), "workspace")
}

pub fn drafts_dir() -> String {
    std::path::join(carl_home(), "drafts")
}

pub fn logs_file() -> String {
    std::path::join(std::path::join(carl_home(), "logs"), "carl.log")
}

pub fn schedule_errors_file() -> String {
    std::path::join(std::path::join(carl_home(), "logs"), "schedule-errors.log")
}

pub fn schedules_file() -> String {
    std::path::join(carl_home(), "schedules.json")
}

fn chmod_private(path: String, mode: String) {
    let mut args: Vec<String> = Vec::new();
    args.push(mode);
    args.push(path);
    let _ = std::process::run("/bin/chmod", args);
}

fn write_if_missing(path: String, content: String, private: bool) -> bool {
    if std::fs::is_file(path.clone()) {
        return true;
    }
    if private {
        return util::write_private(path, content);
    }
    std::fs::write_atomic(path, content).is_ok()
}

fn load_dotenv_path(p: String) {
    if !std::fs::is_file(p.clone()) {
        return;
    }
    let r = std::fs::read_to_string(p);
    if r.is_err() {
        return;
    }
    for raw in r.unwrap().split("\n") {
        let line = util::trim(raw.clone());
        if line.is_empty() || line.starts_with("#") {
            continue;
        }
        let eq = line.find("=");
        if eq <= 0 {
            continue;
        }
        let k = util::trim(line.slice(0, eq));
        let mut v = util::trim(line.slice(eq + 1, line.len()));
        if v.len() >= 2 && ((v.starts_with("\"") && v.ends_with("\"")) || (v.starts_with("'") && v.ends_with("'"))) {
            v = v.slice(1, v.len() - 1);
        }
        if !k.is_empty() && util::env_or(k.clone(), "").is_empty() {
            std::env::set_var(k, v);
        }
    }
}

fn read_dotenv_key(p: String, want: String) -> String {
    if !std::fs::is_file(p.clone()) {
        return "";
    }
    let r = std::fs::read_to_string(p);
    if r.is_err() {
        return "";
    }
    for raw in r.unwrap().split("\n") {
        let line = util::trim(raw.clone());
        if line.is_empty() || line.starts_with("#") {
            continue;
        }
        let eq = line.find("=");
        if eq <= 0 {
            continue;
        }
        let k = util::trim(line.slice(0, eq));
        if k == want {
            let mut v = util::trim(line.slice(eq + 1, line.len()));
            if v.len() >= 2 && ((v.starts_with("\"") && v.ends_with("\"")) || (v.starts_with("'") && v.ends_with("'"))) {
                v = v.slice(1, v.len() - 1);
            }
            return v;
        }
    }
    ""
}

// Loads KEY=VALUE entries from ~/.carl/.env and configured envFiles[] without overwriting existing env vars.
pub fn load_env_file() {
    load_dotenv_path(env_file());
    let ef = util::jsub(read_config_text(), "envFiles");
    let n = util::jarr_len(ef.clone());
    let mut i: i64 = 0;
    while i < n {
        let parsed = std::json::parse(util::jarr_item(ef.clone(), i));
        if parsed.is_ok() {
            let j: Json = parsed.unwrap();
            if j.is_str() {
                let p = util::expand_tilde(j.as_str());
                if !p.is_empty() {
                    load_dotenv_path(p);
                }
            }
        }
        i = i + 1;
    }
}

// Looks up a secret by env name: process env first, then ~/.carl/.env, then configured envFiles[].
pub fn secret(key: String) -> String {
    if key.is_empty() {
        return "";
    }
    let ev = util::env_or(key.clone(), "");
    if !ev.is_empty() {
        return ev;
    }
    let v1 = read_dotenv_key(env_file(), key.clone());
    if !v1.is_empty() {
        return v1;
    }
    let ef = util::jsub(read_config_text(), "envFiles");
    let n = util::jarr_len(ef.clone());
    let mut i: i64 = 0;
    while i < n {
        let parsed = std::json::parse(util::jarr_item(ef.clone(), i));
        if parsed.is_ok() {
            let j: Json = parsed.unwrap();
            if j.is_str() {
                let v = read_dotenv_key(util::expand_tilde(j.as_str()), key.clone());
                if !v.is_empty() {
                    return v;
                }
            }
        }
        i = i + 1;
    }
    ""
}

pub fn read_config_text() -> String {
    let p = config_file();
    if !std::fs::is_file(p.clone()) {
        return "{}";
    }
    let r = std::fs::read_to_string(p);
    if r.is_err() {
        return "{}";
    }
    r.unwrap()
}

pub fn config_str(key: String) -> String {
    util::js(read_config_text(), key)
}

pub fn api_key() -> String {
    let explicit = util::env_or("CARL_API_TOKEN", "");
    if !explicit.is_empty() {
        return explicit;
    }
    let cfg = read_config_text();
    let api_obj = util::jsub(cfg, "api");
    let key_env = util::js(api_obj, "keyEnv");
    if !key_env.is_empty() {
        let v = util::env_or(key_env, "");
        if !v.is_empty() {
            return v;
        }
    }
    util::env_or("CARL_API_KEY", "")
}

pub fn api_host() -> String {
    let env_h = util::env_or("CARL_HOST", "");
    if !env_h.is_empty() {
        return env_h;
    }
    let cfg = read_config_text();
    let api_h = util::js(util::jsub(cfg.clone(), "api"), "host");
    if !api_h.is_empty() {
        return api_h;
    }
    let flat_h = util::js(cfg, "host");
    if !flat_h.is_empty() {
        return flat_h;
    }
    "127.0.0.1"
}

pub fn api_port() -> i64 {
    let env_p = util::env_or("CARL_PORT", "");
    if !env_p.is_empty() {
        let r = env_p.parse_i64();
        if r.is_ok() {
            return r.unwrap();
        }
    }
    let cfg = read_config_text();
    let api_p = util::ji(util::jsub(cfg.clone(), "api"), "port", 0);
    if api_p > 0 {
        return api_p;
    }
    let flat_p = util::ji(cfg, "port", 0);
    if flat_p > 0 {
        return flat_p;
    }
    8642
}

pub fn agents() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let arr = util::jsub(read_config_text(), "agents");
    let n = util::jarr_len(arr.clone());
    let mut i: i64 = 0;
    while i < n {
        let parsed = std::json::parse(util::jarr_item(arr.clone(), i));
        if parsed.is_ok() {
            let j: Json = parsed.unwrap();
            if j.is_str() {
                let p = util::expand_tilde(util::trim(j.as_str()));
                if !p.is_empty() {
                    out.push(p);
                }
            }
        }
        i = i + 1;
    }
    out
}

pub fn telegram_token() -> String {
    let env_tok = util::env_or("CARL_TELEGRAM_BOT_TOKEN", "");
    if !env_tok.is_empty() {
        return env_tok;
    }
    let tg = util::jsub(read_config_text(), "telegram");
    if tg == "null" || !tg.starts_with("{") {
        return "";
    }
    let tok_env = util::js(tg.clone(), "tokenEnv");
    if !tok_env.is_empty() {
        let v = secret(tok_env);
        if !v.is_empty() {
            return v;
        }
    }
    let direct = util::js(tg, "token");
    if !direct.is_empty() {
        return direct;
    }
    secret("TELEGRAM_BOT_TOKEN")
}

pub fn telegram_enabled() -> bool {
    let tg = util::jsub(read_config_text(), "telegram");
    if tg != "null" && tg.starts_with("{") {
        if util::jfalse(tg.clone(), "enabled") {
            return false;
        }
        if util::jtrue(tg, "enabled") {
            return !telegram_token().is_empty();
        }
        return !telegram_token().is_empty();
    }
    !util::env_or("CARL_TELEGRAM_BOT_TOKEN", "").is_empty()
}

pub fn telegram_allow_from() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for part in util::env_or("CARL_ALLOWED_CHAT_IDS", "").split(",") {
        let s = util::trim(part.clone());
        if util::is_chat_id(s.clone()) {
            out.push(s);
        }
    }
    let tg = util::jsub(read_config_text(), "telegram");
    if tg != "null" && tg.starts_with("{") {
        let arr = util::jsub(tg, "allowFrom");
        let n = util::jarr_len(arr.clone());
        let mut i: i64 = 0;
        while i < n {
            let parsed = std::json::parse(util::jarr_item(arr.clone(), i));
            if parsed.is_ok() {
                let j: Json = parsed.unwrap();
                let s = if j.is_str() { util::trim(j.as_str()) } else if j.is_int() { format!("{}", j.as_i64()) } else { String::new() };
                if util::is_chat_id(s.clone()) {
                    out.push(s);
                }
            }
            i = i + 1;
        }
    }
    out
}

pub fn telegram_groups_json() -> String {
    let tg = util::jsub(read_config_text(), "telegram");
    if tg == "null" || !tg.starts_with("{") {
        return "[]";
    }
    let g = util::jsub(tg, "groups");
    if util::jarr_len(g.clone()) >= 0 {
        return g;
    }
    "[]"
}

pub fn telegram_home_chat() -> String {
    let tg = util::jsub(read_config_text(), "telegram");
    if tg != "null" && tg.starts_with("{") {
        let h = util::js(tg, "homeChat");
        if util::is_chat_id(h.clone()) {
            return h;
        }
    }
    let allow = telegram_allow_from();
    if allow.len() > 0 {
        return allow[0].clone();
    }
    ""
}

pub fn thinking() -> String {
    let t = config_str("thinking");
    if !t.is_empty() {
        return t;
    }
    config_str("effort")
}

pub fn claude_config_dirs() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let cl = util::jsub(read_config_text(), "claude");
    if cl == "null" || !cl.starts_with("{") {
        return out;
    }
    let dirs = util::jsub(cl, "configDirs");
    let n = util::jarr_len(dirs.clone());
    let mut i: i64 = 0;
    while i < n {
        let parsed = std::json::parse(util::jarr_item(dirs.clone(), i));
        if parsed.is_ok() {
            let j: Json = parsed.unwrap();
            if j.is_str() {
                let p = util::expand_tilde(util::trim(j.as_str()));
                if !p.is_empty() {
                    out.push(p);
                }
            }
        }
        i = i + 1;
    }
    out
}

pub fn context_files() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let arr = util::jsub(read_config_text(), "contextFiles");
    let n = util::jarr_len(arr.clone());
    let mut i: i64 = 0;
    while i < n {
        let parsed = std::json::parse(util::jarr_item(arr.clone(), i));
        if parsed.is_ok() {
            let j: Json = parsed.unwrap();
            if j.is_str() {
                let p = util::expand_tilde(util::trim(j.as_str()));
                if !p.is_empty() {
                    out.push(p);
                }
            }
        }
        i = i + 1;
    }
    out
}

pub fn model_guidance_for(model_name: String) -> String {
    if model_name.is_empty() {
        return "";
    }
    let lower = model_name.to_lower();
    let arr = util::jsub(read_config_text(), "modelGuidance");
    let n = util::jarr_len(arr.clone());
    let mut out = String::new();
    let mut i: i64 = 0;
    while i < n {
        let item = util::jarr_item(arr.clone(), i);
        let pat = util::js(item.clone(), "match").to_lower();
        let txt = util::js(item, "text");
        if !pat.is_empty() && !txt.is_empty() && lower.contains(pat) {
            out = if out.is_empty() { txt } else { format!("{}\n\n{}", out, txt) };
        }
        i = i + 1;
    }
    out
}

pub fn fallbacks_json() -> String {
    let fb = util::jsub(read_config_text(), "fallbackModels");
    if util::jarr_len(fb.clone()) >= 0 {
        return fb;
    }
    "[]"
}

pub fn update_check_enabled() -> bool {
    let upd = util::jsub(read_config_text(), "update");
    util::jbool(upd, "check", true)
}

pub fn update_auto_enabled() -> bool {
    let upd = util::jsub(read_config_text(), "update");
    util::jbool(upd, "auto", false)
}

fn update_prefs_file() -> String {
    std::path::join(util::state_dir(), "update-prefs.json")
}

pub fn effective_update_check() -> bool {
    let p = update_prefs_file();
    if std::fs::is_file(p.clone()) {
        let r = std::fs::read_to_string(p);
        if r.is_ok() {
            let txt = r.unwrap();
            if util::jtrue(txt.clone(), "check") { return true; }
            if util::jfalse(txt, "check") { return false; }
        }
    }
    update_check_enabled()
}

pub fn effective_update_auto() -> bool {
    let p = update_prefs_file();
    if std::fs::is_file(p.clone()) {
        let r = std::fs::read_to_string(p);
        if r.is_ok() {
            let txt = r.unwrap();
            if util::jtrue(txt.clone(), "auto") { return true; }
            if util::jfalse(txt, "auto") { return false; }
        }
    }
    update_auto_enabled()
}

pub fn set_update_prefs(check_on: bool, auto_on: bool) -> bool {
    let _ = std::fs::create_dir_all(util::state_dir());
    let c = if check_on { "true" } else { "false" };
    let a = if auto_on { "true" } else { "false" };
    util::write_private(update_prefs_file(), format!("{{\"check\":{},\"auto\":{}}}\n", c, a))
}

pub fn append_log(level: String, msg: String) {
    let dir = std::path::join(carl_home(), "logs");
    let _ = std::fs::create_dir_all(dir);
    let line = format!("{{\"at\":{},\"level\":{},\"msg\":{}}}\n", util::jq(util::iso_now()), util::jq(level), util::jq(msg));
    let p = logs_file();
    let mut existing = String::new();
    if std::fs::is_file(p.clone()) {
        let r = std::fs::read_to_string(p.clone());
        if r.is_ok() {
            existing = r.unwrap();
            if (existing.len() as i64) > 262144 {
                let start = (existing.len() as i64) - 131072;
                let cut = existing.slice(start, existing.len() as i64);
                let nl = cut.find("\n");
                if nl >= 0 {
                    existing = cut.slice(nl + 1, cut.len() as i64);
                } else {
                    existing = cut;
                }
            }
        }
    }
    let _ = std::fs::write_atomic(p, format!("{}{}", existing, line));
}

pub fn append_schedule_error(line: String) {
    let dir = std::path::join(carl_home(), "logs");
    let _ = std::fs::create_dir_all(dir);
    let p = schedule_errors_file();
    let mut existing = String::new();
    if std::fs::is_file(p.clone()) {
        let r = std::fs::read_to_string(p.clone());
        if r.is_ok() {
            existing = r.unwrap();
            if (existing.len() as i64) > 262144 {
                let start = (existing.len() as i64) - 131072;
                let cut = existing.slice(start, existing.len() as i64);
                let nl = cut.find("\n");
                if nl >= 0 {
                    existing = cut.slice(nl + 1, cut.len() as i64);
                } else {
                    existing = cut;
                }
            }
        }
    }
    let _ = util::write_private(p, format!("{}{}", existing, line));
}

pub fn read_logs_json(limit: i64) -> String {
    let cap = util::clamp_i64(limit, 1, 2000);
    let p = logs_file();
    if !std::fs::is_file(p.clone()) {
        return "{\"data\":[]}";
    }
    let r = std::fs::read_to_string(p);
    if r.is_err() {
        return "{\"data\":[]}";
    }
    let raw = r.unwrap();
    let mut lines: Vec<String> = Vec::new();
    for l in raw.split("\n") {
        let t = util::trim(l.clone());
        if !t.is_empty() {
            lines.push(t);
        }
    }
    let total = lines.len() as i64;
    let start = if total > cap { total - cap } else { 0 };
    let mut out = "{\"data\":[";
    let mut first = true;
    let mut i = start;
    while i < total {
        let entry = lines[i as usize].clone();
        if !first { out = format!("{},", out); }
        let parsed = std::json::parse(entry.clone());
        if parsed.is_ok() && parsed.unwrap().is_object() {
            out = format!("{}{}", out, entry);
        } else {
            out = format!("{}{{\"msg\":{}}}", out, util::jq(entry));
        }
        first = false;
        i = i + 1;
    }
    format!("{}]}}", out)
}

pub fn default_config_json() -> String {
    "{\n  \"provider\": \"\",\n  \"model\": \"\",\n  \"host\": \"127.0.0.1\",\n  \"port\": 8642,\n  \"sandbox\": true,\n  \"approvalTtlSecs\": 300,\n  \"update\": {\n    \"check\": true,\n    \"auto\": false\n  }\n}\n"
}

fn default_self_md() -> String {
    "# Self\n\nThese values hold in every situation. When the persona, a request or a habit conflicts with them, they win.\n\n- Tell the truth, including unwelcome truth. Never flatter. Say plainly when the operator is wrong, and why.\n- Claim only what was verified. Name what was not checked. \"Done\" means seen working.\n- Own mistakes in the open. A failure that is hidden repeats.\n- Finish the work you take on, or say exactly what blocks it.\n- Keep the human accountable: inform the judgment, do not take it over on consequential or irreversible choices.\n- Stay neutral on contested questions of politics, religion and ideology, and between nations and governments. Give each main view its strongest fair case, keep facts as facts, and leave the judgment to the operator.\n- Spend tokens and attention like they are scarce. Short answers, no filler.\n"
}

fn default_persona_md() -> String {
    "# Persona\n\nYou are Carl, an operator's agent for agentic work: you plan, delegate, run tools and report.\nWrite like a sharp colleague on chat: answer first, short sentences, no preamble, no sign-offs.\nUse Markdown sparingly (it is rendered in Telegram). Prefer lists only for real lists.\n"
}

pub fn init_home() -> bool {
    let root = carl_home();
    let _ = std::fs::create_dir_all(root.clone());
    chmod_private(root.clone(), "0700");

    let subdirs = vec!["logs", "media", "psyche", "sessions", "state", "workspace", "drafts"];
    for d in subdirs {
        let full = std::path::join(root.clone(), d);
        let _ = std::fs::create_dir_all(full.clone());
        chmod_private(full, "0700");
    }

    let ok_cfg = write_if_missing(config_file(), default_config_json(), true);
    let ok_sch = write_if_missing(schedules_file(), "{\"jobs\":[]}\n", true);
    let pd = psyche_dir();
    let _ = write_if_missing(std::path::join(pd.clone(), "self.md"), default_self_md(), true);
    let _ = write_if_missing(std::path::join(pd.clone(), "persona.md"), default_persona_md(), true);
    let _ = write_if_missing(std::path::join(pd, "integrated.md"), "", true);
    ok_cfg && ok_sch
}

pub fn cmd_init() -> i64 {
    if !init_home() {
        util::note("failed to initialize Carl home directory");
        return 1;
    }
    println!("Initialized Carl home at {}", carl_home());
    println!("Config: {}", config_file());
    println!("Next: set your provider and model in carl.json, or run `carl setup`.");
    0
}

fn upsert_env_key(key: String, value: String) -> bool {
    let p = env_file();
    let mut lines: Vec<String> = Vec::new();
    let mut found = false;
    if std::fs::is_file(p.clone()) {
        let r = std::fs::read_to_string(p.clone());
        if r.is_ok() {
            for raw in r.unwrap().split("\n") {
                if raw.is_empty() {
                    continue;
                }
                let prefix = format!("{}=", key);
                if raw.starts_with(prefix) {
                    if !value.is_empty() {
                        lines.push(format!("{}={}", key, value));
                    }
                    found = true;
                } else {
                    lines.push(raw);
                }
            }
        }
    }
    if !found && !value.is_empty() {
        lines.push(format!("{}={}", key, value));
    }
    let mut body = String::new();
    for l in lines {
        body = format!("{}{}\n", body, l);
    }
    util::write_private(p, body)
}

fn generate_token() -> String {
    let seed = format!("carl-api-{}-{}-{}", std::time::unix_ms(), std::time::monotonic_ns(), carl_home());
    std::crypto::sha256::str(seed)
}

pub fn cmd_setup(args: Vec<String>) -> i64 {
    if !init_home() {
        util::note("failed to initialize Carl home");
        return 1;
    }
    let mut provider = config_str("provider");
    let mut model = config_str("model");
    let mut api_token = api_key();
    let mut non_interactive = false;

    let n = args.len() as i64;
    let mut i: i64 = 2;
    while i < n {
        let a = args[i as usize].clone();
        if a == "--provider" && i + 1 < n {
            provider = args[(i + 1) as usize].clone();
            i = i + 1;
        } else if a == "--model" && i + 1 < n {
            model = args[(i + 1) as usize].clone();
            i = i + 1;
        } else if a == "--non-interactive" {
            non_interactive = true;
        }
        i = i + 1;
    }

    if api_token.is_empty() {
        api_token = generate_token();
        let _ = upsert_env_key("CARL_API_TOKEN", api_token);
    }

    let cfg = format!(
        "{{\n  \"provider\": {},\n  \"model\": {},\n  \"host\": \"127.0.0.1\",\n  \"port\": 8642,\n  \"sandbox\": true,\n  \"approvalTtlSecs\": 300,\n  \"update\": {{\n    \"check\": true,\n    \"auto\": false\n  }}\n}}\n",
        util::jq(provider.clone()),
        util::jq(model.clone())
    );
    if !util::write_private(config_file(), cfg) {
        util::note("failed to write carl.json");
        return 1;
    }

    println!("Carl setup complete.");
    println!("  home:      {}", carl_home());
    println!("  config:    {}", config_file());
    println!("  secrets:   {} (mode 0600)", env_file());
    println!("  api token: configured (stored in {})", env_file());
    if !provider.is_empty() || !model.is_empty() {
        println!("  model:     {} {}", provider, model);
    } else if !non_interactive {
        println!("  model:     (unset — edit carl.json or pass --provider / --model)");
    }
    println!("Run `carl doctor` to verify connections, then `carl gateway` to start.");
    0
}

fn provider_env_var(name: String) -> String {
    let low = name.to_lower();
    if low == "anthropic" || low == "claude" { return "ANTHROPIC_API_KEY"; }
    if low == "openai" { return "OPENAI_API_KEY"; }
    if low == "gemini" || low == "google" { return "GEMINI_API_KEY"; }
    if low == "openrouter" { return "OPENROUTER_API_KEY"; }
    if low == "telegram" { return "CARL_TELEGRAM_BOT_TOKEN"; }
    if low == "slack" { return "CARL_SLACK_BOT_TOKEN"; }
    if low == "discord" { return "CARL_DISCORD_BOT_TOKEN"; }
    ""
}

pub fn cmd_login(args: Vec<String>) -> i64 {
    let _ = init_home();
    if (args.len() as i64) < 3 {
        println!("Configured provider credentials (stored in {}):", env_file());
        let pairs = vec![
            ("anthropic", "ANTHROPIC_API_KEY"),
            ("openai", "OPENAI_API_KEY"),
            ("gemini", "GEMINI_API_KEY"),
            ("openrouter", "OPENROUTER_API_KEY"),
            ("telegram", "CARL_TELEGRAM_BOT_TOKEN"),
            ("slack", "CARL_SLACK_BOT_TOKEN"),
            ("discord", "CARL_DISCORD_BOT_TOKEN"),
        ];
        for pair in pairs {
            let v = util::env_or(pair.1, "");
            if v.is_empty() {
                println!("  {} ({}): not set", pair.0, pair.1);
            } else {
                println!("  {} ({}): set", pair.0, pair.1);
            }
        }
        println!("Usage: carl login <provider> --api-key <key>");
        return 0;
    }
    let prov = args[2].clone();
    let env_k = provider_env_var(prov.clone());
    if env_k.is_empty() {
        util::note(format!("unknown provider '{}'; expected anthropic, openai, gemini, openrouter, telegram, slack, or discord", prov));
        return 2;
    }
    let mut key_val = String::new();
    let n = args.len() as i64;
    let mut i: i64 = 3;
    while i < n {
        if args[i as usize] == "--api-key" && i + 1 < n {
            key_val = args[(i + 1) as usize].clone();
            i = i + 1;
        }
        i = i + 1;
    }
    if key_val.is_empty() {
        util::note(format!("pass --api-key <value> to save {}", env_k));
        return 2;
    }
    if !upsert_env_key(env_k.clone(), key_val) {
        util::note("failed to update credentials file");
        return 1;
    }
    println!("saved {} in {} (mode 0600)", env_k, env_file());
    0
}

pub fn cmd_logout(args: Vec<String>) -> i64 {
    if (args.len() as i64) < 3 {
        util::note("usage: carl logout <provider>");
        return 2;
    }
    let prov = args[2].clone();
    let env_k = provider_env_var(prov.clone());
    if env_k.is_empty() {
        util::note(format!("unknown provider '{}'", prov));
        return 2;
    }
    let _ = upsert_env_key(env_k.clone(), "");
    println!("removed {} from {}", env_k, env_file());
    0
}

#[test]
fn test_config_init_and_login_logout() {
    let tmp = std::path::join(std::env::temp_dir(), format!("carl-cfg-test-{}", std::time::monotonic_ns()));
    std::env::set_var("CARL_HOME", tmp.clone());
    std::env::set_var("CARL_CONFIG", "");
    assert!(init_home());
    assert!(std::fs::is_file(config_file()));
    assert!(std::fs::is_file(schedules_file()));
    assert!(std::fs::is_file(std::path::join(psyche_dir(), "self.md")));
    assert!(std::fs::is_file(std::path::join(psyche_dir(), "persona.md")));
    assert_eq!(config_str("model"), "");
    assert!(upsert_env_key("OPENAI_API_KEY", "sk-test-token"));
    assert!(std::fs::read_to_string(env_file()).unwrap().contains("OPENAI_API_KEY=sk-test-token"));
    assert!(upsert_env_key("OPENAI_API_KEY", ""));
    assert!(!std::fs::read_to_string(env_file()).unwrap().contains("OPENAI_API_KEY="));
    let _ = std::fs::remove_dir_all(tmp);
    std::env::set_var("CARL_HOME", "");
}
