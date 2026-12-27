// Judges every shell command the agent wants to run, before it runs.
//
// Carl starts Gauss with `--tool-gate <this program>`. Before each Bash command Gauss calls
//
//   carl tool-gate bash <command> <cwd>
//
// and runs the command only when that exits 0. Whatever it printed instead is what the model reads. Everything that goes
// wrong here (no answer, no Carl, a broken file) is a refusal.
//
// A command that needs a tap is a question for the Carl process that started the turn: it holds the approval secret and the
// chat, and neither may reach the agent. The two sides meet in a private folder of the turn, <state>/agent-runs/<id>:
//
//   turn           who can answer: {"channel","target"}; the channel is empty for a turn with nobody to ask
//   pid            the process Gauss runs under, and Carl's own. The gate finds its turn by looking for that process among its
//                  own ancestors, so nothing in the environment of a command names the folder
//   key            random, new for each turn
//   beat           rewritten by the turn while it lives
//   <n>.ask        written by the gate: {"command","cwd"}
//   <n>.answer     written by the turn: {"allow","reason","mac"}; the mac covers the question, the command and the answer
//   stop           somebody pressed Stop
//
// An answer without the right mac is a refusal. The key is a file, because the gate runs as the same user as the commands it
// judges: policy.cl asks before any command that names Carl's state folder and refuses to write there, but a program that is
// allowed to run (a script, npm test) could read the key. Only a sandbox could stop that.

use crate::util;
use crate::policy;
use crate::approvals;
use crate::telegram;
use crate::portal;
use crate::sandbox;

// How long the gate goes on without a sign of life from the turn.
const SILENCE_MS: i64 = 90000;
const REFUSED: i64 = 3;

fn mono_ms() -> i64 {
    std::time::monotonic_ns() / 1000000
}

fn refuse(reason: String) -> i64 {
    println!("{}", reason);
    REFUSED
}

fn runs_dir() -> String {
    let dir = std::path::join(util::state_dir(), "agent-runs");
    if dir.starts_with("/") {
        return dir;
    }
    std::path::join(std::env::current_dir(), dir)
}

// ---- The gate: runs as a child of Gauss ----

// Ties an answer to its question, its command and the turn's key.
fn mac(dir: String, id: String, command: String, allow: bool, reason: String) -> String {
    let key = util::trim(std::fs::read_to_string(std::path::join(dir, "key")).unwrap_or(""));
    if (key.len() as i64) < 64 {
        return "";
    }
    let said = if allow { "allow" } else { "refuse" };
    let body = std::crypto::sha256::str(format!("{}|{}|{}|{}|{}", key, id, said, std::crypto::sha256::str(command), reason));
    std::crypto::sha256::str(format!("carl-answer-v1|{}|{}", key, body))
}

// The folder of the turn this process belongs to; "" when it belongs to none.
pub fn own_run() -> String {
    let mut args: Vec<String> = Vec::new ();
    args.push("-c");
    args.push("PATH=/usr/bin:/bin; ps -axo pid=,ppid= | awk -v p=$PPID '{a[$1]=$2} END {while (p > 1 && n++ < 200) {print p; p = a[p]}}'");
    let o = std::process::run_timeout("/bin/sh", args, "", 10000);
    let names = std::fs::read_dir(runs_dir());
    if !o.ok || names.is_err() {
        return "";
    }
    let runs = names.unwrap();
    // The nearest ancestor first: a Carl the agent itself started has nobody to ask.
    for pid in o.stdout_str.split("\n") {
        for name in runs.clone() {
            let dir = std::path::join(runs_dir(), name);
            let owner = util::trim(std::fs::read_to_string(std::path::join(dir.clone(), "pid")).unwrap_or(""));
            if !util::trim(pid.clone()).is_empty() && owner.starts_with(format!("{} ", util::trim(pid.clone()))) {
                return dir;
            }
        }
    }
    ""
}

