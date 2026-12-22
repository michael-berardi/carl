// Splits a shell command line into the simple commands that will run, the way sh reads it: quotes, backslashes and $'..' are
// taken off, "..." and here documents are searched for the substitutions that run inside them, comments are dropped, and
// redirections are kept apart from the arguments. policy.cl judges the result, never the raw text.

pub struct Cmd {
    words: Vec<String>,   // without quotes; a substitution leaves "$()" in its place, a process substitution "<()"
    redirs: Vec<String>,  // "> file", "< file"
    feed: i64,            // the first command whose output is this one's input, -1 when there is none
    subs: Vec<i64>,       // the commands inside its substitutions
    here: i64,            // the here document or here string it reads, as an index into Script.bodies; -1 when none
    depth: i64            // how many subshells it is in
}

pub struct Script {
    cmds: Vec<Cmd>, bodies: Vec<String>, broken: String, steps: i64
}

struct Reader {
    word: String, in_word: bool, quoted: bool, words: Vec<String>, redirs: Vec<String>, subs: Vec<i64>, here: i64, op: String, skip: bool, pattern: bool,
    feed: i64, first: i64, opens: Vec<String>, starts: Vec<i64>, feeds: Vec<i64>, depth: i64,
    wait_end: Vec<String>, wait_strip: Vec<bool>, wait_raw: Vec<bool>, wait_body: Vec<i64>
}

fn at(b: &Vec<i64>, i: i64) -> i64 {
    if i >= 0 && i < (b.len() as i64) { b[i as usize] } else { -1 }
}

pub fn codes(s: String) -> Vec<i64> {
    let b = s.as_bytes();
    let mut out: Vec<i64> = Vec::new ();
    let mut i: usize = 0;
    while i < b.len() {
        out.push(b[i] as i64);
        i = i + 1;
    }
    out
}

// part(&text, from, to), held inside the text.
fn part(text: &String, from: i64, to: i64) -> String {
    let n = text.len() as i64;
    let e = if to > n { n } else { to };
    if from >= e || from < 0 { return ""; }
    text.slice(from, e)
}

fn is_blank(c: i64) -> bool { c == 32 || c == 9 || c == 13 }

fn is_name(c: i64) -> bool {
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || c == 95 || (c >= 97 && c <= 122)
}

fn all_digits(s: String) -> bool {
    if s.is_empty() { return false; }
    for c in codes(s) {
        if c < 48 || c > 57 { return false; }
    }
    true
}

// NAME=value or NAME+=value: the length of "NAME=", 0 when the word is no assignment.
pub fn assignment(w: String) -> i64 {
    let b = codes(w);
    let mut i: i64 = 0;
    while is_name(at(&b, i)) { i = i + 1; }
    if i == 0 || (at(&b, 0) >= 48 && at(&b, 0) <= 57) { return 0; }
    if at(&b, i) == 43 { i = i + 1; }
    if at(&b, i) == 61 { i + 1 } else { 0 }
}

// The index of the bracket that closes the one before `from`; -1 when it is missing.
fn closing(b: &Vec<i64>, from: i64, open: i64, close: i64) -> i64 {
    let mut depth: i64 = 1;
    let mut i = from;
    let n = b.len() as i64;
    while i < n {
        let c = at(b, i);
        if c == 92 { i = i + 2; continue; }
        if c == 39 {
            i = i + 1;
            while i < n && at(b, i) != 39 { i = i + 1; }
        } else if c == 34 {
            i = i + 1;
            while i < n && at(b, i) != 34 {
                if at(b, i) == 92 { i = i + 1; }
                else if at(b, i) == 36 && at(b, i + 1) == 40 {
                    let e = closing(b, i + 2, 40, 41);
                    if e < 0 { return -1; }
                    i = e;
                }
                i = i + 1;
            }
        } else if c == open { depth = depth + 1; }
        else if c == close {
            depth = depth - 1;
            if depth == 0 { return i; }
        }
        i = i + 1;
    }
    -1
}

