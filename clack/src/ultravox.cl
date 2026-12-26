// Optional module: transcribe voice notes and audio files locally with the UltraVox app. Off unless carl.json has
// "ultravox": {"enabled": true}. The app's control program runs on one file at a time without Carl's own secrets.

use crate::util;
use crate::config;
use crate::sandbox;
use serde_json::Value;

// First release whose control program has `transcribe`.
const MIN_VERSION: &str = "0.13.0";
const TIMEOUT_MS: i64 = 120000;

fn settings() -> Value {
    let cfg: Value = serde_json::from_str(&config::read_config_text()).unwrap_or(Value::Null);
    cfg["ultravox"].clone()
}

fn setting(key: String) -> String {
    settings()[key.as_str()].as_str().unwrap_or("").to_string()
}

pub fn enabled() -> bool {
    settings()["enabled"].as_bool().unwrap_or(false)
}

pub fn is_audio(mime: String, name: String) -> bool {
    if mime.starts_with("audio/") {
        return true;
    }
    let low = name.to_lower();
    for ext in format!(".ogg,.oga,.{}pus,.m4a,.mp3,.wav", "o").split(",") {
        if low.ends_with(ext) {
            return true;
        }
    }
    false
}

fn expand(path: String) -> String {
    if path.starts_with("~/") {
        return std::path::join(std::env::home_dir(), path.slice(2, path.len() as i64));
    }
    if path.starts_with("/") {
        return path;
    }
    std::path::join(config::carl_home(), path)
}

// A configured app is the only candidate, so a wrong path is never silently replaced by another install.
fn candidates(app: String) -> Vec<String> {
    let rel = "Contents/MacOS/ultravox-control";
    let mut out: Vec<String> = Vec::new();
    if !app.is_empty() {
        let p = expand(app);
        if p.ends_with("ultravox-control") {
            out.push(p);
        } else {
            out.push(std::path::join(p, rel));
        }
        return out;
    }
    out.push(std::path::join("/Applications/UltraVox.app", rel));
    out.push(std::path::join(std::path::join(std::env::home_dir(), "Applications/UltraVox.app"), rel));
    out
}

// The control program, or "" when UltraVox is not installed.
pub fn find_control() -> String {
    for p in candidates(setting("app")) {
        if std::fs::is_file(p.clone()) {
            return p;
        }
    }
    ""
}

// "ultravox-control 0.13.5" -> "0.13.5"; "" when no version is in the text.
fn parse_version(out: String) -> String {
    for word in out.replace("\n", " ").replace("\r", " ").replace("\t", " ").split(" ") {
        let mut w = word.to_string();
        if w.starts_with("v") {
            w = w.slice(1, w.len() as i64);
        }
        let parts = w.split(".");
        if parts.len() == 3 && parts[0].parse_i64().is_ok() && parts[1].parse_i64().is_ok() && parts[2].parse_i64().is_ok() {
            return w;
        }
    }
    ""
}

fn version_at_least(have: String, min: String) -> bool {
    let a = have.split(".");
    let b = min.split(".");
    let mut i: usize = 0;
    while i < 3 {
        let x = if i < a.len() { a[i].parse_i64().unwrap_or(0) } else { 0 };
        let y = if i < b.len() { b[i].parse_i64().unwrap_or(0) } else { 0 };
        if x != y {
            return x > y;
        }
        i = i + 1;
    }
    true
}

// What follows "error:" on a line of that kind, or "".
fn error_line(out: String) -> String {
    for line in out.split("\n") {
        let l = util::trim(line.to_string());
        if l.to_lower().starts_with("error:") {
            let said = util::trim(l.slice(6, l.len() as i64));
            if said.is_empty() {
                return "UltraVox reported an error";
            }
            return said;
        }
    }
    ""
}

