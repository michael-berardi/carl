// Native Gauss runner. Carl stays neutral: the provider and the model come only from the
// request, the environment (CARL_PROVIDER, CARL_MODEL) or the operator's config file.
// When none is set, no flag is passed and the Gauss binary applies its own configuration.

fn find_on_path(name: String) -> String {
    let path = util::env_or("PATH", "");
    let mut found = String::new ();
    for dir in path.split(":") {
        if found.is_empty() {
            if !dir.is_empty() {
                let candidate = std::path::join(dir, name.clone());
                if std::fs::is_file(candidate.clone()) {
                    found = candidate;
                }
            }
        }
    }
    found
}

// CARL_GAUSS_BIN wins; otherwise the native runner, then the reference runner, on PATH.
pub fn find_bin() -> String {
    let explicit = util::env_or("CARL_GAUSS_BIN", "");
    if !explicit.is_empty() {
        return explicit;
    }
    let primary = find_on_path("gauss");
    if !primary.is_empty() {
        return primary;
    }
    find_on_path("gauss-clack")
}

fn config_value(key: String) -> String {
    let p = util::config_path();
    if !std::fs::is_file(p.clone()) {
        return "";
    }
    let r = std::fs::read_to_string(p);
    if r.is_err() {
        return "";
    }
    util::js(r.unwrap(), key)
}

pub fn provider() -> String {
    let e = util::env_or("CARL_PROVIDER", "");
    if !e.is_empty() {
        return e;
    }
    config_value("provider")
}

pub fn model() -> String {
    let e = util::env_or("CARL_MODEL", "");
    if !e.is_empty() {
        return e;
    }
    config_value("model")
}

fn fail(message: String, exit_code: i64) -> String {
    format!("{{\"ok\":false,\"text\":\"\",\"error\":{},\"exit_code\":{},\"model\":\"\"}}", util::jq(message), exit_code)
}

// Runs one prompt. `model_override` (from an API request) wins over env and config.
// Returns JSON {"ok":bool,"text":"...","error":"...","exit_code":N,"model":"..."}.
pub fn run_prompt(prompt: String, model_override: String) -> String {
    if prompt.trim().is_empty() {
        return fail("prompt is empty", 2);
    }
    let bin = find_bin();
    if bin.is_empty() {
        return fail("no Gauss runner found: set CARL_GAUSS_BIN or put gauss-clack or gauss on PATH", 127);
    }
    let mut args: Vec<String> = Vec::new ();
    let prov = provider();
    if !prov.is_empty() {
        args.push("--provider");
        args.push(prov);
    }
    let mut chosen = model_override;
    if chosen.is_empty() {
        chosen = model();
    }
    if !chosen.is_empty() {
        args.push("--model");
        args.push(chosen.clone());
    }
    for extra in util::env_or("CARL_GAUSS_ARGS", "").split(" ") {
        if !extra.is_empty() {
            args.push(extra);
        }
    }
    args.push("-p");
    args.push(prompt);
    let timeout_ms = util::clamp_i64(util::env_i64("CARL_GAUSS_TIMEOUT_MS", 300000), 1000, 3600000);
    let o = std::process::run_timeout(bin, args, util::env_or("CARL_WORKDIR", ""), timeout_ms);
    if !o.ok {
        let mut detail = o.stderr_str.trim();
        if detail.is_empty() {
            detail = o.stdout_str.trim();
        }
        if detail.is_empty() {
            detail = "runner timed out or could not start";
        }
        return fail(util::truncate_utf8(detail, 2000), o.exit_code);
    }
    format!("{{\"ok\":true,\"text\":{},\"error\":\"\",\"exit_code\":0,\"model\":{}}}", util::jq(o.stdout_str.trim()), util::jq(chosen))
}

#[test]
fn test_runner_refuses_empty_prompt_and_reports_missing_bin() {
    assert_eq!(util::ji(run_prompt("   ", ""), "exit_code", 0), 2);
    std::env::set_var("CARL_GAUSS_BIN", "/nonexistent/carl-clack-test-runner");
    let r = run_prompt("hello", "");
    assert!(util::jfalse(r, "ok"));
}

pub fn run_conversation(conv_key: String, prompt: String, model_override: String) -> String {
    if conv_key.is_empty() {
        return run_prompt(prompt, model_override);
    }
    let home = util::home_dir();
    let sdir = std::path::join(home, "sessions");
    let _ = std::fs::create_dir_all(sdir.clone());
    let safe = conv_key.replace("/", "_").replace("..", "_");
    let path = std::path::join(sdir, format!("{}.log", safe));
    let mut history = String::new();
    if std::fs::is_file(path.clone()) {
        history = std::fs::read_to_string(path.clone()).unwrap_or("");
    }
    let full = if history.is_empty() {
        prompt.clone()
    } else {
        format!("Previous turns:
{}

Current message:
{}", util::truncate_utf8(history.clone(), 4000), prompt.clone())
    };
    let res = run_prompt(full, model_override);
    if util::jtrue(res.clone(), "ok") {
        let reply = util::js(res.clone(), "text");
        let updated = format!("{}User: {}
Assistant: {}
", history, prompt, reply);
        let _ = util::write_private(path, updated);
    }
    res
}
