// Carl Web App PWA static asset server and /carl/* Portal API.
// Serves byte-for-byte identical static assets embedded in portal_assets.cl.

use crate::util;
use crate::config;
use crate::runner;
use crate::psyche;
use crate::schedules;
use crate::conversations;
use crate::telegram;
use crate::update;
use crate::portal_assets;
use crate::approvals;
use crate::gate;

fn http_status_name(code: i64) -> String {
    if code == 200 { return "OK"; }
    if code == 201 { return "Created"; }
    if code == 202 { return "Accepted"; }
    if code == 304 { return "Not Modified"; }
    if code == 400 { return "Bad Request"; }
    if code == 401 { return "Unauthorized"; }
    if code == 403 { return "Forbidden"; }
    if code == 404 { return "Not Found"; }
    if code == 405 { return "Method Not Allowed"; }
    if code == 409 { return "Conflict"; }
    if code == 410 { return "Gone"; }
    if code == 503 { return "Service Unavailable"; }
    "Internal Server Error"
}

fn send_json(fd: i64, code: i64, body: String) {
    let head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        code,
        http_status_name(code),
        body.len() as i64
    );
    let _ = std::net::write(fd, format!("{}{}", head, body));
}

fn send_err(fd: i64, code: i64, msg: String) {
    send_json(fd, code, format!("{{\"error\":{{\"message\":{}}}}}", util::jq(msg)));
}

pub fn serve_public_asset(fd: i64, path: String, if_none_match: String) {
    let tag = portal_assets::etag(path.clone());
    if !tag.is_empty() && if_none_match == tag {
        let resp = format!("HTTP/1.1 304 Not Modified\r\nETag: {}\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n", tag);
        let _ = std::net::write(fd, resp);
        return;
    }
    let body = portal_assets::body(path.clone());
    let ctype = portal_assets::content_type(path);
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nContent-Length: {}\r\nETag: {}\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n",
        ctype,
        body.len() as i64,
        tag
    );
    let _ = std::net::write(fd, format!("{}{}", head, body));
}

fn query_i64(query: String, key: String, dflt: i64) -> i64 {
    if query.is_empty() {
        return dflt;
    }
    let prefix = format!("{}=", key);
    for pair in query.split("&") {
        if pair.starts_with(prefix.clone()) {
            let val = pair.slice(prefix.len() as i64, pair.len() as i64);
            let r = val.parse_i64();
            if r.is_ok() {
                return r.unwrap();
            }
        }
    }
    dflt
}

fn handle_status(fd: i64) {
    let primary = runner::model();
    let fallbacks = config::fallbacks_json();
    let port = util::env_i64("CARL_ACTIVE_PORT", config::api_port());
    let started_at = util::env_or("CARL_STARTED_AT_ISO", util::iso_now());
    let tg_on = util::env_or("CARL_TELEGRAM_ACTIVE", "") == "1";
    let tg_state = if tg_on { "ok" } else if telegram::token().is_empty() { "off" } else { "ready" };
    let upd_check = if config::effective_update_check() { "true" } else { "false" };
    let upd_auto = if config::effective_update_auto() { "true" } else { "false" };
    let body = format!(
        "{{\"ok\":true,\"version\":{},\"startedAt\":{},\"activeRuns\":{},\"conversations\":{},\"conversationsOpen\":[],\"primary\":{},\"fallbacks\":{},\"limits\":{{}},\"telegram\":{{\"state\":{},\"error\":\"\"}},\"api\":{{\"state\":\"ok\",\"port\":{}}},\"schedules\":{},\"lessons\":{},\"updateAvailable\":null,\"updateNotes\":\"\",\"updateCheck\":{},\"updateAuto\":{}}}",
        util::jq(util::version()),
        util::jq(started_at),
        schedules::running_count(),
        conversations::open_count(),
        util::jq(primary),
        fallbacks,
        util::jq(tg_state),
        port,
        schedules::count(),
        psyche::lesson_count(),
        upd_check,
        upd_auto
    );
    send_json(fd, 200, body);
}

