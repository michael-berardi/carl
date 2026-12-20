// Tap-to-approve tokens.
//
// A token is sha256 over (install secret, approval_id, chat_id, expires_at, command), so it is
// bound to one approval, one chat, one command and one expiry. Records live in the state
// directory; deciding an approval renames its record out of pending/, which is atomic, so a
// token can be consumed exactly once even across processes.

// TTL bounds (seconds). Contracts below keep every expiry inside them.
pub const MIN_TTL: i64 = 10;
pub const MAX_TTL: i64 = 3600;
pub const DEFAULT_TTL: i64 = 300;

#[total]
pub fn clamp_ttl(ttl: i64) -> i64
    ensures { result >= 10 && result <= 3600 }
{
    if ttl < 10 {
        10
    } else if ttl > 3600 {
        3600
    } else {
        ttl
    }
}

#[total]
pub fn expiry(now: i64, ttl: i64) -> i64
    requires { now >= 0 && now <= 4000000000000 && ttl >= 10 && ttl <= 3600 }
    ensures { result > now && result - now <= 3600 }
{
    now + ttl
}

// Seconds left before an approval expires; 0 means expired (never negative).
#[total]
pub fn remaining_secs(now: i64, expires_at: i64) -> i64
    requires { now >= 0 && now <= 4000000000000 && expires_at >= 0 && expires_at <= 4000000003600 }
    ensures { result >= 0 && result <= 4000000003600 }
{
    if expires_at > now {
        expires_at - now
    } else {
        0
    }
}

pub fn is_live(now: i64, expires_at: i64) -> bool {
    if now < 0 {
        return false;
    }
    if now > 4000000000000 {
        return false;
    }
    if expires_at < 0 {
        return false;
    }
    if expires_at > 4000000003600 {
        return false;
    }
    remaining_secs(now, expires_at) > 0
}

// Expiry for (now, ttl), or -1 when either is outside the contract bounds. The guards
// establish the `expiry` precondition on every path that reaches it.
pub fn checked_expiry(now: i64, ttl: i64) -> i64 {
    if now < 0 {
        return -1;
    }
    if now > 4000000000000 {
        return -1;
    }
    if ttl < 10 {
        return -1;
    }
    if ttl > 3600 {
        return -1;
    }
    expiry(now, ttl)
}

fn dir_pending() -> String {
    std::path::join(std::path::join(util::state_dir(), "approvals"), "pending")
}

fn dir_used() -> String {
    std::path::join(std::path::join(util::state_dir(), "approvals"), "used")
}

fn path_pending(id: String) -> String {
    std::path::join(dir_pending(), format!("{}.json", id))
}

fn path_used(id: String) -> String {
    std::path::join(dir_used(), format!("{}.json", id))
}

fn random_hex() -> String {
    let mut args: Vec<String> = Vec::new ();
    args.push("-An");
    args.push("-N32");
    args.push("-tx1");
    args.push("/dev/urandom");
    let o = std::process::run_timeout("/usr/bin/od", args, "", 5000);
    let mut hex = String::new ();
    if o.ok {
        hex = o.stdout_str.replace(" ", "").replace("\n", "").trim();
    }
    if (hex.len() as i64) >= 64 {
        return hex;
    }
    // Fallback when od is unavailable: clock entropy only, still never a fixed value.
    std::crypto::sha256::str(format!("{}|{}|{}", std::time::monotonic_ns(), std::time::unix_ms(), std::env::current_dir()))
}

// The per-install secret. CARL_APPROVAL_SECRET overrides the generated file.
pub fn secret() -> String {
    let e = util::env_or("CARL_APPROVAL_SECRET", "");
    if !e.is_empty() {
        return e;
    }
    let p = std::path::join(util::state_dir(), "approval.secret");
    if std::fs::exists(p.clone()) {
        let r = std::fs::read_to_string(p.clone());
        if r.is_ok() {
            let s = r.unwrap().trim();
            if (s.len() as i64) >= 32 {
                return s;
            }
        }
    }
    let _ = std::fs::create_dir_all(util::state_dir());
    let s = random_hex();
    let _ = util::write_private(p, s.clone());
    s
}