fn end_word(s: &mut Script, r: &mut Reader) {
    if !r.in_word { return; }
    let w = r.word.clone();
    let quoted = r.quoted;
    r.word = "";
    r.in_word = false;
    r.quoted = false;
    if !r.op.is_empty() {
        let op = r.op.clone();
        r.op = "";
        if op == "<<<" {
            r.here = s.bodies.len() as i64;
            s.bodies.push(w);
            return;
        }
        // >&1 and >&- copy or close a descriptor.
        if op.ends_with("&") && (all_digits(w.clone()) || w == "-") { return; }
        r.redirs.push(format!("{} {}", op.slice(0, 1), w));
        return;
    }
    // `case x in a|b)`: patterns are no commands.
    if r.pattern && (w != "esac" || quoted) { return; }
    if r.words.len() == 0 && r.skip && (w != "{" || quoted) { return; }
    if r.words.len() == 0 && !quoted {
        if w == "{" || w == "if" || w == "while" || w == "until" || w == "for" || w == "case" || w == "select" {
            open_group(&mut *s, &mut *r, w.clone());
            r.skip = w == "for" || w == "select";
            r.pattern = w == "case";
            return;
        }
        if w == "function" { r.skip = true; return; }
        if w == "then" || w == "do" || w == "else" || w == "elif" || w == "!" || w == "time" || w == "coproc" || w == "-p" { return; }
        if w == "}" || w == "fi" || w == "done" || w == "esac" { r.pattern = false; close_group(&mut *r); return; }
    }
    r.words.push(w);
}

fn open_group(s: &mut Script, r: &mut Reader, kind: String) {
    r.opens.push(kind);
    r.starts.push(r.first);
    r.feeds.push(r.feed);
    r.first = s.cmds.len() as i64;
    r.skip = false;
}

fn close_group(r: &mut Reader) {
    let n = r.opens.len() as i64;
    if n == 0 { return; }
    r.first = r.starts[(n - 1) as usize];
    r.feed = r.feeds[(n - 1) as usize];
    r.opens.pop();
    r.starts.pop();
    r.feeds.pop();
    r.skip = false;
}

fn end_cmd(s: &mut Script, r: &mut Reader) {
    end_word(&mut *s, &mut *r);
    r.op = "";
    r.skip = false;
    if r.words.len() > 0 || r.redirs.len() > 0 {
        s.cmds.push(Cmd { words: r.words.clone(), redirs: r.redirs.clone(), feed: r.feed, subs: r.subs.clone(), here: r.here, depth: r.depth });
    }
    r.words = Vec::new ();
    r.redirs = Vec::new ();
    r.subs = Vec::new ();
    r.here = -1;
}

// After ; & && || and newlines the next command starts a pipeline of its own.
fn end_pipeline(s: &mut Script, r: &mut Reader) {
    end_cmd(&mut *s, &mut *r);
    r.first = s.cmds.len() as i64;
    let n = r.feeds.len() as i64;
    r.feed = if n > 0 { r.feeds[(n - 1) as usize] } else { -1 };
}

fn inner(s: &mut Script, r: &mut Reader, text: String, feed: i64) {
    let from = s.cmds.len() as i64;
    read_script(&mut *s, text, feed, r.depth + 1);
    let mut i = from;
    while i < (s.cmds.len() as i64) {
        r.subs.push(i);
        i = i + 1;
    }
}

fn unescape_ticks(t: String) -> String {
    t.replace("\\`", "`").replace("\\\\", "\\").replace("\\$", "$")
}

fn tick_end(b: &Vec<i64>, from: i64) -> i64 {
    let mut i = from;
    while i < (b.len() as i64) {
        if at(b, i) == 92 { i = i + 2; continue; }
        if at(b, i) == 96 { return i; }
        i = i + 1;
    }
    -1
}

// Text that is data, but in which $(..) and `..` still run: here documents, ${..}, array values.
fn substitutions(s: &mut Script, r: &mut Reader, text: String) {
    let b = codes(text.clone());
    let n = b.len() as i64;
    let mut i: i64 = 0;
    while i < n {
        let c = at(&b, i);
        if c == 92 { i = i + 2; continue; }
        if c == 36 && at(&b, i + 1) == 40 {
            let e = closing(&b, i + 2, 40, 41);
            if e < 0 { s.broken = "a substitution is not closed"; return; }
            inner(&mut *s, &mut *r, part(&text, i + 2, e), -1);
            i = e;
        } else if c == 96 {
            let e = tick_end(&b, i + 1);
            if e < 0 { return; }
            inner(&mut *s, &mut *r, unescape_ticks(part(&text, i + 1, e)), -1);
            i = e;
        }
        i = i + 1;
    }
}