fn handle_portal_update(fd: i64, body: String) {
    let action = util::js(body.clone(), "action");
    if action == "check" {
        let msg = update::check_summary();
        config::append_log("info", format!("update check: {}", msg));
        send_json(fd, 200, format!("{{\"message\":{}}}", util::jq(msg)));
        return;
    }
    if action == "skip" {
        send_json(fd, 200, "{\"message\":\"Skipped current release notice.\"}");
        return;
    }
    if action == "install" {
        config::append_log("info", "update requested from the web app");
        send_json(fd, 202, "{\"message\":\"Run `carl update` from your terminal to install the latest native release.\"}");
        return;
    }
    if action == "auto" {
        let on = util::jtrue(body, "on");
        let _ = config::set_update_prefs(config::effective_update_check(), on);
        let msg = if on { "Automatic update installs enabled." } else { "Automatic update installs disabled." };
        send_json(fd, 200, format!("{{\"message\":{}}}", util::jq(msg)));
        return;
    }
    if action == "checks" {
        let on = util::jtrue(body, "on");
        let _ = config::set_update_prefs(on, config::effective_update_auto());
        let msg = if on { "Automatic update checks enabled." } else { "Automatic update checks disabled." };
        send_json(fd, 200, format!("{{\"message\":{}}}", util::jq(msg)));
        return;
    }
    send_err(fd, 400, "action must be install, check, skip, or auto/checks with a boolean on");
}

// ---- Questions of the agent, on the open stream of its turn ----

pub fn offer_approval(fd: i64, req: String) -> bool {
    let ev = format!("event: approval\ndata: {{\"id\":{},\"command\":{},\"reason\":{},\"expires_at\":{}}}\n\n",
    util::jq(util::js(req.clone(), "approval_id")), util::jq(util::js(req.clone(), "command")), util::jq(util::js(req.clone(), "reason")), util::ji(req, "expires_at", 0));
    std::net::write(fd, ev) > 0
}

pub fn approval_closed(fd: i64, id: String, status: String) {
    let _ = std::net::write(fd, format!("event: approval_closed\ndata: {{\"id\":{},\"status\":{}}}\n\n", util::jq(id), util::jq(status)));
}

// A comment line: a proxy between the browser and Carl may drop a stream that stays silent while someone decides.
pub fn keep_alive(fd: i64) {
    let _ = std::net::write(fd, ": waiting\n\n");
}

// GET lists what waits in this conversation (after a reload the stream is gone, the question is not); POST {"id","decision"}
// decides it. The caller holds the API key, as for every /carl route.
fn handle_approvals(fd: i64, method: String, key: String, body: String) {
    let subject = format!("web/{}", key);
    if method == "GET" {
        send_json(fd, 200, format!("{{\"data\":{}}}", approvals::agent_pending(subject)));
        return;
    }
    if method != "POST" {
        send_err(fd, 405, "use GET or POST");
        return;
    }
    let res = approvals::decide_for_chat(util::js(body.clone(), "id"), subject, util::js(body, "decision"));
    if !util::jtrue(res.clone(), "ok") {
        send_err(fd, util::ji(res.clone(), "http", 500), util::js(res, "error"));
        return;
    }
    send_json(fd, 200, format!("{{\"status\":{}}}", util::jq(util::js(res, "status"))));
}

fn handle_post_message(fd: i64, key: String, body: String) {
    let text = util::trim(util::js(body, "text"));
    if text.is_empty() {
        send_err(fd, 400, "text is required");
        return;
    }
    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
    let _ = std::net::write(fd, head);
    let t0 = std::time::unix_ms();
    // With --once there is no second request that could carry an answer, so nobody can be asked.
    let channel = if util::env_or("CARL_TURN_QUEUE", "").is_empty() { "" } else { "web" };
    let res = runner::run_turn(text.clone(), "", channel, key.clone(), fd);
    let elapsed = std::time::unix_ms() - t0;
    let ms = if elapsed < 0 { 0 } else { elapsed };
    if util::jtrue(res.clone(), "ok") {
        let reply = util::js(res.clone(), "text");
        let model = util::js(res, "model");
        conversations::record_turn(key, text, reply.clone(), model.clone());
        let ev1 = format!("event: text\ndata: {{\"text\":{}}}\n\n", util::jq(reply.clone()));
        let ev2 = format!(
            "event: done\ndata: {{\"ok\":true,\"text\":{},\"model\":{},\"ms\":{}}}\n\n",
            util::jq(reply),
            util::jq(model),
            ms
        );
        let _ = std::net::write(fd, format!("{}{}", ev1, ev2));
    } else {
        let err = util::js(res, "error");
        let ev = format!(
            "event: done\ndata: {{\"ok\":false,\"error\":{},\"text\":\"\",\"model\":\"\",\"ms\":{}}}\n\n",
            util::jq(err),
            ms
        );
        let _ = std::net::write(fd, ev);
    }
}