fn answer_for(dir: String, id: String, command: String) -> String {
    let path = std::path::join(dir.clone(), format!("{}.answer", id));
    let r = std::fs::read_to_string(path.clone());
    if r.is_err() {
        return "";
    }
    let _ = std::fs::remove_file(path);
    let answer = r.unwrap();
    let expect = mac(dir, id, command, util::jtrue(answer.clone(), "allow"), util::js(answer.clone(), "reason"));
    if expect.is_empty() || !util::ct_eq(expect, util::js(answer.clone(), "mac")) {
        return "{\"allow\":false,\"reason\":\"The answer Carl got was not given by Carl for this command, so it was not run.\"}";
    }
    answer
}

pub fn cmd_gate(args: Vec<String>) -> i64 {
    if (args.len() as i64) < 4 || args[2] != "bash" {
        return refuse("Carl can judge only shell commands, so this was not run.");
    }
    let command = args[3].clone();
    let cwd = if args.len() > 4 { args[4].clone() } else { String::new () };
    let verdict = policy::classify_in(command.clone(), cwd.clone());
    let decision = util::js(verdict.clone(), "decision");
    let reason = util::js(verdict, "reason");
    if decision == "allow" {
        return 0;
    }
    if reason.starts_with("command longer than") {
        return refuse(format!("Carl does not run this: {}, too long to judge. Split it into shorter commands.", reason));
    }
    if decision != "confirm" {
        return refuse(format!("Carl never runs this ({}), and nobody can approve it. Do not try to get the same effect another way; tell the user.", reason));
    }
    let dir = own_run();
    if dir.is_empty() || util::js(std::fs::read_to_string(std::path::join(dir.clone(), "turn")).unwrap_or(""), "channel").is_empty() {
        return refuse(format!("This needs the user's approval ({}), and nobody can be asked during this run. Do not try to get the same effect another way; say what you would have run.", reason));
    }
    let id = approvals::random_hex().slice(0, 20);
    let ask = std::path::join(dir.clone(), format!("{}.ask", id));
    let beat = std::path::join(dir.clone(), "beat");
    if !std::fs::is_file(beat.clone()) || !util::write_private(ask.clone(), format!("{{\"command\":{},\"cwd\":{}}}", util::jq(command.clone()), util::jq(cwd))) {
        return refuse(format!("This needs the user's approval ({}), and Carl could not be reached to ask for it.", reason));
    }
    let mut seen = String::new ();
    let mut since = mono_ms();
    while true {
        let answer = answer_for(dir.clone(), id.clone(), command.clone());
        if !answer.is_empty() {
            if util::jtrue(answer.clone(), "allow") {
                return 0;
            }
            return refuse(util::js(answer, "reason"));
        }
        let now = std::fs::read_to_string(beat.clone()).unwrap_or("");
        if !now.is_empty() && now != seen {
            seen = now;
            since = mono_ms();
        } else if now.is_empty() || mono_ms() - since > SILENCE_MS {
            break;
        }
        std::time::sleep_ms(100);
    }
    let _ = std::fs::remove_file(ask);
    refuse(format!("This needs the user's approval ({}), and Carl stopped before it was given.", reason))
}

// ---- The turn: runs in the Carl process that started Gauss ----

// A private folder for the questions and the output of one turn; "" when it cannot be made.
pub fn open_run(channel: String, target: String) -> String {
    let dir = std::path::join(runs_dir(), approvals::random_hex().slice(0, 20));
    if !std::fs::create_dir_all(dir.clone()).is_ok() {
        return "";
    }
    let mut args: Vec<String> = Vec::new ();
    args.push("700");
    args.push(dir.clone());
    if !std::process::run("/bin/chmod", args, ".").ok {
        return "";
    }
    let turn = format!("{{\"channel\":{},\"target\":{}}}", util::jq(channel), util::jq(target));
    if !beat(dir.clone()) || !util::write_private(std::path::join(dir.clone(), "key"), approvals::random_hex()) || !util::write_private(std::path::join(dir.clone(), "turn"), turn) {
        return "";
    }
    dir
}

