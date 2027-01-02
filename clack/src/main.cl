use crate::util;
// Carl — native Clack bot gateway for AI agents (private, free, neutral).
// Single compiled binary, zero Node.js runtime, zero telemetry, zero built-in model defaults.

mod util;
mod config;
mod sandbox;
mod shell;
mod rx;
mod policy;
mod approvals;
mod gate;
mod runner;
mod schedules;
mod psyche;
mod telegram;
mod channels;
mod conversations;
mod portal_assets;
mod portal;
mod update;
mod post;
mod compat;
mod ultravox;
mod work;
mod feedback;
mod hooks;
mod mcpcall;
mod gateway;

fn usage() -> String {
    "carl — native Clack bot gateway for AI agents (private, free, neutral)\n\nUsage:\n  carl gateway [--host 127.0.0.1] [--port 8642] [--telegram] [--once]\n  carl init                     create starter ~/.carl home & psyche files\n  carl setup [--provider P] [--model M] [--non-interactive]\n  carl doctor [--json]          check runtime, gauss, sandbox, config & channels\n  carl status [--json]          inspect live gateway or local state\n  carl ask [-c key] <text>      run one turn through Gauss\n  carl mcp-call <server>/<tool> [json]  trusted MCP server, for the agent of a turn\n  carl prompt [--full]          inspect system prompt, psyche & tool overhead\n  carl policy check <command>   classify a command (allow / confirm / deny)\n  carl send -t <ch>:<id> <text> send via telegram:, slack:, or discord:\n  carl schedules [list|add|run|pause|resume|remove|audit]\n  carl reflect [--pending|--approve ID|--decline ID|--revert ID]\n  carl post [status|dry-run|approve] [draft]\n  carl login [provider] [--api-key KEY]\n  carl logout <provider>\n  carl app [--open]             show or open the local web portal\n  carl update [--check|--json|--rollback]\n  carl --version | --help\n\nEnvironment:\n  CARL_HOME                 home directory (default ~/.carl)\n  CARL_API_TOKEN            bearer token required on /v1 routes when set\n  CARL_GAUSS_BIN            Gauss binary (defaults to `gauss` on PATH)\n  CARL_PROVIDER, CARL_MODEL passed to Gauss when set; no built-in default\n  CARL_TELEGRAM_BOT_TOKEN   Telegram Bot API token for --telegram & send\n  CARL_ALLOWED_CHAT_IDS     comma-separated Telegram chat ids (strict allowlist)\n  CARL_HOST, CARL_PORT      gateway bind defaults (127.0.0.1:8642)"
}

fn check_json(name: String, status: String, detail: String) -> String {
    format!("{{\"name\":{},\"status\":{},\"detail\":{}}}", util::jq(name), util::jq(status), util::jq(detail))
}

fn check_gauss() -> String {
    let gbin = runner::find_bin();
    if gbin.is_empty() {
        return check_json("gauss", "warn", "gauss not found on PATH (set CARL_GAUSS_BIN or install gauss)");
    }
    let mut va: Vec<String> = Vec::new();
    va.push("--version");
    let vo = std::process::run_timeout(gbin.clone(), va, "", 5000);
    let gv = if vo.ok { util::trim(vo.stdout_str) } else { gbin.clone() };
    if !runner::has_gate(gbin.clone()) {
        return check_json("gauss", "fail", runner::no_gate_message(format!("{} ({})", gbin, gv)));
    }
    check_json("gauss", "ok", format!("{} ({})", gbin, gv))
}

fn check_sandbox() -> String {
    if sandbox::available() {
        return check_json("sandbox", "ok", "macOS Seatbelt (/usr/bin/sandbox-exec) ready");
    }
    if std::env::os() == "macos" {
        return check_json("sandbox", "warn", "sandbox disabled (CARL_NO_SANDBOX=1)");
    }
    check_json("sandbox", "ok", "policy guard active (Seatbelt is macOS-only)")
}

fn check_telegram() -> String {
    let tg_tok = telegram::token();
    if tg_tok.is_empty() {
        return check_json("telegram", "warn", "CARL_TELEGRAM_BOT_TOKEN not set");
    }
    let n = telegram::allowed_count();
    if n == 0 {
        return check_json("telegram", "warn", "token set, but CARL_ALLOWED_CHAT_IDS is empty (allows nobody)");
    }
    check_json("telegram", "ok", format!("token set, {} allowed chat id(s)", n))
}

