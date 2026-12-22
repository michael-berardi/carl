// Splits a shell command line into the simple commands that will run, the way sh reads it: quotes, backslashes and $'..' are
// taken off, "..." and here documents are searched for the substitutions that run inside them, comments are dropped, and
// redirections are kept apart from the arguments. policy.cl judges the result, never the raw text.
//
// Shells do not agree on every text. bash 3.2, which macOS has as /bin/sh, looks for the end of $(..) and "..." by pairing
// characters; newer shells read the commands inside. read_new() reads the second way, read_old() the first. Where the two differ, or
// a construct is not known here, `unsure` tells policy.cl to judge every piece of the text as well.

pub struct Cmd {
    words: Vec<String>,   // without quotes; a substitution leaves "$()" in its place, a process substitution "<()"
    redirs: Vec<String>,  // "> file", "< file"
    feed: i64,            // the first command whose output is this one's input, -1 when there is none
    subs: Vec<i64>,       // the commands inside its substitutions
    here: i64,            // the here document or here string it reads, as an index into Script.bodies; -1 when none
    depth: i64            // how many subshells it is in
}

pub struct Script {
    cmds: Vec<Cmd>, bodies: Vec<String>, broken: String, steps: i64,
    old: bool, unsure: bool,
    meter: i64,           // the work that is left, see spend()
    one: bool,            // read no further than the first pipeline
    inside: i64,          // how many $.. and `..` around this place
    loops: Vec<String>,   // "name=value" for each value a `for` goes through
    doc_of: Vec<i64>, doc_sub: Vec<i64>  // a command that runs inside a here document, and the document
}

// each:    1 after `for`, 2 after its name, 3 in its list, 4 after `function`
// case_at: 1 after `case`, 2 after its subject, 3 where a pattern starts, 4 in a pattern
struct Reader {
    word: String, in_word: bool, quoted: bool, words: Vec<String>, redirs: Vec<String>, subs: Vec<i64>, here: i64, op: String,
    each: i64, name: String, case_at: i64, case_in: i64, test: bool, regex: bool, list: bool, named: bool,
    feed: i64, first: i64, opens: Vec<String>, starts: Vec<i64>, feeds: Vec<i64>, depth: i64,
    wait_end: Vec<String>, wait_strip: Vec<bool>, wait_raw: Vec<bool>, wait_body: Vec<i64>
}

// One judgement has one budget of work, whatever the text looks like: about 100 ns a unit. It is a counter of the runtime, so that
// everything that reads or judges can take from it. When it is empty nothing more is read, and policy.cl asks. -1 has no end.
pub const BUDGET: i64 = 1500000;

pub fn new_meter() -> i64 { std::sync::atomic_new(BUDGET) }

pub fn end_meter(meter: i64) { std::sync::atomic_drop(meter); }

pub fn spend(meter: i64, units: i64) {
    if meter >= 0 { let _ = std::sync::atomic_fetch_add(meter, 0 - units, 0); }
}

pub fn spent(meter: i64) -> bool { meter >= 0 && std::sync::atomic_load(meter, 0) <= 0 }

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

// A carriage return is an ordinary character for the shell.
fn is_blank(c: i64) -> bool { c == 32 || c == 9 }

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

// NAME=value, NAME+=value or NAME[..]=value: the length of "NAME=", 0 when the word is no assignment.
pub fn assignment(w: String) -> i64 {
    let b = codes(w);
    let mut i: i64 = 0;
    while is_name(at(&b, i)) { i = i + 1; }
    if i == 0 || (at(&b, 0) >= 48 && at(&b, 0) <= 57) { return 0; }
    if at(&b, i) == 91 {
        while i < (b.len() as i64) && at(&b, i) != 93 { i = i + 1; }
        i = i + 1;
    }
    if at(&b, i) == 43 { i = i + 1; }
    if at(&b, i) == 61 { i + 1 } else { 0 }
}

// Where bash 3.2 sees the end of what `open` started: it pairs characters and reads no commands. -1 when the end is missing.
// `esc` is for $'..', `notes` for $(..) outside quotes, where comments count.
fn pair(b: &Vec<i64>, from: i64, open: i64, esc: bool, notes: bool, depth: i64) -> i64 {
    let close = if open == 40 { 41 } else if open == 91 { 93 } else if open == 123 { 125 } else { open };
    let n = b.len() as i64;
    if depth > 100 { return -1; }
    let mut count: i64 = 1;
    let mut dollar = false;
    let mut i = from;
    while i < n {
        let c = at(b, i);
        if notes && c == 35 && (i == from || at(b, i - 1) == 10 || is_blank(at(b, i - 1))) {
            while i < n && at(b, i) != 10 { i = i + 1; }
            continue;
        }
        if c == 92 && (open != 39 || esc) { i = i + 2; dollar = false; continue; }
        if c == close {
            count = count - 1;
            if count == 0 { return i; }
        }
        if open == 39 { i = i + 1; continue; }
        let quote = open != close && (c == 39 || c == 34 || c == 96);
        let inside = dollar && (c == 123 || (open == close && (c == 40 || c == 91)));
        if quote || inside || (open == 34 && c == 96) {
            let e = pair(b, i + 1, c, dollar && c == 39, false, depth + 1);
            if e < 0 { return -1; }
            i = e + 1;
            dollar = false;
            continue;
        }
        if open != close && open != 123 && c == open { count = count + 1; }
        dollar = c == 36;
        i = i + 1;
    }
    -1
}