// Ends every turn of one conversation. Returns how many there were.
pub fn stop(channel: String, target: String) -> i64 {
    let names = std::fs::read_dir(runs_dir());
    if names.is_err() {
        return 0;
    }
    let mut n: i64 = 0;
    for name in names.unwrap() {
        let dir = std::path::join(runs_dir(), name);
        let turn = std::fs::read_to_string(std::path::join(dir.clone(), "turn")).unwrap_or("");
        if util::js(turn.clone(), "channel") == channel && util::js(turn, "target") == target && std::fs::write_atomic(std::path::join(dir, "stop"), "1").is_ok() {
            n = n + 1;
        }
    }
    n
}

pub fn stopped(dir: String) -> bool {
    std::fs::exists(std::path::join(dir, "stop"))
}

// Ends Gauss and everything it started, also what moved to a process group of its own. The process named in the folder must
// still be the one that was started for it: its command line names the folder.
pub fn end_agent(dir: String) {
    let owner = util::trim(std::fs::read_to_string(std::path::join(dir.clone(), "pid")).unwrap_or("")).split(" ");
    if owner.len() < 2 || owner[0].parse_i64().unwrap_or(0) < 2 {
        return;
    }
    let mut args: Vec<String> = Vec::new ();
    args.push("-c");
    args.push("PATH=/usr/bin:/bin; case \"$(ps -ww -o command= -p \"$1\")\" in *\"$2\"*) ;; *) exit 0 ;; esac; tree() { ps -axo pid=,ppid= | awk -v r=\"$1\" '{k[$2] = k[$2] \" \" $1} function w(p,  a, n, i) {print p; n = split(k[p], a, \" \"); for (i = 1; i <= n; i++) w(a[i])} END {w(r)}'; }; all=$(tree \"$1\"); kill -TERM $all 2>/dev/null; for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 $all 2>/dev/null || exit 0; sleep 0.1; done; kill -KILL $all 2>/dev/null; exit 0");
    args.push("carl");
    args.push(owner[0].clone());
    args.push(dir);
    let _ = std::process::run_timeout("/bin/sh", args, "", 10000);
}

pub fn beat(dir: String) -> bool {
    std::fs::write_atomic(std::path::join(dir, "beat"), format!("{}", std::time::unix_ms())).is_ok()
}

fn answer(dir: String, id: String, command: String, allow: bool, reason: String) {
    let yes = if allow { "true" } else { "false" };
    let proof = mac(dir.clone(), id.clone(), command, allow, reason.clone());
    let body = format!("{{\"allow\":{},\"reason\":{},\"mac\":{}}}", yes, util::jq(reason), util::jq(proof));
    let _ = util::write_private(std::path::join(dir, format!("{}.answer", id)), body);
}

// Puts one question to the user. Returns the open question as JSON, or "" when it was answered here (with a refusal).
fn ask_user(dir: String, id: String, command: String, cwd: String, channel: String, target: String, fd: i64) -> String {
    if std::fs::exists(std::path::join(dir.clone(), "unanswered")) {
        answer(dir, id, command, false, "This needs the user's approval, and the user did not answer the last question. Stop here and say what is waiting for approval.");
        return "";
    }
    let subject = if channel == "web" { format!("web/{}", target) } else { target.clone() };
    let req = approvals::request_agent_approval(subject, command.clone(), cwd, util::env_i64("CARL_APPROVAL_TTL_SECS", approvals::DEFAULT_TTL));
    if util::js(req.clone(), "status") != "pending" {
        answer(dir, id, command, false, format!("This needs the user's approval, and Carl could not ask for it: {}.", util::js(req, "error")));
        return "";
    }
    let approval = util::js(req.clone(), "approval_id");
    let mut asked = false;
    if channel == "telegram" {
        asked = telegram::ask_for_agent(target, req.clone());
    }
    if channel == "web" {
        asked = portal::offer_approval(fd, req.clone());
    }
    if !asked {
        approvals::withdraw(approval);
        answer(dir, id, command, false, "This needs the user's approval, and Carl could not deliver the question. It was not run.");
        return "";
    }
    format!("{{\"id\":{},\"approval\":{},\"command\":{}}}", util::jq(id), util::jq(approval), util::jq(command))
}

