// Native Gauss runner. Carl stays neutral: the provider and the model come only from the
// request, the environment (CARL_PROVIDER, CARL_MODEL) or the operator's config file.
// When none is set, no flag is passed and the Gauss binary applies its own configuration.
//
// Gauss asks Carl (gate.cl) before every command the agent runs, so a turn watches for questions while Gauss works.

use crate::util;
use crate::gate;
use crate::sandbox;
use crate::portal;
use crate::config;
use crate::mcpcall;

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

// The absolute path of this program, which Gauss calls as the gate. "" when it cannot be told.
fn self_bin() -> String {
    let args = std::env::args();
    let me = if args.len() > 0 { args[0].clone() } else { String::new () };
    if me.starts_with("/") {
        return me;
    }
    if me.contains("/") {
        return std::path::join(std::env::current_dir(), me);
    }
    let found = find_on_path(me);
    if found.is_empty() || found.starts_with("/") {
        return found;
    }
    std::path::join(std::env::current_dir(), found)
}

// Whether this Gauss asks a gate before it runs a command. One that does not may ignore the option without a word and run
// everything, so it must say that it knows it.
pub fn has_gate(bin: String) -> bool {
    let mut args: Vec<String> = Vec::new ();
    args.push("--help");
    let o = std::process::run_timeout(bin, args, "", 20000);
    o.ok && o.stdout_str.contains("--tool-gate")
}

pub fn no_gate_message(bin: String) -> String {
    format!("{} cannot ask Carl before it runs a command (it has no --tool-gate), so Carl does not start it. Update Gauss.", bin)
}

pub fn spawn_lock(on: bool) {
    let lock = util::env_i64("CARL_SPAWN_LOCK", -1);
    if lock < 0 {
        return;
    }
    if on { std::sync::mutex_lock(lock); } else { std::sync::mutex_unlock(lock); }
}

// Runs the command line `args` and answers the agent's questions until it ends. Returns {"code","out","err","late"}.
fn run_watched(args: Vec<String>, dir: String, timeout_ms: i64, channel: String, target: String, fd: i64) -> String {
    let out = std::path::join(dir.clone(), "out");
    let err = std::path::join(dir.clone(), "err");
    let code_file = std::path::join(dir.clone(), "code");
    let mut argv: Vec<String> = Vec::new ();
    argv.push("-c");
    argv.push("printf '%s %s' $$ $PPID >\"$4.tmp\" && mv -f \"$4.tmp\" \"$4\" || exit 1; out=$1; err=$2; code=$3; shift 4; \"$@\" </dev/null >\"$out\" 2>\"$err\"; c=$?; printf %s \"$c\" >\"$code.tmp\" && mv -f \"$code.tmp\" \"$code\"");
    argv.push("carl");
    argv.push(out.clone());
    argv.push(err.clone());
    argv.push(code_file.clone());
    argv.push(std::path::join(dir.clone(), "pid"));
    for a in args {
        argv.push(a);
    }
    spawn_lock(true);
    let h = std::process::pipe_spawn("/bin/sh", argv, util::env_or("CARL_WORKDIR", ""));
    if h > 0 {
        std::process::pipe_close_stdin(h);
    }
    spawn_lock(false);
    if h <= 0 {
        gate::close_run(dir, Vec::new ());
        return "{\"code\":-1,\"out\":\"\",\"err\":\"the runner could not start\",\"late\":false}";
    }
    let mut open: Vec<String> = Vec::new ();
    let mut worked: i64 = 0;
    let mut last = std::time::monotonic_ns() / 1000000;
    let mut beaten = last;
    let mut told = last;
    let mut late = false;
    let mut lost = false;
    let mut halted = false;
    while !std::fs::exists(code_file.clone()) {
        let now = std::time::monotonic_ns() / 1000000;
        // The time the user takes to answer is not the agent's.
        if open.len() == 0 {
            worked = worked + (now - last);
        }
        last = now;
        if worked >= timeout_ms {
            late = true;
            break;
        }
        // Without its folder the turn can neither ask nor say that it ended.
        if !std::fs::is_dir(dir.clone()) {
            lost = true;
            break;
        }
        if gate::stopped(dir.clone()) {
            halted = true;
            break;
        }
        if now - beaten >= 2000 {
            let _ = gate::beat(dir.clone());
            beaten = now;
        }
        if channel == "web" && now - told >= 15000 {
            portal::keep_alive(fd);
            told = now;
        }
        mcpcall::serve(dir.clone(), !channel.is_empty());
        if !channel.is_empty() {
            open = gate::pump(dir.clone(), channel.clone(), target.clone(), fd, open);
        }
        std::time::sleep_ms(30);
    }
    if late || halted {
        gate::end_agent(dir.clone());
    }
    spawn_lock(true);
    if late || lost || halted {
        std::process::pipe_kill(h);
    } else {
        let _ = std::process::pipe_wait(h);
    }
    spawn_lock(false);
    let code = if halted { -1 } else { util::trim(std::fs::read_to_string(code_file).unwrap_or("-1")).parse_i64().unwrap_or(-1) };
    let text = std::fs::read_to_string(out).unwrap_or("");
    let mut detail = std::fs::read_to_string(err).unwrap_or("");
    if lost {
        detail = "the folder of this turn disappeared, so the agent was stopped";
    }
    if halted {
        detail = "stopped";
    }
    gate::close_run(dir, open);
    let was_late = if late { "true" } else { "false" };
    format!("{{\"code\":{},\"out\":{},\"err\":{},\"late\":{}}}", code, util::jq(text), util::jq(detail), was_late)
}

