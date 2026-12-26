// Regular expressions for the operator's own guard rules (guard.hardline, guard.dangerous).
//
// They are written for the regular expression syntax of earlier Carl releases, so this one knows the same everyday syntax: classes,
// \b \d \w \s and their opposites, groups, lookahead, {m,n} and lazy quantifiers. Case never matters. What it does not know
// (lookbehind, back references, named groups) is an error the caller must act on: a rule that silently matches nothing would
// switch a protection off.
//
// The pattern becomes a small program that walks all possibilities at once, so no pattern can make it run for ever.

pub struct Prog {
    op: Vec<i64>, a: Vec<i64>, b: Vec<i64>, neg: Vec<i64>, lo: Vec<i64>, hi: Vec<i64>, src: Vec<i64>, pos: i64, error: String
}

const CLASS: i64 = 0;
const SPLIT: i64 = 1;
const JUMP: i64 = 2;
const BEGIN: i64 = 3;
const END: i64 = 4;
const EDGE: i64 = 5;
const LOOK: i64 = 6;
const MATCH: i64 = 7;
const LIMIT: i64 = 20000;

fn bytes_of(s: String) -> Vec<i64> {
    let b = s.as_bytes();
    let mut out: Vec<i64> = Vec::new ();
    let mut i: usize = 0;
    while i < b.len() {
        out.push(b[i] as i64);
        i = i + 1;
    }
    out
}

fn emit(p: &mut Prog, op: i64, a: i64, b: i64, neg: i64) -> i64 {
    if (p.op.len() as i64) >= LIMIT && p.error.is_empty() {
        p.error = "it is too long";
    }
    p.op.push(op);
    p.a.push(a);
    p.b.push(b);
    p.neg.push(neg);
    (p.op.len() as i64) - 1
}

fn here(p: &Prog) -> i64 {
    p.op.len() as i64
}

fn peek(p: &Prog) -> i64 {
    if p.pos < (p.src.len() as i64) { p.src[p.pos as usize] } else { -1 }
}

fn peek_at(p: &Prog, ahead: i64) -> i64 {
    if p.pos + ahead < (p.src.len() as i64) { p.src[(p.pos + ahead) as usize] } else { -1 }
}

fn add_range(p: &mut Prog, lo: i64, hi: i64) {
    p.lo.push(lo);
    p.hi.push(hi);
}

fn hex_val(c: i64) -> i64 {
    if c >= 48 && c <= 57 { return c - 48; }
    if c >= 97 && c <= 102 { return c - 87; }
    if c >= 65 && c <= 70 { return c - 55; }
    -1
}

// After a backslash: adds the ranges of a class escape and returns -1, or returns the one character it stands for.
fn escape(p: &mut Prog) -> i64 {
    let c = peek(&*p);
    p.pos = p.pos + 1;
    if c == 100 { add_range(&mut *p, 48, 57); return -1; }
    if c == 68 { add_range(&mut *p, 0, 47); add_range(&mut *p, 58, 255); return -1; }
    if c == 119 { add_range(&mut *p, 48, 57); add_range(&mut *p, 65, 90); add_range(&mut *p, 95, 95); add_range(&mut *p, 97, 122); return -1; }
    if c == 87 { add_range(&mut *p, 0, 47); add_range(&mut *p, 58, 64); add_range(&mut *p, 91, 94); add_range(&mut *p, 96, 96); add_range(&mut *p, 123, 255); return -1; }
    if c == 115 { add_range(&mut *p, 9, 13); add_range(&mut *p, 32, 32); return -1; }
    if c == 83 { add_range(&mut *p, 0, 8); add_range(&mut *p, 14, 31); add_range(&mut *p, 33, 255); return -1; }
    if c == 110 { return 10; }
    if c == 116 { return 9; }
    if c == 114 { return 13; }
    if c == 102 { return 12; }
    if c == 118 { return 11; }
    if c == 120 {
        let h = hex_val(peek(&*p));
        let l = hex_val(peek_at(&*p, 1));
        if h >= 0 && l >= 0 && h < 8 {
            p.pos = p.pos + 2;
            return h * 16 + l;
        }
    }
    let letter = (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57);
    if (letter || c < 0) && p.error.is_empty() {
        p.error = "it uses an escape Carl does not know";
    }
    c
}