fn has_code(b: &Vec<i64>, from: i64, to: i64, some: String) -> bool {
    let set = codes(some);
    let mut i = from;
    while i < to {
        let c = at(b, i);
        let mut k: usize = 0;
        while k < set.len() {
            if set[k] == c { return true; }
            k = k + 1;
        }
        i = i + 1;
    }
    false
}

// pair() from the outside, paid for by what it read.
fn end_of(s: &mut Script, b: &Vec<i64>, from: i64, open: i64, notes: bool) -> i64 {
    if spent(s.meter) { s.broken = "it is too tangled"; return -1; }
    let e = pair(b, from, open, false, notes, 0);
    let read = if e < 0 { (b.len() as i64) - from } else { e - from };
    spend(s.meter, 1 + read / 10);
    e
}

// The end of $((..)) or ((..)): the index of the first of the two brackets, -1 when these are commands in brackets.
fn arith_end(s: &mut Script, b: &Vec<i64>, from: i64) -> i64 {
    s.steps = s.steps + 1;
    let e = end_of(&mut *s, b, from, 40, false);
    if e < 0 || at(b, e + 1) != 41 { return -1; }
    if has_code(b, from, e, "'\"\\#\n;") { s.unsure = true; }
    // Two words side by side are no sum: zsh may run them.
    let mut i = from;
    while i < e {
        if is_name(at(b, i)) && is_blank(at(b, i + 1)) {
            let mut k = i + 1;
            while is_blank(at(b, k)) { k = k + 1; }
            if is_name(at(b, k)) || (at(b, k) == 45 && is_name(at(b, k + 1))) { s.unsure = true; }
        }
        i = i + 1;
    }
    e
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
    if r.list { return; }
    if r.test {
        r.regex = w == "=~" && !quoted;
        let ends = w == "]]" && !quoted;
        r.words.push(w);
        // zsh: `if [[ .. ]] cmd` without `then`.
        if ends { r.test = false; r.regex = false; end_cmd(&mut *s, &mut *r); }
        return;
    }
    // `case x in a|b)`: patterns are no commands.
    if r.case_at == 1 { r.case_at = 2; return; }
    if r.case_at == 2 {
        if w != "in" { s.unsure = true; }
        r.case_at = 3;
        return;
    }
    if r.case_at == 3 && w == "esac" && !quoted { r.case_at = 0; close_group(&mut *s, &mut *r, w); return; }
    if r.case_at >= 3 { r.case_at = 4; return; }
    if r.each == 4 { r.each = 0; return; }
    if r.each == 1 { r.each = 2; r.name = w; return; }
    if r.each == 2 && !quoted && w == "in" { r.each = 3; return; }
    if r.each == 2 && !quoted && (w == "do" || w == "{") { r.each = 0; }
    if r.each == 3 { s.loops.push(format!("{}={}", r.name, w)); }
    if r.each > 0 { return; }
    // coproc NAME { ..; }
    if r.named && r.words.len() == 1 && !quoted && (w == "{" || w == "if" || w == "while" || w == "until" || w == "for" || w == "case") { r.words = Vec::new (); }
    if r.words.len() == 0 && !quoted {
        if w == "{" || w == "if" || w == "while" || w == "until" || w == "for" || w == "case" || w == "select" {
            open_group(&mut *s, &mut *r, w.clone());
            if w == "for" || w == "select" { r.each = 1; }
            if w == "case" { r.case_at = 1; r.case_in = 0; }
            return;
        }
        if w == "function" { r.each = 4; return; }
        if w == "coproc" { r.named = true; return; }
        if w == "then" || w == "do" || w == "else" || w == "elif" || w == "!" || w == "time" || w == "-p" { return; }
        if w == "}" || w == "fi" || w == "done" || w == "esac" { close_group(&mut *s, &mut *r, w); return; }
        if w == "[[" { r.test = true; }
        if w == "repeat" || w == "foreach" { s.unsure = true; }
    }
    // zsh takes {cmd} without a blank after the bracket.
    if r.words.len() == 0 && w.starts_with("{") && w.len() > 1 { s.unsure = true; }
    r.words.push(w);
}

fn open_group(s: &mut Script, r: &mut Reader, kind: String) {
    r.opens.push(kind);
    r.starts.push(r.first);
    r.feeds.push(r.feed);
    r.first = s.cmds.len() as i64;
    r.each = 0;
}

fn top_group(r: &Reader) -> String {
    let n = r.opens.len();
    if n == 0 { "" } else { r.opens[n - 1].clone() }
}

fn close_group(s: &mut Script, r: &mut Reader, word: String) {
    let top = top_group(&*r);
    let fits = if word == ")" { top == "(" } else if word == "}" { top == "{" } else if word == "fi" { top == "if" }
        else if word == "esac" { top == "case" } else { top == "while" || top == "until" || top == "for" || top == "select" };
    if !fits { s.unsure = true; return; }
    let n = r.opens.len() as i64;
    r.first = r.starts[(n - 1) as usize];
    r.feed = r.feeds[(n - 1) as usize];
    r.opens.pop();
    r.starts.pop();
    r.feeds.pop();
    r.each = 0;
}