fn handle_conversations(fd: i64, method: String, path: String, query: String, body: String) {
    if path == "/carl/conversations" {
        if method != "GET" { send_err(fd, 405, "use GET"); return; }
        send_json(fd, 200, conversations::list_json());
        return;
    }
    // /carl/conversations/<encoded-key>/<action>
    let rest = path.slice(20, path.len() as i64);
    let slash = rest.find("/");
    if slash <= 0 {
        send_err(fd, 404, "no such route");
        return;
    }
    let raw_key = rest.slice(0, slash);
    let action = rest.slice(slash + 1, rest.len() as i64);
    let key = util::url_decode(raw_key);
    if !conversations::is_valid_key(key.clone()) {
        send_err(fd, 400, "conversation key may use letters, digits and _ . : @ - (max 160)");
        return;
    }
    if action == "messages" {
        if method == "GET" {
            let limit = query_i64(query, "limit", 200);
            send_json(fd, 200, conversations::messages_json(key, limit));
            return;
        }
        if method == "POST" {
            handle_post_message(fd, key, body);
            return;
        }
        send_err(fd, 405, "use GET or POST");
        return;
    }
    if action == "approvals" {
        handle_approvals(fd, method, key, body);
        return;
    }
    if action == "stop" && method == "POST" {
        send_json(fd, 200, if gate::stop("web", key) > 0 { "{\"stopped\":true}" } else { "{\"stopped\":false}" });
        return;
    }
    if action == "new" && method == "POST" {
        conversations::reset_key(key);
        send_json(fd, 200, "{\"reset\":true}");
        return;
    }
    send_err(fd, 404, "no such route");
}

fn handle_schedules(fd: i64, method: String, path: String, body: String) {
    if path == "/carl/schedules" {
        if method == "GET" {
            send_json(fd, 200, schedules::portal_list_json());
            return;
        }
        if method == "POST" {
            let name = util::trim(util::js(body.clone(), "name"));
            let when = util::trim(util::js(body.clone(), "when"));
            let prompt = util::trim(util::js(body.clone(), "prompt"));
            let command = util::trim(util::js(body.clone(), "command"));
            let deliver = util::trim(util::js(body, "deliver"));
            if name.is_empty() || when.is_empty() {
                send_err(fd, 400, "name and when are required");
                return;
            }
            if prompt.is_empty() && command.is_empty() {
                send_err(fd, 400, "prompt or command is required");
                return;
            }
            let job = schedules::add_job(name, when, prompt, command, deliver);
            send_json(fd, 201, job);
            return;
        }
        send_err(fd, 405, "use GET or POST");
        return;
    }
    if method != "POST" {
        send_err(fd, 405, "use POST");
        return;
    }
    // /carl/schedules/<id>/<action>
    let rest = path.slice(16, path.len() as i64);
    let slash = rest.find("/");
    if slash <= 0 {
        send_err(fd, 404, "no such route");
        return;
    }
    let id = util::url_decode(rest.slice(0, slash));
    let action = rest.slice(slash + 1, rest.len() as i64);
    if action == "remove" {
        let ok = schedules::remove_by_id(id);
        let b = if ok { "true" } else { "false" };
        send_json(fd, 200, format!("{{\"removed\":{}}}", b));
        return;
    }
    if action == "pause" {
        if !schedules::set_enabled(id, false) { send_err(fd, 404, "schedule not found"); return; }
        send_json(fd, 200, "{\"ok\":true}");
        return;
    }
    if action == "resume" {
        if !schedules::set_enabled(id, true) { send_err(fd, 404, "schedule not found"); return; }
        send_json(fd, 200, "{\"ok\":true}");
        return;
    }
    if action == "run" {
        if !schedules::trigger_run_by_id(id) { send_err(fd, 404, "schedule not found"); return; }
        send_json(fd, 202, "{\"started\":true}");
        return;
    }
    send_err(fd, 404, "no such route");
}