// A "key: value" line ends a wrapped dictation.
fn is_key_line(line: String) -> bool {
    let l = util::trim(line).to_lower();
    let colon = l.find(":");
    if colon <= 0 {
        return false;
    }
    let letters = "abcdefghijklmnopqrstuvwxyz";
    let key = l.slice(0, colon);
    let mut first = true;
    for c in key.chars() {
        let s = c.to_string();
        let ok = letters.contains(s.as_str()) || (!first && (s == " " || s == "_" || s == "-"));
        if !ok {
            return false;
        }
        first = false;
    }
    let rest = l.slice(colon + 1, l.len() as i64);
    rest.is_empty() || rest.starts_with(" ") || rest.starts_with("\t")
}

fn transcription(out: String) -> Result<String, String> {
    let failed = error_line(out.clone());
    if !failed.is_empty() {
        return Err(failed);
    }
    let mut text = String::new();
    let mut found = false;
    for raw in out.split("\n") {
        let line = raw.replace("\r", "");
        if !found {
            let l = util::trim(line.clone());
            if l.starts_with("transcription:") {
                found = true;
                text = util::trim(l.slice(14, l.len() as i64));
            }
        } else {
            if is_key_line(line.clone()) {
                break;
            }
            text = format!("{}\n{}", text, line);
        }
    }
    if !found {
        let mut seen = util::truncate_utf8(util::trim(out), 120);
        if seen.is_empty() {
            seen = "empty";
        }
        return Err(format!("no \"transcription:\" line in the output ({})", seen));
    }
    let result = util::trim(text);
    if result.is_empty() {
        return Err("no speech was recognised in the audio");
    }
    Ok(result)
}

// The dictated text of `ultravox-control transcribe` output, or "" when it holds none.
pub fn parse_transcription(out: String) -> String {
    transcription(out).unwrap_or("".to_string())
}

// A top-level TOML string value, or "".
fn toml_string(text: String, key: String) -> String {
    let all = format!("\n{}", text);
    let mark = format!("\n{}", key);
    let mut from = all.clone();
    loop {
        let at = from.find(mark.as_str());
        if at < 0 {
            return "";
        }
        let after = from.slice(at + mark.len() as i64, from.len() as i64);
        from = after.clone();
        let eq = util::trim(after);
        if !eq.starts_with("=") {
            continue;
        }
        let v = util::trim(eq.slice(1, eq.len() as i64));
        for quote in "\"\"\",'''".split(",") {
            if v.starts_with(quote) {
                let body = v.slice(3, v.len() as i64);
                let end = body.find(quote);
                return if end < 0 { "".to_string() } else { util::trim(body.slice(0, end)) };
            }
        }
        let nl = v.find("\n");
        let line = if nl < 0 { v.clone() } else { util::trim(v.slice(0, nl)) };
        if line.starts_with("\"") {
            let mut i: i64 = 1;
            let b = line.as_bytes();
            while i < b.len() as i64 {
                if b[i as usize] == b'\\' {
                    i = i + 2;
                    continue;
                }
                if b[i as usize] == b'"' {
                    let parsed: Value = serde_json::from_str(&line.slice(0, i + 1)).unwrap_or(Value::Null);
                    return util::trim(parsed.as_str().unwrap_or("").to_string());
                }
                i = i + 1;
            }
            return "";
        }
        if line.starts_with("'") {
            let body = line.slice(1, line.len() as i64);
            let end = body.find("'");
            return if end < 0 { "".to_string() } else { util::trim(body.slice(0, end)) };
        }
        return "";
    }
}

fn app_dictionary() -> String {
    let file = std::path::join(std::env::home_dir(), "Library/Application Support/com.paretocybernetics.ultravox/settings.toml");
    toml_string(std::fs::read_to_string(file).unwrap_or("".to_string()), "custom_dictionary")
}

// Runs the control program; its own "error:" words win over the exit status.
fn run_control(control: String, more: Vec<String>) -> Result<String, String> {
    let mut args = sandbox::scrub_args();
    args.push(control.clone());
    for a in more {
        args.push(a);
    }
    let o = std::process::run_timeout("/usr/bin/env", args, "", TIMEOUT_MS);
    let out = format!("{}{}", o.stdout_str, o.stderr_str);
    if !o.ok && error_line(out.clone()).is_empty() {
        let detail = util::truncate_utf8(util::trim(out), 300);
        return Err(format!("{} failed or did not finish within {} s (exit {}) {}", control, TIMEOUT_MS / 1000, o.exit_code, detail));
    }
    Ok(out)
}

