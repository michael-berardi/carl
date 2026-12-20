// carl-clack: a native, zero-Node build of Carl's gateway core.
// Private, free and neutral: no built-in model or provider choice, no telemetry.
mod util;
mod policy;
mod approvals;
mod runner;
mod telegram;
mod gateway;

fn usage() -> String {
    "carl-clack - native Carl gateway (private, free, neutral)\n\nUsage:\n  carl-clack --version | --help\n  carl-clack doctor [--json]\n  carl-clack policy check <command>\n  carl-clack prompt <text>\n  carl-clack gateway [--host 127.0.0.1] [--port 8787] [--telegram] [--once]\n\nEnvironment:\n  CARL_API_TOKEN            bearer token required on /v1 routes when set\n  CARL_GAUSS_BIN            Gauss runner binary (else gauss-clack or gauss on PATH)\n  CARL_PROVIDER, CARL_MODEL passed to the runner when set; there is no built-in default\n  CARL_GAUSS_ARGS           extra runner arguments, space separated\n  CARL_TELEGRAM_BOT_TOKEN   bot token for --telegram\n  CARL_TELEGRAM_API_BASE    Bot API base URL (default https://api.telegram.org)\n  CARL_ALLOWED_CHAT_IDS     comma-separated chat ids allowed to talk to the bot\n  CARL_STATE_DIR            state directory (default ~/.carl/clack-state)\n  CARL_APPROVAL_TTL_SECS    approval lifetime, 10..3600 (default 300)\n  CARL_HOST, CARL_PORT      gateway bind defaults"
}

fn check_json(name: String, status: String, detail: String) -> String {
    format!("{{\"name\":{},\"status\":{},\"detail\":{}}}", util::jq(name), util::jq(status), util::jq(detail))
}

fn check_runtime() -> String {
    // A known SHA-256 vector proves the linked Clack runtime works.
    let mut rt = "ok";
    if std::crypto::sha256::str("abc") != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" {
        rt = "fail";
    }
    check_json("clack_runtime", rt, format!("{} {}", std::env::os(), std::env::arch()))
}

fn check_gauss() -> String {
    let bin = runner::find_bin();
    if bin.is_empty() {
        return check_json("gauss_binary", "warn", "not found: set CARL_GAUSS_BIN or put gauss-clack or gauss on PATH");
    }
    if std::fs::is_file(bin.clone()) {
        return check_json("gauss_binary", "ok", bin);
    }
    check_json("gauss_binary", "warn", format!("configured but missing: {}", bin))
}

fn check_model() -> String {
    if runner::model().is_empty() {
        return check_json("model_choice", "ok", "not set (the runner's own configuration applies)");
    }
    check_json("model_choice", "ok", "set by the operator")
}

fn check_config() -> String {
    let cfg = util::config_path();
    if std::fs::is_file(cfg.clone()) {
        return check_json("config", "ok", cfg);
    }
    check_json("config", "ok", format!("no config file at {} (environment only)", cfg))
}

fn check_state() -> String {
    let state = util::state_dir();
    let probe = std::path::join(state.clone(), ".doctor-probe");
    let mut state_ok = approvals::init();
    if state_ok {
        if !std::fs::write_atomic(probe.clone(), "ok").is_ok() {
            state_ok = false;
        }
        let _ = std::fs::remove_file(probe);
    }
    if state_ok {
        return check_json("state_dir", "ok", state);
    }
    check_json("state_dir", "fail", format!("not writable: {}", state))
}

fn check_telegram_token() -> String {
    if telegram::token().is_empty() {
        return check_json("telegram_token", "warn", "CARL_TELEGRAM_BOT_TOKEN is not set (needed only for --telegram)");
    }
    check_json("telegram_token", "ok", "present")
}

fn check_allowlist() -> String {
    let allowed = telegram::allowed_count();
    if allowed == 0 {
        return check_json("telegram_allowlist", "warn", "CARL_ALLOWED_CHAT_IDS is empty: every chat is ignored");
    }
    check_json("telegram_allowlist", "ok", format!("{} chat(s) allowed", allowed))
}

fn check_bind() -> String {
    let host = util::env_or("CARL_HOST", "127.0.0.1");
    let has_token = !util::env_or("CARL_API_TOKEN", "").is_empty();
    if util::is_loopback(host.clone()) {
        if has_token {
            return check_json("api_bind", "ok", format!("{} (loopback only, bearer token required)", host));
        }
        return check_json("api_bind", "ok", format!("{} (loopback only)", host));
    }
    if has_token {
        return check_json("api_bind", "warn", format!("{} is reachable from other machines; bearer token required", host));
    }
    check_json("api_bind", "fail", format!("{} without CARL_API_TOKEN: the gateway refuses this bind", host))
}

