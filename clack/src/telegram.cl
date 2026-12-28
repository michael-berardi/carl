use crate::util;
use crate::config;
use crate::compat;
use crate::ultravox;
use crate::schedules;
use crate::gate;
use crate::approvals;
use crate::policy;
use crate::runner;
use crate::conversations;
// Native Telegram Bot API client, group archive, voice transcription, and tap-to-approve chat flow.
//
// Reads telegram config from carl.json (tokenEnv, allowFrom, homeChat, groups) with env overrides:
//   CARL_TELEGRAM_BOT_TOKEN   bot token
//   CARL_TELEGRAM_API_BASE    API base URL (default https://api.telegram.org)
//   CARL_ALLOWED_CHAT_IDS     comma-separated chat ids

pub fn token() -> String {
    config::telegram_token()
}

pub fn api_base() -> String {
    let mut b = util::env_or("CARL_TELEGRAM_API_BASE", "https://api.telegram.org");
    while b.ends_with("/") {
        b = b.slice(0, (b.len() as i64) - 1);
    }
    b
}

pub fn allowed_count() -> i64 {
    let mut n = config::telegram_allow_from().len() as i64;
    let groups = config::telegram_groups_json();
    let gn = util::jarr_len(groups);
    if gn > 0 {
        n = n + gn;
    }
    n
}

fn find_group_json(chat_id: String) -> String {
    let groups = config::telegram_groups_json();
    let gn = util::jarr_len(groups.clone());
    let mut i: i64 = 0;
    while i < gn {
        let g = util::jarr_item(groups.clone(), i);
        if util::js(g.clone(), "chat") == chat_id {
            return g;
        }
        i = i + 1;
    }
    ""
}

// Strict allowlist: exact id match against CARL_ALLOWED_CHAT_IDS, telegram.allowFrom, or telegram.groups[].chat.
pub fn chat_allowed(chat_id: String) -> bool {
    if !util::is_chat_id(chat_id.clone()) {
        return false;
    }
    for id in config::telegram_allow_from() {
        if id == chat_id {
            return true;
        }
    }
    !find_group_json(chat_id).is_empty()
}

fn archive_group_message(chat_id: String, msg_id: i64, from_id: String, from_name: String, text: String) {
    let gdir = std::path::join(std::path::join(config::carl_home(), "groups"), chat_id);
    let _ = std::fs::create_dir_all(gdir.clone());
    let file = std::path::join(gdir, "messages.jsonl");
    let line = format!(
        "{{\"at\":{},\"id\":{},\"from_id\":{},\"from_name\":{},\"text\":{}}}\n",
        util::jq(util::iso_now()), msg_id, util::jq(from_id), util::jq(from_name), util::jq(text)
    );
    let mut existing = String::new();
    if std::fs::is_file(file.clone()) {
        let r = std::fs::read_to_string(file.clone());
        if r.is_ok() {
            existing = r.unwrap();
            if (existing.len() as i64) > 2097152 {
                let start = (existing.len() as i64) - 1048576;
                let cut = existing.slice(start, existing.len() as i64);
                let nl = cut.find("\n");
                existing = if nl >= 0 { cut.slice(nl + 1, cut.len() as i64) } else { cut };
            }
        }
    }
    let _ = util::write_private(file, format!("{}{}", existing, line));
}

fn group_member_name(group_json: String, from_id: String, fallback: String) -> String {
    let members = util::jsub(group_json, "members");
    if members != "null" && members.starts_with("{") {
        let m = util::js(members, from_id);
        if !m.is_empty() {
            return m;
        }
    }
    if !fallback.is_empty() {
        return fallback;
    }
    "member"
}

fn is_group_addressed(msg: String, text: String) -> bool {
    let trimmed = util::trim(text.clone());
    if trimmed.starts_with("/") {
        return true;
    }
    let reply = util::jsub(msg, "reply_to_message");
    if reply != "null" && reply.starts_with("{") {
        let rfrom = util::jsub(reply, "from");
        if util::jtrue(rfrom, "is_bot") {
            return true;
        }
    }
    let bot_name = util::trim(config::config_str("name")).to_lower();
    if !bot_name.is_empty() {
        let lower = trimmed.to_lower();
        if lower.starts_with(format!("{} ", bot_name))
            || lower.starts_with(format!("{},", bot_name))
            || lower.starts_with(format!("{}:", bot_name))
            || lower.contains(format!("@{}", bot_name))
            || lower == bot_name
        {
            return true;
        }
    }
    false
}

