// Native zero-Node self-updater for Carl with fail-closed SHA-256 verification and --rollback.

use crate::util;

fn strip_v(tag: String) -> String {
    let t = util::trim(tag.clone());
    if t.starts_with("v") || t.starts_with("V") {
        return t.slice(1, t.len());
    }
    t
}

fn semver_part(parts: Vec<String>, idx: usize) -> i64 {
    if idx >= parts.len() { return 0; }
    let s = parts[idx].clone();
    let dash = s.split("-");
    if dash.len() == 0 { return 0; }
    dash[0].parse_i64().unwrap_or(0)
}

#[ensures(result >= -1 && result <= 1)]
pub fn compare_versions(a: String, b: String) -> i64 {
    let av = strip_v(a).split(".");
    let bv = strip_v(b).split(".");
    let mut i: usize = 0;
    while i < 3 {
        let x = semver_part(av.clone(), i);
        let y = semver_part(bv.clone(), i);
        if x < y { return -1; }
        if x > y { return 1; }
        i = i + 1;
    }
    0
}

fn platform_slug() -> String {
    let os = std::env::os();
    let arch = std::env::arch();
    let os_tag = if os == "macos" { "macos" } else if os == "linux" { "linux" } else { os };
    let arch_tag = if arch == "aarch64" || arch == "arm64" { "arm64" } else if arch == "x86_64" { "x86_64" } else { arch };
    format!("{}-{}", os_tag, arch_tag)
}

fn target_bin() -> String {
    let dir = util::env_or("CARL_BIN_DIR", std::path::join(std::env::home_dir(), ".local/bin"));
    std::path::join(dir, "carl")
}

fn sh_run(script: String, a1: String, a2: String, a3: String) -> String {
    let mut args: Vec<String> = Vec::new();
    args.push("-c");
    args.push(script);
    args.push("carl-update");
    args.push(a1);
    args.push(a2);
    args.push(a3);
    let o = std::process::run_timeout("/bin/sh", args, "", 600000);
    if o.ok && o.exit_code == 0 {
        return format!("OK:{}", util::trim(o.stdout_str));
    }
    let msg = if !o.stderr_str.is_empty() { util::trim(o.stderr_str) } else { util::trim(o.stdout_str) };
    format!("ERR:{}", msg)
}


// Asks for the newest release: its tag, or "ERR:" and why there is none.
fn latest_tag(timeout_ms: i64) -> String {
    let url = util::env_or("CARL_RELEASE_API_URL", "https://api.github.com/repos/michael-berardi/carl/releases/latest");
    let mut more: Vec<String> = Vec::new();
    more.push("User-Agent");
    more.push("carl-update-check");
    more.push("Accept");
    more.push("application/vnd.github+json");
    let r = std::http::request("GET", url, util::headers(more), "", timeout_ms);
    if !r.ok || r.status < 200 || r.status >= 300 {
        return format!("ERR:cannot check the latest release: {}", util::http_failure(r.error, r.status, util::js(r.body, "message")));
    }
    let tag = util::js(r.body, "tag_name");
    if tag.is_empty() { return "ERR:cannot check the latest release: the answer names none"; }
    tag
}

pub fn check_summary() -> String {
    let cur = util::version();
    if util::env_or("CARL_NO_UPDATE_CHECK", "") == "1" {
        return "Update checks are off (CARL_NO_UPDATE_CHECK=1).";
    }
    let tag = latest_tag(10000);
    if tag.starts_with("ERR:") { return tag.slice(4, tag.len()); }
    let latest = if tag.starts_with("v") { tag.slice(1, tag.len()) } else { tag };
    if latest.is_empty() {
        return format!("Up to date (Carl {}).", cur);
    }
    if compare_versions(cur.clone(), latest.clone()) < 0 {
        return format!("Carl {} is available (you have {}).", latest, cur);
    }
    format!("Carl {} is up to date.", cur)
}

