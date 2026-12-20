// Shared helpers: JSON text access, environment, constant-time compare, state paths.
// Carl ships neutral: nothing here names a model, a provider default or a person.

pub fn version() -> String {
    "0.31.0"
}

pub fn note(msg: String) {
    eprintln!("carl-clack: {}", msg);
}

// ---- JSON (text in, text out; never panics on missing or mistyped fields) ----

pub fn jq(s: String) -> String {
    std::json::stringify(std::Json::str(s))
}

pub fn jsub(text: String, key: String) -> String {
    let r = std::json::parse(text);
    if r.is_err() {
        return "null";
    }
    let v: Json = r.unwrap();
    if !v.is_object() {
        return "null";
    }
    if !v.has(key.clone()) {
        return "null";
    }
    std::json::stringify(v.get(key))
}

pub fn js(text: String, key: String) -> String {
    let r = std::json::parse(text);
    if r.is_err() {
        return "";
    }
    let v: Json = r.unwrap();
    if !v.is_object() {
        return "";
    }
    if !v.has(key.clone()) {
        return "";
    }
    let f = v.get(key);
    if f.is_str() {
        return f.as_str();
    }
    if f.is_int() {
        return format!("{}", f.as_i64());
    }
    ""
}

pub fn ji(text: String, key: String, dflt: i64) -> i64 {
    let s = js(text, key);
    if s.is_empty() {
        return dflt;
    }
    let r = s.parse_i64();
    if r.is_ok() {
        return r.unwrap();
    }
    dflt
}

// Length of a JSON array given as text; -1 when the text is not an array.
pub fn jarr_len(text: String) -> i64 {
    let r = std::json::parse(text);
    if r.is_err() {
        return -1;
    }
    let v: Json = r.unwrap();
    if !v.is_array() {
        return -1;
    }
    v.len() as i64
}

// Element `i` of a JSON array given as text, as JSON text; "null" when out of range.
pub fn jarr_item(text: String, i: i64) -> String {
    let n = jarr_len(text.clone());
    if i < 0 {
        return "null";
    }
    if i >= n {
        return "null";
    }
    let v: Json = std::json::parse(text).unwrap();
    let out = std::json::stringify(v.array_get(i));
    out
}

pub fn jtrue(text: String, key: String) -> bool {
    jsub(text, key) == "true"
}

pub fn jfalse(text: String, key: String) -> bool {
    jsub(text, key) == "false"
}

// ---- Environment ----

pub fn env_or(key: String, dflt: String) -> String {
    match std::env::var(key) {
        Some(v) => {
            if !v.is_empty() {
                return v;
            }
        }
        None => {}
    }
    dflt
}

pub fn env_i64(key: String, dflt: i64) -> i64 {
    let s = env_or(key, "");
    if s.is_empty() {
        return dflt;
    }
    let r = s.parse_i64();
    if r.is_ok() {
        return r.unwrap();
    }
    dflt
}

#[total]
pub fn clamp_i64(x: i64, lo: i64, hi: i64) -> i64
    requires { lo <= hi }
    ensures { result >= lo && result <= hi }
{
    if x < lo {
        lo
    } else if x > hi {
        hi
    } else {
        x
    }
}

pub fn home_dir() -> String {
    let h = env_or("CARL_HOME", "");
    if !h.is_empty() {
        return h;
    }
    std::path::join(std::env::home_dir(), ".carl")
}

pub fn state_dir() -> String {
    let s = env_or("CARL_STATE_DIR", "");
    if !s.is_empty() {
        return s;
    }
    std::path::join(home_dir(), "clack-state")
}

pub fn config_path() -> String {
    let c = env_or("CARL_CONFIG", "");
    if !c.is_empty() {
        return c;
    }
    std::path::join(home_dir(), "carl.json")
}

// ---- Security helpers ----

// Compares two secrets without leaking where (or whether by length) they differ:
// both sides are hashed first, then all 64 digest bytes are folded together.
pub fn ct_eq(a: String, b: String) -> bool {
    let x = std::crypto::sha256::str(a).as_bytes();
    let y = std::crypto::sha256::str(b).as_bytes();
    if x.len() != y.len() {
        return false;
    }
    let mut acc: i64 = 0;
    let mut i: usize = 0;
    while i < x.len() {
        let p = x[i] as i64;
        let q = y[i] as i64;
        acc = acc | (p ^ q);
        i = i + 1;
    }
    acc == 0
}

pub fn is_hex_id(s: String) -> bool {
    let b = s.as_bytes();
    if b.len() < 8 {
        return false;
    }
    if b.len() > 64 {
        return false;
    }
    let mut i: usize = 0;
    while i < b.len() {
        let c = b[i] as i64;
        let digit = c >= 48 && c <= 57;
        let lower = c >= 97 && c <= 102;
        if !digit && !lower {
            return false;
        }
        i = i + 1;
    }
    true
}

