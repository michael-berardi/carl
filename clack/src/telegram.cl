use crate::schedules;
// Native Telegram Bot API client and tap-to-approve chat flow.
//
//   CARL_TELEGRAM_BOT_TOKEN   bot token (required for --telegram)
//   CARL_TELEGRAM_API_BASE    API base URL (default https://api.telegram.org)
//   CARL_ALLOWED_CHAT_IDS     comma-separated chat ids; strict: an empty list allows nobody

pub fn token() -> String {
    util::env_or("CARL_TELEGRAM_BOT_TOKEN", "")
}

pub fn api_base() -> String {
    let mut b = util::env_or("CARL_TELEGRAM_API_BASE", "https://api.telegram.org");
    while b.ends_with("/") {
        b = b.slice(0, (b.len() as i64) - 1);
    }
    b
}

pub fn allowed_count() -> i64 {
    let mut n: i64 = 0;
    for part in util::env_or("CARL_ALLOWED_CHAT_IDS", "").split(",") {
        if util::is_chat_id(part.trim()) {
            n = n + 1;
        }
    }
    n
}

// Strict allowlist: exact id match only; no wildcard, and an empty list allows nobody.
pub fn chat_allowed(chat_id: String) -> bool {
    if !util::is_chat_id(chat_id.clone()) {
        return false;
    }
    let mut ok = false;
    for part in util::env_or("CARL_ALLOWED_CHAT_IDS", "").split(",") {
        if part.trim() == chat_id {
            ok = true;
        }
    }
    ok
}

// Calls a Bot API method. Returns the response body, or "" on a transport or API failure.
fn api(method: String, body: String, timeout_ms: i64) -> String {
    let tok = token();
    let url = format!("{}/bot{}/{}", api_base(), tok, method);
    let r = std::http::request("POST", url, "{\"Content-Type\":\"application/json\"}", body, timeout_ms);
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

pub fn send_message(chat_id: String, text: String, reply_markup: String) -> bool {
    if !util::is_chat_id(chat_id.clone()) {
        return false;
    }
    let body_text = util::truncate_utf8(text, 4000);
    let mut body = format!("{{\"chat_id\":{},\"text\":{}}}", chat_id, util::jq(body_text.clone()));
    if !reply_markup.is_empty() {
        body = format!("{{\"chat_id\":{},\"text\":{},\"reply_markup\":{}}}", chat_id, util::jq(body_text), reply_markup);
    }
    !api("sendMessage", body, 20000).is_empty()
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
    let p = r.unwrap().trim().parse_i64();
    if p.is_ok() {
        return p.unwrap();
    }
    0
}

fn help_text() -> String {
    "Commands:\n/run <command> - ask to run a shell command (always needs a tap to approve)\n/policy <command> - show how a command is classified\n/help - this message\nAny other text is sent to the configured Gauss runner."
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
    text.slice(cut + 1, text.len() as i64).trim()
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

fn handle_message(msg: String, lock: i64) {
    let chat_id = util::js(util::jsub(msg.clone(), "chat"), "id");
    if !chat_allowed(chat_id.clone()) {
        // No reply: an unlisted chat learns nothing about the bot.
        util::note(format!("ignored a message from chat {} (not in CARL_ALLOWED_CHAT_IDS)", chat_id));
        return;
    }
    let text = util::js(msg, "text").trim();
    if text.is_empty() {
        return;
    }
    let word = command_word(text.clone());
    if word == "/run" {
        handle_run(chat_id, command_rest(text), lock);
        return;
    }
    if word == "/status" {
        let st = format!("Carl {} (Clack native) · pending approvals: {} · schedules: {}", util::version(), approvals::pending_count(), schedules::count());
        let _ = send_message(chat_id, st, "");
        return;
    }
    if word == "/schedules" {
        let _ = send_message(chat_id, format!("Configured schedules: {}", schedules::count()), "");
        return;
    }
    if word == "/new" {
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
    if word == "/start" {
        let _ = send_message(chat_id, help_text(), "");
        return;
    }
    if word == "/help" {
        let _ = send_message(chat_id, help_text(), "");
        return;
    }
    let r = runner::run_prompt(text, "");
    if util::jtrue(r.clone(), "ok") {
        let mut reply = util::js(r, "text");
        if reply.is_empty() {
            reply = "(empty reply)";
        }
        let _ = send_message(chat_id, reply, "");
    } else {
        let _ = send_message(chat_id, format!("Runner error: {}", util::js(r, "error")), "");
    }
}

fn handle_callback(cb: String, lock: i64) {
    let cb_id = util::js(cb.clone(), "id");
    let data = util::js(cb.clone(), "data");
    let m = util::jsub(cb, "message");
    let chat_id = util::js(util::jsub(m.clone(), "chat"), "id");
    let message_id = util::ji(m, "message_id", 0);
    if !chat_allowed(chat_id.clone()) {
        util::note(format!("ignored a button tap from chat {} (not in CARL_ALLOWED_CHAT_IDS)", chat_id));
        let _ = answer_callback_query(cb_id, "Not authorized.", true);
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
        if output.trim().is_empty() {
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
        why = "This approval was already decided.";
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

fn handle_update(u: String, lock: i64) {
    let msg = util::jsub(u.clone(), "message");
    if msg != "null" {
        handle_message(msg, lock);
        return;
    }
    let cb = util::jsub(u, "callback_query");
    if cb != "null" {
        handle_callback(cb, lock);
    }
}

// One getUpdates long-poll cycle. Returns the number of updates handled, or -1 on failure.
pub fn poll_cycle(lock: i64, timeout_secs: i64) -> i64 {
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
        handle_update(u, lock);
        i = i + 1;
    }
    n
}

// Drains pending updates and returns: 0 on success, 1 on failure. Used by --telegram --once.
pub fn run_once(lock: i64) -> i64 {
    let mut cycles: i64 = 0;
    while cycles < 50 {
        let n = poll_cycle(lock, 0);
        if n < 0 {
            return 1;
        }
        if n == 0 {
            return 0;
        }
        cycles = cycles + 1;
    }
    0
}

// Long-polls forever. Thread entry point: `arg` is the shared mutex id.
pub fn poll_forever(arg: i64) -> i64 {
    let wait = util::clamp_i64(util::env_i64("CARL_TELEGRAM_POLL_TIMEOUT_SECS", 25), 0, 50);
    let mut backoff_ms: i64 = 1000;
    while true {
        let n = poll_cycle(arg, wait);
        if n < 0 {
            std::time::sleep_ms(backoff_ms);
            backoff_ms = util::clamp_i64(backoff_ms * 2, 1000, 30000);
        } else {
            backoff_ms = 1000;
        }
    }
    0
}

#[test]
fn test_allowlist_is_strict() {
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