fn hexv(c: i64) -> i64 {
    if c >= 48 && c <= 57 { return c - 48; }
    if c >= 97 && c <= 102 { return c - 87; }
    if c >= 65 && c <= 70 { return c - 55; }
    -1
}

fn chr(c: i64) -> String {
    if c < 32 || c > 126 { return if c == 10 { "\n" } else { " " }; }
    " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~".slice(c - 32, c - 31)
}

// $'..': returns the index of the closing quote and adds the decoded text.
fn ansi(b: &Vec<i64>, from: i64, r: &mut Reader, text: String) -> i64 {
    let mut i = from;
    while i < (b.len() as i64) {
        let c = at(b, i);
        if c == 39 { return i; }
        if c != 92 {
            r.word.push_str(part(&text, i, i + 1));
            i = i + 1;
            continue;
        }
        let e = at(b, i + 1);
        i = i + 2;
        let base = if e == 120 || e == 117 || e == 85 { 16 } else if e >= 48 && e <= 55 { 8 } else { 0 };
        if base == 0 {
            if e == 110 { r.word.push_str("\n"); }
            else if e == 116 || e == 114 || e == 97 || e == 98 || e == 101 || e == 102 || e == 118 { r.word.push_str(" "); }
            else if e >= 0 { r.word.push_str(part(&text, i - 1, i)); }
            continue;
        }
        let mut v: i64 = 0;
        if base == 8 { i = i - 1; }
        let most = if e == 120 { 2 } else if e == 117 { 4 } else if e == 85 { 8 } else { 3 };
        let mut k: i64 = 0;
        while k < most && hexv(at(b, i)) >= 0 && hexv(at(b, i)) < base {
            v = v * base + hexv(at(b, i));
            i = i + 1;
            k = k + 1;
        }
        r.word.push_str(chr(v));
    }
    -1
}

// What starts with $ or `: returns the index after it. In "..." a ${IFS} does not split the word.
fn dollar(s: &mut Script, r: &mut Reader, text: String, b: &Vec<i64>, i: i64, in_quotes: bool) -> i64 {
    r.in_word = true;
    if at(b, i) == 96 {
        let e = tick_end(b, i + 1);
        if e < 0 { s.broken = "a ` is not closed"; return b.len() as i64; }
        inner(&mut *s, &mut *r, unescape_ticks(part(&text, i + 1, e)), -1);
        r.word.push_str("$()");
        return e + 1;
    }
    let c = at(b, i + 1);
    if c == 40 {
        let e = closing(b, i + 2, 40, 41);
        if e < 0 { s.broken = "a $( is not closed"; return b.len() as i64; }
        if at(b, i + 2) == 40 && at(b, e - 1) == 41 {
            // $((..)) counts; only substitutions inside it run.
            substitutions(&mut *s, &mut *r, part(&text, i + 3, e - 1));
            r.word.push_str("0");
        } else {
            inner(&mut *s, &mut *r, part(&text, i + 2, e), -1);
            r.word.push_str("$()");
        }
        return e + 1;
    }
    if c == 123 {
        let e = closing(b, i + 2, 123, 125);
        if e < 0 { s.broken = "a ${ is not closed"; return b.len() as i64; }
        let body = part(&text, i + 2, e);
        if body == "IFS" && !in_quotes { end_word(&mut *s, &mut *r); return e + 1; }
        substitutions(&mut *s, &mut *r, body.clone());
        r.word.push_str(format!("${{{}}}", body));
        return e + 1;
    }
    if part(&text, i, i + 4) == "$IFS" && !is_name(at(b, i + 4)) && !in_quotes {
        end_word(&mut *s, &mut *r);
        return i + 4;
    }
    r.word.push_str("$");
    i + 1
}

// A run of UTF-8 bytes from i on is kept whole.
fn char_end(b: &Vec<i64>, i: i64) -> i64 {
    let mut e = i + 1;
    if at(b, i) >= 192 {
        while at(b, e) >= 128 && at(b, e) < 192 { e = e + 1; }
    }
    e
}