fn download_telegram_file(file_id: String, out_path: String) -> bool {
    let resp = api("getFile", format!("{{\"file_id\":{}}}", util::jq(file_id)), 20000);
    if resp.is_empty() || !util::jtrue(resp.clone(), "ok") {
        return false;
    }
    let fpath = util::js(util::jsub(resp, "result"), "file_path");
    if fpath.is_empty() {
        return false;
    }
    let url = format!("{}/file/bot{}/{}", api_base(), token(), fpath);
    let mut args: Vec<String> = Vec::new();
    args.push("-fsSL");
    args.push("--max-time");
    args.push("30");
    args.push("-o");
    args.push(out_path);
    args.push(url);
    let r = std::process::run_timeout("/usr/bin/curl", args, "", 35000);
    r.ok
}

// Calls a Bot API method. Returns the response body, or "" on a transport or API failure.
fn api(method: String, body: String, timeout_ms: i64) -> String {
    let tok = token();
    let url = format!("{}/bot{}/{}", api_base(), tok, method);
    let connect_ms = if timeout_ms > 0 && timeout_ms < 10000 { timeout_ms } else { 10000 };
    let opts = format!("{{\"timeout_ms\":{},\"connect_timeout_ms\":{}}}", timeout_ms, connect_ms);
    let r = std::http::send("POST", url, "{\"Content-Type\":\"application/json\"}", body, opts);
    if !r.ok {
        util::note(format!("telegram {} failed: {}", method, util::redact(r.error, tok)));
        return "";
    }
    if r.status != 200 {
        util::note(format!("telegram {} returned HTTP {}", method, r.status));
        return "";
    }
    r.body
}

pub fn approval_keyboard(id: String) -> String {
    format!("{{\"inline_keyboard\":[[{{\"text\":\"Approve\",\"callback_data\":{}}},{{\"text\":\"Deny\",\"callback_data\":{}}}]]}}",
    util::jq(format!("approve:{}", id)), util::jq(format!("deny:{}", id)))
}

// Asks about a command of the agent. The whole command is shown, in messages before the card when it does not fit on it: a tap
// must never approve a part nobody saw. Returns false when it could not all be sent.
pub fn ask_for_agent(chat_id: String, req: String) -> bool {
    let command = util::js(req.clone(), "command");
    let id = util::js(req.clone(), "approval_id");
    let mut shown = command.clone();
    if (command.len() as i64) > 3000 {
        let mut rest = command.clone();
        while !rest.is_empty() {
            let part = util::truncate_utf8(rest.clone(), 3500);
            if part.is_empty() || !send_message(chat_id.clone(), part.clone(), "") {
                return false;
            }
            rest = rest.slice(part.len() as i64, rest.len() as i64);
        }
        shown = format!("(the {} bytes above)", command.len() as i64);
    }
    let card = format!("The agent wants to run\n\n{}\n\nWhy Carl asks: {}\nExpires in {}s. Nothing runs until you tap.",
    shown, util::js(req.clone(), "reason"), util::ji(req, "ttl_secs", 0));
    let keyboard = format!("{{\"inline_keyboard\":[[{{\"text\":\"Run once\",\"callback_data\":{}}},{{\"text\":\"Deny\",\"callback_data\":{}}}]]}}",
    util::jq(format!("approve:{}", id)), util::jq(format!("deny:{}", id)));
    send_message(chat_id, card, keyboard)
}

fn is_pre_request_connect_error(err: String) -> bool {
    let low = err.to_lower();
    low.contains("couldn't connect")
        || low.contains("could not connect")
        || low.contains("connection refused")
        || low.contains("failed to connect")
        || low.contains("could not resolve")
        || low.contains("couldn't resolve")
        || low.contains("no route to host")
        || low.contains("network is unreachable")
}