// Creates the state directories and the secret. Call once before serving concurrently.
pub fn init() -> bool {
    let a = std::fs::create_dir_all(dir_pending());
    let b = std::fs::create_dir_all(dir_used());
    if !a.is_ok() {
        return false;
    }
    if !b.is_ok() {
        return false;
    }
    !secret().is_empty()
}

pub fn token_for(sec: String, id: String, chat_id: String, command: String, expires_at: i64) -> String {
    std::crypto::sha256::str(format!("carl-approval-v1|{}|{}|{}|{}|{}:{}", sec, id, chat_id, expires_at, command.len() as i64, command))
}

fn err(http: i64, status: String, message: String) -> String {
    format!("{{\"ok\":false,\"http\":{},\"status\":{},\"error\":{}}}", http, util::jq(status), util::jq(message))
}

fn record_json(id: String, chat_id: String, command: String, created_at: i64, expires_at: i64, token: String, status: String, decided_at: i64) -> String {
    format!("{{\"id\":{},\"chat_id\":{},\"command\":{},\"created_at\":{},\"expires_at\":{},\"token\":{},\"status\":{},\"decided_at\":{}}}",
    util::jq(id), util::jq(chat_id), util::jq(command), created_at, expires_at, util::jq(token), util::jq(status), decided_at)
}

// Requests an approval. Returns JSON with "http" (status code) and, on success,
// approval_id, token, chat_id, command, expires_at, ttl_secs, decision, reason, risk.
pub fn request_approval(chat_id: String, command: String, ttl_secs: i64) -> String {
    if !util::is_chat_id(chat_id.clone()) {
        return err(400, "invalid_chat_id", "chat_id must be an integer");
    }
    let cmd = command.trim();
    if cmd.is_empty() {
        return err(400, "invalid_command", "command must not be empty");
    }
    let pol = policy::classify(cmd.clone());
    let decision = util::js(pol.clone(), "decision");
    let reason = util::js(pol.clone(), "reason");
    let risk = util::ji(pol, "risk", 100);
    if decision == "deny" {
        return format!("{{\"ok\":false,\"http\":403,\"status\":\"denied_by_policy\",\"decision\":\"deny\",\"reason\":{},\"risk\":{},\"error\":\"command is denied by policy and cannot be approved\"}}", util::jq(reason), risk);
    }
    if !init() {
        return err(500, "state_unavailable", "state directory is not writable");
    }
    let now = std::time::unix_secs();
    let ttl = clamp_ttl(ttl_secs);
    let expires_at = checked_expiry(now, ttl);
    if expires_at < 0 {
        return err(500, "clock_unavailable", "system clock or approval lifetime is out of range");
    }
    let sec = secret();
    let mut id = std::crypto::sha256::str(format!("id|{}|{}|{}|{}|{}", sec, std::time::monotonic_ns(), std::time::unix_ms(), chat_id, cmd)).slice(0, 20);
    if std::fs::exists(path_pending(id.clone())) {
        id = std::crypto::sha256::str(format!("id2|{}|{}", id, std::time::monotonic_ns())).slice(0, 20);
    }
    let token = token_for(sec, id.clone(), chat_id.clone(), cmd.clone(), expires_at);
    let rec = record_json(id.clone(), chat_id.clone(), cmd.clone(), now, expires_at, token.clone(), "pending", 0);
    if !util::write_private(path_pending(id.clone()), rec) {
        return err(500, "state_unavailable", "could not store the approval");
    }
    format!("{{\"ok\":true,\"http\":200,\"status\":\"pending\",\"approval_id\":{},\"token\":{},\"chat_id\":{},\"command\":{},\"expires_at\":{},\"ttl_secs\":{},\"decision\":{},\"reason\":{},\"risk\":{}}}",
    util::jq(id), util::jq(token), util::jq(chat_id), util::jq(cmd), expires_at, ttl, util::jq(decision), util::jq(reason), risk)
}

