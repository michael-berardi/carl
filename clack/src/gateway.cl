use crate::util;
use crate::config;
use crate::portal_assets;
use crate::portal;
use crate::schedules;
use crate::sandbox;
use crate::gate;
use crate::compat;
use crate::hooks;
use crate::approvals;
use crate::policy;
use crate::runner;
use crate::telegram;
use crate::conversations;
// Native multi-threaded HTTP gateway.
//
//   GET  /health                 status, version, uptime, pending approvals (no auth)
//   POST /v1/chat/completions    OpenAI-compatible; forwards to the Gauss runner
//   POST /v1/policy/check        {"command"} -> {"decision","reason","risk"}
//   POST /v1/approvals/request   {"chat_id","command","ttl_secs"?} -> approval + token
//   POST /v1/approvals/decide    {"approval_id","chat_id","token","decision"} -> result
//
// When CARL_API_TOKEN is set, every /v1 route needs "Authorization: Bearer <token>".
// The gateway binds 127.0.0.1 unless another host is asked for, and refuses a
// non-loopback bind without a token.

fn status_text(code: i64) -> String {
    if code == 200 {
        return "OK";
    }
    if code == 202 {
        return "Accepted";
    }
    if code == 400 {
        return "Bad Request";
    }
    if code == 401 {
        return "Unauthorized";
    }
    if code == 403 {
        return "Forbidden";
    }
    if code == 404 {
        return "Not Found";
    }
    if code == 405 {
        return "Method Not Allowed";
    }
    if code == 409 {
        return "Conflict";
    }
    if code == 410 {
        return "Gone";
    }
    if code == 413 {
        return "Payload Too Large";
    }
    if code == 502 {
        return "Bad Gateway";
    }
    "Internal Server Error"
}

fn respond(fd: i64, code: i64, body: String) {
    let mut extra = String::new ();
    if code == 401 {
        extra = "WWW-Authenticate: Bearer\r\n";
    }
    let head = format!("HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nCache-Control: no-store\r\n{}Connection: close\r\n\r\n",
    code, status_text(code), body.len() as i64, extra);
    let _ = std::net::write(fd, format!("{}{}", head, body));
}

fn error_body(kind: String, message: String) -> String {
    format!("{{\"error\":{{\"type\":{},\"message\":{}}}}}", util::jq(kind), util::jq(message))
}

// Value of a request header (name compared case-insensitively); "" when absent.
pub fn header(head: String, name: String) -> String {
    let want = name.to_lower();
    let mut value = String::new ();
    let mut first = true;
    for line in head.split("\r\n") {
        if first {
            first = false;
        } else {
            let colon = line.find(":");
            if colon > 0 {
                if util::trim(line.slice(0, colon)).to_lower() == want {
                    if value.is_empty() {
                        value = util::trim(line.slice(colon + 1, line.len() as i64));
                    }
                }
            }
        }
    }
    value
}

// Exact bearer check through a constant-time compare. With no CARL_API_TOKEN configured the
// gateway only ever listens on loopback, so requests are accepted.
pub fn authorized(head: String) -> bool {
    let expected = config::api_key();
    if expected.is_empty() {
        return true;
    }
    let h = header(head, "authorization");
    if (h.len() as i64) < 8 {
        return false;
    }
    if h.slice(0, 7).to_lower() != "bearer " {
        return false;
    }
    let presented = util::trim(h.slice(7, h.len() as i64));
    if presented.is_empty() {
        return false;
    }
    util::ct_eq(presented, expected)
}

// Reads one HTTP request (headers plus Content-Length body). Returns "" when the request is
// malformed, and "!too-large" when it exceeds 1 MiB.
fn read_request(fd: i64) -> String {
    let mut buf = String::new ();
    let mut head_end: i64 = -1;
    let mut need: i64 = -1;
    let mut rounds: i64 = 0;
    while rounds < 4096 {
        rounds = rounds + 1;
        let chunk = std::net::read(fd, 65536);
        if chunk.is_empty() {
            break;
        }
        buf = format!("{}{}", buf, chunk);
        if (buf.len() as i64) > 1048576 {
            return "!too-large";
        }
        if head_end < 0 {
            head_end = buf.find("\r\n\r\n");
            if head_end >= 0 {
                let cl = header(buf.slice(0, head_end), "content-length");
                need = 0;
                if !cl.is_empty() {
                    let p = cl.parse_i64();
                    if !p.is_ok() {
                        return "";
                    }
                    need = p.unwrap();
                    if need < 0 {
                        return "";
                    }
                    if need > 1048576 {
                        return "!too-large";
                    }
                }
            }
        }
        if head_end >= 0 {
            if (buf.len() as i64) >= head_end + 4 + need {
                break;
            }
        }
    }
    if head_end < 0 {
        return "";
    }
    if (buf.len() as i64) < head_end + 4 + need {
        return "";
    }
    buf
}