pub fn send_message_detailed(chat_id: String, text: String, reply_markup: String) -> String {
    if !util::is_chat_id(chat_id.clone()) {
        return "{\"ok\":false,\"success\":false,\"platform\":\"telegram\",\"channel\":\"telegram\",\"error\":\"invalid telegram chat id\"}";
    }
    let tok = token();
    if tok.is_empty() {
        return "{\"ok\":false,\"success\":false,\"platform\":\"telegram\",\"channel\":\"telegram\",\"error\":\"Telegram bot token is not set\"}";
    }
    let body_text = util::truncate_utf8(text, 4000);
    let mut body = format!("{{\"chat_id\":{},\"text\":{}}}", chat_id, util::jq(body_text.clone()));
    if !reply_markup.is_empty() {
        body = format!("{{\"chat_id\":{},\"text\":{},\"reply_markup\":{}}}", chat_id, util::jq(body_text.clone()), reply_markup.clone());
    }
    let url = format!("{}/bot{}/sendMessage", api_base(), tok);
    let r = std::http::request("POST", url, "{\"Content-Type\":\"application/json\"}", body, 20000);
    if !r.ok {
        let raw_err = util::redact(r.error, tok);
        if is_pre_request_connect_error(raw_err.clone()) {
            let err = format!("could not be reached (no connection): {}", raw_err);
            util::note(format!("telegram sendMessage failed: {}", err));
            compat::record_telegram_delivery(chat_id.clone(), body_text, reply_markup, 0, "failed", err.clone());
            return format!("{{\"ok\":false,\"success\":false,\"platform\":\"telegram\",\"channel\":\"telegram\",\"chat_id\":{},\"error\":{}}}", util::jq(chat_id), util::jq(err));
        }
        util::note(format!("telegram sendMessage outcome unknown: {}", raw_err));
        compat::record_telegram_delivery(chat_id.clone(), body_text, reply_markup, 0, "unknown", raw_err.clone());
        return format!("{{\"ok\":false,\"success\":false,\"platform\":\"telegram\",\"channel\":\"telegram\",\"chat_id\":{},\"error\":{}}}", util::jq(chat_id), util::jq(raw_err));
    }
    if r.status >= 400 && r.status < 500 {
        let desc = util::js(r.body.clone(), "description");
        let err = if !desc.is_empty() {
            util::redact(desc, tok)
        } else {
            util::redact(util::http_failure(r.error, r.status, ""), tok)
        };
        util::note(format!("telegram sendMessage refused: {}", err));
        compat::record_telegram_delivery(chat_id.clone(), body_text, reply_markup, 0, "failed", err.clone());
        return format!("{{\"ok\":false,\"success\":false,\"platform\":\"telegram\",\"channel\":\"telegram\",\"chat_id\":{},\"error\":{}}}", util::jq(chat_id), util::jq(err));
    }
    if r.status != 200 || !util::jtrue(r.body.clone(), "ok") {
        let desc = util::js(r.body.clone(), "description");
        let err = util::redact(util::http_failure(r.error, r.status, desc), tok);
        util::note(format!("telegram sendMessage outcome unknown: {}", err));
        compat::record_telegram_delivery(chat_id.clone(), body_text, reply_markup, 0, "unknown", err.clone());
        return format!("{{\"ok\":false,\"success\":false,\"platform\":\"telegram\",\"channel\":\"telegram\",\"chat_id\":{},\"error\":{}}}", util::jq(chat_id), util::jq(err));
    }
    let res = util::jsub(r.body, "result");
    let mid = util::ji(res, "message_id", 0);
    if mid <= 0 {
        let err = "telegram sendMessage returned no message_id";
        util::note(err);
        compat::record_telegram_delivery(chat_id.clone(), body_text, reply_markup, 0, "unknown", err);
        return format!("{{\"ok\":false,\"success\":false,\"platform\":\"telegram\",\"channel\":\"telegram\",\"chat_id\":{},\"error\":{}}}", util::jq(chat_id), util::jq(err));
    }
    compat::record_telegram_delivery(chat_id.clone(), body_text, reply_markup, mid, "delivered", "");
    format!(
        "{{\"ok\":true,\"success\":true,\"platform\":\"telegram\",\"channel\":\"telegram\",\"chat_id\":{},\"message_id\":{},\"message_ids\":[{}]}}",
        util::jq(chat_id), mid, mid
    )
}

pub fn send_message(chat_id: String, text: String, reply_markup: String) -> bool {
    util::jtrue(send_message_detailed(chat_id, text, reply_markup), "ok")
}

pub fn edit_message_text(chat_id: String, message_id: i64, text: String) -> bool {
    if !util::is_chat_id(chat_id.clone()) {
        return false;
    }
    let body = format!("{{\"chat_id\":{},\"message_id\":{},\"text\":{}}}", chat_id, message_id, util::jq(util::truncate_utf8(text, 4000)));
    !api("editMessageText", body, 20000).is_empty()
}

pub fn answer_callback_query(callback_id: String, text: String, alert: bool) -> bool {
    let mut show = "false";
    if alert {
        show = "true";
    }
    let body = format!("{{\"callback_query_id\":{},\"text\":{},\"show_alert\":{}}}", util::jq(callback_id), util::jq(util::truncate_utf8(text, 190)), show);
    !api("answerCallbackQuery", body, 20000).is_empty()
}

fn offset_path() -> String {
    std::path::join(util::state_dir(), "telegram.offset")
}

