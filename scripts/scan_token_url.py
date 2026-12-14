#!/usr/bin/env python3
"""Scan source for bearer credentials carried in URL query strings (T1075).

`grep -rn "token="` is not a proof of "zero": T1021 and T1056 both declared
the production count zero with that grep, and both times it missed points
that build the query programmatically:

    urlencode({"token": self.token})
    new URLSearchParams(); query.set("token", token)
    `${base}/ws?since=0&token=${token}`
    qs.stringify({ token })
    query += "&token=" + t

This scanner enumerates those shapes (see ``SHAPE_TABLE``), classifies every
hit as 生产 / 测试 / 注释 / 非 URL, and never prints a bare line count without
the classification.  ``--selftest`` proves it catches the literal, urlencode
and template shapes; ``--strict`` is the gate (no new production hit).

Usage:
    uv run python scripts/scan_token_url.py             # grouped report
    uv run python scripts/scan_token_url.py --selftest  # 3 fixtures, all caught
    uv run python scripts/scan_token_url.py --strict    # gate (exit 1 on new prod)
    uv run python scripts/scan_token_url.py --json
"""

from __future__ import annotations

import argparse
import bisect
import json
import re
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]

EXT_LANG = {
    ".py": "py",
    ".ts": "js",
    ".tsx": "js",
    ".js": "js",
    ".mjs": "js",
    ".rs": "rs",
    ".go": "go",
}
SKIP_DIRS = {
    ".git",
    ".venv",
    "node_modules",
    "dist",
    "build",
    "target",
    "__pycache__",
    ".pytest_cache",
    ".ruff_cache",
    ".expo",
    "coverage",
}
SCAN_ROOTS = ("apps", "packages", "scripts")

# The shapes this scanner knows about (shape -> what it matches).
SHAPE_TABLE: dict[str, str] = {
    "literal": "字面查询参数：`?token=` / `&token=` / 字符串里的 `token=`（带 URL 上下文）",
    "concat": "字符串拼接：`+ '?token='` / `query += \"&token=\"`",
    "template": (
        '模板/格式化串：`${base}?token=${t}`（TS）/ `f"...?token={t}"`（Py）'
        ' / `"...&token={}"`（Rust）'
    ),
    "urlencode": '参数化：`urlencode({"token": …})`（含 `urllib.parse.urlencode`）',
    "urlsearchparams": "参数化：`new URLSearchParams({ token: … })`",
    "searchparams-set": "参数化：`searchParams.set('token', …)` / `params.append('token', …)`",
    "qs-stringify": "参数化：`qs.stringify({ token: … })`",
    "searchparams-read": "读取：`searchParams.get('token')`（不是发出，归「非 URL」）",
    "header-auth": (
        "头部别名：`Authorization` / `Bearer` / `x-nini-token`（头部不是 URL，归「非 URL」）"
    ),
}
SHAPE_PRIORITY = {
    "template": 100,
    "urlencode": 90,
    "urlsearchparams": 90,
    "qs-stringify": 90,
    "searchparams-set": 85,
    "concat": 80,
    "literal": 60,
    "searchparams-read": 50,
    "header-auth": 10,
}

# Known production hits that are deliberate or tracked debt.  A production hit
# NOT listed here fails ``--strict``; an entry that no longer matches any hit
# also fails (stale baseline must be cleaned up, not kept as decoration).
KNOWN_PRODUCTION_HITS: tuple[dict[str, str], ...] = (
    {
        "path": "apps/nini-service/nini_service/__main__.py",
        "shape": "template",
        "snippet": "/?token={token}",
        "reason": (
            "contract §5 requires the public-banner URL with the token when bound off-loopback"
        ),
    },
    {
        "path": "apps/desktop/src-tauri/src/notify.rs",
        "shape": "template",
        "snippet": "/ws?since={}&token={}",
        "reason": (
            "desktop notification socket still carries the bearer in the /ws query (open debt)"
        ),
    },
    {
        "path": "packages/nini-client/nini_client/client.py",
        "shape": "urlencode",
        "snippet": 'urlencode({"token": self.token})',
        "reason": "python client /ws query carries the bearer (open debt; the shape grep missed)",
    },
    {
        "path": "packages/nini-sdk-ts/src/http-transport.ts",
        "shape": "searchparams-set",
        "snippet": "query.set('token', this.token)",
        "reason": (
            "ts sdk wsUrl puts the bearer in the /ws query (open debt; the shape grep missed)"
        ),
    },
)