pub fn cmd_update(args: Vec<String>) -> i64 {
    let mut check_only = false;
    let mut as_json = false;
    let mut rollback = false;
    for a in args {
        if a == "--check" { check_only = true; }
        else if a == "--json" { as_json = true; }
        else if a == "--rollback" { rollback = true; }
    }

    let bin = target_bin();
    let prev = format!("{}.prev", bin);
    if rollback {
        if !std::fs::is_file(prev.clone()) {
            util::note("no previous Carl binary available for rollback");
            return 1;
        }
        let mut ask: Vec<String> = Vec::new();
        ask.push("--version");
        let o = std::process::run_timeout(prev.clone(), ask, "", 20000);
        if !o.ok || o.exit_code != 0 || !o.stdout_str.starts_with("carl ") {
            util::note(format!("{} does not start; the current Carl stays", prev));
            return 1;
        }
        let r = std::fs::rename(prev, bin.clone());
        if r.is_err() {
            util::note("rollback rename failed");
            return 1;
        }
        println!("Rolled back {} to previous binary.", bin);
        return 0;
    }

    if util::env_or("CARL_NO_UPDATE_CHECK", "") == "1" {
        if as_json {
            println!("{{\"current\":{},\"up_to_date\":true,\"disabled\":true}}", util::jq(util::version()));
        } else {
            println!("update checks disabled (CARL_NO_UPDATE_CHECK=1)");
        }
        return 0;
    }

    let current = util::version();
    let raw_tag = latest_tag(15000);
    if raw_tag.starts_with("ERR:") {
        util::note(raw_tag.slice(4, raw_tag.len()));
        return 1;
    }
    let latest = strip_v(raw_tag.clone());
    let cmp = compare_versions(current.clone(), latest.clone());
    if cmp >= 0 {
        if as_json {
            println!("{{\"current\":{},\"latest\":{},\"up_to_date\":true,\"updated\":false}}", util::jq(current), util::jq(latest));
        } else {
            println!("carl {} is already up to date", current);
        }
        return 0;
    }
    if check_only {
        if as_json {
            println!("{{\"current\":{},\"latest\":{},\"up_to_date\":false,\"updated\":false}}", util::jq(current), util::jq(latest));
        } else {
            println!("update available: carl {} -> {}", current, latest);
        }
        return 10;
    }

    let tag = if raw_tag.starts_with("v") { raw_tag } else { format!("v{}", latest.clone()) };
    let base = util::env_or("CARL_RELEASE_BASE", format!("https://github.com/michael-berardi/carl/releases/download/{}", tag));
    let asset = format!("carl-{}-{}.tar.gz", latest.clone(), platform_slug());
    let sums_url = format!("{}/SHA256SUMS", base);
    let asset_url = format!("{}/{}", base, asset);

    // Carl stopped with Ctrl-C leaves this shell running: it then replaces nothing and cleans up (`here`, and no end by SIGPIPE).
    let script = "set -eu; trap '' PIPE; here() { kill -0 \"$PPID\" 2>/dev/null || exit 1; }; tmp=$(mktemp -d \"${TMPDIR:-/tmp}/carl-upd.XXXXXX\"); dest=\"$3\"; new=\"$dest.new.$$\"; old=\"$dest.prev.$$\"; trap 'rm -rf \"$tmp\" \"$new\" \"$old\"' EXIT; curl -fsSL --connect-timeout 15 --max-time 45 \"$1\" -o \"$tmp/SHA256SUMS\"; curl -fsSL --connect-timeout 15 --max-time 480 \"$2\" -o \"$tmp/asset.tar.gz\"; name=$(basename \"$2\"); want=$(awk -v n=\"$name\" '{f=$2; sub(/^\\*/,\"\",f); if(f==n){print $1; exit}}' \"$tmp/SHA256SUMS\"); [ -n \"$want\" ] || { echo \"missing checksum for $name\" >&2; exit 1; }; if command -v shasum >/dev/null 2>&1; then got=$(shasum -a 256 \"$tmp/asset.tar.gz\" | awk '{print $1}'); else got=$(sha256sum \"$tmp/asset.tar.gz\" | awk '{print $1}'); fi; [ \"$got\" = \"$want\" ] || { echo \"checksum mismatch\" >&2; exit 1; }; tar -xzf \"$tmp/asset.tar.gz\" -C \"$tmp\"; src=\"$tmp/carl\"; [ -f \"$src\" ] || src=$(find \"$tmp\" -maxdepth 3 -type f -name carl | head -n 1); [ -f \"$src\" ] || { echo \"binary missing in archive\" >&2; exit 1; }; mkdir -p \"$(dirname \"$dest\")\"; cp \"$src\" \"$new\"; chmod 755 \"$new\"; here; \"$new\" --version >\"$tmp/v\" 2>/dev/null </dev/null & p=$!; { i=0; while kill -0 $p && [ $i -lt 100 ]; do sleep 0.2; i=$((i+1)); done; kill -9 $p || :; if wait $p; then got=$(cat \"$tmp/v\"); else got=; fi; } 2>/dev/null; case \"$name\" in \"carl-${got#carl }-\"*) ;; *) echo \"the downloaded carl does not start here or is another version; nothing was replaced\" >&2; exit 1 ;; esac; here; if [ -f \"$dest\" ] && ! cmp -s \"$dest\" \"$new\"; then cp \"$dest\" \"$old\"; here; mv -f \"$old\" \"$dest.prev\"; fi; here; mv -f \"$new\" \"$dest\"; echo \"$dest\"";
    let res = sh_run(script, sums_url, asset_url, bin.clone());
    if !res.starts_with("OK:") {
        util::note(res.slice(4, res.len()));
        return 1;
    }
    if as_json {
        println!("{{\"current\":{},\"latest\":{},\"up_to_date\":false,\"updated\":true,\"path\":{}}}", util::jq(current), util::jq(latest), util::jq(bin));
    } else {
        println!("Updated carl {} -> {} at {}", current, latest, bin);
    }
    0
}

#[test]
fn test_carl_compare_versions() {
    assert_eq!(compare_versions("1.0.0", "1.0.0"), 0);
    assert_eq!(compare_versions("0.31.2", "1.0.0"), -1);
    assert_eq!(compare_versions("1.0.1", "1.0.0"), 1);
    assert_eq!(compare_versions("v1.2.0", "1.2.0"), 0);
}