fn load_offset() -> i64 {
    let r = std::fs::read_to_string(offset_path());
    if r.is_err() {
        return 0;
    }
    let p = util::trim(r.unwrap()).parse_i64();
    if p.is_ok() {
        return p.unwrap();
    }
    0
}

fn help_text() -> String {
    "Commands:\n/run <command> - ask to run a shell command (always needs a tap to approve)\n/policy <command> - show how a command is classified\n/stop - stop the turn in this chat\n/help - this message\nAny other text is sent to the configured Gauss runner."
}

// First word of a message with any @botname suffix removed, e.g. "/run@bot ls" -> "/run".
fn command_word(text: String) -> String {
    let mut first = text.clone();
    let sp = text.find(" ");
    if sp >= 0 {
        first = text.slice(0, sp);
    }
    let nl = first.find("\n");
    if nl >= 0 {
        first = first.slice(0, nl);
    }
    let at = first.find("@");
    if at >= 0 {
        first = first.slice(0, at);
    }
    first
}

fn command_rest(text: String) -> String {
    let sp = text.find(" ");
    let nl = text.find("\n");
    let mut cut = sp;
    if nl >= 0 {
        if cut < 0 {
            cut = nl;
        }
        if nl < cut {
            cut = nl;
        }
    }
    if cut < 0 {
        return "";
    }
    util::trim(text.slice(cut + 1, text.len() as i64))
}

fn handle_run(chat_id: String, command: String, lock: i64) {
    if command.is_empty() {
        let _ = send_message(chat_id, "Usage: /run <command>", "");
        return;
    }
    let ttl = util::env_i64("CARL_APPROVAL_TTL_SECS", approvals::DEFAULT_TTL);
    std::sync::mutex_lock(lock);
    let req = approvals::request_approval(chat_id.clone(), command.clone(), ttl);
    std::sync::mutex_unlock(lock);
    let status = util::js(req.clone(), "status");
    if status == "denied_by_policy" {
        let _ = send_message(chat_id, format!("Blocked by policy: {}\nThis command cannot be approved.", util::js(req, "reason")), "");
        return;
    }
    if status != "pending" {
        let _ = send_message(chat_id, format!("Could not create an approval: {}", util::js(req, "error")), "");
        return;
    }
    let id = util::js(req.clone(), "approval_id");
    let card = format!("Approval needed\n\nCommand:\n{}\n\nPolicy: {} (risk {}): {}\nExpires in {}s. Tap to decide.",
    util::js(req.clone(), "command"), util::js(req.clone(), "decision"), util::ji(req.clone(), "risk", 0), util::js(req.clone(), "reason"), util::ji(req, "ttl_secs", 0));
    let _ = send_message(chat_id, card, approval_keyboard(id));
}

// ---- Agent turns ----
//
// A turn may wait minutes for a tap, and the tap arrives through the same poll that brought the message, so turns run beside
// the poll. A chat with a turn under way keeps its lane, so its messages are answered one after another; any other chat gets
// a lane that is free, or a new one.

const MAX_LANES: i64 = 64;

struct Lanes {
    finished: i64, inbox: Vec<i64>, chat: Vec<String>, waiting: Vec<i64>
}

fn open_lanes() -> Lanes {
    Lanes { finished: std::sync::channel_new(), inbox: Vec::new (), chat: Vec::new (), waiting: Vec::new () }
}

fn lane_loop(inbox: i64) -> i64 {
    let hello = std::sync::channel_recv(inbox).unwrap_or("").split(" ");
    let finished = hello[0].parse_i64().unwrap_or(-1);
    while true {
        match std::sync::channel_recv(inbox) {
            Some(job) => {
                answer_message(util::js(job.clone(), "chat"), util::js(job.clone(), "chat_type"), util::js(job, "text"));
                std::sync::channel_send(finished, hello[1].clone());
            }
            None => { break; }
        }
    }
    0
}

// Notes the turns that ended. Returns how many are still going on or waiting.
fn settle(lanes: &mut Lanes) -> i64 {
    while true {
        match std::sync::channel_try_recv(lanes.finished) {
            Some(n) => {
                let i = n.parse_i64().unwrap_or(-1);
                if i >= 0 && i < (lanes.waiting.len() as i64) { lanes.waiting[i as usize] = lanes.waiting[i as usize] - 1; }
            }
            None => { break; }
        }
    }
    let mut busy: i64 = 0;
    for n in lanes.waiting.clone() { busy = busy + n; }
    busy
}