fn class(p: &mut Prog) {
    let first = p.lo.len() as i64;
    let mut neg: i64 = 0;
    if peek(&*p) == 94 {
        neg = 1;
        p.pos = p.pos + 1;
    }
    while peek(&*p) != 93 {
        let mut c = peek(&*p);
        if c < 0 {
            p.error = "a [ is not closed";
            return;
        }
        p.pos = p.pos + 1;
        if c == 92 {
            c = if peek(&*p) == 98 { p.pos = p.pos + 1; 8 } else { escape(&mut *p) };
        }
        if c >= 0 {
            let mut top = c;
            if peek(&*p) == 45 && peek_at(&*p, 1) != 93 && peek_at(&*p, 1) >= 0 {
                p.pos = p.pos + 1;
                top = peek(&*p);
                p.pos = p.pos + 1;
                if top == 92 { top = escape(&mut *p); }
                if top < c {
                    p.error = "a range in [ ] is the wrong way round";
                    return;
                }
            }
            add_range(&mut *p, c, top);
        }
    }
    p.pos = p.pos + 1;
    let count = (p.lo.len() as i64) - first;
    let _ = emit(&mut *p, CLASS, first, count, neg);
}

fn atom(p: &mut Prog, depth: i64) {
    let c = peek(&*p);
    p.pos = p.pos + 1;
    if c == 40 {
        let mut look: i64 = -1;
        if peek(&*p) == 63 {
            let kind = peek_at(&*p, 1);
            if kind == 58 { p.pos = p.pos + 2; }
            else if kind == 61 || kind == 33 {
                look = emit(&mut *p, LOOK, 0, 0, if kind == 33 { 1 } else { 0 });
                p.pos = p.pos + 2;
            } else {
                p.error = "it uses a kind of group Carl does not know";
                return;
            }
        }
        alternatives(&mut *p, depth + 1);
        if peek(&*p) != 41 {
            if p.error.is_empty() { p.error = "a ( is not closed"; }
            return;
        }
        p.pos = p.pos + 1;
        if look >= 0 {
            let _ = emit(&mut *p, MATCH, 0, 0, 0);
            p.a[look as usize] = here(&*p);
        }
        return;
    }
    if c == 91 { class(&mut *p); return; }
    if c == 94 { let _ = emit(&mut *p, BEGIN, 0, 0, 0); return; }
    if c == 36 { let _ = emit(&mut *p, END, 0, 0, 0); return; }
    if c == 42 || c == 43 || c == 63 {
        p.error = "a quantifier has nothing to repeat";
        return;
    }
    let first = p.lo.len() as i64;
    if c == 46 {
        add_range(&mut *p, 0, 9);
        add_range(&mut *p, 11, 12);
        add_range(&mut *p, 14, 255);
    } else if c == 92 {
        let e = peek(&*p);
        if e == 98 || e == 66 {
            p.pos = p.pos + 1;
            let _ = emit(&mut *p, EDGE, 0, 0, if e == 66 { 1 } else { 0 });
            return;
        }
        let lit = escape(&mut *p);
        if lit >= 0 { add_range(&mut *p, lit, lit); }
    } else {
        add_range(&mut *p, c, c);
    }
    let count = (p.lo.len() as i64) - first;
    let _ = emit(&mut *p, CLASS, first, count, 0);
}

fn number(p: &mut Prog) -> i64 {
    let mut n: i64 = -1;
    while peek(&*p) >= 48 && peek(&*p) <= 57 {
        if n < 0 { n = 0; }
        if n < 100000 { n = n * 10 + peek(&*p) - 48; }
        p.pos = p.pos + 1;
    }
    n
}

fn set_split(p: &mut Prog, at: i64, a: i64, b: i64) {
    p.op[at as usize] = SPLIT;
    p.a[at as usize] = a;
    p.b[at as usize] = b;
}