// Text of one chat message: a plain string, or the text parts of a content array.
fn message_text(msg: String) -> String {
    let direct = util::js(msg.clone(), "content");
    if !direct.is_empty() {
        return direct;
    }
    let parts = util::jsub(msg, "content");
    let n = util::jarr_len(parts.clone());
    let mut out = String::new ();
    let mut i: i64 = 0;
    while i < n {
        let t = util::js(util::jarr_item(parts.clone(), i), "text");
        if !t.is_empty() {
            if out.is_empty() {
                out = t;
            } else {
                out = format!("{}\n{}", out, t);
            }
        }
        i = i + 1;
    }
    out
}

// Flattens OpenAI-style messages into one prompt. A single message is passed through as is.
pub fn prompt_from_messages(body: String) -> String {
    let messages = util::jsub(body, "messages");
    let n = util::jarr_len(messages.clone());
    if n == 1 {
        return message_text(util::jarr_item(messages, 0));
    }
    let mut out = String::new ();
    let mut i: i64 = 0;
    while i < n {
        let m = util::jarr_item(messages.clone(), i);
        let text = message_text(m.clone());
        if !text.is_empty() {
            let mut role = util::js(m, "role");
            if role.is_empty() {
                role = "user";
            }
            if out.is_empty() {
                out = format!("{}: {}", role, text);
            } else {
                out = format!("{}\n\n{}: {}", out, role, text);
            }
        }
        i = i + 1;
    }
    out
}