// Runs one prompt with nobody to ask: the API, schedules and the command line. A command that needs approval is refused.
// `model_override` (from an API request) wins over env and config.
// Returns JSON {"ok":bool,"text":"...","error":"...","exit_code":N,"model":"..."}.
pub fn run_prompt(prompt: String, model_override: String) -> String {
    run_turn(prompt, model_override, "", "", -1)
}

fn run_turn_single(prompt: String, chosen: String, channel: String, target: String, fd: i64) -> String {
    let bin = find_bin();
    if bin.is_empty() {
        return fail("no Gauss runner found: set CARL_GAUSS_BIN or put gauss-clack or gauss on PATH", 127);
    }
    let me = self_bin();
    if me.is_empty() {
        return fail("Carl cannot find its own program, which has to judge the agent's commands", 126);
    }
    if !has_gate(bin.clone()) {
        return fail(no_gate_message(bin), 126);
    }
    let dir = gate::open_run(channel.clone(), target.clone());
    if dir.is_empty() {
        return fail(format!("state directory is not writable: {}", util::state_dir()), 1);
    }
    // Neither the agent nor its commands get Carl's secrets: with them it could answer its own questions.
    let mut args: Vec<String> = Vec::new ();
    args.push("/usr/bin/env");
    for a in sandbox::scrub_args() {
        args.push(a);
    }
    // Gauss may work in another folder, and the gate has to find the same files from there.
    for name in "CARL_HOME,CARL_STATE_DIR,CARL_CONFIG".split(",") {
        let p = util::env_or(name.clone(), "");
        if !p.is_empty() && !p.starts_with("/") {
            args.push(format!("{}={}", name, std::path::join(std::env::current_dir(), p)));
        }
    }
    args.push(bin);
    let prov = provider();
    if !prov.is_empty() && !chosen.contains("/") {
        args.push("--provider");
        args.push(prov);
    }
    if !chosen.is_empty() {
        args.push("--model");
        args.push(chosen.clone());
    }
    let think = config::thinking();
    if !think.is_empty() {
        args.push("--thinking");
        args.push(think);
    }
    let cdirs = config::claude_config_dirs();
    if cdirs.len() > 0 {
        let mut joined = String::new();
        for d in cdirs {
            joined = if joined.is_empty() { d } else { format!("{},{}", joined, d) };
        }
        args.push("--config-dir");
        args.push(joined);
    }
    for extra in util::env_or("CARL_GAUSS_ARGS", "").split(" ") {
        if !extra.is_empty() {
            args.push(extra);
        }
    }
    // Prepend configured contextFiles and matching modelGuidance when present.
    let mut full_prompt = String::new();
    for cf in config::context_files() {
        if std::fs::is_file(cf.clone()) {
            let txt = util::trim(std::fs::read_to_string(cf).unwrap_or(""));
            if !txt.is_empty() {
                full_prompt = if full_prompt.is_empty() { txt } else { format!("{}\n\n{}", full_prompt, txt) };
            }
        }
    }
    let guidance = config::model_guidance_for(chosen.clone());
    if !guidance.is_empty() {
        full_prompt = if full_prompt.is_empty() { guidance } else { format!("{}\n\n{}", full_prompt, guidance) };
    }
    let reach = mcpcall::guidance(me.clone());
    if !reach.is_empty() {
        full_prompt = if full_prompt.is_empty() { reach } else { format!("{}\n\n{}", full_prompt, reach) };
    }
    if full_prompt.is_empty() {
        full_prompt = prompt;
    } else {
        full_prompt = format!("{}\n\n{}", full_prompt, prompt);
    }
    // After CARL_GAUSS_ARGS, so nothing there can replace it.
    args.push("--tool-gate");
    args.push(me);
    args.push("-p");
    args.push(full_prompt);
    let timeout_ms = util::clamp_i64(util::env_i64("CARL_GAUSS_TIMEOUT_MS", 300000), 1000, 3600000);
    let o = run_watched(args, dir, timeout_ms, channel, target, fd);
    let code = util::ji(o.clone(), "code", -1);
    if code != 0 {
        let mut detail = util::trim(util::js(o.clone(), "err"));
        if detail.is_empty() {
            detail = util::trim(util::js(o.clone(), "out"));
        }
        if util::jtrue(o, "late") {
            detail = util::trim(format!("the agent worked longer than {} s and was stopped. {}", timeout_ms / 1000, detail));
        }
        if detail.is_empty() {
            detail = "runner timed out or could not start";
        }
        return fail(util::truncate_utf8(detail, 2000), code);
    }
    format!("{{\"ok\":true,\"text\":{},\"error\":\"\",\"exit_code\":0,\"model\":{}}}", util::jq(util::trim(util::js(o, "out"))), util::jq(chosen))
}

