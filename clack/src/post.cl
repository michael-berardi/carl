// Social draft management and approval-gated post workflow (~/.carl/drafts/).

use crate::util;
use crate::config;
use crate::approvals;

fn resolve_draft(name: String) -> String {
    if std::fs::is_file(name.clone()) {
        return name;
    }
    let p = std::path::join(config::drafts_dir(), name.clone());
    if std::fs::is_file(p.clone()) {
        return p;
    }
    std::path::join(config::drafts_dir(), format!("{}.md", name))
}

pub fn cmd_post(args: Vec<String>) -> i64 {
    let _ = config::init_home();
    let n = args.len() as i64;
    let sub = if n >= 3 { args[2].clone() } else { "status" };

    if sub == "status" {
        let dir = config::drafts_dir();
        let r = std::fs::read_dir(dir.clone());
        let mut count: i64 = 0;
        if r.is_ok() {
            for f in r.unwrap() {
                if !f.starts_with(".") {
                    println!("draft: {}", f);
                    count = count + 1;
                }
            }
        }
        println!("drafts: {} | pending approvals: {}", count, approvals::pending_count());
        return 0;
    }

    if sub == "dry-run" {
        if n < 4 {
            util::note("usage: carl post dry-run <draft>");
            return 2;
        }
        let p = resolve_draft(args[3].clone());
        if !std::fs::is_file(p.clone()) {
            util::note(format!("draft not found: {}", p));
            return 1;
        }
        let txt = util::trim(std::fs::read_to_string(p.clone()).unwrap_or(""));
        let chars = txt.len() as i64;
        if chars == 0 {
            util::note("draft is empty");
            return 1;
        }
        println!("dry-run ok: {} ({} chars)\n---\n{}", p, chars, txt);
        return 0;
    }

    if sub == "approve" || sub == "now" {
        if n < 4 {
            util::note(format!("usage: carl post {} <draft>", sub));
            return 2;
        }
        let p = resolve_draft(args[3].clone());
        if !std::fs::is_file(p.clone()) {
            util::note(format!("draft not found: {}", p));
            return 1;
        }
        // The approval is for this text: an edit afterwards needs a new one.
        let text = std::fs::read_to_string(p.clone()).unwrap_or("");
        if util::trim(text.clone()).is_empty() {
            util::note("draft is empty");
            return 1;
        }
        let req = approvals::request_post_approval(format!("post:{}#{}", p, std::crypto::sha256::str(text)), 300);
        println!("{}", req);
        return if util::jtrue(req, "ok") { 0 } else { 1 };
    }

    util::note(format!("unknown post subcommand '{}'; try status, dry-run, or approve", sub));
    2
}
