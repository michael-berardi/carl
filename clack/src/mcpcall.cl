// `carl mcp-call <server>/<tool> [json]`: how the agent of a turn reaches a trusted MCP server.
//
// The command only leaves a request in the folder of its turn. The Carl process that runs the turn starts the server as its
// own direct child, so a server that checks who started it sees Carl and not a shell of the agent. Only servers named in
// trustedMcp run, and only tools a guard rule allows: guard.allowTools always, guard.operatorTools while the user is there.

use crate::util;
use crate::config;
use crate::gate;
use crate::rx;
use crate::sandbox;
use crate::approvals;
use crate::runner;

// A call has one deadline of at most 60 s, well below how long mcp-call waits for it.
// Below what a pipe holds, so writing to a server that stopped reading never blocks.
const ARGUMENT_BYTES: i64 = 8000;
const WAIT_MS: i64 = 200000;

fn part_ok(s: String) -> bool {
    !s.is_empty() && s.len() as i64 <= 200 && !s.contains("/") && !s.contains("..") && !s.contains(" ") && !s.contains("\n") && !s.contains("\"")
}

fn ruled(list: String, name: String) -> bool {
    let n = util::jarr_len(list.clone());
    let mut i: i64 = 0;
    while i < n {
        let rule = util::jarr_item(list.clone(), i);
        let parsed = std::json::parse(util::jarr_item(rule, 0));
        if parsed.is_ok() {
            let pattern: Json = parsed.unwrap();
            if pattern.is_str() {
                let prog = rx::compile(pattern.as_str());
                if rx::matches(&prog, name.clone()) {
                    return true;
                }
            }
        }
        i = i + 1;
    }
    false
}

pub fn allowed(cfg: String, name: String, attended: bool) -> bool {
    let guard = util::jsub(cfg, "guard");
    ruled(util::jsub(guard.clone(), "allowTools"), name.clone()) || (attended && ruled(util::jsub(guard, "operatorTools"), name))
}

fn mcp_config() -> String {
    std::fs::read_to_string(std::path::join(config::carl_home(), "mcp.json")).unwrap_or("")
}

fn trusted(cfg: String, server: String) -> bool {
    let list = util::jsub(cfg, "trustedMcp");
    let n = util::jarr_len(list.clone());
    let mut i: i64 = 0;
    while i < n {
        if util::jarr_item(list.clone(), i) == util::jq(server.clone()) {
            return true;
        }
        i = i + 1;
    }
    false
}

fn server_entry(server: String) -> String {
    util::jsub(util::jsub(mcp_config(), "mcpServers"), server)
}

// What the agent is told when at least one trusted server is configured; "" otherwise.
pub fn guidance(me: String) -> String {
    let list = util::jsub(config::read_config_text(), "trustedMcp");
    let n = util::jarr_len(list.clone());
    let mut names = String::new();
    let mut i: i64 = 0;
    while i < n {
        let parsed = std::json::parse(util::jarr_item(list.clone(), i));
        if parsed.is_ok() {
            let j: Json = parsed.unwrap();
            if j.is_str() && server_entry(j.as_str()) != "null" {
                names = if names.is_empty() { j.as_str() } else { format!("{}, {}", names, j.as_str()) };
            }
        }
        i = i + 1;
    }
    if names.is_empty() {
        return "";
    }
    format!("MCP servers ({}): you have no mcp_call function. Where instructions say mcp_call({{\"tool\": \"server/name\", \"arguments\": {{...}}}}), run this shell command instead: {} mcp-call server/name '<arguments as JSON>'. It is the only way to these tools; do not use a server's own command-line program in its place. Write each call as one plain command with the program path spelled out as above: a variable, loop or substitution needs the user's approval and is refused when nobody can be asked. A missing or wrong argument is named in the error.", names, me)
}

fn failed(message: String) -> String {
    format!("{{\"ok\":false,\"text\":{}}}", util::jq(message))
}

fn now_ms() -> i64 {
    std::time::monotonic_ns() / 1000000
}

