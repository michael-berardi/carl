#!/usr/bin/env python3
"""Embeds src/portal/static/* into clack/src/portal_assets.cl for the standalone native binary."""
import hashlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / "src" / "portal" / "static"
OUT = ROOT / "clack" / "src" / "portal_assets.cl"

FILES = [
    ("index_html", "index.html", "text/html; charset=utf-8"),
    ("app_css", "app.css", "text/css; charset=utf-8"),
    ("app_js", "app.js", "text/javascript; charset=utf-8"),
    ("icon_svg", "icon.svg", "image/svg+xml"),
    ("manifest_webmanifest", "manifest.webmanifest", "application/manifest+json"),
    ("sw_js", "sw.js", "text/javascript; charset=utf-8"),
]

def clack_str_literal(s: str) -> str:
    out = []
    for ch in s:
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        else:
            out.append(ch)
    return '"' + "".join(out) + '"'

lines = [
    "// Auto-generated from src/portal/static/* by scripts/sync-portal-assets.py.",
    "// Byte-for-byte identical Carl Web App PWA assets compiled into the native binary.",
    "",
]

etags = {}
for fn_name, fname, ctype in FILES:
    raw = (STATIC / fname).read_bytes()
    text = raw.decode("utf-8")
    digest = hashlib.sha256(raw).hexdigest()[:16]
    etags[fname] = f'"{digest}"'
    lines.append(f"pub fn {fn_name}() -> String {{")
    lines.append(f"    {clack_str_literal(text)}")
    lines.append("}")
    lines.append("")

lines.append("pub fn is_public_asset(path: String) -> bool {")
lines.append('    path == "/" || path == "/index.html" || path == "/app" || path == "/app.css" || path == "/app.js" || path == "/icon.svg" || path == "/manifest.webmanifest" || path == "/sw.js"')
lines.append("}")
lines.append("")

lines.append("pub fn content_type(path: String) -> String {")
lines.append('    if path == "/app.css" { return "text/css; charset=utf-8"; }')
lines.append('    if path == "/app.js" || path == "/sw.js" { return "text/javascript; charset=utf-8"; }')
lines.append('    if path == "/icon.svg" { return "image/svg+xml"; }')
lines.append('    if path == "/manifest.webmanifest" { return "application/manifest+json"; }')
lines.append('    "text/html; charset=utf-8"')
lines.append("}")
lines.append("")

lines.append("pub fn etag(path: String) -> String {")
for fn_name, fname, _ in FILES:
    et = clack_str_literal(etags[fname])
    if fname == "index.html":
        lines.append(f'    if path == "/" || path == "/index.html" || path == "/app" {{ return {et}; }}')
    else:
        lines.append(f'    if path == "/{fname}" {{ return {et}; }}')
lines.append('    ""')
lines.append("}")
lines.append("")

lines.append("pub fn body(path: String) -> String {")
lines.append('    if path == "/app.css" { return app_css(); }')
lines.append('    if path == "/app.js" { return app_js(); }')
lines.append('    if path == "/icon.svg" { return icon_svg(); }')
lines.append('    if path == "/manifest.webmanifest" { return manifest_webmanifest(); }')
lines.append('    if path == "/sw.js" { return sw_js(); }')
lines.append("    index_html()")
lines.append("}")
lines.append("")

OUT.write_text("\n".join(lines), encoding="utf-8")
print(f"Generated {OUT} ({OUT.stat().st_size} bytes)")