fn doctor(as_json: bool) -> i64 {
    let mut items: Vec<String> = Vec::new();
    let mut failed = false;

    items.push(check_json("runtime", "ok", format!("carl {} (clack native, {}/{})", util::version(), std::env::os(), std::env::arch())));
    let runner_check = check_gauss();
    if util::js(runner_check.clone(), "status") == "fail" { failed = true; }
    items.push(runner_check);
    items.push(check_sandbox());

    let cfg = config::config_file();
    if std::fs::is_file(cfg.clone()) {
        items.push(check_json("config", "ok", cfg));
    } else {
        items.push(check_json("config", "warn", format!("not initialized yet (run `carl init` to create {})", cfg)));
    }

    let prov = runner::provider();
    let modl = runner::model();
    if !prov.is_empty() || !modl.is_empty() {
        items.push(check_json("model", "ok", format!("provider={} model={}", prov, modl)));
    } else {
        items.push(check_json("model", "ok", "unset (neutral: set in carl.json or CARL_PROVIDER/CARL_MODEL)"));
    }

    let st = util::state_dir();
    if std::fs::create_dir_all(st.clone()).is_ok() {
        items.push(check_json("state_dir", "ok", st));
    } else {
        failed = true;
        items.push(check_json("state_dir", "fail", format!("cannot create {}", st)));
    }

    items.push(check_telegram());

    let host = util::env_or("CARL_HOST", "127.0.0.1");
    let api_tok = util::env_or("CARL_API_TOKEN", "");
    if !util::is_loopback(host.clone()) && api_tok.is_empty() {
        failed = true;
        items.push(check_json("api_bind", "fail", format!("non-loopback bind {} requires CARL_API_TOKEN", host)));
    } else if !api_tok.is_empty() {
        items.push(check_json("api_bind", "ok", format!("{} (bearer token configured)", host)));
    } else {
        items.push(check_json("api_bind", "ok", format!("{} (loopback)", host)));
    }

    items.push(check_json("schedules", "ok", format!("{} configured", schedules::count())));

    let wrong = policy::guard_problem();
    if wrong.is_empty() {
        items.push(check_json("guard", "ok", format!("mode {}", if util::js(util::jsub(config::read_config_text(), "guard"), "mode") == "strict" { "strict" } else { "risky" })));
    } else {
        failed = true;
        items.push(check_json("guard", "fail", format!("{}; until it is right, every command of the agent asks", wrong)));
    }

    if as_json {
        let mut arr = "[";
        let mut first = true;
        for it in items {
            if !first { arr = format!("{},", arr); }
            arr = format!("{}{}", arr, it);
            first = false;
        }
        arr = format!("{}]", arr);
        let ok_str = if failed { "false" } else { "true" };
        println!("{{\"ok\":{},\"version\":{},\"checks\":{}}}", ok_str, util::jq(util::version()), arr);
    } else {
        println!("carl {} doctor", util::version());
        for it in items {
            println!("  [{}] {}: {}", util::js(it.clone(), "status"), util::js(it.clone(), "name"), util::js(it, "detail"));
        }
        if failed { println!("result: fail"); } else { println!("result: ok"); }
    }
    if failed { return 1; }
    0
}

fn cmd_status(args: Vec<String>) -> i64 {
    let mut as_json = false;
    for a in args {
        if a == "--json" { as_json = true; }
    }
    let host = util::env_or("CARL_HOST", "127.0.0.1");
    let port = util::env_i64("CARL_PORT", 8642);
    let url = format!("http://{}:{}/health", host, port);
    let r = std::http::request("GET", url.clone(), "", "", 1500);
    // A Carl 1.0.x gateway wants its API key for every request, also this one: its refusal shows that it runs.
    let running = r.ok && ((r.status == 200 && r.body.contains("\"name\":\"carl\"")) || (r.status == 401 && r.body.contains("wrong bearer key")));
    let pending = approvals::pending_count();
    let scheds = schedules::count();
    let sb = if sandbox::available() { "true" } else { "false" };

    if as_json {
        let run_s = if running { "true" } else { "false" };
        println!(
            "{{\"ok\":true,\"version\":{},\"gateway_running\":{},\"gateway_url\":{},\"pending_approvals\":{},\"schedules\":{},\"sandbox\":{}}}",
            util::jq(util::version()), run_s, util::jq(url), pending, scheds, sb
        );
    } else {
        println!("carl {} (native Clack)", util::version());
        println!("  gateway:   {} ({})", if running { "running" } else { "stopped" }, url);
        println!("  home:      {}", config::carl_home());
        println!("  sandbox:   {}", if sandbox::available() { "Seatbelt ready" } else { "policy guard" });
        println!("  schedules: {}", scheds);
        println!("  approvals: {} pending", pending);
    }
    0
}