// One atom and its quantifier. A free slot in front of it becomes the choice to skip it.
fn piece(p: &mut Prog, depth: i64) {
    let source = p.pos;
    let after = here(&*p) + 1;
    let slot = emit(&mut *p, JUMP, after, 0, 0);
    atom(&mut *p, depth);
    if !p.error.is_empty() { return; }
    let q = peek(&*p);
    let mut low: i64 = 1;
    let mut high: i64 = 1;
    if q == 42 { low = 0; high = -1; p.pos = p.pos + 1; }
    else if q == 43 { high = -1; p.pos = p.pos + 1; }
    else if q == 63 { low = 0; p.pos = p.pos + 1; }
    else if q == 123 {
        let back = p.pos;
        p.pos = p.pos + 1;
        low = number(&mut *p);
        high = low;
        if peek(&*p) == 44 {
            p.pos = p.pos + 1;
            high = number(&mut *p);
        }
        if low < 0 || peek(&*p) != 125 {
            // Not a quantifier: a plain brace, as in JavaScript.
            p.pos = back;
            return;
        }
        p.pos = p.pos + 1;
        if (high >= 0 && high < low) || low > 1000 || high > 1000 {
            p.error = "a { } quantifier is out of range";
            return;
        }
    } else {
        return;
    }
    if peek(&*p) == 63 { p.pos = p.pos + 1; }
    let after = p.pos;
    let mut skips: Vec<i64> = Vec::new ();
    if low == 0 { skips.push(slot); }
    let mut last = slot;
    let mut done: i64 = 1;
    let copies = if high < 0 { if low > 1 { low } else { 1 } } else { high };
    while done < copies && p.error.is_empty() {
        let after = here(&*p) + 1;
        last = emit(&mut *p, JUMP, after, 0, 0);
        if done >= low { skips.push(last); }
        p.pos = source;
        atom(&mut *p, depth);
        done = done + 1;
    }
    p.pos = after;
    if high < 0 {
        let end = here(&*p);
        let _ = emit(&mut *p, SPLIT, last + 1, end + 1, 0);
    }
    let end = here(&*p);
    for s in skips {
        if high == 0 { p.a[s as usize] = end; } else { set_split(&mut *p, s, s + 1, end); }
    }
}

fn alternatives(p: &mut Prog, depth: i64) {
    if depth > 60 {
        p.error = "its groups are nested too deeply";
        return;
    }
    let after = here(&*p) + 1;
    let mut slot = emit(&mut *p, JUMP, after, 0, 0);
    let mut ends: Vec<i64> = Vec::new ();
    while p.error.is_empty() {
        while p.error.is_empty() && peek(&*p) >= 0 && peek(&*p) != 124 && peek(&*p) != 41 {
            piece(&mut *p, depth);
        }
        if peek(&*p) != 124 || !p.error.is_empty() { break; }
        p.pos = p.pos + 1;
        ends.push(emit(&mut *p, JUMP, 0, 0, 0));
        let next = here(&*p);
        set_split(&mut *p, slot, slot + 1, next);
        slot = emit(&mut *p, JUMP, next + 1, 0, 0);
    }
    let end = here(&*p);
    for e in ends { p.a[e as usize] = end; }
}

pub fn compile(pattern: String) -> Prog {
    let mut p = Prog {
        op: Vec::new (), a: Vec::new (), b: Vec::new (), neg: Vec::new (), lo: Vec::new (), hi: Vec::new (), src: bytes_of(pattern), pos: 0, error: ""
    };
    alternatives(&mut p, 0);
    if p.error.is_empty() && peek(&p) == 41 { p.error = "a ) has no ("; }
    let _ = emit(&mut p, MATCH, 0, 0, 0);
    p
}

fn in_class(p: &Prog, pc: i64, c: i64) -> bool {
    let first = p.a[pc as usize];
    let count = p.b[pc as usize];
    let mut other = c;
    if c >= 97 && c <= 122 { other = c - 32; }
    if c >= 65 && c <= 90 { other = c + 32; }
    let mut hit = false;
    let mut i = first;
    while i < first + count {
        let l = p.lo[i as usize];
        let h = p.hi[i as usize];
        if (c >= l && c <= h) || (other >= l && other <= h) { hit = true; }
        i = i + 1;
    }
    hit != (p.neg[pc as usize] == 1)
}