fn doctor(as_json: bool) -> i64 {
    let mut checks: Vec<String> = Vec::new ();
    checks.push(check_runtime());
    checks.push(check_gauss());
    checks.push(check_model());
    checks.push(check_config());
    checks.push(check_state());
    checks.push(check_telegram_token());
    checks.push(check_allowlist());
    checks.push(check_bind());
    let mut failed = false;
    for c in checks.clone() {
        if util::js(c, "status") == "fail" {
            failed = true;
        }
    }
    if as_json {
        let mut ok = "true";
        if failed {
            ok = "false";
        }
        println!("{{\"ok\":{},\"name\":\"carl-clack\",\"version\":{},\"checks\":[{}]}}", ok, util::jq(util::version()), checks.join(","));
    } else {
        println!("carl-clack {} doctor", util::version());
        for c in checks {
            println!("  [{}] {}: {}", util::js(c.clone(), "status"), util::js(c.clone(), "name"), util::js(c, "detail"));
        }
        if failed {
            println!("result: problems found");
        } else {
            println!("result: ok");
        }
    }
    if failed {
        return 1;
    }
    0
}

fn join_from(args: Vec<String>, start: i64) -> String {
    let mut out = String::new ();
    let mut i: i64 = start;
    while i < (args.len() as i64) {
        if out.is_empty() {
            out = args[i as usize].clone();
        } else {
            out = format!("{} {}", out, args[i as usize]);
        }
        i = i + 1;
    }
    out
}

fn cmd_gateway(args: Vec<String>) -> i64 {
    let mut host = util::env_or("CARL_HOST", "127.0.0.1");
    let mut port = util::env_i64("CARL_PORT", 8787);
    let mut telegram_on = false;
    let mut once = false;
    let n = args.len() as i64;
    let mut i: i64 = 2;
    while i < n {
        let a = args[i as usize].clone();
        if a == "--telegram" {
            telegram_on = true;
        }
        else if a == "--once" {
            once = true;
        }
        else if a == "--host" {
            if i + 1 >= n {
                util::note("--host needs a value");
                return 2;
            }
            host = args[(i + 1) as usize].clone();
            i = i + 1;
        }
        else if a == "--port" {
            if i + 1 >= n {
                util::note("--port needs a value");
                return 2;
            }
            let p = args[(i + 1) as usize].parse_i64();
            if !p.is_ok() {
                util::note("--port must be a number");
                return 2;
            }
            port = p.unwrap();
            i = i + 1;
        }
        else {
            util::note(format!("unknown gateway option: {}", a));
            return 2;
        }
        i = i + 1;
    }
    gateway::serve(host, port, telegram_on, once)
}

fn run_cli() -> i64 {
    let args = std::env::args();
    let n = args.len() as i64;
    if n < 2 {
        println!("{}", usage());
        return 2;
    }
    let cmd = args[1].clone();
    if cmd == "--version" {
        println!("carl-clack {}", util::version());
        return 0;
    }
    if cmd == "-V" {
        println!("carl-clack {}", util::version());
        return 0;
    }
    if cmd == "--help" {
        println!("{}", usage());
        return 0;
    }
    if cmd == "-h" {
        println!("{}", usage());
        return 0;
    }
    if cmd == "help" {
        println!("{}", usage());
        return 0;
    }
    if cmd == "doctor" {
        let mut as_json = false;
        if n > 2 {
            if args[2] == "--json" {
                as_json = true;
            }
        }
        return doctor(as_json);
    }
    if cmd == "policy" {
        let mut valid = false;
        if n > 3 {
            if args[2] == "check" {
                valid = true;
            }
        }
        if !valid {
            util::note("usage: carl-clack policy check <command>");
            return 2;
        }
        println!("{}", policy::classify(join_from(args, 3)));
        return 0;
    }
    if cmd == "prompt" {
        if n < 3 {
            util::note("usage: carl-clack prompt <text>");
            return 2;
        }
        let r = runner::run_prompt(join_from(args, 2), "");
        if util::jtrue(r.clone(), "ok") {
            println!("{}", util::js(r, "text"));
            return 0;
        }
        util::note(util::js(r.clone(), "error"));
        let code = util::ji(r, "exit_code", 1);
        if code <= 0 {
            return 1;
        }
        if code > 255 {
            return 1;
        }
        return code;
    }
    if cmd == "gateway" {
        return cmd_gateway(args);
    }
    util::note(format!("unknown command: {}", cmd));
    eprintln!("{}", usage());
    2
}

fn main() {
    let code = run_cli();
    std::io::flush();
    if code != 0 {
        std::process::exit(code);
    }
}