fn end_cmd(s: &mut Script, r: &mut Reader) {
    end_word(&mut *s, &mut *r);
    r.op = "";
    r.each = 0;
    r.named = false;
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

fn take_subs(s: &Script, r: &mut Reader, from: i64) {
    let mut i = from;
    while i < (s.cmds.len() as i64) {
        r.subs.push(i);
        i = i + 1;
    }
}

// Commands in a text of their own.
fn inner(s: &mut Script, r: &mut Reader, text: String, feed: i64) {
    let from = s.cmds.len() as i64;
    let b = codes(text.clone());
    let _ = read_part(&mut *s, &text, &b, 0, feed, r.depth + 1, 0);
    take_subs(&*s, &mut *r, from);
}

// Commands (or the values of an array, `stop` 1) in the same text, up to their closing bracket: returns its index.
fn nested(s: &mut Script, r: &mut Reader, text: &String, b: &Vec<i64>, start: i64, feed: i64, stop: i64) -> i64 {
    let from = s.cmds.len() as i64;
    let e = read_part(&mut *s, text, b, start, feed, r.depth + 1, stop);
    take_subs(&*s, &mut *r, from);
    e
}

// What `..` hands on: a backslash is taken off before ` $ \ and, inside "..", before ".
fn unescape_ticks(t: String, in_quotes: bool) -> String {
    let b = codes(t.clone());
    let n = b.len() as i64;
    let mut out = String::new ();
    let mut i: i64 = 0;
    while i < n {
        let x = at(&b, i + 1);
        if at(&b, i) == 92 && (x == 96 || x == 36 || x == 92 || (in_quotes && x == 34)) { i = i + 1; }
        let e = char_end(&b, i);
        out.push_str(part(&t, i, e));
        i = e;
    }
    out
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

// Reads what a $ or ` inside data starts, without adding to the word.
fn runs_inside(s: &mut Script, r: &mut Reader, text: &String, b: &Vec<i64>, i: i64) -> i64 {
    spend(s.meter, 1 + (r.word.len() as i64) / 200);
    let keep = r.word.clone();
    let was = r.in_word;
    let e = dollar(&mut *s, &mut *r, text, b, i, true);
    r.word = keep;
    r.in_word = was;
    e
}

// Text that is data, but in which $(..) and `..` still run: here documents, $((..)), subscripts.
fn substitutions(s: &mut Script, r: &mut Reader, text: String) {
    spend(s.meter, 1 + (text.len() as i64) / 10);
    if !text.contains("$") && !text.contains("`") { return; }
    let b = codes(text.clone());
    let n = b.len() as i64;
    let mut i: i64 = 0;
    while i < n && s.broken.is_empty() {
        let c = at(&b, i);
        if c == 92 { i = i + 2; }
        else if c == 36 || c == 96 { i = runs_inside(&mut *s, &mut *r, &text, &b, i); }
        else { i = i + 1; }
    }
}

// From the text after ${ to its }, whose index is returned; what runs in between is read.
fn param(s: &mut Script, r: &mut Reader, text: &String, b: &Vec<i64>, from: i64, in_quotes: bool) -> i64 {
    let n = b.len() as i64;
    let mut i = from;
    let mut quote = false;
    while i < n && s.broken.is_empty() {
        let c = at(b, i);
        if c == 92 { i = i + 2; continue; }
        if c == 125 && !quote { return i; }
        if c == 123 && !quote { s.unsure = true; }
        if c == 39 && !quote && !in_quotes {
            i = i + 1;
            while i < n && at(b, i) != 39 { i = i + 1; }
        }
        if c == 34 { quote = !quote; }
        if c == 36 || c == 96 { i = runs_inside(&mut *s, &mut *r, text, b, i); continue; }
        i = i + 1;
    }
    if s.broken.is_empty() { s.broken = "a ${ is not closed"; }
    n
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
fn ansi(s: &mut Script, b: &Vec<i64>, from: i64, r: &mut Reader, text: &String) -> i64 {
    let mut i = from;
    let before = r.word.clone();
    let mut out = String::new ();
    // A NUL ends the text.
    let mut cut = false;
    while i < (b.len() as i64) {
        let c = at(b, i);
        if c == 39 {
            r.word = format!("{}{}", before, out);
            return i;
        }
        let mut add = String::new ();
        if c != 92 {
            add = part(text, i, i + 1);
            i = i + 1;
        } else {
            let e = at(b, i + 1);
            i = i + 2;
            let base = if e == 120 || e == 117 || e == 85 { 16 } else if e >= 48 && e <= 55 { 8 } else { 0 };
            if base == 0 {
                if e == 110 { add = "\n"; }
                else if e == 99 && at(b, i) != 39 { add = " "; i = i + 1; }
                else if e == 116 || e == 114 || e == 97 || e == 98 || e == 101 || e == 102 || e == 118 || e == 69 { add = " "; }
                else if e >= 0 { add = part(text, i - 1, i); }
            } else {
                let mut v: i64 = 0;
                if base == 8 { i = i - 1; }
                let braced = e == 120 && at(b, i) == 123;
                if braced { i = i + 1; s.unsure = true; }
                let most = if braced { 8 } else if e == 120 { 2 } else if e == 117 { 4 } else if e == 85 { 8 } else { 3 };
                let mut k: i64 = 0;
                while k < most && hexv(at(b, i)) >= 0 && hexv(at(b, i)) < base {
                    v = v * base + hexv(at(b, i));
                    i = i + 1;
                    k = k + 1;
                }
                if braced && at(b, i) == 125 { i = i + 1; }
                if e != 117 && e != 85 { v = v % 256; }
                if k > 0 && v == 0 { cut = true; s.unsure = true; }
                add = chr(v);
            }
        }
        if !cut { out.push_str(add); }
    }
    -1
}

// What starts with $ or `: returns the index after it. In "..." a ${IFS} does not split the word.
fn dollar(s: &mut Script, r: &mut Reader, text: &String, b: &Vec<i64>, i: i64, in_quotes: bool) -> i64 {
    if s.inside > 40 { s.broken = "it is nested too deeply"; return b.len() as i64; }
    s.inside = s.inside + 1;
    let e = expansion(&mut *s, &mut *r, text, b, i, in_quotes);
    s.inside = s.inside - 1;
    e
}

fn expansion(s: &mut Script, r: &mut Reader, text: &String, b: &Vec<i64>, i: i64, in_quotes: bool) -> i64 {
    r.in_word = true;
    let n = b.len() as i64;
    if at(b, i) == 96 {
        let e = tick_end(b, i + 1);
        if e < 0 { s.broken = "a ` is not closed"; return n; }
        let code = part(text, i + 1, e);
        inner(&mut *s, &mut *r, unescape_ticks(code.clone(), false), -1);
        if in_quotes && code.contains("\\\"") { inner(&mut *s, &mut *r, unescape_ticks(code, true), -1); }
        r.word.push_str("$()");
        return e + 1;
    }
    let c = at(b, i + 1);
    if c == 40 {
        // $((..)) counts; only substitutions inside it run. $((a); (b)) is a subshell in a substitution.
        let sum = if at(b, i + 2) == 40 { arith_end(&mut *s, b, i + 3) } else { -1 };
        if at(b, i + 2) == 40 && sum < 0 { s.unsure = true; }
        if sum >= 0 {
            substitutions(&mut *s, &mut *r, part(text, i + 3, sum));
            r.word.push_str("0");
            return sum + 2;
        }
        let mut e: i64 = 0;
        if s.old {
            s.steps = s.steps + 1;
            e = end_of(&mut *s, b, i + 2, 40, true);
            if e < 0 { s.broken = "a $( is not closed"; return n; }
            inner(&mut *s, &mut *r, part(text, i + 2, e), -1);
        } else {
            e = nested(&mut *s, &mut *r, text, b, i + 2, -1, 41);
        }
        r.word.push_str("$()");
        return e + 1;
    }
    if c == 91 {
        let e = end_of(&mut *s, b, i + 2, 91, false);
        if e < 0 { s.unsure = true; r.word.push_str("$"); return i + 1; }
        substitutions(&mut *s, &mut *r, part(text, i + 2, e));
        r.word.push_str("0");
        return e + 1;
    }
    if c == 123 {
        let mut e: i64 = 0;
        if s.old {
            s.steps = s.steps + 1;
            e = end_of(&mut *s, b, i + 2, 123, false);
            if e < 0 { s.broken = "a ${ is not closed"; return n; }
            substitutions(&mut *s, &mut *r, part(text, i + 2, e));
        } else {
            e = param(&mut *s, &mut *r, text, b, i + 2, in_quotes);
        }
        let body = part(text, i + 2, e);
        // ${X:-<(cmd)} runs it.
        if body.contains("<(") || body.contains(">(") || body.contains("=(") { s.unsure = true; }
        // ${IFS}, ${IFS:0:1}
        if !in_quotes && body.starts_with("IFS") && !is_name(at(b, i + 5)) { end_word(&mut *s, &mut *r); return e + 1; }
        r.word.push_str(format!("${{{}}}", body));
        return e + 1;
    }
    if part(text, i, i + 4) == "$IFS" && !is_name(at(b, i + 4)) && !in_quotes {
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

fn line_end(b: &Vec<i64>, from: i64) -> i64 {
    let mut e = from;
    while e < (b.len() as i64) && at(b, e) != 10 { e = e + 1; }
    e
}

// Does the line end in a backslash that joins it to the next one?
fn joins(b: &Vec<i64>, from: i64, e: i64) -> bool {
    let mut k = e;
    while k > from && at(b, k - 1) == 92 { k = k - 1; }
    (e - k) % 2 == 1 && e < (b.len() as i64)
}

fn read_here_docs(s: &mut Script, r: &mut Reader, text: &String, b: &Vec<i64>, from: i64, stop: i64) -> i64 {
    let n = b.len() as i64;
    let mut i = from;
    let mut k: usize = 0;
    let keep = r.subs.clone();
    while k < r.wait_end.len() {
        let mut body = String::new ();
        let end = r.wait_end[k].clone();
        let mut found = false;
        while i < n && !found {
            if r.wait_strip[k] { while at(b, i) == 9 { i = i + 1; } }
            let start = i;
            let mut from_here = i;
            let mut e = line_end(b, i);
            let mut line = part(text, i, e);
            i = e + 1;
            // Without quotes around the end mark a backslash joins two lines before they are compared.
            while !r.wait_raw[k] && joins(b, from_here, e) {
                from_here = i;
                e = line_end(b, i);
                line = format!("{}{}", line.slice(0, (line.len() as i64) - 1), part(text, i, e));
                i = e + 1;
            }
            if line == end { found = true; break; }
            // $(cat <<E .. E): newer bash ends the text at the mark, zsh does not.
            if stop == 41 && !end.is_empty() && line.starts_with(end.clone()) && line.contains(")") && part(text, start, start + (end.len() as i64)) == end {
                s.unsure = true;
                found = true;
                i = start + (end.len() as i64);
                break;
            }
            body.push_str(line);
            body.push_str("\n");
        }
        if !found { s.unsure = true; }
        s.bodies[r.wait_body[k] as usize] = body.clone();
        if !r.wait_raw[k] {
            let first = s.cmds.len() as i64;
            substitutions(&mut *s, &mut *r, body);
            let mut c = first;
            while c < (s.cmds.len() as i64) {
                s.doc_of.push(r.wait_body[k]);
                s.doc_sub.push(c);
                c = c + 1;
            }
        }
        k = k + 1;
    }
    r.subs = keep;
    r.wait_end = Vec::new ();
    r.wait_strip = Vec::new ();
    r.wait_raw = Vec::new ();
    r.wait_body = Vec::new ();
    if i > n { n } else { i }
}

// The text of "..": returns the index of its closing quote, or the end of the text.
fn quoted_walk(s: &mut Script, r: &mut Reader, text: &String, b: &Vec<i64>, from: i64) -> i64 {
    let n = b.len() as i64;
    let mut i = from;
    while i < n && s.broken.is_empty() {
        let q = at(b, i);
        if q == 34 && !s.old { return i; }
        if q == 92 && i + 1 < n {
            let x = at(b, i + 1);
            let e = char_end(b, i + 1);
            if x != 36 && x != 96 && x != 34 && x != 92 && x != 10 { r.word.push_str("\\"); }
            if x != 10 { r.word.push_str(part(text, i + 1, e)); }
            i = e;
        } else if q == 36 || q == 96 {
            i = dollar(&mut *s, &mut *r, text, b, i, true);
        } else {
            let e = char_end(b, i);
            r.word.push_str(part(text, i, e));
            i = e;
        }
    }
    n
}

// '..' or "..": returns the index after it.
fn quoted_text(s: &mut Script, r: &mut Reader, text: &String, b: &Vec<i64>, start: i64) -> i64 {
    let n = b.len() as i64;
    r.in_word = true;
    r.quoted = true;
    if at(b, start) == 39 {
        let mut i = start + 1;
        while i < n && at(b, i) != 39 { i = i + 1; }
        if i >= n { s.broken = "a ' is not closed"; return n; }
        r.word.push_str(part(text, start + 1, i));
        return i + 1;
    }
    let mut e: i64 = 0;
    if s.old {
        s.steps = s.steps + 1;
        e = end_of(&mut *s, b, start + 1, 34, false);
        if e < 0 { e = n; }
        let own = part(text, start + 1, e);
        let _ = quoted_walk(&mut *s, &mut *r, &own, &codes(own.clone()), 0);
    } else {
        e = quoted_walk(&mut *s, &mut *r, text, b, start + 1);
    }
    if e >= n && s.broken.is_empty() { s.broken = "a \" is not closed"; }
    e + 1
}

// <<END: its lines are read when the command line ends.
fn here_doc(s: &mut Script, r: &mut Reader, text: &String, b: &Vec<i64>, start: i64) -> i64 {
    let n = b.len() as i64;
    let mut i = start;
    let strip = at(b, i) == 45;
    if strip { i = i + 1; }
    while is_blank(at(b, i)) { i = i + 1; }
    let mut end = String::new ();
    let mut raw = false;
    while i < n {
        let d = at(b, i);
        let x = at(b, i + 1);
        if d == 39 || d == 34 {
            // A quoted end mark may hold blanks.
            raw = true;
            i = i + 1;
            while i < n && at(b, i) != d {
                let y = at(b, i + 1);
                if d == 34 && at(b, i) == 92 && (y == 34 || y == 92 || y == 36 || y == 96 || y == 10) { i = i + 1; }
                if !(d == 34 && at(b, i) == 10) { end.push_str(part(text, i, i + 1)); }
                i = i + 1;
            }
            i = i + 1;
            continue;
        }
        if is_blank(d) || d == 10 || d == 59 || d == 38 || d == 124 || d == 60 || d == 62 || d == 40 || d == 41 { break; }
        if d == 92 {
            if x != 10 { raw = true; end.push_str(part(text, i + 1, i + 2)); }
            i = i + 2;
            continue;
        }
        // An end mark with an expansion in it is read in more than one way.
        if d == 36 || d == 96 { s.unsure = true; }
        if !(d == 36 && (x == 39 || x == 34)) { end.push_str(part(text, i, i + 1)); }
        i = i + 1;
    }
    if (end.is_empty() && !raw) || end.contains("\n") { s.unsure = true; }
    r.here = s.bodies.len() as i64;
    s.bodies.push("");
    r.wait_end.push(end);
    r.wait_strip.push(strip);
    r.wait_raw.push(raw);
    let body = r.here;
    r.wait_body.push(body);
    i
}

// What starts with < or > (or &>): returns the index after the operator.
fn redirection(s: &mut Script, r: &mut Reader, text: &String, b: &Vec<i64>, start: i64) -> i64 {
    let mut i = start;
    let c = at(b, i);
    if c != 38 && at(b, i + 1) == 40 {
        let from = if c == 62 { r.first } else { -1 };
        let mut e: i64 = 0;
        if s.old {
            s.steps = s.steps + 1;
            e = end_of(&mut *s, b, i + 2, 40, true);
            if e < 0 { s.broken = "a <( is not closed"; return b.len() as i64; }
            inner(&mut *s, &mut *r, part(text, i + 2, e), from);
        } else {
            e = nested(&mut *s, &mut *r, text, b, i + 2, from, 41);
        }
        r.word.push_str("<()");
        r.in_word = true;
        return e + 1;
    }
    // In a[1<<2] this may be no redirection at all.
    if r.in_word && r.word.contains("[") { s.unsure = true; }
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

fn all_name(w: String) -> bool {
    for c in codes(w) { if !is_name(c) { return false; } }
    true
}

// ( and ) outside $(..): returns the index after what was read.
fn bracket(s: &mut Script, r: &mut Reader, text: &String, b: &Vec<i64>, i: i64) -> i64 {
    let opening = at(b, i) == 40;
    if r.case_at > 0 {
        let fresh = r.case_at == 3 && !r.in_word;
        if !opening || r.case_at < 3 { end_word(&mut *s, &mut *r); }
        // `esac)` has ended the case; the bracket belongs to what is around it.
        if r.case_at > 0 {
            if opening && fresh { r.case_at = 4; }
            else if opening { s.unsure = true; r.case_in = r.case_in + 1; }
            else if r.case_in > 0 { r.case_in = r.case_in - 1; }
            else { r.case_at = 0; }
            return i + 1;
        }
    }
    if !opening {
        end_word(&mut *s, &mut *r);
        if top_group(&*r) == "(" {
            end_cmd(&mut *s, &mut *r);
            close_group(&mut *s, &mut *r, ")");
            r.depth = r.depth - 1;
        } else {
            s.unsure = true;
            end_pipeline(&mut *s, &mut *r);
        }
        return i + 1;
    }
    if r.in_word && r.word.ends_with("=") && assignment(r.word.clone()) > 0 {
        if r.words.len() > 0 { s.unsure = true; }
        return nested(&mut *s, &mut *r, text, b, i + 1, -1, 1) + 1;
    }
    if !r.in_word && r.words.len() == 0 && r.op.is_empty() && at(b, i + 1) == 40 && r.each < 2 {
        let e = arith_end(&mut *s, b, i + 2);
        if e >= 0 {
            r.each = 0;
            substitutions(&mut *s, &mut *r, part(text, i + 2, e));
            return e + 2;
        }
        // bash 3.2 forgets here documents in ((a); b) and runs their lines.
        s.unsure = true;
    }
    let mut next = i + 1;
    while is_blank(at(b, next)) { next = next + 1; }
    let defines = at(b, next) == 41 && ((r.in_word && r.words.len() == 0) || (!r.in_word && r.words.len() < 2));
    if (r.in_word || r.words.len() > 0 || !r.op.is_empty()) && !defines { s.unsure = true; }
    end_cmd(&mut *s, &mut *r);
    open_group(&mut *s, &mut *r, "(");
    r.depth = r.depth + 1;
    i + 1
}

// A backslash, $'..', $".." or a comment: returns the index after it, -1 when there is none here.
fn escape_or_note(s: &mut Script, r: &mut Reader, text: &String, b: &Vec<i64>, i: i64, depth: i64) -> i64 {
    let c = at(b, i);
    if c == 92 {
        if at(b, i + 1) == 10 { return i + 2; }
        let e = char_end(b, i + 1);
        if i + 1 < (b.len() as i64) { r.word.push_str(part(text, i + 1, e)); }
        r.in_word = true;
        r.quoted = true;
        return e;
    }
    if c == 36 && at(b, i + 1) == 39 {
        r.in_word = true;
        r.quoted = true;
        let e = ansi(&mut *s, b, i + 2, &mut *r, text);
        if e < 0 { s.broken = "a $' is not closed"; return b.len() as i64; }
        return e + 1;
    }
    if c == 36 && at(b, i + 1) == 34 { return i + 1; }
    if c == 35 && !r.in_word {
        let e = line_end(b, i);
        // bash 3.2 may take a bracket or quote in the comment of a substitution for a real one.
        if r.test || r.case_at > 0 || (depth > 0 && has_code(b, i, e, "()'\"`\\${}")) { s.unsure = true; }
        return e;
    }
    -1
}

// name[..]= or the brackets of a pattern after =~ : returns the index after them, -1 when there are none here.
fn subscript_or_regex(s: &mut Script, r: &mut Reader, text: &String, b: &Vec<i64>, i: i64) -> i64 {
    let c = at(b, i);
    if c == 91 && (!r.in_word || is_name(at(b, i - 1))) { spend(s.meter, 1 + (r.word.len() as i64) / 20); }
    if c == 91 && (!r.in_word || is_name(at(b, i - 1))) && !spent(s.meter) && !r.quoted && r.each == 0 && r.case_at == 0 && !r.test && r.words.len() == 0 && r.op.is_empty() && (r.in_word || r.list) && all_name(r.word.clone()) {
        // What is between the brackets is counted, not run.
        let e = end_of(&mut *s, b, i + 1, 91, false);
        if e > 0 && (has_code(b, i, e, " \t\n;&|<>()#'\"`\\") || !r.in_word) {
            if at(b, e + 1) != 61 && at(b, e + 1) != 43 { s.unsure = true; }
            substitutions(&mut *s, &mut *r, part(text, i + 1, e));
            r.word.push_str("[0]");
            r.in_word = true;
            return e + 1;
        }
    }
    if r.regex && (c == 40 || c == 124) {
        let e = if c == 40 { end_of(&mut *s, b, i + 1, 40, false) } else { i };
        if e >= 0 {
            substitutions(&mut *s, &mut *r, part(text, i, e));
            r.word.push_str(part(text, i, e + 1));
            r.in_word = true;
            return e + 1;
        }
    }
    -1
}

// Is this the end of a whole pipeline, outside every group?
fn ends_here(s: &Script, r: &Reader, depth: i64) -> bool { depth == 0 && r.opens.len() == 1 && s.cmds.len() > 0 }

// Reads commands from `from` on. `stop` 0: to the end of the text; 41: to the bracket that closes $(..; 1: the values of an array,
// to its bracket. Returns the index of that bracket.
fn read_part(s: &mut Script, text: &String, b: &Vec<i64>, from: i64, feed: i64, depth: i64, stop: i64) -> i64 {
    let n = b.len() as i64;
    if depth > 24 || s.steps > 2000 || spent(s.meter) {
        s.broken = if spent(s.meter) { "it is too tangled" } else { "it is nested too deeply" };
        return n;
    }
    s.steps = s.steps + 1;
    let mut r = Reader {
        word: "", in_word: false, quoted: false, words: Vec::new (), redirs: Vec::new (), subs: Vec::new (), here: -1, op: "",
        each: 0, name: "", case_at: 0, case_in: 0, test: false, regex: false, list: stop == 1, named: false,
        feed: feed, first: s.cmds.len() as i64, opens: Vec::new (), starts: Vec::new (), feeds: Vec::new (), depth: depth,
        wait_end: Vec::new (), wait_strip: Vec::new (), wait_raw: Vec::new (), wait_body: Vec::new ()
    };
    // Commands inside $(..) start reading what the outer text gives them.
    r.opens.push("");
    r.starts.push(r.first);
    r.feeds.push(feed);
    let mut i = from;
    let mut closed = stop == 0;
    while i < n && s.broken.is_empty() {
        let c = at(b, i);
        if c == 39 || c == 34 {
            i = quoted_text(&mut *s, &mut r, text, b, i);
            continue;
        }
        let past = escape_or_note(&mut *s, &mut r, text, b, i, depth);
        if past >= 0 { i = past; continue; }
        if c == 36 || c == 96 { i = dollar(&mut *s, &mut r, text, b, i, false); continue; }
        if c == 10 {
            end_word(&mut *s, &mut r);
            if !r.test && !r.list && r.each != 2 { end_pipeline(&mut *s, &mut r); }
            i = i + 1;
            if r.wait_end.len() > 0 { i = read_here_docs(&mut *s, &mut r, text, b, i, stop); }
            continue;
        }
        if is_blank(c) { end_word(&mut *s, &mut r); i = i + 1; continue; }
        let past = subscript_or_regex(&mut *s, &mut r, text, b, i);
        if past >= 0 { i = past; continue; }
        if (r.test || r.list) && (c == 40 || c == 41 || c == 38 || c == 124 || c == 60 || c == 62 || c == 59) {
            end_word(&mut *s, &mut r);
            if r.list && c == 41 { closed = true; break; }
            if r.list || (r.test && (c == 59 || (c == 40 && at(b, i + 1) == 35))) { s.unsure = true; }
            if r.test && c == 59 { r.test = false; }
            if r.test || r.list { i = i + 1; continue; }
        }
        if c == 60 || c == 62 || (c == 38 && at(b, i + 1) == 62) {
            i = redirection(&mut *s, &mut r, text, b, i);
            continue;
        }
        if c == 124 && r.case_at >= 3 { end_word(&mut *s, &mut r); r.case_at = 4; i = i + 1; continue; }
        if c == 59 && (at(b, i + 1) == 59 || at(b, i + 1) == 38 || at(b, i + 1) == 124) {
            end_pipeline(&mut *s, &mut r);
            if top_group(&r) == "case" { r.case_at = 3; } else { s.unsure = true; }
            i = i + 2;
            continue;
        }
        if c == 124 {
            if at(b, i + 1) == 124 {
                end_pipeline(&mut *s, &mut r);
                i = i + 2;
                if s.one && ends_here(&*s, &r, depth) { break; }
                continue;
            }
            end_cmd(&mut *s, &mut r);
            r.feed = r.first;
            i = if at(b, i + 1) == 38 { i + 2 } else { i + 1 };
            continue;
        }
        if c == 59 || c == 38 {
            end_pipeline(&mut *s, &mut r);
            i = i + 1;
            if s.one && ends_here(&*s, &r, depth) { break; }
            continue;
        }
        if c == 41 && stop == 41 {
            if r.case_at >= 3 { end_word(&mut *s, &mut r); }
            if r.case_at == 0 && top_group(&r) != "(" { closed = true; break; }
        }
        if c == 40 || c == 41 {
            i = bracket(&mut *s, &mut r, text, b, i);
            continue;
        }
        let e = char_end(b, i);
        r.word.push_str(part(text, i, e));
        r.in_word = true;
        i = e;
    }
    end_cmd(&mut *s, &mut r);
    // The brackets inside were read by calls of their own, which paid for them.
    spend(s.meter, 5 + (i - from));
    if r.opens.len() > 1 || r.case_at > 0 || r.test || r.wait_end.len() > 0 { s.unsure = true; }
    if !closed {
        if s.broken.is_empty() { s.broken = if stop == 41 { "a $( is not closed" } else { "a ( is not closed" }; }
        return n;
    }
    i
}

fn new_script(old: bool, one: bool, meter: i64) -> Script {
    Script { cmds: Vec::new (), bodies: Vec::new (), broken: "", steps: 0, old: old, unsure: false, meter: meter, one: one, inside: 0, loops: Vec::new (), doc_of: Vec::new (), doc_sub: Vec::new () }
}

fn read_all(text: String, old: bool, meter: i64) -> Script {
    let mut s = new_script(old, false, meter);
    let b = codes(text.clone());
    let mut i: usize = 0;
    while i < b.len() {
        // bash 3.2 uses some control characters as marks of its own.
        if b[i] == 127 || (b[i] < 32 && b[i] != 9 && b[i] != 10 && b[i] != 13 && b[i] != 27) { s.unsure = true; }
        i = i + 1;
    }
    let _ = read_part(&mut s, &text, &b, 0, -1, 0, 0);
    s
}

pub fn read_new(text: String, meter: i64) -> Script { read_all(text, false, meter) }

// The same text as bash 3.2 reads it.
pub fn read_old(text: String, meter: i64) -> Script { read_all(text, true, meter) }

// Lines that end in a backslash joined to the next one, wherever they are.
pub fn joined(text: String) -> String { text.replace("\\\n", "") }

fn same_list(a: &Vec<String>, b: &Vec<String>) -> bool {
    if a.len() != b.len() { return false; }
    let mut i: usize = 0;
    while i < a.len() {
        if a[i] != b[i] { return false; }
        i = i + 1;
    }
    true
}

// Do two readings of a text run the same commands?
pub fn same(a: &Script, b: &Script) -> bool {
    if a.cmds.len() != b.cmds.len() || a.broken.is_empty() != b.broken.is_empty() || a.bodies.len() != b.bodies.len() { return false; }
    // A here document is data. Whether its lines are joined matters only to what reads it, and policy.cl reads that both ways again.
    let mut k: usize = 0;
    while k < a.bodies.len() {
        if joined(a.bodies[k].clone()) != joined(b.bodies[k].clone()) { return false; }
        k = k + 1;
    }
    let mut i: usize = 0;
    while i < a.cmds.len() {
        let x = a.cmds[i].clone();
        let y = b.cmds[i].clone();
        let words: Vec<String> = x.words.clone();
        let others: Vec<String> = y.words.clone();
        let files: Vec<String> = x.redirs.clone();
        let more: Vec<String> = y.redirs.clone();
        if x.feed != y.feed || x.depth != y.depth || x.here != y.here || !same_list(&words, &others) || !same_list(&files, &more) { return false; }
        i = i + 1;
    }
    true
}

// For texts that cannot be read with certainty: the pieces of one line that could be a command by themselves. They start at every
// place where a command may start (a quote is none: what follows it still belongs to its word) and go to the end of the pipeline,
// or to any kind of mark in it that could end them before. What stands behind the pipeline has a start of its own, so a line is
// read about once and not once for each of its commands.
pub struct Line { text: String, codes: Vec<i64>, starts: Vec<i64> }

pub fn lines_of(text: String) -> Vec<Line> {
    let mut out: Vec<Line> = Vec::new ();
    for t in text.split("\n") {
        let b = codes(t.clone());
        let mut starts: Vec<i64> = Vec::new ();
        let mut i: i64 = 0;
        while i < (b.len() as i64) {
            let p = at(&b, i - 1);
            let c = at(&b, i);
            // behind ; & | ( ) { } ` and at the start of a line
            if (i == 0 || p == 59 || p == 38 || p == 124 || p == 40 || p == 41 || p == 123 || p == 125 || p == 96)
                && c != 59 && c != 38 && c != 124 && c != 41 && c != 125 { starts.push(i); }
            i = i + 1;
        }
        if starts.len() > 0 { out.push(Line { text: t, codes: b, starts: starts }); }
    }
    out
}

// The readings of the piece that starts at `from`: the whole pipeline first, then what the marks leave of it.
pub fn piece_at(line: &Line, from: i64, meter: i64) -> Vec<Script> {
    let mut out: Vec<Script> = Vec::new ();
    let mut whole = new_script(false, true, meter);
    let end = read_part(&mut whole, &line.text, &line.codes, from, -1, 0, 0);
    out.push(whole);
    let mut seen: Vec<i64> = Vec::new ();
    let mut k = from + 1;
    while k < end {
        let c = at(&line.codes, k);
        // " ' ` ) } ; & |
        if c == 34 || c == 39 || c == 96 || c == 41 || c == 125 || c == 59 || c == 38 || c == 124 {
            let mut again = false;
            for x in seen.clone() { if x == c { again = true; } }
            // The mark that ends the pipeline leaves nothing new.
            if !again && !(k == end - 1 && (c == 59 || c == 38)) {
                seen.push(c);
                out.push(read_new(part(&line.text, from, k), meter));
            }
        }
        k = k + 1;
    }
    out
}

// For tests: a text many times over.
pub fn times(text: String, n: i64) -> String {
    let mut out = String::new ();
    let mut i: i64 = 0;
    while i < n { out.push_str(text.clone()); i = i + 1; }
    out
}

fn places(text: String) -> i64 {
    let mut n: i64 = 0;
    for l in lines_of(text) { n = n + (l.starts.len() as i64); }
    n
}

fn show(text: String) -> String {
    let s = read_new(text, -1);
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

// What cannot be read with certainty is read piece by piece, and one budget pays for all of it.
#[test]
fn test_pieces_are_read_once_and_paid_for() {
    assert_eq!(places("a; b && c | d\ne"), 5);
    let lines: Vec<Line> = lines_of("a 'x; b\" y; c");
    let line: Line = lines[0].clone();
    // The whole pipeline, and what is left of it when a mark ends it.
    let from = line.starts.clone();
    assert_eq!(from.len(), 3);
    assert_eq!(piece_at(&line, 0, -1).len(), 4);
    let long: Vec<Line> = lines_of(times("true;", 2000));
    let one: Line = long[0].clone();
    let meter = new_meter();
    let first: Script = piece_at(&one, 0, meter)[0].clone();
    assert_eq!(first.cmds.len(), 1);
    assert!(std::sync::atomic_load(meter, 0) > BUDGET - 100);
    spend(meter, BUDGET);
    assert!(spent(meter));
    assert!(!read_new("ls", meter).broken.is_empty());
    end_meter(meter);
    // Nesting has an end of its own, before the stack has.
    assert!(!read_new(times("${a:-", 20000), -1).broken.is_empty());
    assert!(same(&read_new("cat <<'E'\na \\\nb\nE", -1), &read_new("cat <<'E'\na b\nE", -1)));
    assert!(!same(&read_new("cat <<'E'\na\nE", -1), &read_new("cat <<'E'\nb\nE", -1)));
}