// Takes new questions and passes on the answers that arrived. Returns the questions still open.
pub fn pump(dir: String, channel: String, target: String, fd: i64, open: Vec<String>) -> Vec<String> {
    let mut still: Vec<String> = Vec::new ();
    for q in open {
        let approval = util::js(q.clone(), "approval");
        let status = approvals::outcome(approval.clone());
        if status == "pending" {
            still.push(q);
        } else {
            let id = util::js(q.clone(), "id");
            let command = util::js(q, "command");
            if status == "approved" {
                answer(dir.clone(), id, command, true, "");
            } else if status == "denied" {
                answer(dir.clone(), id, command, false, "The user denied this command. Do not run it, and do not try to get the same effect another way.");
            } else {
                approvals::withdraw(approval.clone());
                let _ = std::fs::write_atomic(std::path::join(dir.clone(), "unanswered"), "1");
                answer(dir.clone(), id, command, false, "This needs the user's approval, and nobody answered in time. It was not run.");
            }
            if channel == "web" {
                portal::approval_closed(fd, approval, status);
            }
        }
    }
    let names = std::fs::read_dir(dir.clone());
    if names.is_err() {
        return still;
    }
    for name in names.unwrap() {
        if name.ends_with(".ask") {
            let path = std::path::join(dir.clone(), name.clone());
            let r = std::fs::read_to_string(path.clone());
            let _ = std::fs::remove_file(path);
            let id = name.slice(0, (name.len() as i64) - 4);
            if r.is_ok() && util::is_hex_id(id.clone()) {
                let asked = r.unwrap();
                let q = ask_user(dir.clone(), id, util::js(asked.clone(), "command"), util::js(asked, "cwd"), channel.clone(), target.clone(), fd);
                if !q.is_empty() {
                    still.push(q);
                }
            }
        }
    }
    still
}

// Ends a turn: open questions are taken back, so a late tap approves nothing, and the folder goes. A gate still waiting in it
// finds no sign of life and refuses.
pub fn close_run(dir: String, open: Vec<String>) {
    for q in open {
        approvals::withdraw(util::js(q, "approval"));
    }
    let _ = std::fs::remove_dir_all(dir);
}

// Is the Carl that owns this folder still at work? A process id alone may belong to another program by now.
fn owned(dir: String) -> bool {
    let last = util::trim(std::fs::read_to_string(std::path::join(dir.clone(), "beat")).unwrap_or("0")).parse_i64().unwrap_or(0);
    if std::time::unix_ms() - last > 60000 {
        return false;
    }
    let owner = util::trim(std::fs::read_to_string(std::path::join(dir, "pid")).unwrap_or("")).split(" ");
    if owner.len() < 2 {
        return false;
    }
    let mut args: Vec<String> = Vec::new ();
    args.push("-o");
    args.push("pid=");
    args.push("-p");
    args.push(owner[1].clone());
    util::trim(std::process::run_timeout("/bin/ps", args, "", 5000).stdout_str) == owner[1]
}

// When the gateway starts: the turns of one that crashed are over, so their agents, questions and folders go. A turn of a
// Carl that still runs (carl ask) stays.
pub fn sweep() {
    let mut alive = false;
    let names = std::fs::read_dir(runs_dir());
    if names.is_ok() {
        for name in names.unwrap() {
            let dir = std::path::join(runs_dir(), name);
            if owned(dir.clone()) {
                alive = true;
            } else {
                end_agent(dir.clone());
                let _ = std::fs::remove_dir_all(dir);
            }
        }
    }
    if alive {
        util::note("another Carl is running a turn with this state folder; its folder was left alone");
    }
    let left = approvals::agent_pending("");
    let mut i: i64 = 0;
    while i < util::jarr_len(left.clone()) {
        approvals::withdraw(util::js(util::jarr_item(left.clone(), i), "id"));
        i = i + 1;
    }
}

fn gate_args(command: String) -> Vec<String> {
    let mut args: Vec<String> = Vec::new ();
    args.push("carl");
    args.push("tool-gate");
    args.push("bash");
    args.push(command);
    args.push("/");
    args
}