# ---------------------------------------------------------------------------
# lexical spans: comments / strings / templates / regex literals
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Span:
    start: int
    end: int
    kind: str  # comment | string | template | regex


class SpanIndex:
    def __init__(self, spans: list[Span]) -> None:
        self.spans = sorted(spans, key=lambda s: s.start)
        self.starts = [s.start for s in self.spans]

    def span_at(self, pos: int) -> Span | None:
        i = bisect.bisect_right(self.starts, pos) - 1
        if i >= 0 and self.spans[i].start <= pos < self.spans[i].end:
            return self.spans[i]
        return None

    def kind_at(self, pos: int) -> str | None:
        span = self.span_at(pos)
        return span.kind if span else None


def _scan_quoted(text: str, start: int, quote: str) -> int:
    j, n = start + 1, len(text)
    while j < n and text[j] != "\n":
        if text[j] == "\\":
            j += 2
            continue
        if text[j] == quote:
            return j + 1
        j += 1
    return j


def _py_is_docstring(text: str, start: int) -> bool:
    i = start - 1
    while i >= 0 and text[i].isspace():
        i -= 1
    if i < 0:
        return True
    return text[i] == ":"


def _py_spans(text: str) -> list[Span]:
    spans: list[Span] = []
    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if ch == "#":
            j = text.find("\n", i)
            j = n if j == -1 else j
            spans.append(Span(i, j, "comment"))
            i = j
        elif text.startswith('"""', i) or text.startswith("'''", i):
            quote = text[i : i + 3]
            j = i + 3
            while j < n:
                if text[j] == "\\":
                    j += 2
                    continue
                if text.startswith(quote, j):
                    j += 3
                    break
                j += 1
            kind = "comment" if _py_is_docstring(text, i) else "string"
            spans.append(Span(i, j, kind))
            i = j
        elif ch in "'\"":
            j = _scan_quoted(text, i, ch)
            spans.append(Span(i, j, "string"))
            i = j
        else:
            i += 1
    return spans


_REGEX_PREV = set("(=,:;[!&|?{}+-*%>~")


def _js_spans(text: str) -> list[Span]:
    spans: list[Span] = []
    i, n = 0, len(text)
    prev_sig = ""
    while i < n:
        ch = text[i]
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            j = text.find("\n", i)
            j = n if j == -1 else j
            spans.append(Span(i, j, "comment"))
            i = j
            prev_sig = ""
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            j = text.find("*/", i + 2)
            j = n if j == -1 else j + 2
            spans.append(Span(i, j, "comment"))
            i = j
            prev_sig = ""
            continue
        if ch in "'\"":
            j = _scan_quoted(text, i, ch)
            spans.append(Span(i, j, "string"))
            i = j
            prev_sig = ch
            continue
        if ch == "`":
            j = i + 1
            while j < n:
                if text[j] == "\\":
                    j += 2
                    continue
                if text[j] == "`":
                    j += 1
                    break
                j += 1
            spans.append(Span(i, j, "template"))
            i = j
            prev_sig = "`"
            continue
        if ch == "/" and (prev_sig == "" or prev_sig in _REGEX_PREV):
            j = i + 1
            in_class = False
            closed = False
            while j < n and text[j] != "\n":
                c = text[j]
                if c == "\\":
                    j += 2
                    continue
                if c == "[":
                    in_class = True
                elif c == "]":
                    in_class = False
                elif c == "/" and not in_class:
                    j += 1
                    while j < n and text[j].isalpha():
                        j += 1
                    closed = True
                    break
                j += 1
            if closed:
                spans.append(Span(i, j, "regex"))
                i = j
                prev_sig = "/"
                continue
        if not ch.isspace():
            prev_sig = ch
        i += 1
    return spans