// Decides an approval. `decision` is "approve" or "deny". The token must match the one issued
// for this approval and chat; expired, tampered, mismatched-chat and replayed tokens are refused.
// On success the record is consumed (single use) and "status" is "approved" or "denied".
pub fn decide_approval(id: String, chat_id: String, token: String, decision: String) -> String {
    if !util::is_hex_id(id.clone()) {
        return err(400, "invalid_approval_id", "approval_id is not valid");
    }
    let mut valid_decision = false;
    if decision == "approve" {
        valid_decision = true;
    }
    if decision == "deny" {
        valid_decision = true;
    }
    if !valid_decision {
        return err(400, "invalid_decision", "decision must be approve or deny");
    }
    let pend = path_pending(id.clone());
    let used = path_used(id.clone());
    if !std::fs::exists(pend.clone()) {
        if std::fs::exists(used.clone()) {
            return err(409, "already_used", "approval was already decided; tokens are single-use");
        }
        return err(404, "unknown_approval", "no such approval");
    }
    let r = std::fs::read_to_string(pend.clone());
    if r.is_err() {
        return err(409, "already_used", "approval was already decided; tokens are single-use");
    }
    let rec = r.unwrap();
    let r_id = util::js(rec.clone(), "id");
    let r_chat = util::js(rec.clone(), "chat_id");
    let r_cmd = util::js(rec.clone(), "command");
    let r_created = util::ji(rec.clone(), "created_at", 0);
    let r_exp = util::ji(rec.clone(), "expires_at", 0);
    let r_tok = util::js(rec, "token");
    let expect = token_for(secret(), id.clone(), r_chat.clone(), r_cmd.clone(), r_exp);
    if r_id != id {
        return err(403, "tampered_record", "stored approval does not match its id");
    }
    if !util::ct_eq(expect.clone(), r_tok) {
        return err(403, "tampered_record", "stored approval failed its integrity check");
    }
    if !util::ct_eq(chat_id, r_chat.clone()) {
        return err(403, "chat_mismatch", "approval belongs to a different chat");
    }
    if !util::ct_eq(token, expect.clone()) {
        return err(403, "bad_token", "approval token is not valid");
    }
    let now = std::time::unix_secs();
    if !is_live(now, r_exp) {
        if std::fs::rename(pend.clone(), used.clone()).is_ok() {
            let _ = util::write_private(used, record_json(id, r_chat, r_cmd, r_created, r_exp, expect, "expired", now));
        }
        return err(410, "expired", "approval expired");
    }
    // Atomic single-use consumption: only one caller can move the record out of pending/.
    if !std::fs::rename(pend, used.clone()).is_ok() {
        return err(409, "already_used", "approval was already decided; tokens are single-use");
    }
    let mut status: String = "denied";
    if decision == "approve" {
        status = "approved";
    }
    let _ = util::write_private(used, record_json(id.clone(), r_chat.clone(), r_cmd.clone(), r_created, r_exp, expect, status.clone(), now));
    format!("{{\"ok\":true,\"http\":200,\"status\":{},\"approval_id\":{},\"chat_id\":{},\"command\":{}}}",
    util::jq(status), util::jq(id), util::jq(r_chat), util::jq(r_cmd))
}

// Decision arriving from a chat button: the callback carries only the approval id, so the
// stored token is used, and it is still checked against the chat, the expiry and the secret.
pub fn decide_for_chat(id: String, chat_id: String, decision: String) -> String {
    if !util::is_hex_id(id.clone()) {
        return err(400, "invalid_approval_id", "approval_id is not valid");
    }
    let mut token = String::new ();
    let p = path_pending(id.clone());
    if std::fs::exists(p.clone()) {
        let r = std::fs::read_to_string(p);
        if r.is_ok() {
            token = util::js(r.unwrap(), "token");
        }
    }
    decide_approval(id, chat_id, token, decision)
}

