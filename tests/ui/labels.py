#!/usr/bin/env python3
"""Every word in a button or header must start with a capital letter.

Scans index.html for button labels, headers, empty-state titles and buttons,
and pop-up (mDlg) titles and buttons, and lists any word that starts lowercase.
Units (g, mi, cal, oz), numbers and text inside ${...} are ignored; descriptions
inside a button (<span>, <small>) are not labels and are skipped.

Usage: python3 tests/ui/labels.py [index.html]   (exit 1 if anything is found)
"""
import html, re, sys

UNITS = {"g", "mi", "cal", "oz", "kg", "lb", "km", "x", "min", "am", "pm"}


def code_labels(t):
    """Quoted labels inside ${...} (e.g. ${busy?"Saving":"Save changes"}) are labels too."""
    out = []
    for m in re.finditer(r"\$\{((?:[^{}]|\{[^{}]*\})*)\}", t):
        for q in re.finditer(r'"([^"<>=#]{2,60})"', m.group(1)):
            v = q.group(1)
            if re.search(r"[A-Z]", v[:1]) and " " in v.strip() or (v[:1].isupper() and len(v) > 2):
                out.append(v)
    return out


def words_bad(t):
    inner = code_labels(t)
    t = re.sub(r"'\+[^']*?\+'", " ", t)                         # 'text'+code+'text'
    t = re.sub(r"\$\{(?:[^{}]|\{[^{}]*\})*\}", " ", t)          # template values
    t = re.sub(r"<svg.*?</svg>", " ", t, flags=re.S)
    t = re.sub(r"<(span|small|i)\b[^>]*>.*?</\1>", " ", t, flags=re.S)  # descriptions / icons inside the label
    t = html.unescape(re.sub(r"<[^>]+>", " ", t))
    bad = []
    t = " ".join([t] + inner)
    t = re.sub(r"['’]s\b", "", t)  # possessive 's
    for w in re.split(r"[\s/]+", t):
        w = w.strip(".,:;!?()\"“”‘’'›‹…·–—-+&×✕✓♡♥")
        if not w or not w[0].isalpha() or not w.isascii():
            continue
        if any(c.isdigit() for c in w) or w in UNITS:
            continue
        if w[0].islower():
            bad.append(w)
    return bad


def args(call):
    """Split the top-level string arguments of a JS call."""
    out, i = [], 0
    for m in re.finditer(r'"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`', call):
        out.append(m.group(1) if m.group(1) is not None else m.group(2))
    return out


def scan(s):
    found = []
    def add(pos, kind, text):
        b = words_bad(text)
        if b:
            line = s.count("\n", 0, pos) + 1
            found.append((line, kind, re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", text))).strip()[:80], b))
    for m in re.finditer(r"<button\b[^>]*>(.*?)</button>", s, re.S):
        if len(m.group(1)) < 400:
            add(m.start(), "button", m.group(1))
    for m in re.finditer(r"<h([1-4])\b[^>]*>(.*?)</h\1>", s, re.S):
        if len(m.group(2)) < 400:
            add(m.start(), "header", m.group(2))
    for m in re.finditer(r'class="shh"><b>([^<]{1,60})</b>', s):
        add(m.start(), "header", m.group(1))
    for m in re.finditer(r"feH\(([^()]*(?:\([^()]*\)[^()]*)*)\)", s):
        a = args(m.group(1))
        if len(a) >= 4:
            add(m.start(), "empty-state title", a[3])
        if len(a) >= 6:
            add(m.start(), "empty-state button", a[5])
    for m in re.finditer(r"mDlg\(", s):
        seg = s[m.end():m.end() + 1500]
        parts, depth, cur, q = [], 0, "", None
        for ch in seg:
            if q:
                cur += ch
                if ch == q:
                    q = None
                continue
            if ch in "\"'`":
                q = ch
            elif ch in "([{":
                depth += 1
            elif ch in ")]}":
                if depth == 0:
                    break
                depth -= 1
            elif ch == "," and depth == 0:
                parts.append(cur)
                cur = ""
                continue
            cur += ch
        parts.append(cur)
        lit = lambda x: " ".join(re.findall(r'"((?:[^"\\]|\\.)*)"', x))
        if parts:
            add(m.start(), "pop-up title", lit(parts[0]))
        if len(parts) >= 3:
            add(m.start(), "pop-up button", lit(parts[2]))
        if len(parts) >= 5:
            add(m.start(), "pop-up button", lit(parts[4]))
    for m in re.finditer(r'(?:\.pri|\.addb|button)[^;]{0,60}\.textContent=("([^"]{2,40})"|`([^`]{2,40})`)', s):
        add(m.start(), "button (set by script)", m.group(2) or m.group(3))
    return found


if __name__ == "__main__":
    path = sys.argv[1] if len(sys.argv) > 1 else "index.html"
    f = scan(open(path, encoding="utf-8").read())
    for line, kind, text, bad in f:
        print(f"line {line}: {kind}: \"{text}\"  -> lowercase: {', '.join(bad)}")
    print(f"{len(f)} label(s) need capitals")
    sys.exit(1 if f else 0)