// The lane for the next message of a chat; -1 when there is none.
fn lane_for(lanes: &mut Lanes, chat_id: String) -> i64 {
    let n = lanes.inbox.len() as i64;
    let mut free: i64 = -1;
    let mut i: i64 = 0;
    while i < n {
        if lanes.waiting[i as usize] > 0 {
            if lanes.chat[i as usize] == chat_id { return i; }
        } else if free < 0 {
            free = i;
        }
        i = i + 1;
    }
    if free < 0 && n < MAX_LANES {
        let inbox = std::sync::channel_new();
        std::sync::channel_send(inbox, format!("{} {}", lanes.finished, n));
        if std::thread::spawn(lane_loop, inbox) > 0 {
            lanes.inbox.push(inbox);
            lanes.chat.push("");
            lanes.waiting.push(0);
            free = n;
        }
    }
    free
}

fn start_turn(chat_id: String, chat_type: String, text: String, lanes: &mut Lanes) {
    let _ = settle(&mut *lanes);
    let lane = lane_for(&mut *lanes, chat_id.clone());
    if lane < 0 {
        let _ = send_message(chat_id, "Carl is working in too many chats at once. Send this again in a moment.", "");
        return;
    }
    lanes.chat[lane as usize] = chat_id.clone();
    lanes.waiting[lane as usize] = lanes.waiting[lane as usize] + 1;
    std::sync::channel_send(lanes.inbox[lane as usize], format!("{{\"chat\":{},\"chat_type\":{},\"text\":{}}}", util::jq(chat_id), util::jq(chat_type), util::jq(text)));
}

fn answer_message(chat_id: String, chat_type: String, text: String) {
    let r = runner::run_turn(text.clone(), "", "telegram", chat_id.clone(), -1);
    if util::jtrue(r.clone(), "ok") {
        let mut reply = util::js(r.clone(), "text");
        if reply.is_empty() {
            reply = "(empty reply)";
        }
        let model = util::js(r, "model");
        conversations::record_turn(conversations::telegram_key(chat_id.clone(), chat_type), text, reply.clone(), model);
        let _ = send_message(chat_id, reply, "");
    } else {
        let _ = send_message(chat_id, format!("Runner error: {}", util::js(r, "error")), "");
    }
}

fn handle_message(msg: String, lock: i64, lanes: &mut Lanes) {
    let chat_obj = util::jsub(msg.clone(), "chat");
    let chat_id = util::js(chat_obj.clone(), "id");
    let chat_type = util::js(chat_obj, "type");
    if !chat_allowed(chat_id.clone()) {
        // No reply: an unlisted chat learns nothing about the bot.
        util::note(format!("ignored a message from chat {} (not in allowlist)", chat_id));
        return;
    }
    let msg_id = util::ji(msg.clone(), "message_id", 0);
    let from_obj = util::jsub(msg.clone(), "from");
    let from_id = util::js(from_obj.clone(), "id");
    let from_first = util::js(from_obj, "first_name");

    let mut text = util::trim(util::js(msg.clone(), "text"));
    if text.is_empty() {
        text = util::trim(util::js(msg.clone(), "caption"));
    }
    if text.is_empty() && ultravox::enabled() {
        let voice = util::jsub(msg.clone(), "voice");
        let audio = util::jsub(msg.clone(), "audio");
        let mut fid = String::new();
        let mut ext = "ogg";
        if voice != "null" && voice.starts_with("{") {
            fid = util::js(voice, "file_id");
        } else if audio != "null" && audio.starts_with("{") {
            fid = util::js(audio, "file_id");
            ext = "m4a";
        }
        if !fid.is_empty() {
            let mdir = std::path::join(config::carl_home(), "media");
            let _ = std::fs::create_dir_all(mdir.clone());
            let mpath = std::path::join(mdir, format!("{}-{}.{}", chat_id, msg_id, ext));
            if download_telegram_file(fid, mpath.clone()) {
                text = ultravox::voice_note(mpath);
            }
        }
    }
    if text.is_empty() {
        return;
    }

    let group_json = find_group_json(chat_id.clone());
    if !group_json.is_empty() || chat_type == "group" || chat_type == "supergroup" {
        let who = group_member_name(group_json, from_id, from_first);
        archive_group_message(chat_id.clone(), msg_id, util::js(util::jsub(msg.clone(), "from"), "id"), who.clone(), text.clone());
        if !is_group_addressed(msg.clone(), text.clone()) {
            return;
        }
        if !text.starts_with("/") {
            text = format!("[from {} #{}]\n{}", who, msg_id, text);
        }
    }

    let word = command_word(text.clone());
    if word == "/run" {
        handle_run(chat_id, command_rest(text), lock);
        return;
    }
    if word == "/status" {
        let st = format!("Carl {} (Clack native) · model: {} · pending approvals: {} · schedules: {}", util::version(), runner::model(), approvals::pending_count(), schedules::count());
        let _ = send_message(chat_id, st, "");
        return;
    }
    if word == "/model" {
        let cur = runner::model();
        let _ = send_message(chat_id, if cur.is_empty() { "No model configured." } else { format!("Active model: {}", cur) }, "");
        return;
    }
    if word == "/schedules" {
        let _ = send_message(chat_id, format!("Configured schedules: {}", schedules::count()), "");
        return;
    }
    if word == "/stop" {
        let _ = send_message(chat_id.clone(), if gate::stop("telegram", chat_id) > 0 { "Stopped." } else { "Nothing is running here." }, "");
        return;
    }
    if word == "/new" || word == "/compact" {
        conversations::reset_key(conversations::telegram_key(chat_id.clone(), chat_type));
        let _ = send_message(chat_id, "Started a fresh conversation.", "");
        return;
    }
    if word == "/policy" {
        let cmd = command_rest(text);
        if cmd.is_empty() {
            let _ = send_message(chat_id, "Usage: /policy <command>", "");
            return;
        }
        let d = policy::classify(cmd);
        let _ = send_message(chat_id, format!("{} (risk {}): {}", util::js(d.clone(), "decision"), util::ji(d.clone(), "risk", 0), util::js(d, "reason")), "");
        return;
    }
    if word == "/start" || word == "/help" {
        let _ = send_message(chat_id, help_text(), "");
        return;
    }
    start_turn(chat_id, chat_type, text, lanes);
}