// Moves expired pending approvals aside and returns how many are still pending.
pub fn pending_count() -> i64 {
    let dir = dir_pending();
    if !std::fs::is_dir(dir.clone()) {
        return 0;
    }
    let now = std::time::unix_secs();
    let mut n: i64 = 0;
    for name in std::fs::read_dir(dir.clone()) {
        if name.ends_with(".json") {
            let p = std::path::join(dir.clone(), name.clone());
            let r = std::fs::read_to_string(p.clone());
            if r.is_ok() {
                let exp = util::ji(r.unwrap(), "expires_at", 0);
                if is_live(now, exp) {
                    n = n + 1;
                } else {
                    let _ = std::fs::rename(p, std::path::join(dir_used(), name));
                }
            }
        }
    }
    n
}

// Runs an approved command. Policy is checked again at execution time, the gateway's own
// secrets are removed from the child environment, and the run is bounded by a timeout.
// Returns JSON {"executed":bool,"exit_code":N,"output":"...","error":"..."}.
pub fn execute(command: String) -> String {
    if policy::classify_level(command.clone()) >= 2 {
        return "{\"executed\":false,\"exit_code\":-1,\"output\":\"\",\"error\":\"denied by policy\"}";
    }
    let timeout_ms = util::clamp_i64(util::env_i64("CARL_RUN_TIMEOUT_MS", 30000), 100, 600000);
    let mut args: Vec<String> = Vec::new ();
    args.push("-u");
    args.push("CARL_API_TOKEN");
    args.push("-u");
    args.push("CARL_TELEGRAM_BOT_TOKEN");
    args.push("-u");
    args.push("CARL_APPROVAL_SECRET");
    args.push("/bin/sh");
    args.push("-c");
    args.push(command);
    let o = std::process::run_timeout("/usr/bin/env", args, util::env_or("CARL_WORKDIR", ""), timeout_ms);
    let mut out = o.stdout_str.clone();
    if !o.stderr_str.is_empty() {
        if !out.is_empty() {
            if !out.ends_with("\n") {
                out = format!("{}\n", out);
            }
        }
        out = format!("{}{}", out, o.stderr_str);
    }
    let cut = util::truncate_utf8(out, 3500);
    let mut error = String::new ();
    if !o.ok {
        if o.exit_code == 0 {
            error = "command timed out or could not start";
        }
    }
    format!("{{\"executed\":true,\"exit_code\":{},\"output\":{},\"error\":{}}}", o.exit_code, util::jq(cut), util::jq(error))
}

#[test]
fn test_ttl_contracts() {
    assert_eq!(clamp_ttl(0), MIN_TTL);
    assert_eq!(clamp_ttl(999999), MAX_TTL);
    assert_eq!(clamp_ttl(DEFAULT_TTL), 300);
    assert_eq!(expiry(1000, 10), 1010);
    assert_eq!(checked_expiry(1000, 300), 1300);
    assert_eq!(checked_expiry(-1, 300), -1);
    assert_eq!(checked_expiry(1000, 5), -1);
    assert_eq!(checked_expiry(1000, 3601), -1);
    assert_eq!(remaining_secs(1000, 1010), 10);
    assert_eq!(remaining_secs(1010, 1010), 0);
    assert_eq!(remaining_secs(2000, 1010), 0);
    assert!(is_live(1000, 1001));
    assert!(!is_live(1001, 1001));
    assert!(!is_live(-5, 1001));
}

#[test]
fn test_token_binding() {
    let t = token_for("s", "aaaaaaaaaaaaaaaaaaaa", "42", "echo hi", 1000);
    assert_eq!(t.len(), 64);
    assert_eq!(t, token_for("s", "aaaaaaaaaaaaaaaaaaaa", "42", "echo hi", 1000));
    assert!(t != token_for("s", "aaaaaaaaaaaaaaaaaaab", "42", "echo hi", 1000));
    assert!(t != token_for("s", "aaaaaaaaaaaaaaaaaaaa", "43", "echo hi", 1000));
    assert!(t != token_for("s", "aaaaaaaaaaaaaaaaaaaa", "42", "echo ho", 1000));
    assert!(t != token_for("s", "aaaaaaaaaaaaaaaaaaaa", "42", "echo hi", 1001));
    assert!(t != token_for("other", "aaaaaaaaaaaaaaaaaaaa", "42", "echo hi", 1000));
}