fn join_from(args: Vec<String>, start: i64) -> String {
    let mut out = String::new();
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

fn cmd_ask(args: Vec<String>) -> i64 {
    let n = args.len() as i64;
    let mut conv = String::new();
    let mut text = String::new();
    let mut i: i64 = 2;
    while i < n {
        let a = args[i as usize].clone();
        if (a == "-c" || a == "--conversation") && i + 1 < n {
            conv = args[(i + 1) as usize].clone();
            i = i + 1;
        } else if a == "--" {
            let rest = join_from(args.clone(), i + 1);
            if text.is_empty() { text = rest; } else if !rest.is_empty() { text = format!("{} {}", text, rest); }
            break;
        } else {
            if text.is_empty() { text = a; } else { text = format!("{} {}", text, a); }
        }
        i = i + 1;
    }
    if text.is_empty() {
        util::note("usage: carl ask [-c key] <text>");
        return 2;
    }
    let r = runner::run_conversation(conv, text, "");
    if util::jtrue(r.clone(), "ok") {
        println!("{}", util::js(r, "text"));
        return 0;
    }
    util::note(util::js(r.clone(), "error"));
    let code = util::ji(r, "exit_code", 1);
    if code <= 0 || code > 255 { return 1; }
    code
}

fn cmd_gateway(args: Vec<String>) -> i64 {
    let mut host = config::api_host();
    let mut port = config::api_port();
    let mut telegram_on = config::telegram_enabled();
    let mut once = false;
    let n = args.len() as i64;
    let mut i: i64 = 2;
    while i < n {
        let a = args[i as usize].clone();
        if a == "--telegram" {
            telegram_on = true;
        } else if a == "--once" {
            once = true;
        } else if a == "--verbose" || a == "-v" {
            // accepted for CLI parity
        } else if a == "--host" {
            if i + 1 >= n { util::note("--host needs a value"); return 2; }
            host = args[(i + 1) as usize].clone();
            i = i + 1;
        } else if a == "--port" {
            if i + 1 >= n { util::note("--port needs a value"); return 2; }
            let p = args[(i + 1) as usize].parse_i64();
            if !p.is_ok() { util::note("--port must be a number"); return 2; }
            port = p.unwrap();
            i = i + 1;
        } else {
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
    // Called by Gauss before each command of the agent. It needs none of the settings or secrets loaded below.
    if n > 1 && args[1] == "tool-gate" {
        return gate::cmd_gate(args);
    }
    // Run by the agent; it only leaves a request for the Carl process of its turn.
    if n > 1 && args[1] == "mcp-call" {
        return mcpcall::cmd_mcp_call(args);
    }
    config::load_env_file();
    // Process-local handles and PID cache belong to this process alone; values inherited from another Carl name nothing here.
    std::env::set_var("CARL_SPAWN_LOCK", format!("{}", std::sync::mutex_new()));
    std::env::set_var("CARL_TURN_QUEUE", "");
    std::env::set_var("CARL_SELF_PID", "");
    std::env::set_var("CARL_SCHED_PID", "");
    std::env::set_var("CARL_SCHED_LOCK", "");
    std::env::set_var("CARL_SCHED_QUEUE", "");
    std::env::set_var("CARL_INTAKE_QUEUE", "");
    if n < 2 {
        println!("{}", usage());
        return 2;
    }
    let cmd = args[1].clone();
    if cmd == "--version" || cmd == "-V" || cmd == "version" {
        println!("carl {}", util::version());
        return 0;
    }
    if cmd == "--help" || cmd == "-h" || cmd == "help" {
        println!("{}", usage());
        return 0;
    }
    if cmd == "init" { return config::cmd_init(); }
    if cmd == "setup" { return config::cmd_setup(args); }
    if cmd == "login" { return config::cmd_login(args); }
    if cmd == "logout" { return config::cmd_logout(args); }
    if cmd == "doctor" {
        let mut as_json = false;
        if n > 2 && args[2] == "--json" { as_json = true; }
        return doctor(as_json);
    }
    if cmd == "status" { return cmd_status(args); }
    if cmd == "ask" { return cmd_ask(args); }
    if cmd == "prompt" {
        // If `carl prompt` or `carl prompt --full`, inspect system prompt; if text given, run one turn for backward compat
        if n == 2 || (n == 3 && args[2] == "--full") {
            return psyche::cmd_prompt(args);
        }
        return cmd_ask(args);
    }
    if cmd == "policy" {
        if n <= 3 || args[2] != "check" {
            util::note("usage: carl policy check <command>");
            return 2;
        }
        println!("{}", policy::classify(join_from(args, 3)));
        return 0;
    }
    if cmd == "send" { return channels::cmd_send(args); }
    if cmd == "schedules" { return schedules::cmd_schedules(args); }
    if cmd == "reflect" { return psyche::cmd_reflect(args); }
    if cmd == "post" { return post::cmd_post(args); }
    if cmd == "app" { return portal::cmd_app(args); }
    if cmd == "update" { return update::cmd_update(args); }
    if cmd == "gateway" { return cmd_gateway(args); }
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
