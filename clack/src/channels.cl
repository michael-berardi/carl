// Multi-channel delivery: Telegram Bot API, Slack Web API / Webhook, Discord Bot API / Webhook.

use crate::util;
use crate::telegram;
use crate::config;

fn send_slack(target: String, text: String) -> String {
    let tok = util::env_or("CARL_SLACK_BOT_TOKEN", "");
    let webhook = util::env_or("CARL_SLACK_WEBHOOK_URL", "");
    if target.starts_with("https://") || (!webhook.is_empty() && target == "webhook") {
        let url = if target.starts_with("https://") { target } else { webhook };
        let body = format!("{{\"text\":{}}}", util::jq(text));
        let r = std::http::request("POST", url, util::json_headers(""), body, 15000);
        if r.ok && r.status >= 200 && r.status < 300 {
            return "{\"ok\":true,\"channel\":\"slack\"}";
        }
        return format!("{{\"ok\":false,\"channel\":\"slack\",\"error\":{}}}", util::jq(util::http_failure(r.error, r.status, "")));
    }
    if tok.is_empty() {
        return "{\"ok\":false,\"channel\":\"slack\",\"error\":\"CARL_SLACK_BOT_TOKEN is not set\"}";
    }
    let api_base = util::env_or("CARL_SLACK_API_BASE", "https://slack.com/api");
    let url = format!("{}/chat.postMessage", api_base);
    let hdr = util::json_headers(format!("Bearer {}", tok));
    let body = format!("{{\"channel\":{},\"text\":{}}}", util::jq(target), util::jq(text));
    let r = std::http::request("POST", url, hdr, body, 15000);
    if r.ok && r.status >= 200 && r.status < 300 && util::jtrue(r.body.clone(), "ok") {
        return "{\"ok\":true,\"channel\":\"slack\"}";
    }
    let err = util::http_failure(r.error, r.status, util::js(r.body, "error"));
    format!("{{\"ok\":false,\"channel\":\"slack\",\"error\":{}}}", util::jq(err))
}

fn send_discord(target: String, text: String) -> String {
    let tok = util::env_or("CARL_DISCORD_BOT_TOKEN", "");
    let webhook = util::env_or("CARL_DISCORD_WEBHOOK_URL", "");
    if target.starts_with("https://") || (!webhook.is_empty() && target == "webhook") {
        let url = if target.starts_with("https://") { target } else { webhook };
        let body = format!("{{\"content\":{}}}", util::jq(text));
        let r = std::http::request("POST", url, util::json_headers(""), body, 15000);
        if r.ok && r.status >= 200 && r.status < 300 {
            return "{\"ok\":true,\"channel\":\"discord\"}";
        }
        return format!("{{\"ok\":false,\"channel\":\"discord\",\"error\":{}}}", util::jq(util::http_failure(r.error, r.status, "")));
    }
    if tok.is_empty() {
        return "{\"ok\":false,\"channel\":\"discord\",\"error\":\"CARL_DISCORD_BOT_TOKEN is not set\"}";
    }
    let api_base = util::env_or("CARL_DISCORD_API_BASE", "https://discord.com/api/v10");
    let url = format!("{}/channels/{}/messages", api_base, target);
    let hdr = util::json_headers(format!("Bot {}", tok));
    let body = format!("{{\"content\":{}}}", util::jq(text));
    let r = std::http::request("POST", url, hdr, body, 15000);
    if r.ok && r.status >= 200 && r.status < 300 {
        return "{\"ok\":true,\"channel\":\"discord\"}";
    }
    format!("{{\"ok\":false,\"channel\":\"discord\",\"error\":{}}}", util::jq(util::http_failure(r.error, r.status, util::js(r.body, "message"))))
}

pub fn send_to(spec: String, text: String) -> String {
    let colon = spec.find(":");
    if colon <= 0 {
        return "{\"ok\":false,\"error\":\"target must be <channel>:<id> (telegram:, slack:, discord:)\"}";
    }
    let chan = spec.slice(0, colon).to_lower();
    let target = spec.slice(colon + 1, spec.len());
    if target.is_empty() {
        return "{\"ok\":false,\"error\":\"missing channel target id\"}";
    }
    if chan == "telegram" {
        if telegram::token().is_empty() {
            return "{\"ok\":false,\"channel\":\"telegram\",\"error\":\"Telegram bot token is not set\"}";
        }
        let mut chat = target;
        if chat.starts_with("dm:") {
            chat = chat.slice(3, chat.len() as i64);
        } else if chat.starts_with("group:") {
            chat = chat.slice(6, chat.len() as i64);
        }
        let ok = telegram::send_message(chat, text, "");
        if ok {
            return "{\"ok\":true,\"channel\":\"telegram\"}";
        }
        return "{\"ok\":false,\"channel\":\"telegram\",\"error\":\"telegram sendMessage failed\"}";
    }

    if chan == "slack" {
        return send_slack(target, text);
    }
    if chan == "discord" {
        return send_discord(target, text);
    }
    format!("{{\"ok\":false,\"error\":{}}}", util::jq(format!("unsupported channel '{}'", chan)))
}

pub fn send_target(target: String, text: String) -> String {
    let t = util::trim(target);
    if t.is_empty() || t == "none" {
        return "{\"ok\":true,\"skipped\":true}";
    }
    if t == "home" {
        let hc = config::telegram_home_chat();
        if hc.is_empty() {
            return "{\"ok\":false,\"error\":\"no telegram homeChat configured\"}";
        }
        return send_to(format!("telegram:{}", hc), text);
    }
    if util::is_chat_id(t.clone()) {
        return send_to(format!("telegram:{}", t), text);
    }
    send_to(t, text)
}

pub fn cmd_send(args: Vec<String>) -> i64 {
    let mut target = String::new();
    let mut as_json = false;
    let mut msg = String::new();
    let n = args.len() as i64;
    let mut i: i64 = 2;
    while i < n {
        let a = args[i as usize].clone();
        if (a == "-t" || a == "--to") && i + 1 < n {
            target = args[(i + 1) as usize].clone();
            i = i + 1;
        } else if a == "--json" {
            as_json = true;
        } else {
            if msg.is_empty() { msg = a; } else { msg = format!("{} {}", msg, a); }
        }
        i = i + 1;
    }
    if target.is_empty() || msg.is_empty() {
        util::note("usage: carl send -t <telegram|slack|discord>:<id> [--json] <text>");
        return 2;
    }
    let res = send_to(target, msg);
    let ok = util::jtrue(res.clone(), "ok");
    if as_json {
        println!("{}", res);
    } else if ok {
        println!("sent via {}", util::js(res, "channel"));
    } else {
        util::note(util::js(res, "error"));
    }
    if ok { 0 } else { 1 }
}

#[test]
fn test_channels_validation() {
    assert!(!util::jtrue(send_to("badspec", "hi"), "ok"));
    assert!(!util::jtrue(send_to("unknown:123", "hi"), "ok"));
}