fn handle_chat(fd: i64, body: String) {
    if std::json::parse(body.clone()).is_err() {
        respond(fd, 400, error_body("invalid_request_error", "body is not valid JSON"));
        return;
    }
    let prompt = prompt_from_messages(body.clone());
    if util::trim(prompt.clone()).is_empty() {
        respond(fd, 400, error_body("invalid_request_error", "messages must contain text"));
        return;
    }
    let r = runner::run_prompt(prompt, util::js(body.clone(), "model"));
    if !util::jtrue(r.clone(), "ok") {
        respond(fd, 502, error_body("runner_error", util::js(r, "error")));
        return;
    }
    let text = util::js(r.clone(), "text");
    let model = util::js(r, "model");
    let created = std::time::unix_secs();
    let id = format!("chatcmpl-{}", std::crypto::sha256::str(format!("{}|{}", std::time::monotonic_ns(), text)).slice(0, 24));
    if util::jtrue(body, "stream") {
        let chunk = format!("{{\"id\":{},\"object\":\"chat.completion.chunk\",\"created\":{},\"model\":{},\"choices\":[{{\"index\":0,\"delta\":{{\"role\":\"assistant\",\"content\":{}}},\"finish_reason\":\"stop\"}}]}}",
        util::jq(id), created, util::jq(model), util::jq(text));
        let _ = std::net::write(fd, format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: close\r\n\r\ndata: {}\n\ndata: [DONE]\n\n", chunk));
        return;
    }
    respond(fd, 200, format!("{{\"id\":{},\"object\":\"chat.completion\",\"created\":{},\"model\":{},\"choices\":[{{\"index\":0,\"message\":{{\"role\":\"assistant\",\"content\":{}}},\"finish_reason\":\"stop\"}}],\"usage\":{{\"prompt_tokens\":0,\"completion_tokens\":0,\"total_tokens\":0}}}}",
    util::jq(id), created, util::jq(model), util::jq(text)));
}

fn handle_approval_request(fd: i64, body: String, lock: i64) {
    let chat_id = util::js(body.clone(), "chat_id");
    let command = util::js(body.clone(), "command");
    let ttl = util::ji(body, "ttl_secs", util::env_i64("CARL_APPROVAL_TTL_SECS", approvals::DEFAULT_TTL));
    std::sync::mutex_lock(lock);
    let res = approvals::request_approval(chat_id, command, ttl);
    std::sync::mutex_unlock(lock);
    respond(fd, util::ji(res.clone(), "http", 500), res);
}

fn handle_approval_decide(fd: i64, body: String, lock: i64) {
    let id = util::js(body.clone(), "approval_id");
    let chat_id = util::js(body.clone(), "chat_id");
    let token = util::js(body.clone(), "token");
    let decision = util::js(body.clone(), "decision");
    // Verification and single-use consumption happen under the lock; the run does not.
    std::sync::mutex_lock(lock);
    let res = approvals::decide_approval(id.clone(), chat_id.clone(), token, decision);
    std::sync::mutex_unlock(lock);
    let status = util::js(res.clone(), "status");
    if status != "approved" {
        respond(fd, util::ji(res.clone(), "http", 500), res);
        return;
    }
    let command = util::js(res.clone(), "command");
    // The agent runs its own command as soon as the gate lets it; Carl must not run it a second time.
    if util::jfalse(body, "execute") || !util::js(res, "origin").is_empty() {
        respond(fd, 200, format!("{{\"ok\":true,\"status\":\"approved\",\"approval_id\":{},\"chat_id\":{},\"command\":{},\"executed\":false}}",
        util::jq(id), util::jq(chat_id), util::jq(command)));
        return;
    }
    let run = approvals::execute(command.clone());
    let mut executed = "true";
    if util::jfalse(run.clone(), "executed") {
        executed = "false";
    }
    respond(fd, 200, format!("{{\"ok\":true,\"status\":\"approved\",\"approval_id\":{},\"chat_id\":{},\"command\":{},\"executed\":{},\"exit_code\":{},\"output\":{},\"error\":{}}}",
    util::jq(id), util::jq(chat_id), util::jq(command), executed, util::ji(run.clone(), "exit_code", -1), util::jq(util::js(run.clone(), "output")), util::jq(util::js(run, "error"))));
}

fn health_body() -> String {
    let started = util::env_i64("CARL_CLACK_STARTED_AT", std::time::unix_secs());
    let mut uptime = std::time::unix_secs() - started;
    if uptime < 0 {
        uptime = 0;
    }
    let mut auth = "false";
    if !config::api_key().is_empty() {
        auth = "true";
    }
    let mut tg = "false";
    if util::env_or("CARL_CLACK_TELEGRAM", "") == "1" {
        tg = "true";
    }
    format!("{{\"status\":\"ok\",\"name\":\"carl\",\"version\":{},\"uptime_secs\":{},\"pending_approvals\":{},\"auth_required\":{},\"telegram\":{}}}",
    util::jq(util::version()), uptime, approvals::pending_count(), auth, tg)
}

fn handle_connection(fd: i64, lock: i64) {
    let raw = read_request(fd);
    if raw == "!too-large" {
        respond(fd, 413, error_body("invalid_request_error", "request is larger than 1 MiB"));
        std::net::close(fd);
        return;
    }
    if raw.is_empty() {
        respond(fd, 400, error_body("invalid_request_error", "malformed HTTP request"));
        std::net::close(fd);
        return;
    }
    let head_end = raw.find("\r\n\r\n");
    let head = raw.slice(0, head_end);
    let body = raw.slice(head_end + 4, raw.len() as i64);
    let mut request_line = head.clone();
    let eol = head.find("\r\n");
    if eol >= 0 {
        request_line = head.slice(0, eol);
    }
    let parts = request_line.split(" ");
    if parts.len() < 2 {
        respond(fd, 400, error_body("invalid_request_error", "malformed request line"));
        std::net::close(fd);
        return;
    }
    let method = parts[0].clone();
    let mut path = parts[1].clone();
    let mut query = String::new();
    let q = path.find("?");
    if q >= 0 {
        query = path.slice(q + 1, path.len() as i64);
        path = path.slice(0, q);
    }

    if method == "GET" && portal_assets::is_public_asset(path.clone()) {
        portal::serve_public_asset(fd, path, header(head, "if-none-match"));
        std::net::close(fd);
        return;
    }
    if path == "/health" || path == "/v1/health" {
        if method == "GET" {
            std::sync::mutex_lock(lock);
            let h = health_body();
            std::sync::mutex_unlock(lock);
            respond(fd, 200, h);
        } else {
            respond(fd, 405, error_body("invalid_request_error", "use GET"));
        }
        std::net::close(fd);
        return;
    }
    if path.starts_with("/v1/hooks/") {
        if method != "POST" {
            respond(fd, 405, error_body("invalid_request_error", "use POST"));
            std::net::close(fd);
            return;
        }
        let hname = path.slice(10, path.len() as i64);
        let is_auth = authorized(head.clone());
        let hres = hooks::handle_hook(hname, head, body, is_auth);
        respond(fd, util::ji(hres.clone(), "http", 500), util::js(hres, "body"));
        std::net::close(fd);
        return;
    }
    // Auth comes before routing detail so an unauthenticated caller learns nothing more.
    if !authorized(head.clone()) {
        respond(fd, 401, error_body("authentication_error", "missing or invalid bearer token"));
        std::net::close(fd);
        return;
    }
    if path == "/health/detailed" {
        std::sync::mutex_lock(lock);
        let h = health_body();
        std::sync::mutex_unlock(lock);
        respond(fd, 200, h);
        std::net::close(fd);
        return;
    }
    if path == "/v1/models" {
        let m = runner::model();
        let data = if m.is_empty() {
            "[]".to_string()
        } else {
            format!("[{{\"id\":{},\"object\":\"model\",\"owned_by\":\"carl\"}}]", util::jq(m))
        };
        respond(fd, 200, format!("{{\"object\":\"list\",\"data\":{}}}", data));
        std::net::close(fd);
        return;
    }
    if path == "/v1/capabilities" {
        respond(fd, 200, format!("{{\"ok\":true,\"name\":\"carl\",\"version\":{},\"runtime\":\"clack\"}}", util::jq(util::version())));
        std::net::close(fd);
        return;
    }
    if path == "/v1/toolsets" {
        respond(fd, 200, "{\"toolsets\":[]}");
        std::net::close(fd);
        return;
    }
    if path == "/v1/skills" {
        respond(fd, 200, "{\"skills\":[]}");
        std::net::close(fd);
        return;
    }
    if path == "/api/jobs" && method == "GET" {
        let inc = query.contains("include_disabled=true") || query.contains("include_disabled=1");
        respond(fd, 200, schedules::api_jobs_json(inc));
        std::net::close(fd);
        return;
    }
    if path.starts_with("/api/jobs/") && method == "POST" {
        let rest = path.slice(10, path.len() as i64);
        let slash = rest.find("/");
        if slash > 0 {
            let jid = rest.slice(0, slash);
            let action = rest.slice(slash + 1, rest.len() as i64);
            let mut ok = false;
            if action == "pause" { ok = schedules::set_enabled(jid.clone(), false); }
            else if action == "resume" { ok = schedules::set_enabled(jid.clone(), true); }
            else if action == "run" { ok = schedules::trigger_run_by_id(jid.clone()); }
            if ok {
                let job_json = schedules::api_job_by_id_json(jid);
                respond(fd, 200, format!("{{\"ok\":true,\"job\":{}}}", job_json));
            } else {
                respond(fd, 404, error_body("not_found", "schedule not found or unknown action"));
            }
            std::net::close(fd);
            return;
        }
    }
    if path == "/api/model/options" && method == "GET" {
        let m = runner::model();
        respond(fd, 200, format!("{{\"current\":{},\"fallbacks\":{}}}", util::jq(m), config::fallbacks_json()));
        std::net::close(fd);
        return;
    }
    if path == "/api/intake/capabilities" && method == "GET" {
        respond(fd, 200, "{\"contract\":\"carl.canonical-intake.v1\",\"durable\":true,\"idempotent\":true,\"canonicalMessaging\":true}");
        std::net::close(fd);
        return;
    }
    if path == "/api/sessions" && method == "GET" {
        let limit = query_i64(query, "limit", 100);
        respond(fd, 200, conversations::compat_sessions_json(limit));
        std::net::close(fd);
        return;
    }
    if path.starts_with("/api/sessions/") {
        if handle_compat_session(fd, method.clone(), path.clone(), query.clone(), head.clone(), body.clone(), lock) {
            std::net::close(fd);
            return;
        }
    }

    if portal::queue_turn(fd, method.clone(), path.clone(), body.clone()) {
        return;
    }
    if path.starts_with("/carl/") {
        portal::dispatch(fd, method, path, query, body);
        std::net::close(fd);
        return;
    }
    if !is_known_v1(path.clone()) {
        respond(fd, 404, error_body("not_found", "no such route"));
        std::net::close(fd);
        return;
    }
    dispatch_v1(fd, method, path, body, lock);
    std::net::close(fd);
}

fn is_known_v1(path: String) -> bool {
    path == "/v1/chat/completions"
        || path == "/v1/policy/check"
        || path == "/v1/approvals/request"
        || path == "/v1/approvals/decide"
        || path == "/v1/status"
        || path == "/v1/schedules"
        || path.starts_with("/v1/webhooks/")
}

fn dispatch_v1(fd: i64, method: String, path: String, body: String, lock: i64) {
    if path == "/v1/status" {
        if method != "GET" { respond(fd, 405, error_body("invalid_request_error", "use GET")); return; }
        let sb = if sandbox::available() { "true" } else { "false" };
        let st = format!("{{\"ok\":true,\"name\":\"carl\",\"version\":{},\"pending_approvals\":{},\"schedules\":{},\"sandbox\":{}}}", util::jq(util::version()), approvals::pending_count(), schedules::count(), sb);
        respond(fd, 200, st);
        return;
    }
    if path == "/v1/schedules" {
        if method != "GET" { respond(fd, 405, error_body("invalid_request_error", "use GET")); return; }
        respond(fd, 200, schedules::load_all());
        return;
    }
    if method != "POST" { respond(fd, 405, error_body("invalid_request_error", "use POST")); return; }
    if std::json::parse(body.clone()).is_err() { respond(fd, 400, error_body("invalid_request_error", "body is not valid JSON")); return; }
    if path == "/v1/chat/completions" { handle_chat(fd, body); }
    else if path == "/v1/policy/check" { respond(fd, 200, policy::classify(util::js(body, "command"))); }
    else if path == "/v1/approvals/request" { handle_approval_request(fd, body, lock); }
    else if path.starts_with("/v1/webhooks/") {
        let source = path.slice(13, path.len());
        respond(fd, 202, format!("{{\"ok\":true,\"accepted\":true,\"source\":{},\"bytes\":{}}}", util::jq(source), body.len()));
    } else { handle_approval_decide(fd, body, lock); }
}

fn parent_watchdog_loop(parent_pid: i64) -> i64 {
    while true {
        std::time::sleep_ms(2000);
        let mut args: Vec<String> = Vec::new();
        args.push("-c");
        args.push(format!("kill -0 {} 2>/dev/null", parent_pid));
        let r = std::process::run_timeout("/bin/sh", args, "", 3000);
        if !r.ok {
            compat::write_current_state(false, "parent_exited");
            std::process::exit(0);
        }
    }
    0
}

fn subagent_supervisor_loop(idx: i64) -> i64 {
    let agents = config::agents();
    if idx < 0 || (idx as usize) >= agents.len() {
        return 0;
    }
    let home = agents[idx as usize].clone();
    let self_bin = util::self_bin_canonical();
    let parent_pid = util::self_pid();
    let mut backoff_ms: i64 = 2000;
    while true {
        let mut args: Vec<String> = Vec::new();
        // BSD /usr/bin/env requires -u flags BEFORE NAME=VALUE assignments.
        for uvar in "CARL_PORT,CARL_HOST,CARL_API_TOKEN,CARL_API_KEY,CARL_TELEGRAM_BOT_TOKEN,TELEGRAM_BOT_TOKEN,CARL_ALLOWED_CHAT_IDS,CARL_ACTIVE_PORT,CARL_TG_STATE,CARL_TG_ERR,CARL_TG_UPDATED_AT,CARL_START_CENTISECS,CARL_SELF_PID".split(",") {
            args.push("-u");
            args.push(uvar);
        }
        args.push(format!("CARL_HOME={}", home));
        args.push(format!("CARL_STATE_DIR={}", std::path::join(home.clone(), "state")));
        args.push("CARL_SUBAGENT=1");
        if parent_pid > 1 {
            args.push(format!("CARL_PARENT_PID={}", parent_pid));
        }
        args.push(self_bin.clone());
        args.push("gateway");
        let started = std::time::unix_secs();
        let h = std::process::pipe_spawn("/usr/bin/env", args, "");
        if h > 0 {
            std::process::pipe_close_stdin(h);
            let _ = std::process::pipe_wait(h);
        }
        let lived = std::time::unix_secs() - started;
        if lived >= 30 {
            backoff_ms = 2000;
        }
        config::append_log("warn", format!("subagent {} exited after {}s; restarting in {}ms", home, lived, backoff_ms));
        std::time::sleep_ms(backoff_ms);
        backoff_ms = util::clamp_i64(backoff_ms * 2, 2000, 30000);
    }
    0
}

// Worker thread: `arg` packs the listener fd and the shared mutex id.
fn worker(arg: i64) -> i64 {
    let listener = arg / 4096;
    let lock = arg % 4096;
    while true {
        let fd = std::net::tcp_accept(listener);
        if fd < 0 {
            std::time::sleep_ms(50);
        } else {
            handle_connection(fd, lock);
        }
    }
    0
}

// Runs the gateway. Returns a process exit code.
pub fn serve(host: String, port: i64, telegram_on: bool, once: bool) -> i64 {
    if port < 1 {
        util::note("port must be between 1 and 65535");
        return 2;
    }
    if port > 65535 {
        util::note("port must be between 1 and 65535");
        return 2;
    }
    if !util::is_loopback(host.clone()) {
        if config::api_key().is_empty() {
            util::note(format!("refusing to bind {} without CARL_API_TOKEN: a non-loopback gateway must require a bearer token", host));
            return 2;
        }
        util::note(format!("warning: binding {} exposes the gateway beyond this machine", host));
    }
    if telegram_on {
        if telegram::token().is_empty() {
            util::note("--telegram needs CARL_TELEGRAM_BOT_TOKEN");
            return 2;
        }
        if telegram::allowed_count() == 0 {
            util::note("warning: CARL_ALLOWED_CHAT_IDS is empty, so every chat is ignored");
        }
    }
    if !approvals::init() {
        util::note(format!("state directory is not writable: {}", util::state_dir()));
        return 1;
    }
    let lock = std::sync::mutex_new();
    if lock < 0 {
        util::note("could not create a mutex");
        return 1;
    }
    if lock >= 4096 {
        util::note("could not create a mutex");
        return 1;
    }
    std::env::set_var("CARL_CLACK_STARTED_AT", format!("{}", std::time::unix_secs()));
    std::env::set_var("CARL_STARTED_AT_ISO", util::iso_now());
    std::env::set_var("CARL_ACTIVE_PORT", format!("{}", port));
    if telegram_on {
        std::env::set_var("CARL_CLACK_TELEGRAM", "1");
        std::env::set_var("CARL_TELEGRAM_ACTIVE", "1");
    } else {
        std::env::set_var("CARL_TELEGRAM_ACTIVE", "0");
    }
    config::append_log("info", format!("gateway listening on http://{}:{}", host, port));

    if telegram_on {
        if once {
            return telegram::run_once(lock);
        }
    }

    let listener = std::net::tcp_listen(host.clone(), port);
    if listener < 0 {
        util::note(format!("could not listen on {}:{}", host, port));
        return 1;
    }
    println!("carl {} gateway listening on http://{}:{}", util::version(), host, port);
    std::io::flush();

    if once {
        let fd = std::net::tcp_accept(listener);
        if fd < 0 {
            std::net::close(listener);
            return 1;
        }
        handle_connection(fd, lock);
        std::net::close(listener);
        return 0;
    }

    compat::init_start_time();
    let ppid = util::env_i64("CARL_PARENT_PID", 0);
    if ppid > 1 {
        let _ = std::thread::spawn(parent_watchdog_loop, ppid);
    }
    if compat::enabled() {
        let _ = std::thread::spawn(compat::heartbeat_loop, 0);
    }
    if util::env_or("CARL_SUBAGENT", "") != "1" {
        let sub_count = config::agents().len() as i64;
        let mut si: i64 = 0;
        while si < sub_count {
            let _ = std::thread::spawn(subagent_supervisor_loop, si);
            si = si + 1;
        }
    }
    gate::sweep();
    std::env::set_var("CARL_SCHED_PID", format!("{}", util::self_pid()));
    std::env::set_var("CARL_SCHED_LOCK", format!("{}", std::sync::mutex_new()));
    schedules::sweep_running();
    let _ = schedules::recover_failed_schedules();
    let sched_q = std::sync::channel_new();
    std::env::set_var("CARL_SCHED_QUEUE", format!("{}", sched_q));
    let sched_workers = util::clamp_i64(util::env_i64("CARL_SCHED_WORKERS", 16), 4, 64);
    let mut sq: i64 = 0;
    while sq < sched_workers {
        let _ = std::thread::spawn(schedules::run_worker_loop, sched_q);
        sq = sq + 1;
    }
    let intake_q = std::sync::channel_new();
    std::env::set_var("CARL_INTAKE_QUEUE", format!("{}", intake_q));
    let mut iq: i64 = 0;
    while iq < 4 {
        let _ = std::thread::spawn(intake_loop, intake_q);
        iq = iq + 1;
    }
    let queue = std::sync::channel_new();
    std::env::set_var("CARL_TURN_QUEUE", format!("{}", queue));
    let mut turns: i64 = 0;
    while turns < 16 {
        let _ = std::thread::spawn(portal::turn_loop, queue);
        turns = turns + 1;
    }
    if telegram_on {
        let _ = std::thread::spawn(telegram::poll_forever, lock);
    }
    if util::env_or("CARL_DISABLE_SCHEDULER", "") != "1" {
        let _ = std::thread::spawn(schedules::tick_loop, 0);
    }
    let workers = util::clamp_i64(util::env_i64("CARL_WORKERS", 8), 1, 64);
    let arg = listener * 4096 + lock;
    let mut handles: Vec<i64> = Vec::new ();
    let mut i: i64 = 0;
    while i < workers {
        handles.push(std::thread::spawn(worker, arg));
        i = i + 1;
    }
    for h in handles {
        let _ = std::thread::join(h);
    }
    0
}


fn query_i64(query: String, name: String, dflt: i64) -> i64 {
    if query.is_empty() {
        return dflt;
    }
    let prefix = format!("{}=", name);
    for part in query.split("&") {
        if part.starts_with(prefix.clone()) {
            let v = part.slice(prefix.len() as i64, part.len() as i64).parse_i64().unwrap_or(dflt);
            return v;
        }
    }
    dflt
}

fn is_valid_idempotency_key(s: String) -> bool {
    let n = s.len() as i64;
    if n < 1 || n > 128 {
        return false;
    }
    let allowed = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_-";
    let mut i: i64 = 0;
    while i < n {
        if !allowed.contains(s.slice(i, i + 1)) {
            return false;
        }
        i = i + 1;
    }
    true
}

fn intake_chat_target(session_id: String) -> String {
    if session_id.starts_with("telegram:dm:") {
        return session_id.slice(12, session_id.len() as i64);
    }
    if session_id.starts_with("telegram:group:") {
        return session_id.slice(15, session_id.len() as i64);
    }
    ""
}

fn intake_record_path(request_id: String) -> String {
    let dir = std::path::join(util::state_dir(), "intake");
    let _ = std::fs::create_dir_all(dir.clone());
    std::path::join(dir, format!("{}.json", request_id))
}

fn run_intake_job(job: String) {
    let request_id = util::js(job.clone(), "requestId");
    let session_id = util::js(job.clone(), "sessionId");
    let message = util::js(job.clone(), "message");
    let mirror = util::jtrue(job.clone(), "mirror");
    let recipient = util::js(job, "recipient");
    let target = intake_chat_target(session_id.clone());
    let channel = if !target.is_empty() { "telegram" } else { "" };
    let r = runner::run_turn(message.clone(), "", channel, target.clone(), -1);
    let mut final_state = "failed";
    if util::jtrue(r.clone(), "ok") {
        let mut reply = util::js(r.clone(), "text");
        if reply.is_empty() {
            reply = "(empty reply)";
        }
        let model = util::js(r, "model");
        conversations::record_turn(session_id.clone(), message.clone(), reply.clone(), model);
        if mirror {
            let mut chat = String::new();
            if util::is_chat_id(recipient.clone()) {
                chat = recipient.clone();
            } else if util::is_chat_id(target.clone()) {
                chat = target;
            } else {
                chat = config::telegram_home_chat();
            }
            if !chat.is_empty() && config::telegram_enabled() {
                let _ = telegram::send_message(chat, format!("You: {}\n\n{}", message, reply), "");
            }
        }
        final_state = "done";
    } else {
        util::note(format!("intake {} failed: {}", request_id, util::js(r, "error")));
    }
    let rec = format!(
        "{{\"requestId\":{},\"sessionId\":{},\"message\":{},\"mirror\":{},\"recipient\":{},\"state\":{}}}",
        util::jq(request_id.clone()),
        util::jq(session_id),
        util::jq(message),
        if mirror { "true" } else { "false" },
        util::jq(recipient),
        util::jq(final_state)
    );
    let _ = util::write_private(intake_record_path(request_id), format!("{}\n", rec));
}

fn intake_loop(queue: i64) -> i64 {
    while true {
        match std::sync::channel_recv(queue) {
            Some(job) => {
                run_intake_job(job);
            }
            None => {
                break;
            }
        }
    }
    0
}

fn handle_compat_session(fd: i64, method: String, path: String, query: String, head: String, body: String, lock: i64) -> bool {
    let rest = path.slice(14, path.len() as i64);
    let slash = rest.find("/");
    if slash <= 0 {
        return false;
    }
    let raw_id = rest.slice(0, slash);
    let action = rest.slice(slash + 1, rest.len() as i64);
    let session_id = util::url_decode(raw_id);
    if !conversations::is_valid_key(session_id.clone()) {
        respond(fd, 400, error_body("invalid_request_error", "invalid session id"));
        return true;
    }
    if action == "messages" {
        if method != "GET" {
            respond(fd, 405, error_body("invalid_request_error", "use GET"));
            return true;
        }
        let limit = query_i64(query, "limit", 200);
        respond(fd, 200, conversations::compat_messages_json(session_id, limit));
        return true;
    }
    if action == "intake" {
        if method != "POST" {
            respond(fd, 405, error_body("invalid_request_error", "use POST"));
            return true;
        }
        let request_id = header(head, "idempotency-key");
        if !is_valid_idempotency_key(request_id.clone()) {
            respond(fd, 400, error_body("invalid_request_error", "Idempotency-Key header is required ([A-Za-z0-9_-]{1,128})"));
            return true;
        }
        let message = util::js(body.clone(), "message");
        if util::trim(message.clone()).is_empty() || (message.len() as i64) > 8000 {
            respond(fd, 400, error_body("invalid_request_error", "message must be 1-8000 characters"));
            return true;
        }
        let mirror = util::jtrue(body.clone(), "mirror");
        let recipient = util::js(body, "recipient");
        let mirror_lit = if mirror { "true" } else { "false" };
        let rec_path = intake_record_path(request_id.clone());

        std::sync::mutex_lock(lock);
        if std::fs::is_file(rec_path.clone()) {
            let prior = std::fs::read_to_string(rec_path).unwrap_or("");
            std::sync::mutex_unlock(lock);
            let same = util::js(prior.clone(), "sessionId") == session_id
                && util::js(prior.clone(), "message") == message
                && util::jtrue(prior.clone(), "mirror") == mirror
                && util::js(prior.clone(), "recipient") == recipient;
            if !same {
                respond(fd, 409, "{\"error\":{\"code\":\"intake_request_conflict\",\"message\":\"this Idempotency-Key was used with a different message\"}}");
                return true;
            }
            let st = util::js(prior, "state");
            if st == "route_changed" {
                respond(fd, 202, format!(
                    "{{\"contract\":\"carl.canonical-intake.v1\",\"requestId\":{},\"sessionId\":{},\"accepted\":true,\"execution\":\"route_changed\"}}",
                    util::jq(request_id), util::jq(session_id)
                ));
            } else {
                respond(fd, 202, format!(
                    "{{\"contract\":\"carl.canonical-intake.v1\",\"requestId\":{},\"sessionId\":{},\"accepted\":true}}",
                    util::jq(request_id), util::jq(session_id)
                ));
            }
            return true;
        }
        let current_tg = conversations::latest_telegram_key();
        if session_id.starts_with("telegram:") && !current_tg.is_empty() && current_tg != session_id {
            let rec = format!(
                "{{\"requestId\":{},\"sessionId\":{},\"message\":{},\"mirror\":{},\"recipient\":{},\"state\":\"route_changed\"}}",
                util::jq(request_id.clone()), util::jq(session_id.clone()), util::jq(message), mirror_lit, util::jq(recipient)
            );
            let _ = util::write_private(rec_path, format!("{}\n", rec));
            std::sync::mutex_unlock(lock);
            respond(fd, 202, format!(
                "{{\"contract\":\"carl.canonical-intake.v1\",\"requestId\":{},\"sessionId\":{},\"accepted\":true,\"execution\":\"route_changed\"}}",
                util::jq(request_id), util::jq(session_id)
            ));
            return true;
        }
        let job = format!(
            "{{\"requestId\":{},\"sessionId\":{},\"message\":{},\"mirror\":{},\"recipient\":{},\"state\":\"accepted\"}}",
            util::jq(request_id.clone()), util::jq(session_id.clone()), util::jq(message), mirror_lit, util::jq(recipient)
        );
        let _ = util::write_private(rec_path, format!("{}\n", job));
        std::sync::mutex_unlock(lock);

        let q = util::env_i64("CARL_INTAKE_QUEUE", -1);
        if q >= 0 {
            std::sync::channel_send(q, job);
        } else {
            run_intake_job(job);
        }
        respond(fd, 202, format!(
            "{{\"contract\":\"carl.canonical-intake.v1\",\"requestId\":{},\"sessionId\":{},\"accepted\":true}}",
            util::jq(request_id), util::jq(session_id)
        ));
        return true;
    }
    false
}

#[test]
fn test_header_and_bearer_auth() {
    let head = "POST /v1/policy/check HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer s3cret-value\r\ncontent-LENGTH: 12";
    assert_eq!(header(head, "Content-Length"), "12");
    assert_eq!(header(head, "authorization"), "Bearer s3cret-value");
    assert_eq!(header(head, "x-missing"), "");
    std::env::set_var("CARL_API_TOKEN", "s3cret-value");
    assert!(authorized(head));
    assert!(!authorized("GET / HTTP/1.1\r\nHost: x"));
    assert!(!authorized("GET / HTTP/1.1\r\nAuthorization: Bearer s3cret-valu"));
    assert!(!authorized("GET / HTTP/1.1\r\nAuthorization: Bearer s3cret-value-x"));
    assert!(!authorized("GET / HTTP/1.1\r\nAuthorization: Basic s3cret-value"));
    assert!(!authorized("GET / HTTP/1.1\r\nAuthorization: Bearer "));
    std::env::set_var("CARL_API_TOKEN", "");
    assert!(authorized("GET / HTTP/1.1\r\nHost: x"));
}

#[test]
fn test_prompt_from_messages() {
    assert_eq!(prompt_from_messages("{\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}"), "hi");
    assert_eq!(prompt_from_messages("{\"messages\":[{\"role\":\"system\",\"content\":\"be brief\"},{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"hi\"}]}]}"), "system: be brief\n\nuser: hi");
    assert_eq!(prompt_from_messages("{\"messages\":\"nope\"}"), "");
    assert_eq!(prompt_from_messages("{}"), "");
}

#[test]
fn test_compat_intake_helpers() {
    assert!(is_valid_idempotency_key("req_123-abc"));
    assert!(!is_valid_idempotency_key(""));
    assert!(!is_valid_idempotency_key("bad/key"));
    assert_eq!(intake_chat_target("telegram:dm:4242"), "4242");
    assert_eq!(intake_chat_target("telegram:group:-100123"), "-100123");
    assert_eq!(intake_chat_target("web:main"), "");
    assert_eq!(query_i64("limit=50&order=latest", "limit", 200), 50);
    assert_eq!(query_i64("order=latest", "limit", 200), 200);
}