_RS_CHAR = re.compile(r"'\\(?:u\{[0-9a-fA-F]+\}|x[0-9a-fA-F]{2}|.)'|'.'")


def _rs_spans(text: str) -> list[Span]:
    spans: list[Span] = []
    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if text.startswith("//", i):
            j = text.find("\n", i)
            j = n if j == -1 else j
            spans.append(Span(i, j, "comment"))
            i = j
            continue
        if text.startswith("/*", i):
            depth, j = 1, i + 2
            while j < n and depth:
                if text.startswith("/*", j):
                    depth += 1
                    j += 2
                elif text.startswith("*/", j):
                    depth -= 1
                    j += 2
                else:
                    j += 1
            spans.append(Span(i, j, "comment"))
            i = j
            continue
        if ch == "r" and i + 1 < n and text[i + 1] in '#"':
            k, hashes = i + 1, 0
            while k < n and text[k] == "#":
                hashes += 1
                k += 1
            if k < n and text[k] == '"':
                close = '"' + "#" * hashes
                j = text.find(close, k + 1)
                j = n if j == -1 else j + len(close)
                spans.append(Span(i, j, "string"))
                i = j
                continue
        if ch == '"':
            j = _scan_quoted(text, i, '"')
            spans.append(Span(i, j, "string"))
            i = j
            continue
        if ch == "'":
            m = _RS_CHAR.match(text, i)
            if m:
                spans.append(Span(i, m.end(), "string"))
                i = m.end()
                continue
        i += 1
    return spans


def _go_spans(text: str) -> list[Span]:
    spans: list[Span] = []
    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if text.startswith("//", i):
            j = text.find("\n", i)
            j = n if j == -1 else j
            spans.append(Span(i, j, "comment"))
            i = j
            continue
        if text.startswith("/*", i):
            j = text.find("*/", i + 2)
            j = n if j == -1 else j + 2
            spans.append(Span(i, j, "comment"))
            i = j
            continue
        if ch in "'\"":
            j = _scan_quoted(text, i, ch)
            spans.append(Span(i, j, "string"))
            i = j
            continue
        if ch == "`":
            j = text.find("`", i + 1)
            j = n if j == -1 else j + 1
            spans.append(Span(i, j, "template"))
            i = j
            continue
        i += 1
    return spans


def spans_for(text: str, lang: str) -> list[Span]:
    if lang == "py":
        return _py_spans(text)
    if lang == "js":
        return _js_spans(text)
    if lang == "rs":
        return _rs_spans(text)
    if lang == "go":
        return _go_spans(text)
    return []


# ---------------------------------------------------------------------------
# hit detectors
# ---------------------------------------------------------------------------


@dataclass
class Hit:
    start: int
    end: int
    shape: str
    url: bool
    priority: int


TOKEN_PARAM = r"(?:x-nini-token|token)"

_TEMPLATE_RES = (
    re.compile(
        rf"[?&]{TOKEN_PARAM}\s*=\s*(?:\$\{{[^}}\n]*\}}|\{{[^}}\n]*\}}|%[sd]|%\([^)]*\)s)",
        re.IGNORECASE,
    ),
    re.compile(
        rf"(?<![?&\w-]){TOKEN_PARAM}\s*=\s*(?:\$\{{[^}}\n]*\}}|\{{[^}}\n]*\}})",
        re.IGNORECASE,
    ),
)
_QUERY_LITERAL_RE = re.compile(rf"[?&]{TOKEN_PARAM}\s*=", re.IGNORECASE)
_BARE_TOKEN_RE = re.compile(rf"(?<![A-Za-z0-9_-]){TOKEN_PARAM}\s*=", re.IGNORECASE)
_URLENCODE_RE = re.compile(r"\burlencode\s*\(")
_URLSEARCHPARAMS_NEW_RE = re.compile(r"\bnew\s+URLSearchParams\s*\(")
_SET_TOKEN_RE = re.compile(
    r"\.(?:set|append)\s*\(\s*['\"](?:x-nini-token|token)['\"]", re.IGNORECASE
)
_GET_TOKEN_RE = re.compile(
    r"\.(?:get|getAll|has)\s*\(\s*['\"](?:x-nini-token|token)['\"]", re.IGNORECASE
)
_QS_STRINGIFY_RE = re.compile(r"\bqs\.stringify\s*\(")
_HEADER_RE = re.compile(r"\bAuthorization\b|\bBearer\b|\bx-nini-token\b", re.IGNORECASE)
_TOKEN_KEY_RE = re.compile(r"['\"]?(?:x-nini-token|token)['\"]?\s*[:=]", re.IGNORECASE)
_LOG_CALL_RE = re.compile(
    r"\b(?:console\.log|console\.warn|print|eprintln!|println!|log\.\w+|logger\.\w+)\s*\("
)