fn read_here_docs(s: &mut Script, r: &mut Reader, text: String, b: &Vec<i64>, from: i64) -> i64 {
    let n = b.len() as i64;
    let mut i = from;
    let mut k: usize = 0;
    while k < r.wait_end.len() {
        let mut body = String::new ();
        while i < n {
            let mut e = i;
            while e < n && at(b, e) != 10 { e = e + 1; }
            let line = part(&text, i, e);
            i = e + 1;
            let bare = if r.wait_strip[k] { line.trim() } else { line.clone() };
            if bare == r.wait_end[k] { break; }
            body.push_str(line);
            body.push_str("\n");
        }
        s.bodies[r.wait_body[k] as usize] = body.clone();
        if !r.wait_raw[k] { substitutions(&mut *s, &mut *r, body); }
        k = k + 1;
    }
    r.subs = Vec::new ();
    r.wait_end = Vec::new ();
    r.wait_strip = Vec::new ();
    r.wait_raw = Vec::new ();
    r.wait_body = Vec::new ();
    if i > n { n } else { i }
}

// '..' or "..": returns the index after it.
fn quoted_text(s: &mut Script, r: &mut Reader, text: String, b: &Vec<i64>, start: i64) -> i64 {
    let n = b.len() as i64;
    let mut i = start + 1;
    r.in_word = true;
    r.quoted = true;
    if at(b, start) == 39 {
        while i < n && at(b, i) != 39 { i = i + 1; }
        if i >= n { s.broken = "a ' is not closed"; return n; }
        r.word.push_str(part(&text, start + 1, i));
        return i + 1;
    }
    while i < n && at(b, i) != 34 && s.broken.is_empty() {
        let q = at(b, i);
        if q == 92 {
            let x = at(b, i + 1);
            let e = char_end(b, i + 1);
            if x != 36 && x != 96 && x != 34 && x != 92 && x != 10 { r.word.push_str("\\"); }
            if x != 10 { r.word.push_str(part(&text, i + 1, e)); }
            i = e;
        } else if q == 36 || q == 96 {
            i = dollar(&mut *s, &mut *r, text.clone(), b, i, true);
        } else {
            let e = char_end(b, i);
            r.word.push_str(part(&text, i, e));
            i = e;
        }
    }
    if i >= n && s.broken.is_empty() { s.broken = "a \" is not closed"; }
    i + 1
}

// <<END: its lines are read when the command line ends.
fn here_doc(s: &mut Script, r: &mut Reader, text: String, b: &Vec<i64>, start: i64) -> i64 {
    let n = b.len() as i64;
    let mut i = start;
    let strip = at(b, i) == 45;
    if strip { i = i + 1; }
    while is_blank(at(b, i)) { i = i + 1; }
    let mut end = String::new ();
    let mut raw = false;
    while i < n {
        let d = at(b, i);
        if d == 39 || d == 34 {
            // A quoted end mark may hold blanks.
            raw = true;
            i = i + 1;
            while i < n && at(b, i) != d { end.push_str(part(&text, i, i + 1)); i = i + 1; }
            i = i + 1;
            continue;
        }
        if is_blank(d) || d == 10 || d == 59 || d == 38 || d == 124 || d == 60 || d == 62 || d == 40 || d == 41 { break; }
        if d == 92 { raw = true; } else { end.push_str(part(&text, i, i + 1)); }
        i = i + 1;
    }
    r.here = s.bodies.len() as i64;
    s.bodies.push("");
    r.wait_end.push(end);
    r.wait_strip.push(strip);
    r.wait_raw.push(raw);
    let body = r.here;
    r.wait_body.push(body);
    i
}

fn in_case(r: &Reader) -> bool {
    let n = r.opens.len();
    n > 0 && r.opens[n - 1] == "case"
}