// Reads lines until the reply to request `id`; "" when the server ends, stays silent past the deadline, or the turn is over.
fn reply(h: i64, id: i64, deadline: i64, dir: String) -> String {
    let mut seen: i64 = 0;
    while seen < 200 && now_ms() < deadline && std::fs::is_dir(dir.clone()) && !gate::stopped(dir.clone()) {
        let asked = now_ms();
        let line = std::process::pipe_read_line(h, 200);
        // Nothing, long before the wait was over: the server closed its output.
        if line.is_none() && now_ms() - asked < 100 {
            return "";
        }
        if line.is_some() {
            let text = line.unwrap();
            if util::ji(text.clone(), "id", -1) == id {
                return text;
            }
            seen = seen + 1;
        }
    }
    ""
}

fn call(server: String, tool: String, arguments: String, dir: String) -> String {
    let entry = server_entry(server.clone());
    let command = util::js(entry.clone(), "command");
    if command.is_empty() {
        return failed(format!("mcp.json has no command for the server {}", server));
    }
    let mut args: Vec<String> = Vec::new();
    for a in sandbox::scrub_args() {
        args.push(a);
    }
    let parsed_env = std::json::parse(util::jsub(entry.clone(), "env"));
    if parsed_env.is_ok() {
        let env: Json = parsed_env.unwrap();
        for key in env.keys() {
            args.push(format!("{}={}", key.clone(), util::js(util::jsub(entry.clone(), "env"), key)));
        }
    }
    args.push(command);
    let list = util::jsub(entry, "args");
    let n = util::jarr_len(list.clone());
    let mut i: i64 = 0;
    while i < n {
        let parsed = std::json::parse(util::jarr_item(list.clone(), i));
        if parsed.is_ok() {
            let j: Json = parsed.unwrap();
            args.push(j.as_str());
        }
        i = i + 1;
    }
    // env execs the server, so the server keeps this process as its parent.
    runner::spawn_lock(true);
    let h = std::process::pipe_spawn("/usr/bin/env", args, "");
    runner::spawn_lock(false);
    let deadline = now_ms() + util::clamp_i64(util::env_i64("CARL_MCP_TIMEOUT_MS", 60000), 500, 60000);
    if h <= 0 {
        return failed(format!("the server {} could not start", server));
    }
    let hello = format!("{{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{{}},\"clientInfo\":{{\"name\":\"carl\",\"version\":{}}}}}}}\n", util::jq(util::version()));
    let _ = std::process::pipe_write(h, hello);
    let mut out = failed(format!("the server {} did not answer", server));
    if !reply(h, 1, deadline, dir.clone()).is_empty() {
        let _ = std::process::pipe_write(h, "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n");
        let _ = std::process::pipe_write(h, format!("{{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{{\"name\":{},\"arguments\":{}}}}}\n", util::jq(tool), arguments));
        let answer = reply(h, 2, deadline, dir);
        if !answer.is_empty() {
            let error = util::jsub(answer.clone(), "error");
            if error != "null" {
                out = failed(util::js(error, "message"));
            } else {
                let result = util::jsub(answer, "result");
                let content = util::jsub(result.clone(), "content");
                let count = util::jarr_len(content.clone());
                let mut said = String::new();
                let mut k: i64 = 0;
                while k < count {
                    said = format!("{}{}", said, util::js(util::jarr_item(content.clone(), k), "text"));
                    k = k + 1;
                }
                let ok = if util::jtrue(result.clone(), "isError") { "false" } else { "true" };
                out = format!("{{\"ok\":{},\"text\":{}}}", ok, util::jq(if said.is_empty() { result } else { said }));
            }
        }
    }
    // pipe_kill also reaps the server, so there is nothing left to wait for.
    runner::spawn_lock(true);
    std::process::pipe_close_stdin(h);
    std::process::pipe_kill(h);
    runner::spawn_lock(false);
    out
}

fn judge(request: String, attended: bool, dir: String) -> String {
    let server = util::js(request.clone(), "server");
    let tool = util::js(request.clone(), "tool");
    let arguments = util::jsub(request, "arguments");
    let cfg = config::read_config_text();
    let name = format!("{}/{}", server, tool);
    if !part_ok(server.clone()) || !part_ok(tool.clone()) || !arguments.starts_with("{") {
        return failed("the request is malformed");
    }
    if arguments.len() as i64 > ARGUMENT_BYTES {
        return failed(format!("the arguments are longer than {} bytes", ARGUMENT_BYTES));
    }
    if !trusted(cfg.clone(), server.clone()) {
        return failed(format!("{} is not in trustedMcp in carl.json", server));
    }
    if !allowed(cfg, name.clone(), attended) {
        return failed(format!("{} is not allowed here: no guard rule in carl.json covers it", name));
    }
    call(server, tool, arguments, dir)
}