fn handle_callback(cb: String, lock: i64) {
    let cb_id = util::js(cb.clone(), "id");
    let data = util::js(cb.clone(), "data");
    let from_id = util::js(util::jsub(cb.clone(), "from"), "id");
    let m = util::jsub(cb, "message");
    let chat_obj = util::jsub(m.clone(), "chat");
    let chat_id = util::js(chat_obj.clone(), "id");
    let chat_type = util::js(chat_obj, "type");
    let message_id = util::ji(m.clone(), "message_id", 0);
    let orig_text = util::js(m, "text");
    if !chat_allowed(chat_id.clone()) {
        util::note(format!("ignored a button tap from chat {} (not in allowlist)", chat_id));
        let _ = answer_callback_query(cb_id, "Not authorized.", true);
        return;
    }
    if compat::handle_decision_callback(cb_id.clone(), chat_id.clone(), chat_type, message_id, orig_text, from_id, data.clone()) {
        return;
    }
    let colon = data.find(":");

    if colon < 0 {
        let _ = answer_callback_query(cb_id, "Unknown action.", true);
        return;
    }
    let verb = data.slice(0, colon);
    let id = data.slice(colon + 1, data.len() as i64);
    let mut known = false;
    if verb == "approve" {
        known = true;
    }
    if verb == "deny" {
        known = true;
    }
    if !known {
        let _ = answer_callback_query(cb_id, "Unknown action.", true);
        return;
    }

    std::sync::mutex_lock(lock);
    let res = approvals::decide_for_chat(id, chat_id.clone(), verb);
    std::sync::mutex_unlock(lock);
    let status = util::js(res.clone(), "status");
    let command = util::js(res.clone(), "command");

    if status == "approved" && util::js(res.clone(), "origin") == "agent" {
        // The agent runs its own command as soon as the gate lets it.
        let _ = answer_callback_query(cb_id, "Approved. The agent goes on.", false);
        if message_id > 0 {
            let _ = edit_message_text(chat_id, message_id, format!("Approved\n\nCommand:\n{}", command));
        }
        return;
    }
    if status == "approved" {
        let _ = answer_callback_query(cb_id, "Approved. Running...", false);
        if message_id > 0 {
            let _ = edit_message_text(chat_id.clone(), message_id, format!("Approved\n\nCommand:\n{}", command));
        }
        let run = approvals::execute(command);
        if util::jfalse(run.clone(), "executed") {
            let _ = send_message(chat_id, format!("Not run: {}", util::js(run, "error")), "");
            return;
        }
        let mut output = util::js(run.clone(), "output");
        if util::trim(output.clone()).is_empty() {
            output = "(no output)";
        }
        let mut note = String::new ();
        let e = util::js(run.clone(), "error");
        if !e.is_empty() {
            note = format!(" ({})", e);
        }
        let _ = send_message(chat_id, format!("Exit {}{}\n\n{}", util::ji(run, "exit_code", -1), note, output), "");
        return;
    }
    if status == "denied" {
        let _ = answer_callback_query(cb_id, "Denied. Nothing was run.", false);
        if message_id > 0 {
            let _ = edit_message_text(chat_id, message_id, format!("Denied\n\nCommand:\n{}", command));
        }
        return;
    }
    let mut why: String = "This approval is not valid.";
    if status == "expired" {
        why = "This approval expired. Nothing was run.";
    }
    if status == "already_used" {
        why = "This approval was already decided or has expired.";
    }
    if status == "chat_mismatch" {
        why = "This approval belongs to a different chat.";
    }
    if status == "unknown_approval" {
        why = "This approval no longer exists.";
    }
    let _ = answer_callback_query(cb_id, why.clone(), true);
    if status == "expired" {
        if message_id > 0 {
            let _ = edit_message_text(chat_id, message_id, why);
        }
    }
}