// What starts with < or > (or &>): returns the index after the operator.
fn redirection(s: &mut Script, r: &mut Reader, text: String, b: &Vec<i64>, start: i64) -> i64 {
    let mut i = start;
    let c = at(b, i);
    if c != 38 && at(b, i + 1) == 40 {
        let e = closing(b, i + 2, 40, 41);
        if e < 0 { s.broken = "a <( is not closed"; return b.len() as i64; }
        let from = if c == 62 { r.first } else { -1 };
        inner(&mut *s, &mut *r, part(&text, i + 2, e), from);
        r.word.push_str("<()");
        r.in_word = true;
        return e + 1;
    }
    // 2>file: the number belongs to the redirection.
    if r.in_word && !r.quoted && all_digits(r.word.clone()) { r.word = ""; r.in_word = false; }
    end_word(&mut *s, &mut *r);
    if c == 38 { i = i + 1; }
    let first = at(b, i);
    let second = at(b, i + 1);
    if first == 60 && second == 60 {
        if at(b, i + 2) != 60 { return here_doc(&mut *s, &mut *r, text, b, i + 2); }
        r.op = "<<<";
        return i + 3;
    }
    if first == 60 && second == 62 { r.op = ">"; return i + 2; }
    if second == 38 { r.op = if first == 60 { "<&" } else { ">&" }; return i + 2; }
    r.op = if first == 60 { "<" } else { ">" };
    if first == 62 && (second == 62 || second == 124) { return i + 2; }
    i + 1
}

fn bracket(s: &mut Script, r: &mut Reader, text: String, b: &Vec<i64>, i: i64) -> i64 {
    if r.pattern {
        end_word(&mut *s, &mut *r);
        if at(b, i) == 41 { r.pattern = false; }
        return i + 1;
    }
    if at(b, i) == 40 {
        if r.in_word && r.word.ends_with("=") && assignment(r.word.clone()) > 0 {
            let e = closing(b, i + 1, 40, 41);
            if e < 0 { s.broken = "a ( is not closed"; return b.len() as i64; }
            substitutions(&mut *s, &mut *r, part(&text, i + 1, e));
            return e + 1;
        }
        end_cmd(&mut *s, &mut *r);
        open_group(&mut *s, &mut *r, "(");
        r.depth = r.depth + 1;
        return i + 1;
    }
    // In `case x in a) ..` the bracket closes nothing.
    let k = r.opens.len() as i64;
    if k > 0 && r.opens[(k - 1) as usize] == "(" {
        end_cmd(&mut *s, &mut *r);
        close_group(&mut *r);
        r.depth = r.depth - 1;
    } else {
        end_pipeline(&mut *s, &mut *r);
    }
    i + 1
}

fn read_script(s: &mut Script, text: String, feed: i64, depth: i64) {
    if depth > 24 || s.steps > 2000 {
        s.broken = "it is nested too deeply";
        return;
    }
    s.steps = s.steps + 1;
    let b = codes(text.clone());
    let n = b.len() as i64;
    let mut r = Reader {
        word: "", in_word: false, quoted: false, words: Vec::new (), redirs: Vec::new (), subs: Vec::new (), here: -1, op: "", skip: false, pattern: false,
        feed: feed, first: s.cmds.len() as i64, opens: Vec::new (), starts: Vec::new (), feeds: Vec::new (), depth: depth,
        wait_end: Vec::new (), wait_strip: Vec::new (), wait_raw: Vec::new (), wait_body: Vec::new ()
    };
    // Commands inside $(..) start reading what the outer text gives them.
    r.opens.push("");
    r.starts.push(r.first);
    r.feeds.push(feed);
    let mut i: i64 = 0;
    while i < n && s.broken.is_empty() {
        let c = at(&b, i);
        if c == 39 || c == 34 {
            i = quoted_text(&mut *s, &mut r, text.clone(), &b, i);
            continue;
        }
        if c == 92 {
            if at(&b, i + 1) == 10 { i = i + 2; continue; }
            let e = char_end(&b, i + 1);
            if i + 1 < n { r.word.push_str(part(&text, i + 1, e)); }
            r.in_word = true;
            r.quoted = true;
            i = e;
            continue;
        }
        if c == 36 && at(&b, i + 1) == 39 {
            r.in_word = true;
            r.quoted = true;
            let e = ansi(&b, i + 2, &mut r, text.clone());
            if e < 0 { s.broken = "a $' is not closed"; break; }
            i = e + 1;
            continue;
        }
        if c == 36 && at(&b, i + 1) == 34 { i = i + 1; continue; }
        if c == 36 || c == 96 { i = dollar(&mut *s, &mut r, text.clone(), &b, i, false); continue; }
        if c == 35 && !r.in_word {
            while i < n && at(&b, i) != 10 { i = i + 1; }
            continue;
        }
        if c == 10 {
            end_pipeline(&mut *s, &mut r);
            i = i + 1;
            if r.wait_end.len() > 0 { i = read_here_docs(&mut *s, &mut r, text.clone(), &b, i); }
            continue;
        }
        if is_blank(c) { end_word(&mut *s, &mut r); i = i + 1; continue; }
        if c == 60 || c == 62 || (c == 38 && at(&b, i + 1) == 62) {
            i = redirection(&mut *s, &mut r, text.clone(), &b, i);
            continue;
        }
        if c == 124 && r.pattern { end_word(&mut *s, &mut r); i = i + 1; continue; }
        if c == 59 && (at(&b, i + 1) == 59 || at(&b, i + 1) == 38) && in_case(&r) {
            end_pipeline(&mut *s, &mut r);
            r.pattern = true;
            i = i + 2;
            continue;
        }
        if c == 124 {
            if at(&b, i + 1) == 124 { end_pipeline(&mut *s, &mut r); i = i + 2; continue; }
            end_cmd(&mut *s, &mut r);
            r.feed = r.first;
            i = if at(&b, i + 1) == 38 { i + 2 } else { i + 1 };
            continue;
        }
        if c == 59 || c == 38 { end_pipeline(&mut *s, &mut r); i = i + 1; continue; }
        if c == 40 || c == 41 {
            i = bracket(&mut *s, &mut r, text.clone(), &b, i);
            continue;
        }
        let e = char_end(&b, i);
        r.word.push_str(part(&text, i, e));
        r.in_word = true;
        i = e;
    }
    end_cmd(&mut *s, &mut r);
}