def _balanced_args(text: str, open_paren: int) -> str:
    depth = 0
    i, n = open_paren, len(text)
    quote: str | None = None
    while i < n:
        ch = text[i]
        if quote:
            if ch == "\\":
                i += 2
                continue
            if ch == quote:
                quote = None
        elif ch in "'\"`":
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return text[open_paren + 1 : i]
        i += 1
    return text[open_paren + 1 :]


def _looks_like_url(context: str) -> bool:
    return any(marker in context for marker in ("?", "&", "://", "/ws", "http", "ws:"))


def collect_hits(text: str, idx: SpanIndex) -> list[Hit]:
    hits: list[Hit] = []

    # templates / format strings
    for rx in _TEMPLATE_RES:
        for m in rx.finditer(text):
            span = idx.span_at(m.start())
            context = text[span.start : span.end] if span and span.kind != "comment" else m.group(0)
            url = bool(m.group(0)[:1] in "?&") or _looks_like_url(context)
            hits.append(Hit(m.start(), m.end(), "template", url, SHAPE_PRIORITY["template"]))

    # literal `?token=` / `&token=` anywhere (string, template, comment)
    for m in _QUERY_LITERAL_RE.finditer(text):
        hits.append(Hit(m.start(), m.end(), "literal", True, SHAPE_PRIORITY["literal"]))

    # bare `token=` inside a string/template/regex span, plus string concat
    for span in idx.spans:
        if span.kind not in ("string", "template"):
            continue
        content = text[span.start : span.end]
        url_like = _looks_like_url(content)
        for m in _BARE_TOKEN_RE.finditer(content):
            abs_start = span.start + m.start()
            abs_end = span.start + m.end()
            before = text[max(0, span.start - 3) : span.start].rstrip()
            after = text[span.end : span.end + 3].lstrip()
            chained = before.endswith("+") or after.startswith("+")
            if chained:
                hits.append(Hit(abs_start, abs_end, "concat", url_like, SHAPE_PRIORITY["concat"]))
            else:
                hits.append(Hit(abs_start, abs_end, "literal", url_like, SHAPE_PRIORITY["literal"]))

    # urlencode({... token ...})
    for m in _URLENCODE_RE.finditer(text):
        args = _balanced_args(text, m.end() - 1)
        if _TOKEN_KEY_RE.search(args):
            hits.append(Hit(m.start(), m.end(), "urlencode", True, SHAPE_PRIORITY["urlencode"]))

    # new URLSearchParams({ token: ... })
    for m in _URLSEARCHPARAMS_NEW_RE.finditer(text):
        args = _balanced_args(text, m.end() - 1)
        if _TOKEN_KEY_RE.search(args):
            hits.append(
                Hit(m.start(), m.end(), "urlsearchparams", True, SHAPE_PRIORITY["urlsearchparams"])
            )

    # searchParams.set('token', ...) / params.append('token', ...)
    for m in _SET_TOKEN_RE.finditer(text):
        hits.append(
            Hit(m.start(), m.end(), "searchparams-set", True, SHAPE_PRIORITY["searchparams-set"])
        )

    # qs.stringify({ token ... })
    for m in _QS_STRINGIFY_RE.finditer(text):
        args = _balanced_args(text, m.end() - 1)
        if _TOKEN_KEY_RE.search(args):
            hits.append(
                Hit(m.start(), m.end(), "qs-stringify", True, SHAPE_PRIORITY["qs-stringify"])
            )

    # searchParams.get('token') — reading, not emitting
    for m in _GET_TOKEN_RE.finditer(text):
        hits.append(
            Hit(m.start(), m.end(), "searchparams-read", False, SHAPE_PRIORITY["searchparams-read"])
        )

    # header aliases: Authorization / Bearer / x-nini-token
    for m in _HEADER_RE.finditer(text):
        hits.append(Hit(m.start(), m.end(), "header-auth", False, SHAPE_PRIORITY["header-auth"]))

    return _merge_hits(hits)