#[test]
fn test_request_decide_single_use() {
    let dir = std::path::join(std::env::temp_dir(), format!("carl-clack-unit-{}", std::time::monotonic_ns()));
    std::env::set_var("CARL_STATE_DIR", dir.clone());
    std::env::set_var("CARL_APPROVAL_SECRET", "unit-test-secret-unit-test-secret");

    let denied = request_approval("42", "rm -rf /", 60);
    assert_eq!(util::ji(denied.clone(), "http", 0), 403);
    assert_eq!(util::js(denied, "status"), "denied_by_policy");
    assert_eq!(util::ji(request_approval("not-a-chat", "ls", 60), "http", 0), 400);

    let req = request_approval("42", "echo unit", 60);
    assert_eq!(util::ji(req.clone(), "http", 0), 200);
    let id = util::js(req.clone(), "approval_id");
    let token = util::js(req.clone(), "token");
    assert_eq!(pending_count(), 1);

    // Wrong chat, wrong token and a tampered id never approve and never consume.
    assert_eq!(util::js(decide_approval(id.clone(), "43", token.clone(), "approve"), "status"), "chat_mismatch");
    assert_eq!(util::js(decide_approval(id.clone(), "42", "0000", "approve"), "status"), "bad_token");
    assert_eq!(util::js(decide_approval("../../../etc/passwd", "42", token.clone(), "approve"), "status"), "invalid_approval_id");
    assert_eq!(util::js(decide_approval("ffffffffffffffffffff", "42", token.clone(), "approve"), "status"), "unknown_approval");
    assert_eq!(pending_count(), 1);

    let ok = decide_approval(id.clone(), "42", token.clone(), "approve");
    assert_eq!(util::js(ok.clone(), "status"), "approved");
    assert_eq!(util::js(ok, "command"), "echo unit");
    assert_eq!(pending_count(), 0);
    // Replay is refused.
    assert_eq!(util::js(decide_approval(id, "42", token, "approve"), "status"), "already_used");

    // Deny consumes too.
    let req2 = request_approval("42", "echo two", 60);
    let id2 = util::js(req2.clone(), "approval_id");
    assert_eq!(util::js(decide_for_chat(id2.clone(), "42", "deny"), "status"), "denied");
    assert_eq!(util::js(decide_for_chat(id2, "42", "approve"), "status"), "already_used");

    // A record whose expiry was edited on disk fails its integrity check.
    let req3 = request_approval("42", "echo three", 60);
    let id3 = util::js(req3.clone(), "approval_id");
    let p3 = path_pending(id3.clone());
    let raw = std::fs::read_to_string(p3.clone()).unwrap();
    let forged = raw.replace(format!("\"expires_at\":{}", util::ji(req3.clone(), "expires_at", 0)), "\"expires_at\":3999999999");
    assert!(std::fs::write_atomic(p3, forged).is_ok());
    assert_eq!(util::js(decide_approval(id3, "42", util::js(req3, "token"), "approve"), "status"), "tampered_record");

    // An expired approval is refused even with the right token and chat.
    let sec = secret();
    let id4 = "abcdefabcdefabcdef12";
    let tok4 = token_for(sec, id4, "42", "echo late", 1000);
    assert!(std::fs::write_atomic(path_pending(id4), record_json(id4, "42", "echo late", 900, 1000, tok4.clone(), "pending", 0)).is_ok());
    assert_eq!(util::js(decide_approval(id4, "42", tok4.clone(), "approve"), "status"), "expired");
    assert_eq!(util::js(decide_approval(id4, "42", tok4, "approve"), "status"), "already_used");

    let run = execute("echo exec-ok");
    assert_eq!(util::ji(run.clone(), "exit_code", -1), 0);
    assert_eq!(util::js(run, "output").trim(), "exec-ok");
    assert!(util::jfalse(execute("rm -rf /"), "executed"));
    let _ = std::fs::remove_dir_all(dir);
}