pub fn parse(text: String) -> Script {
    let mut s = Script { cmds: Vec::new (), bodies: Vec::new (), broken: "", steps: 0 };
    read_script(&mut s, text, -1, 0);
    s
}

fn show(text: String) -> String {
    let s = parse(text);
    let mut out = String::new ();
    for c in s.cmds {
        let line = format!("{}{}{}", c.words.join(","), if c.redirs.len() > 0 { format!(" [{}]", c.redirs.join(",")) } else { "" }, if c.feed >= 0 { format!(" <{}", c.feed) } else { "" });
        out = if out.is_empty() { line } else { format!("{}; {}", out, line) };
    }
    if !s.broken.is_empty() { return format!("{} !", out); }
    out
}

#[test]
fn test_parser_reads_like_sh() {
    assert_eq!(show("\"rm\" -r\\f '~' # rm x; y"), "rm,-rf,~");
    assert_eq!(show("a 2>&1 | b >out 2>/dev/null && c"), "a; b [> out,> /dev/null] <0; c");
    assert_eq!(show("(a; b) | c"), "a; b; c <0");
    assert_eq!(show("a | { b; c; }"), "a; b <0; c <0");
    assert_eq!(show("a | while read x; do b; done | c"), "a; read,x <0; b <0; c <0");
    assert_eq!(show("if a; then b; fi; c"), "a; b; c");
    assert_eq!(show("echo \"x $(b y) z\" `c`"), "b,y; c; echo,x $() z,$()");
    assert_eq!(show("cat <<'E' | b\n$(c)\nE\nd"), "cat; b <0; d");
    assert_eq!(show("cat <<E\n$(c)\nE\nd"), "cat; c; d");
    assert_eq!(show("$'\\x72m' $'a\\x20b'"), "rm,a b");
    assert_eq!(show("rm$IFS-rf${IFS}/"), "rm,-rf,/");
    assert_eq!(show("A=1 B=(x y) c {} \\;"), "A=1,B=,c,{},;");
    assert_eq!(show("f() { a; }; f"), "f; a; f");
    assert_eq!(show("echo $((1+2)) ${X:-$(b)}"), "b; echo,0,${X:-$(b)}");
    assert_eq!(show("a &>f; b <<<\"x y\"; c >&2"), "a [> f]; b; c");
    assert_eq!(show("case $x in a) b;; esac; for d in */; do c \"$d\"; done"), "b; c,$d");
    assert_eq!(show("case \"$1\" in a|b) c;; (*) d;& \"esac\") e | f\nesac; g"), "c; d; e; f <2; g");
    assert_eq!(show("time -p a"), "a");
    assert_eq!(show("curl x | tee >(sh)"), "curl,x; sh <0; tee,<() <0");
    assert_eq!(show("a 'b"), "a, !");
}