def _merge_hits(hits: list[Hit]) -> list[Hit]:
    if not hits:
        return []
    ordered = sorted(hits, key=lambda h: (h.start, -h.priority, h.end))
    merged: list[Hit] = []
    for hit in ordered:
        if merged and hit.start < merged[-1].end:
            kept = merged[-1]
            if hit.priority > kept.priority:
                hit.end = max(hit.end, kept.end)
                merged[-1] = hit
            else:
                kept.end = max(kept.end, hit.end)
        else:
            merged.append(hit)
    return merged


# ---------------------------------------------------------------------------
# classification
# ---------------------------------------------------------------------------


def is_test_path(path: str) -> bool:
    parts = path.split("/")
    if any(part in {"tests", "test", "__tests__", "fixtures", "fixture"} for part in parts[:-1]):
        return True
    if "scripts" in parts[:-1]:
        # E2E harness / dev tools / build scripts are not shipped runtime code.
        return True
    name = parts[-1]
    return (
        name.startswith("test_")
        or name.endswith("_test.py")
        or ".test." in name
        or ".spec." in name
        or name.startswith("e2e-")
        or name.startswith("e2e_")
    )


def _line_bounds(text: str, pos: int) -> tuple[int, int]:
    start = text.rfind("\n", 0, pos) + 1
    end = text.find("\n", pos)
    return start, len(text) if end == -1 else end


def classify(hit: Hit, text: str, path: str, idx: SpanIndex) -> str:
    kind = idx.kind_at(hit.start)
    if kind == "comment":
        return "注释"
    if kind == "regex":
        return "非 URL"
    if hit.shape in ("header-auth", "searchparams-read"):
        return "非 URL"
    if not hit.url:
        return "非 URL"
    line_start, line_end = _line_bounds(text, hit.start)
    line = text[line_start:line_end]
    if _LOG_CALL_RE.search(line) and not any(
        marker in line for marker in ("fetch", "connect", "WebSocket", "new URL", "urlencode")
    ):
        return "非 URL"
    if is_test_path(path):
        return "测试"
    return "生产"


@dataclass
class FoundHit:
    path: str
    line: int
    col: int
    shape: str
    category: str
    snippet: str
    text: str  # matched text


def scan_text(relpath: str, text: str) -> list[FoundHit]:
    lang = EXT_LANG[Path(relpath).suffix]
    idx = SpanIndex(spans_for(text, lang))
    out: list[FoundHit] = []
    for hit in collect_hits(text, idx):
        line_start, _ = _line_bounds(text, hit.start)
        line_no = text.count("\n", 0, hit.start) + 1
        col = hit.start - line_start + 1
        line_end = text.find("\n", hit.start)
        line_end = len(text) if line_end == -1 else line_end
        snippet = text[line_start:line_end].strip()
        if len(snippet) > 160:
            snippet = snippet[:157] + "..."
        category = classify(hit, text, relpath, idx)
        out.append(
            FoundHit(
                path=relpath,
                line=line_no,
                col=col,
                shape=hit.shape,
                category=category,
                snippet=snippet,
                text=text[hit.start : hit.end],
            )
        )
    return out


def iter_source_files(root: Path, roots: tuple[str, ...] = SCAN_ROOTS) -> list[Path]:
    files: list[Path] = []
    for base in roots:
        base_path = root / base
        if not base_path.exists():
            continue
        for path in sorted(base_path.rglob("*")):
            if not path.is_file() or path.suffix not in EXT_LANG:
                continue
            if any(part in SKIP_DIRS for part in path.parts):
                continue
            files.append(path)
    return files