// A chat id is a decimal integer, optionally negative (group chats).
pub fn is_chat_id(s: String) -> bool {
    let b = s.as_bytes();
    if b.len() == 0 {
        return false;
    }
    if b.len() > 20 {
        return false;
    }
    let mut i: usize = 0;
    let mut digits: i64 = 0;
    while i < b.len() {
        let c = b[i] as i64;
        if c == 45 {
            if i != 0 {
                return false;
            }
        } else {
            if c < 48 {
                return false;
            }
            if c > 57 {
                return false;
            }
            digits = digits + 1;
        }
        i = i + 1;
    }
    digits > 0
}

// Cuts to at most `max` bytes without splitting a UTF-8 sequence.
pub fn truncate_utf8(s: String, max: i64) -> String {
    let n = s.len() as i64;
    if n <= max {
        return s;
    }
    if max <= 0 {
        return "";
    }
    let b = s.as_bytes();
    let mut end: i64 = max;
    while end > 0 {
        let c = b[end as usize] as i64;
        // 0x80..0xBF are continuation bytes: keep backing up until a sequence start.
        if c < 128 {
            break;
        }
        if c >= 192 {
            break;
        }
        end = end - 1;
    }
    s.slice(0, end)
}

pub fn write_private(path: String, content: String) -> bool {
    let w = std::fs::write_atomic(path.clone(), content);
    if !w.is_ok() {
        return false;
    }
    let mut args: Vec<String> = Vec::new ();
    args.push("600");
    args.push(path);
    let _ = std::process::run("/bin/chmod", args, ".");
    true
}

pub fn is_loopback(host: String) -> bool {
    if host == "127.0.0.1" {
        return true;
    }
    if host == "localhost" {
        return true;
    }
    if host == "::1" {
        return true;
    }
    host.starts_with("127.")
}

pub fn redact(text: String, secret: String) -> String {
    if secret.is_empty() {
        return text;
    }
    text.replace(secret, "<redacted>")
}

#[test]
fn test_json_helpers_never_panic() {
    let t = "{\"a\":\"x\",\"n\":-42,\"o\":{\"k\":[1,2]},\"b\":true}";
    assert_eq!(js(t, "a"), "x");
    assert_eq!(js(t, "n"), "-42");
    assert_eq!(js(t, "missing"), "");
    assert_eq!(js("{broken", "a"), "");
    assert_eq!(js("[1,2]", "a"), "");
    assert_eq!(ji(t, "n", 7), -42);
    assert_eq!(ji(t, "a", 7), 7);
    assert_eq!(jsub(t, "o"), "{\"k\":[1,2]}");
    assert_eq!(jsub(t, "zz"), "null");
    assert!(jtrue(t, "b"));
    assert_eq!(jq("a\"b\n"), "\"a\\\"b\\n\"");
    assert_eq!(jarr_len("[1,{\"a\":2},\"x\"]"), 3);
    assert_eq!(jarr_len("{}"), -1);
    assert_eq!(jarr_len("nope"), -1);
    assert_eq!(jarr_item("[1,{\"a\":2},\"x\"]", 1), "{\"a\":2}");
    assert_eq!(jarr_item("[1,{\"a\":2},\"x\"]", 3), "null");
    assert_eq!(jarr_item("[1]", -1), "null");
}

#[test]
fn test_ct_eq_and_ids() {
    assert!(ct_eq("secret-token", "secret-token"));
    assert!(!ct_eq("secret-token", "secret-tokem"));
    assert!(!ct_eq("secret-token", "secret-token-longer"));
    assert!(!ct_eq("", "x"));
    assert!(is_hex_id("0123456789abcdef0123"));
    assert!(!is_hex_id("../../etc/passwd"));
    assert!(!is_hex_id("ABCDEF0123456789"));
    assert!(!is_hex_id("abc"));
    assert!(is_chat_id("4242"));
    assert!(is_chat_id("-1001234567890"));
    assert!(!is_chat_id("42x"));
    assert!(!is_chat_id("-"));
    assert!(!is_chat_id(""));
    assert!(!is_chat_id("4-2"));
}

#[test]
fn test_misc_helpers() {
    assert_eq!(clamp_i64(5, 1, 3), 3);
    assert_eq!(clamp_i64(-5, 1, 3), 1);
    assert_eq!(truncate_utf8("hello", 3), "hel");
    assert_eq!(truncate_utf8("hi", 10), "hi");
    assert!(is_loopback("127.0.0.1"));
    assert!(is_loopback("localhost"));
    assert!(!is_loopback("0.0.0.0"));
    assert_eq!(redact("a tok b", "tok"), "a <redacted> b");
}