#[test]
fn test_gate_refuses_whatever_nobody_approved() {
    let dir = std::path::join(std::env::temp_dir(), format!("carl-gate-{}", std::time::monotonic_ns()));
    std::env::set_var("CARL_STATE_DIR", dir.clone());
    std::env::set_var("CARL_HOME", std::path::join(dir.clone(), "home"));
    assert_eq!(cmd_gate(gate_args("ls -la")), 0);
    assert_eq!(cmd_gate(gate_args("npm test")), 0);
    assert_eq!(cmd_gate(gate_args("rm -rf /")), REFUSED);
    assert_eq!(cmd_gate(gate_args(format!("echo {}", " aaaaaaaa".replace("a", "aaaaaaaaaaaaaaaa").replace("a", "aaaaaaaaaaaaaaaa").replace("a", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")))), REFUSED);
    assert_eq!(cmd_gate(gate_args("rm -rf myapp/build")), REFUSED);
    let mut short: Vec<String> = Vec::new ();
    short.push("carl");
    short.push("tool-gate");
    assert_eq!(cmd_gate(short), REFUSED);

    // An answer counts only with the turn's key, for the question and the command it was given for.
    let run = open_run("web", "web:main");
    assert!(!run.is_empty());
    let file = std::path::join(run.clone(), "aaaaaaaaaa.answer");
    answer(run.clone(), "aaaaaaaaaa", "rm a", true, "");
    let good = std::fs::read_to_string(file.clone()).unwrap();
    assert!(util::jtrue(answer_for(run.clone(), "aaaaaaaaaa", "rm a"), "allow"));
    assert!(std::fs::write_atomic(file.clone(), good.clone()).is_ok());
    assert!(util::jfalse(answer_for(run.clone(), "aaaaaaaaaa", "rm b"), "allow"));
    assert!(std::fs::write_atomic(std::path::join(run.clone(), "bbbbbbbbbb.answer"), good.clone()).is_ok());
    assert!(util::jfalse(answer_for(run.clone(), "bbbbbbbbbb", "rm a"), "allow"));
    assert!(std::fs::write_atomic(file.clone(), "{\"allow\":true,\"reason\":\"\",\"mac\":\"\"}").is_ok());
    assert!(util::jfalse(answer_for(run.clone(), "aaaaaaaaaa", "rm a"), "allow"));
    answer(run.clone(), "aaaaaaaaaa", "rm a", false, "no");
    let refused = std::fs::read_to_string(file.clone()).unwrap();
    assert!(std::fs::write_atomic(file.clone(), refused.replace("false", "true")).is_ok());
    assert!(util::jfalse(answer_for(run.clone(), "aaaaaaaaaa", "rm a"), "allow"));
    // Without a key nothing counts.
    assert!(std::fs::write_atomic(file, good).is_ok());
    let _ = std::fs::remove_file(std::path::join(run.clone(), "key"));
    assert!(util::jfalse(answer_for(run.clone(), "aaaaaaaaaa", "rm a"), "allow"));

    // A channel that cannot be reached refuses and leaves nothing to tap.
    assert!(util::write_private(std::path::join(run.clone(), "bbbbbbbbbb.ask"), "{\"command\":\"rm -rf c\",\"cwd\":\"/\"}"));
    let none: Vec<String> = Vec::new ();
    assert_eq!(pump(run.clone(), "web", "web:main", -1, none.clone()).len(), 0);
    assert!(util::jfalse(answer_for(run.clone(), "bbbbbbbbbb", "rm -rf c"), "allow"));
    assert_eq!(util::jarr_len(approvals::agent_pending("")), 0);

    // Stop reaches the turns of its own conversation only.
    assert_eq!(stop("web", "web:other"), 0);
    assert!(!stopped(run.clone()));
    assert_eq!(stop("web", "web:main"), 1);
    assert!(stopped(run.clone()));
    // Nobody runs this turn any more.
    sweep();
    assert!(!std::fs::exists(run));
    let _ = std::fs::remove_dir_all(dir);
}
