// macOS Seatbelt kernel sandbox profile and bounded command execution.
// Protects Carl's own files, secrets, SSH, AWS, GPG and Keychain from tool runs.

use crate::util;
use crate::config;
use crate::shell;

pub fn available() -> bool {
    if std::env::os() != "macos" {
        return false;
    }
    if util::env_or("CARL_NO_SANDBOX", "") == "1" {
        return false;
    }
    std::fs::is_file("/usr/bin/sandbox-exec")
}

fn sb_escape(s: String) -> String {
    s.replace("\\", "\\\\").replace("\"", "\\\"")
}

pub fn build_profile(workdir: String, home: String, carl_dir: String) -> String {
    let wd = sb_escape(workdir);
    let hm = sb_escape(home);
    let cd = sb_escape(carl_dir);
    format!(
        "(version 1)\n(allow default)\n(deny file-read* file-write*\n  (subpath \"{}\")\n  (subpath \"{}/.ssh\")\n  (subpath \"{}/.aws\")\n  (subpath \"{}/.gnupg\")\n  (subpath \"{}/Library/Keychains\"))\n(deny file-write* (subpath \"{}\"))\n(allow file-write*\n  (subpath \"{}\")\n  (subpath \"/tmp\")\n  (subpath \"/private/tmp\")\n  (subpath \"/var/folders\")\n  (subpath \"/private/var/folders\")\n  (subpath \"/dev/null\"))\n",
        cd, hm, hm, hm, hm, hm, wd
    )
}

// `env` arguments that keep Carl's own secrets, and the state of the turn it runs in, out of a child process.
pub fn scrub_args() -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    for name in "CARL_API_TOKEN,CARL_API_KEY,CARL_TELEGRAM_BOT_TOKEN,CARL_SLACK_BOT_TOKEN,CARL_SLACK_WEBHOOK_URL,CARL_DISCORD_BOT_TOKEN,CARL_DISCORD_WEBHOOK_URL,CARL_APPROVAL_SECRET,CARL_SPAWN_LOCK,CARL_TURN_QUEUE".split(",") {
        args.push("-u");
        args.push(name);
    }
    // The names carl.json gives to Carl's own keys.
    let cfg = config::read_config_text();
    for place in "api.keyEnv,telegram.tokenEnv,slack.appTokenEnv,slack.botTokenEnv,discord.tokenEnv".split(",") {
        let part = place.split(".");
        let name = util::js(util::jsub(cfg.clone(), part[0].clone()), part[1].clone());
        if shell::assignment(format!("{}=", name)) > 0 && !name.contains("+") {
            args.push("-u");
            args.push(name);
        }
    }
    args
}

pub fn run_command(command: String, workdir: String, timeout_ms: i64) -> String {
    let mut cwd = workdir;
    if cwd.is_empty() {
        cwd = std::env::current_dir();
    }
    let mut args = scrub_args();

    let use_sb = available() && !cwd.is_empty();
    if use_sb {
        let prof = build_profile(cwd.clone(), std::env::home_dir(), config::carl_home());
        args.push("/usr/bin/sandbox-exec");
        args.push("-p");
        args.push(prof);
    }
    args.push("/bin/sh");
    args.push("-c");
    args.push(format!("exec /bin/sh -c '{}' </dev/null", command.replace("'", "'\\''")));

    let o = std::process::run_timeout("/usr/bin/env", args, cwd, timeout_ms);
    let mut out = o.stdout_str.clone();
    if !o.stderr_str.is_empty() {
        if !out.is_empty() && !out.ends_with("\n") {
            out = format!("{}\n", out);
        }
        out = format!("{}{}", out, o.stderr_str);
    }
    let cut = util::truncate_utf8(out, 3500);
    let mut error = String::new();
    if !o.ok && o.exit_code <= 0 {
        error = "command timed out or could not start";
    }
    let sb_str = if use_sb { "true" } else { "false" };
    format!(
        "{{\"executed\":true,\"sandboxed\":{},\"exit_code\":{},\"output\":{},\"error\":{}}}",
        sb_str, o.exit_code, util::jq(cut), util::jq(error)
    )
}

#[test]
fn test_seatbelt_profile_denies_secrets() {
    let p = build_profile("/tmp/work", "/var/tmp/example", "/var/tmp/example/.carl");
    assert!(p.contains("(version 1)"));
    assert!(p.contains("/var/tmp/example/.carl"));
    assert!(p.contains("/var/tmp/example/.ssh"));
    assert!(p.contains("/var/tmp/example/.aws"));
    assert!(p.contains("/var/tmp/example/.gnupg"));
    assert!(p.contains("/var/tmp/example/Library/Keychains"));
    assert!(p.contains("/tmp/work"));
}

#[test]
fn test_run_command_detaches_stdin_and_flags_timeout() {
    let ok_res = run_command("test ! -t 0 && echo NO_TTY", "/tmp", 5000);
    assert!(ok_res.contains("NO_TTY"));
    assert!(ok_res.contains("\"exit_code\":0"));
    let t_res = run_command("sleep 2", "/tmp", 150);
    assert!(t_res.contains("command timed out or could not start"));
}