fn try_transcribe(path: String) -> Result<String, String> {
    let control = find_control();
    if control.is_empty() {
        return Err(format!("UltraVox is not installed (looked for {})", candidates(setting("app")).join(", ")));
    }
    let mut ask: Vec<String> = Vec::new();
    ask.push("version");
    let said = run_control(control.clone(), ask)?;
    let version = parse_version(said.clone());
    if version.is_empty() {
        return Err(format!("could not read a version from: {}", util::truncate_utf8(util::trim(said), 120)));
    }
    if !version_at_least(version.clone(), MIN_VERSION) {
        return Err(format!("UltraVox {} is too old for transcription: update the app to {} or newer", version, MIN_VERSION));
    }
    let mut args: Vec<String> = Vec::new();
    args.push("transcribe");
    args.push(path);
    let model = setting("model");
    if !model.is_empty() {
        args.push(model);
    }
    let text = transcription(run_control(control.clone(), args)?)?;
    let mut dictionary = app_dictionary();
    let extra = setting("dictionary");
    if !extra.is_empty() {
        match std::fs::read_to_string(expand(extra.clone())) {
            Ok(words) => {
                dictionary = util::trim(format!("{}\n{}", dictionary, util::trim(words)));
            }
            Err(e) => {
                return Err(format!("ultravox.dictionary {} could not be read: {}", extra, e));
            }
        }
    }
    if dictionary.is_empty() {
        return Ok(text);
    }
    let mut apply: Vec<String> = Vec::new();
    apply.push("dictionary-apply");
    apply.push(text.clone());
    apply.push(dictionary);
    let out = run_control(control, apply)?;
    let failed = error_line(out.clone());
    if !failed.is_empty() {
        return Err(format!("dictionary could not be applied: {}", failed));
    }
    let fixed = util::trim(out);
    if fixed.is_empty() {
        return Ok(text);
    }
    Ok(fixed)
}

// The transcript of one audio file, or "" with the cause logged.
pub fn transcribe_file(path: String) -> String {
    match try_transcribe(path) {
        Ok(text) => text,
        Err(cause) => {
            util::note(format!("UltraVox transcription failed: {}", cause));
            "".to_string()
        }
    }
}

// The line the agent sees for an audio file: the transcript, or why there is none.
pub fn voice_note(path: String) -> String {
    match try_transcribe(path.clone()) {
        Ok(text) => format!("[voice note] {}", text),
        Err(cause) => {
            util::note(format!("UltraVox transcription failed: {}", cause));
            format!("[voice note at {} could not be transcribed: {}]", path, cause)
        }
    }
}

#[test]
fn test_audio_and_transcription() {
    assert!(is_audio("audio/ogg", ""));
    assert!(is_audio("", "clip.M4A"));
    assert!(!is_audio("image/png", "a.png"));
    assert_eq!(parse_transcription("model: x\ntranscription: hello\nworld\nduration: 2s\n"), "hello\nworld");
    assert_eq!(parse_transcription("error: bad file\n"), "");
    assert_eq!(parse_transcription("nothing"), "");
}

#[test]
fn test_versions_and_toml() {
    assert_eq!(parse_version("ultravox-control 0.13.5\n"), "0.13.5");
    assert!(version_at_least("0.13.5", "0.13.0"));
    assert!(!version_at_least("0.12.9", "0.13.0"));
    assert_eq!(toml_string("a = 1\nwords = \"x\\ny\" # c\n", "words"), "x\ny");
    assert_eq!(toml_string("words = '''\none\ntwo\n'''\n", "words"), "one\ntwo");
    assert_eq!(toml_string("words = 'lit'\n", "words"), "lit");
    assert_eq!(toml_string("other = 'x'", "words"), "");
}