fn handle_update(u: String, lock: i64, lanes: &mut Lanes) {
    let msg = util::jsub(u.clone(), "message");
    if msg != "null" {
        handle_message(msg, lock, &mut *lanes);
        return;
    }
    let cb = util::jsub(u, "callback_query");
    if cb != "null" {
        handle_callback(cb, lock);
    }
}

// One getUpdates long-poll cycle. Returns the number of updates handled, or -1 on failure.
fn poll_cycle(lock: i64, timeout_secs: i64, lanes: &mut Lanes) -> i64 {
    let wait = util::clamp_i64(timeout_secs, 0, 50);
    let offset = load_offset();
    let body = format!("{{\"offset\":{},\"timeout\":{},\"allowed_updates\":[\"message\",\"callback_query\"]}}", offset, wait);
    let resp = api("getUpdates", body, wait * 1000 + 15000);
    if resp.is_empty() {
        return -1;
    }
    if !util::jtrue(resp.clone(), "ok") {
        util::note("telegram getUpdates did not return ok");
        return -1;
    }
    let result = util::jsub(resp, "result");
    let n = util::jarr_len(result.clone());
    if n < 0 {
        return -1;
    }
    let mut i: i64 = 0;
    let mut next = offset;
    while i < n {
        let u = util::jarr_item(result.clone(), i);
        let uid = util::ji(u.clone(), "update_id", -1);
        if uid >= 0 {
            if uid + 1 > next {
                next = uid + 1;
            }
            // Persist before handling so a crash never replays a command request.
            let _ = std::fs::write_atomic(offset_path(), format!("{}", next));
        }
        handle_update(u, lock, &mut *lanes);
        i = i + 1;
    }
    n
}

// Drains pending updates, waits for the turns they started (still polling, for the taps those need) and returns: 0 on
// success, 1 on failure. Used by --telegram --once.
pub fn run_once(lock: i64) -> i64 {
    let mut lanes = open_lanes();
    let mut cycles: i64 = 0;
    let mut busy: i64 = 0;
    let mut failures: i64 = 0;
    while true {
        let n = poll_cycle(lock, 0, &mut lanes);
        busy = settle(&mut lanes);
        if n < 0 {
            failures = failures + 1;
            if busy <= 0 || failures >= 30 {
                return 1;
            }
            std::time::sleep_ms(1000);
            continue;
        }
        failures = 0;
        cycles = cycles + 1;
        if busy <= 0 && (n == 0 || cycles >= 50) {
            return 0;
        }
        if n == 0 {
            std::time::sleep_ms(250);
        }
    }
    0
}

// Poll timeout for the next getUpdates call: use a fast non-blocking probe (timeout=0)
// whenever disconnected or immediately after a transient failure so recovery takes
// milliseconds instead of blocking for a full long-poll window.
fn next_poll_wait(connected: bool, consecutive_failures: i64, normal_wait: i64) -> i64 {
    if !connected || consecutive_failures > 0 { 0 } else { normal_wait }
}

// Report "retrying" once a real connectivity problem is confirmed: immediately when never
// connected, or on the second consecutive failure after a transient long-poll timeout fails
// its immediate timeout=0 probe.
fn should_report_retrying(connected: bool, consecutive_failures: i64, reported_retrying: bool) -> bool {
    if reported_retrying {
        return false;
    }
    !connected || consecutive_failures >= 2
}