fn handle_psyche(fd: i64, method: String, path: String, body: String) {
    if path == "/carl/psyche" {
        if method != "GET" { send_err(fd, 405, "use GET"); return; }
        send_json(fd, 200, psyche::portal_psyche_json());
        return;
    }
    if path == "/carl/psyche/self" || path == "/carl/psyche/persona" {
        if method != "PUT" { send_err(fd, 405, "use PUT"); return; }
        let txt = util::js(body, "text");
        if util::trim(txt.clone()).is_empty() {
            send_err(fd, 400, "text is required");
            return;
        }
        let which = if path.ends_with("self") { "self" } else { "persona" };
        send_json(fd, 200, psyche::save_portal_layer(which, txt));
        return;
    }
    if path == "/carl/reflect" {
        if method != "POST" { send_err(fd, 405, "use POST"); return; }
        send_json(fd, 200, psyche::reflect_portal_json());
        return;
    }
    send_err(fd, 404, "no such route");
}

// A turn may wait minutes for an answer that needs a connection of its own, so turns never hold one of the workers that
// accept connections. Returns false when the caller has to handle the request itself.
pub fn queue_turn(fd: i64, method: String, path: String, body: String) -> bool {
    let queue = util::env_i64("CARL_TURN_QUEUE", -1);
    if queue < 0 || method != "POST" || !path.starts_with("/carl/conversations/") || !path.ends_with("/messages") {
        return false;
    }
    std::sync::channel_send(queue, format!("{{\"fd\":{},\"path\":{},\"body\":{}}}", fd, util::jq(path), util::jq(body)));
    true
}

pub fn turn_loop(queue: i64) -> i64 {
    while true {
        match std::sync::channel_recv(queue) {
            Some(job) => {
                let fd = util::ji(job.clone(), "fd", -1);
                dispatch(fd, "POST", util::js(job.clone(), "path"), "", util::js(job, "body"));
                std::net::close(fd);
            }
            None => { break; }
        }
    }
    0
}

pub fn dispatch(fd: i64, method: String, path: String, query: String, body: String) {
    if path == "/carl/status" {
        if method != "GET" { send_err(fd, 405, "use GET"); return; }
        handle_status(fd);
        return;
    }
    if path == "/carl/update" {
        if method != "POST" { send_err(fd, 405, "use POST"); return; }
        handle_portal_update(fd, body);
        return;
    }
    if path == "/carl/models" {
        if method != "GET" { send_err(fd, 405, "use GET"); return; }
        let resp = format!(
            "{{\"primary\":{},\"fallbacks\":{},\"available\":[]}}",
            util::jq(runner::model()),
            config::fallbacks_json()
        );
        send_json(fd, 200, resp);
        return;
    }
    if path == "/carl/logs" {
        if method != "GET" { send_err(fd, 405, "use GET"); return; }
        let lines = query_i64(query, "lines", 200);
        send_json(fd, 200, config::read_logs_json(lines));
        return;
    }
    if path == "/carl/conversations" || path.starts_with("/carl/conversations/") {
        handle_conversations(fd, method, path, query, body);
        return;
    }
    if path == "/carl/schedules" || path.starts_with("/carl/schedules/") {
        handle_schedules(fd, method, path, body);
        return;
    }
    if path == "/carl/psyche" || path.starts_with("/carl/psyche/") || path == "/carl/reflect" {
        handle_psyche(fd, method, path, body);
        return;
    }
    send_err(fd, 404, "no such route");
}

pub fn cmd_app(args: Vec<String>) -> i64 {
    let host = config::api_host();
    let port = config::api_port();
    let url = format!("http://{}:{}/", host, port);
    println!("Carl web app: {}", url);
    let mut open_it = false;
    for a in args {
        if a == "--open" || a == "--install" { open_it = true; }
    }
    if open_it && std::env::os() == "macos" {
        let mut oargs: Vec<String> = Vec::new();
        oargs.push(url);
        let _ = std::process::run("/usr/bin/open", oargs);
    }
    0
}