def scan_root(
    root: Path, roots: tuple[str, ...] = SCAN_ROOTS
) -> tuple[list[FoundHit], dict[str, int]]:
    files = iter_source_files(root, roots)
    lang_counts: dict[str, int] = {}
    hits: list[FoundHit] = []
    for path in files:
        lang_counts[path.suffix] = lang_counts.get(path.suffix, 0) + 1
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        rel = path.relative_to(root).as_posix()
        hits.extend(scan_text(rel, text))
    return hits, lang_counts


# ---------------------------------------------------------------------------
# selftest: 3 fixtures (literal / urlencode / template) must all be caught
# ---------------------------------------------------------------------------

FIXTURES: dict[str, str] = {
    "fixture_literal.mjs": (
        'export const url = "ws://box.local/ws?since=0&token=abc123";\n',
        "literal",
        "生产",
    ),
    "fixture_urlencode.py": (
        "from urllib.parse import urlencode\n\n"
        'def ws_url(token):\n    return "/ws?" + urlencode({"since": 0, "token": token})\n',
        "urlencode",
        "生产",
    ),
    "fixture_template.ts": (
        "export function wsUrl(base: string, token: string): string {\n"
        "  return `${base}/ws?since=0&token=${encodeURIComponent(token)}`;\n"
        "}\n",
        "template",
        "生产",
    ),
    # classification witnesses: not URL / comment must not be counted as 生产
    "fixture_comment.py": (
        "# legacy: ws://host/ws?token=abc\nx = 1\n",
        None,
        "注释",
    ),
    "fixture_header.ts": (
        "export const h = (token: string) => ({ Authorization: `Bearer ${token}` });\n",
        None,
        "非 URL",
    ),
}


def run_selftest() -> int:
    failed = 0
    with tempfile.TemporaryDirectory(prefix="scan-token-url-") as tmp:
        root = Path(tmp)
        for name, spec in FIXTURES.items():
            (root / name).write_text(spec[0], encoding="utf-8")
        hits, _ = scan_root(root, roots=(".",))
        by_file: dict[str, list[FoundHit]] = {}
        for hit in hits:
            by_file.setdefault(hit.path, []).append(hit)

        for name, (_src, want_shape, want_cat) in FIXTURES.items():
            found = by_file.get(name, [])
            if want_shape is not None:
                matches = [h for h in found if h.shape == want_shape and h.category == want_cat]
                if matches:
                    h = matches[0]
                    print(
                        f"PASS {name}: caught shape={h.shape} category={h.category} "
                        f"at line {h.line}:{h.col} -> {h.text}"
                    )
                    continue
                failed += 1
                got = [(h.shape, h.category) for h in found]
                print(f"FAIL {name}: expected shape={want_shape} category={want_cat}, got {got}")
            else:
                if found and all(h.category == want_cat for h in found):
                    print(f"PASS {name}: classified {want_cat} ({len(found)} hit)")
                    continue
                failed += 1
                seen = [(h.shape, h.category) for h in found]
                print(f"FAIL {name}: expected {want_cat}, got {seen}")

    print(f"selftest: {'3/3 fixtures caught' if failed == 0 else f'{failed} check(s) failed'}")
    return 1 if failed else 0


# ---------------------------------------------------------------------------
# reporting / gate
# ---------------------------------------------------------------------------


def _normalize(text: str) -> str:
    return " ".join(text.split())


def production_hits(hits: list[FoundHit]) -> list[FoundHit]:
    return [h for h in hits if h.category == "生产"]


def check_baseline(prod: list[FoundHit]) -> tuple[list[FoundHit], list[dict[str, str]]]:
    """Return (new hits not in baseline, stale baseline entries)."""
    remaining = list(prod)
    stale: list[dict[str, str]] = []
    for entry in KNOWN_PRODUCTION_HITS:
        needle = _normalize(entry["snippet"])
        match = next(
            (
                h
                for h in remaining
                if h.path == entry["path"]
                and h.shape == entry["shape"]
                and needle in _normalize(h.snippet)
            ),
            None,
        )
        if match is None:
            stale.append(entry)
        else:
            remaining.remove(match)
    return remaining, stale