// Long-polls forever. Thread entry point: `arg` is the shared mutex id.
pub fn poll_forever(arg: i64) -> i64 {
    let wait = util::clamp_i64(util::env_i64("CARL_TELEGRAM_POLL_TIMEOUT_SECS", 25), 0, 50);
    let mut backoff_ms: i64 = 1000;
    let mut connected = false;
    let mut reported_retrying = false;
    let mut consecutive_failures: i64 = 0;
    let mut lanes = open_lanes();
    let me = api("getMe", "{}", 10000);
    if !me.is_empty() && util::jtrue(me, "ok") {
        connected = true;
        compat::set_telegram_status("connected", "");
    }
    while true {
        let cycle_wait = next_poll_wait(connected, consecutive_failures, wait);
        let n = poll_cycle(arg, cycle_wait, &mut lanes);
        if n < 0 {
            consecutive_failures = consecutive_failures + 1;
            if should_report_retrying(connected, consecutive_failures, reported_retrying) {
                compat::set_telegram_status("retrying", "telegram getUpdates failed");
                reported_retrying = true;
                connected = false;
            }
            if connected && consecutive_failures == 1 {
                // One transient long-poll timeout: verify immediately with a fast timeout=0 probe.
                std::time::sleep_ms(500);
            } else {
                std::time::sleep_ms(backoff_ms);
                backoff_ms = util::clamp_i64(backoff_ms * 2, 1000, 30000);
            }
        } else {
            consecutive_failures = 0;
            backoff_ms = 1000;
            if !connected || reported_retrying {
                connected = true;
                reported_retrying = false;
                compat::set_telegram_status("connected", "");
            }
        }
    }
    0
}

#[test]
fn test_allowlist_is_strict() {
    let tmp = std::path::join(std::env::temp_dir(), format!("carl-tg-allow-{}", std::time::monotonic_ns()));
    let _ = std::fs::create_dir_all(tmp.clone());
    std::env::set_var("CARL_HOME", tmp.clone());
    std::env::set_var("CARL_ALLOWED_CHAT_IDS", "4242, -1009");
    assert!(chat_allowed("4242"));
    assert!(chat_allowed("-1009"));
    assert!(!chat_allowed("424"));
    assert!(!chat_allowed("42420"));
    assert!(!chat_allowed(""));
    assert!(!chat_allowed("*"));
    assert_eq!(allowed_count(), 2);
    std::env::set_var("CARL_ALLOWED_CHAT_IDS", "");
    assert!(!chat_allowed("4242"));
    assert_eq!(allowed_count(), 0);
    let _ = std::fs::remove_dir_all(tmp);
    std::env::set_var("CARL_HOME", "");
}

#[test]
fn test_chats_do_not_share_a_lane() {
    let mut lanes = open_lanes();
    let a = lane_for(&mut lanes, "100");
    lanes.chat[a as usize] = "100";
    lanes.waiting[a as usize] = 2;
    // The old rule put 100 and 108 in the same lane.
    let b = lane_for(&mut lanes, "108");
    assert!(b != a);
    assert_eq!(lane_for(&mut lanes, "100"), a);
    std::sync::channel_send(lanes.finished, format!("{}", a));
    assert_eq!(settle(&mut lanes), 1);
    std::sync::channel_send(lanes.finished, format!("{}", a));
    assert_eq!(settle(&mut lanes), 0);
    assert_eq!(lane_for(&mut lanes, "7"), a);
}

#[test]
fn test_keyboard_and_command_parsing() {
    let kb = approval_keyboard("abc123abc123");
    let row = util::jarr_item(util::jsub(kb, "inline_keyboard"), 0);
    assert_eq!(util::jarr_len(row.clone()), 2);
    assert_eq!(util::js(util::jarr_item(row.clone(), 0), "text"), "Approve");
    assert_eq!(util::js(util::jarr_item(row.clone(), 0), "callback_data"), "approve:abc123abc123");
    assert_eq!(util::js(util::jarr_item(row.clone(), 1), "text"), "Deny");
    assert_eq!(util::js(util::jarr_item(row, 1), "callback_data"), "deny:abc123abc123");
    assert_eq!(command_word("/run echo hi"), "/run");
    assert_eq!(command_word("/run@some_bot echo hi"), "/run");
    assert_eq!(command_rest("/run   echo hi "), "echo hi");
    assert_eq!(command_rest("/run"), "");
    assert_eq!(command_word("hello there"), "hello");
}

#[test]
fn test_transient_poll_recovery_policy() {
    assert_eq!(next_poll_wait(true, 0, 25), 25);
    // One transient timeout while connected stays connected and probes immediately with timeout=0.
    assert!(!should_report_retrying(true, 1, false));
    assert_eq!(next_poll_wait(true, 1, 25), 0);
    // A second consecutive failure confirms an outage and reports retrying once.
    assert!(should_report_retrying(true, 2, false));
    assert!(!should_report_retrying(false, 3, true));
    // While disconnected, retries stay non-blocking (timeout=0) for fast recovery.
    assert_eq!(next_poll_wait(false, 2, 25), 0);
    assert!(should_report_retrying(false, 1, false));
}