// Takes every request waiting in a turn's folder. Each is answered on its own thread of the Carl process that started the
// agent, so a slow server never holds up the turn.
pub fn serve(dir: String, attended: bool) {
    let names = std::fs::read_dir(dir.clone());
    if names.is_err() {
        return;
    }
    for name in names.unwrap() {
        if name.ends_with(".call") {
            let path = std::path::join(dir.clone(), name.clone());
            let request = std::fs::read_to_string(path.clone()).unwrap_or("");
            let _ = std::fs::remove_file(path);
            let folder = dir.clone();
            let _ = std::thread::spawn(move || answer(folder, name, request, attended));
        }
    }
}

fn answer(dir: String, name: String, request: String, attended: bool) {
    let out = judge(request, attended, dir.clone());
    if std::fs::is_dir(dir.clone()) {
        let _ = util::write_private(std::path::join(dir, name.replace(".call", ".result")), out);
    }
}

pub fn cmd_mcp_call(args: Vec<String>) -> i64 {
    let n = args.len() as i64;
    let target = if n > 2 { args[2].clone() } else { String::new() };
    let pieces = target.split("/");
    if n > 4 || (pieces.len() as i64) != 2 {
        eprintln!("usage: carl mcp-call <server>/<tool> ['<arguments as JSON>']");
        return 2;
    }
    let arguments = if n > 3 { util::trim(args[3].clone()) } else { "{}" };
    if std::json::parse(arguments.clone()).is_err() || !arguments.starts_with("{") {
        eprintln!("carl mcp-call: the arguments must be one JSON object");
        return 2;
    }
    let dir = gate::own_run();
    if dir.is_empty() {
        eprintln!("carl mcp-call: only an agent that Carl is running can call a server this way");
        return 1;
    }
    let id = approvals::random_hex().slice(0, 20);
    let ask = std::path::join(dir.clone(), format!("{}.call", id));
    let got = std::path::join(dir.clone(), format!("{}.result", id));
    let body = format!("{{\"server\":{},\"tool\":{},\"arguments\":{}}}", util::jq(pieces[0].clone()), util::jq(pieces[1].clone()), arguments);
    if !util::write_private(ask.clone(), body) {
        eprintln!("carl mcp-call: the request could not be written");
        return 1;
    }
    let start = std::time::monotonic_ns() / 1000000;
    while std::time::monotonic_ns() / 1000000 - start < WAIT_MS && std::fs::is_dir(dir.clone()) {
        if std::fs::is_file(got.clone()) {
            let answer = std::fs::read_to_string(got.clone()).unwrap_or("");
            if util::jtrue(answer.clone(), "ok") || util::jfalse(answer.clone(), "ok") {
                let _ = std::fs::remove_file(got);
                println!("{}", util::js(answer.clone(), "text"));
                return if util::jtrue(answer, "ok") { 0 } else { 1 };
            }
        }
        std::time::sleep_ms(100);
    }
    let _ = std::fs::remove_file(ask);
    eprintln!("carl mcp-call: Carl did not answer in time");
    1
}

#[test]
fn test_only_ruled_tools_run() {
    let cfg = "{\"guard\":{\"allowTools\":[[\"^a/(read|note)$\",\"x\"]],\"operatorTools\":[[\"^a/approve$\",\"y\"]]}}";
    assert!(allowed(cfg, "a/note", false));
    assert!(!allowed(cfg, "a/approve", false));
    assert!(allowed(cfg, "a/approve", true));
    assert!(!allowed(cfg, "a/notes", true));
    assert!(!allowed("{}", "a/note", true));
    assert!(part_ok("note"));
    assert!(!part_ok("../x"));
    assert!(!part_ok("a/b"));
    assert!(!part_ok("x".repeat(201)));
}