fn is_word(t: &Vec<i64>, i: i64) -> bool {
    if i < 0 || i >= (t.len() as i64) { return false; }
    let c = t[i as usize];
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || c == 95 || (c >= 97 && c <= 122)
}

// Runs the program from `start`. `anywhere` lets it begin at every later position too.
fn walk(p: &Prog, t: &Vec<i64>, start: i64, from: i64, anywhere: bool) -> bool {
    let n = t.len() as i64;
    let mut mark: Vec<i64> = Vec::new ();
    let mut i: i64 = 0;
    while i < (p.op.len() as i64) { mark.push(-1); i = i + 1; }
    let mut now: Vec<i64> = Vec::new ();
    now.push(start);
    let mut at = from;
    while at <= n {
        let mut next: Vec<i64> = Vec::new ();
        let mut todo = now.clone();
        while todo.len() > 0 {
            let pc = todo[todo.len() - 1];
            todo.pop();
            if mark[pc as usize] == at { continue; }
            mark[pc as usize] = at;
            let op = p.op[pc as usize];
            if op == MATCH { return true; }
            if op == JUMP { todo.push(p.a[pc as usize]); }
            else if op == SPLIT { todo.push(p.b[pc as usize]); todo.push(p.a[pc as usize]); }
            else if op == BEGIN { if at == 0 { todo.push(pc + 1); } }
            else if op == END { if at == n { todo.push(pc + 1); } }
            else if op == EDGE {
                if (is_word(t, at - 1) != is_word(t, at)) != (p.neg[pc as usize] == 1) { todo.push(pc + 1); }
            }
            else if op == LOOK {
                if walk(p, t, pc + 1, at, false) != (p.neg[pc as usize] == 1) { todo.push(p.a[pc as usize]); }
            }
            else if at < n && in_class(p, pc, t[at as usize]) { next.push(pc + 1); }
        }
        if anywhere { next.push(start); }
        if next.len() == 0 { return false; }
        now = next;
        at = at + 1;
    }
    false
}

pub fn matches(p: &Prog, text: String) -> bool {
    if !p.error.is_empty() { return false; }
    walk(p, &bytes_of(text), 0, 0, true)
}

#[test]
fn test_rules_match_as_in_javascript() {
    let yes = [
        ["\\bcf\\s+deploy\\b", "x && CF  deploy y"], ["\\bterraform\\s+destroy\\b", "terraform destroy -auto-approve"], ["(^|\\s)-[a-z]*c(\\s|$)", "bash -lc x"],
        ["a{2,3}b", "xaab"], ["^(?:ba|z)?sh$", "zsh"], ["a(?!b)", "ac"], ["a(?=c)", "xxac"], ["[^\\n|;]*x$", "a bx"], ["\\S+\\d", "ab1"], ["a.*?c", "abbc"], ["x{0}y", "y"],
        ["(a|b)+c", "ababc"], ["[a-c\\d]{3}", "zzb2c"], ["^$", ""], ["a{,3}", "a{,3}"], ["\\.env\\b", "cat .env"], ["(a*)*b", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab"], ["\\Bx", "ax"]
    ];
    for y in yes {
        let p = compile(y[0].clone());
        assert_eq!(p.error.clone(), "");
        assert!(matches(&p, y[1].clone()));
    }
    let no = [["\\bcf\\s+deploy\\b", "scf deploy"], ["a{2,3}b", "ab"], ["^(ba|z)?sh$", "fish"], ["a(?!b)", "ab"], ["\\bx", "ax"], ["(a*)*b", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"], ["a.c", "a\nc"], ["^b", "ab"]];
    for x in no {
        let p = compile(x[0].clone());
        assert_eq!(p.error.clone(), "");
        assert!(!matches(&p, x[1].clone()));
    }
    for bad in ["(", ")", "[a", "*a", "(?<=a)b", "(a)\\1", "a{5,2}", "(?<n>a)", "\\"] {
        assert!(!compile(bad).error.is_empty());
    }
}