// The same where someone can answer: channel "telegram" with a chat id, or "web" with a conversation and its open stream.
pub fn run_turn(prompt: String, model_override: String, channel: String, target: String, fd: i64) -> String {
    if util::trim(prompt.clone()).is_empty() {
        return fail("prompt is empty", 2);
    }
    let primary = if !model_override.is_empty() { model_override.clone() } else { model() };
    let res = run_turn_single(prompt.clone(), primary.clone(), channel.clone(), target.clone(), fd);
    if util::jtrue(res.clone(), "ok") || !model_override.is_empty() {
        return res;
    }
    // Do not retry if the user explicitly stopped the turn or runner binary is missing/un-gated.
    let err = util::js(res.clone(), "error");
    let code = util::ji(res.clone(), "exit_code", 1);
    if err == "stopped" || code == 126 || code == 127 {
        return res;
    }
    let fb_arr = config::fallbacks_json();
    let n = util::jarr_len(fb_arr.clone());
    let mut i: i64 = 0;
    while i < n {
        let parsed = std::json::parse(util::jarr_item(fb_arr.clone(), i));
        if parsed.is_ok() {
            let j: Json = parsed.unwrap();
            if j.is_str() {
                let fm = util::trim(j.as_str());
                if !fm.is_empty() && fm != primary {
                    let fb_res = run_turn_single(prompt.clone(), fm, channel.clone(), target.clone(), fd);
                    if util::jtrue(fb_res.clone(), "ok") {
                        return fb_res;
                    }
                    if util::js(fb_res, "error") == "stopped" {
                        return res;
                    }
                }
            }
        }
        i = i + 1;
    }
    res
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