def render_report(hits: list[FoundHit], lang_counts: dict[str, int], as_json: bool) -> str:
    categories = ["生产", "测试", "注释", "非 URL"]
    by_category = {c: sum(1 for h in hits if h.category == c) for c in categories}
    by_shape: dict[str, int] = {}
    for h in hits:
        by_shape[h.shape] = by_shape.get(h.shape, 0) + 1
    prod = production_hits(hits)
    new_prod, stale = check_baseline(prod)

    if as_json:
        return json.dumps(
            {
                "files": lang_counts,
                "by_category": by_category,
                "by_shape": by_shape,
                "production_hits": [
                    {
                        "path": h.path,
                        "line": h.line,
                        "col": h.col,
                        "shape": h.shape,
                        "snippet": h.snippet,
                    }
                    for h in prod
                ],
                "new_production_hits": len(new_prod),
                "stale_baseline": [e["path"] for e in stale],
            },
            ensure_ascii=False,
            indent=2,
        )

    lines: list[str] = []
    total_files = sum(lang_counts.values())
    langs = ", ".join(f"{k.lstrip('.')} {v}" for k, v in sorted(lang_counts.items()))
    missing = [ext for ext in EXT_LANG if ext not in lang_counts]
    missing_note = f"; not present: {', '.join(e.lstrip('.') for e in missing)}" if missing else ""
    lines.append(f"T1075 token-in-URL scanner: scanned {total_files} files ({langs}{missing_note})")
    lines.append("")
    lines.append("by category:")
    for c in categories:
        lines.append(f"  {c:<6} {by_category[c]}")
    lines.append("")
    lines.append("by shape:")
    for shape in sorted(SHAPE_PRIORITY, key=lambda s: (-SHAPE_PRIORITY[s], s)):
        if by_shape.get(shape):
            lines.append(f"  {shape:<18} {by_shape[shape]:>4}  {SHAPE_TABLE[shape]}")
    lines.append("")
    lines.append(f"production hits ({len(prod)}):")
    if not prod:
        lines.append("  (none)")
    for h in prod:
        lines.append(f"  {h.path}:{h.line}:{h.col}  [{h.shape}]  {h.snippet}")
    lines.append("")
    if new_prod:
        lines.append(f"NEW production hits not in baseline ({len(new_prod)}):")
        for h in new_prod:
            lines.append(f"  {h.path}:{h.line}:{h.col}  [{h.shape}]  {h.snippet}")
    if stale:
        lines.append(f"stale baseline entries ({len(stale)}):")
        for e in stale:
            lines.append(f"  {e['path']} [{e['shape']}] {e['snippet']} — {e['reason']}")
    if not new_prod and not stale:
        lines.append(f"gate: pass — {len(prod)} known production hit(s) in baseline, 0 new")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=str(REPO_ROOT), help="repository root to scan")
    parser.add_argument("--json", action="store_true", help="machine-readable output")
    parser.add_argument("--selftest", action="store_true", help="run the 3-fixture self test")
    parser.add_argument(
        "--strict",
        action="store_true",
        help="exit 1 when a production hit is new (not in KNOWN_PRODUCTION_HITS)",
    )
    parser.add_argument(
        "--list-all",
        action="store_true",
        help="also list non-production hits (test/comment/non-url)",
    )
    args = parser.parse_args(argv)

    if args.selftest:
        return run_selftest()

    root = Path(args.root).resolve()
    hits, lang_counts = scan_root(root)
    print(render_report(hits, lang_counts, args.json))

    if args.list_all and not args.json:
        for category in ("测试", "注释", "非 URL"):
            rows = [h for h in hits if h.category == category]
            if not rows:
                continue
            print(f"\n{category} ({len(rows)}):")
            for h in rows:
                print(f"  {h.path}:{h.line}:{h.col}  [{h.shape}]  {h.snippet}")

    if args.strict:
        prod = production_hits(hits)
        new_prod, stale = check_baseline(prod)
        if new_prod or stale:
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
