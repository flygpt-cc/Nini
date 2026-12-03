"""Markdown → Rich lines, cached **per block**.

The transcript re-renders a message whenever a delta arrives.  Re-parsing the
whole message each time is what makes a streaming answer flicker, so the text is
split into blocks (blank-line / fence boundaries), the closed blocks are cached
by source, and only the last — still open — block is parsed again.

Fenced code is rendered here rather than by ``rich.markdown`` because the
archive look needs an explicit bar and a near-black plate instead of a
pygments colour theme, and an *open* fence (mid-stream) must still be readable.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from pygments.lexers import TextLexer, get_lexer_by_name
from pygments.token import (
    Comment,
    Keyword,
    Name,
    Number,
    Operator,
    String,
)
from pygments.token import (
    Token as PygmentsToken,
)
from pygments.util import ClassNotFound
from rich.console import Console
from rich.markdown import Heading, Markdown
from rich.text import Text

from nini_cli.tui import palette as pal

_FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")
_MAX_PARTS = 512
"""Cap the number of cached parts."""

_MAX_LINES = 4000
"""Cap the cached *lines*: a 1000-message session must not pin every parse."""


# --------------------------------------------------------------------- blocks
@dataclass(frozen=True)
class MdBlock:
    """One cacheable slice of a message."""

    source: str
    kind: str = "md"  # "md" | "code"
    closed: bool = True
    lang: str = ""


def _flush(blocks: list[MdBlock], buf: list[str]) -> None:
    body = "\n".join(buf)
    if body.strip():
        blocks.append(MdBlock(body, "md", True))
    buf.clear()


def split_blocks(text: str) -> list[MdBlock]:
    """Split markdown into blank-line / fence delimited blocks.

    The final block is reported with ``closed=False`` — that is the one whose
    source may still grow on the next delta.
    """

    blocks: list[MdBlock] = []
    buf: list[str] = []
    fence: str | None = None
    lang = ""
    for line in text.split("\n"):
        match = _FENCE.match(line)
        if fence is None:
            if match:
                _flush(blocks, buf)
                buf.append(line)
                fence = match.group(1)[0]
                lang = match.group(2).strip().split(" ")[0]
                continue
            if not line.strip():
                _flush(blocks, buf)
                continue
            buf.append(line)
            continue
        buf.append(line)
        if match and match.group(1)[0] == fence and not match.group(2).strip():
            blocks.append(MdBlock("\n".join(buf), "code", True, lang))
            buf.clear()
            fence, lang = None, ""
    if buf and "".join(buf).strip():
        if fence is not None:
            blocks.append(MdBlock("\n".join(buf), "code", False, lang))
        else:
            blocks.append(MdBlock("\n".join(buf), "md", False))
    return blocks


# ------------------------------------------------------------------- markdown
class _LeftHeading(Heading):
    """Archive headings are left aligned; ``rich`` centres ``h1``/``h2``."""

    LEVEL_ALIGN = {f"h{level}": "left" for level in range(1, 7)}


class ArchiveMarkdown(Markdown):
    elements = {**Markdown.elements, "heading_open": _LeftHeading}


# ----------------------------------------------------------------------- code
def _token_style(token: PygmentsToken) -> str:
    """Monochrome syntax: weight and luminance carry the meaning, not hue."""

    if token in Comment:
        return f"italic {pal.FAINT}"
    if token in Keyword or token in Operator:
        return f"bold {pal.TEXT}"
    if token in Name.Function or token in Name.Class:
        return f"bold {pal.TEXT}"
    if token in Name.Builtin or token in Name.Decorator:
        return f"{pal.CODE_TEXT}"
    if token in String:
        return pal.CODE_STRING
    if token in Number:
        return pal.CODE_NUMBER
    return pal.CODE_TEXT


def _fence_body(source: str) -> tuple[str, str]:
    lines = source.split("\n")
    lang = ""
    if lines:
        match = _FENCE.match(lines[0])
        if match:
            lang = match.group(2).strip().split(" ")[0]
            lines = lines[1:]
    if lines:
        match = _FENCE.match(lines[-1])
        if match and not match.group(2).strip():
            lines = lines[:-1]
    return lang, "\n".join(lines)


def highlight(source: str, lang: str) -> list[Text]:
    """Pygments token stream → one ``Text`` per line (no bar, no plate)."""

    lexer = TextLexer()
    if lang:
        try:
            lexer = get_lexer_by_name(lang, stripnl=False)
        except ClassNotFound:
            lexer = TextLexer()
    lines: list[Text] = [Text()]
    try:
        tokens = list(lexer.get_tokens(source))
    except Exception:  # noqa: BLE001 — a broken lexer must not kill the UI
        return [Text(line, style=pal.CODE_TEXT) for line in source.split("\n")]
    for token, value in tokens:
        style = _token_style(token)
        for index, part in enumerate(str(value).split("\n")):
            if index:
                lines.append(Text())
            if part:
                lines[-1].append(part, style=style)
    while len(lines) > 1 and not lines[-1].plain:
        lines.pop()
    return lines


def _plain(source: str) -> list[Text]:
    return [Text(line, style=pal.CODE_TEXT) for line in source.split("\n")]


# -------------------------------------------------------------------- renderer
@dataclass
class _Cached:
    width: int
    theme: str
    blocks: list[tuple[str, str, list[Text]]]
    lines: int = 0


class MarkdownRenderer:
    """Parse markdown into logical ``Text`` lines, reusing closed blocks."""

    def __init__(self) -> None:
        self._parts: dict[str, _Cached] = {}
        self._lines = 0
        self.blocks_rendered = 0
        """How many blocks went through a parser (test/debug counter)."""

    # -- public ----------------------------------------------------------
    def render(self, key: str, text: str, width: int, console: Console) -> list[Text]:
        width = max(8, width)
        blocks = split_blocks(text)
        cached = self._parts.get(key)
        rendered: list[tuple[str, str, list[Text]]] = []
        reuse = 0
        if cached is not None and cached.width == width and cached.theme == pal.active().name:
            old = cached.blocks
            # Everything but the trailing (open) block can be reused verbatim.
            limit = min(len(old), max(0, len(blocks) - 1))
            while (
                reuse < limit
                and old[reuse][0] == blocks[reuse].kind
                and old[reuse][1] == blocks[reuse].source
            ):
                reuse += 1
            rendered = [
                (kind, source, [line.copy() for line in lines])
                for kind, source, lines in old[:reuse]
            ]
        for block in blocks[reuse:]:
            rendered.append((block.kind, block.source, self._render_block(block, width, console)))
        previous = self._parts.get(key)
        if previous is not None:
            self._lines -= previous.lines
        count = sum(len(lines) for _, _, lines in rendered)
        self._parts[key] = _Cached(width, pal.active().name, rendered, count)
        self._lines += count
        self._trim()
        out: list[Text] = []
        for index, (_, _, lines) in enumerate(rendered):
            if index:
                out.append(Text(""))
            out.extend(lines)
        return out

    def _trim(self) -> None:
        """Evict oldest entries; the transcript keeps heights, not lines."""

        while self._parts and (self._lines > _MAX_LINES or len(self._parts) > _MAX_PARTS):
            oldest = next(iter(self._parts))
            if len(self._parts) == 1:
                break
            stale = self._parts.pop(oldest)
            self._lines -= stale.lines

    def forget(self, key: str) -> None:
        stale = self._parts.pop(key, None)
        if stale is not None:
            self._lines -= stale.lines

    def clear(self) -> None:
        self._parts.clear()
        self._lines = 0

    # -- internals -------------------------------------------------------
    def _render_block(self, block: MdBlock, width: int, console: Console) -> list[Text]:
        self.blocks_rendered += 1
        if block.kind == "code":
            return self._code_lines(block, width, console)
        return self._markdown_lines(block.source, width, console)

    def _markdown_lines(self, source: str, width: int, console: Console) -> list[Text]:
        options = console.options.update(max_width=width, min_width=1)
        segments = console.render_lines(ArchiveMarkdown(source), options=options, pad=False)
        lines: list[Text] = []
        for line in segments:
            text = Text()
            for segment in line:
                if segment.text:
                    text.append(segment.text, style=segment.style)
            if text.plain.startswith("▌"):
                # Paragraphs carry their own colour, which would beat the
                # block-quote style; restyle the body explicitly.
                text.stylize(f"italic {pal.DIM}", 2)
            lines.append(text)
        while lines and not lines[-1].plain.strip():
            lines.pop()
        return lines

    def _code_lines(self, block: MdBlock, width: int, console: Console) -> list[Text]:
        lang, body = _fence_body(block.source)
        parsed = highlight(body, lang) if block.closed else _plain(body)
        out: list[Text] = []
        for line in parsed or [Text()]:
            row = Text()
            row.append("│ ", style=pal.EDGE)
            row.append_text(line)
            for chunk in row.wrap(console, width) or [row]:
                chunk.style = f"on {pal.PANEL}"
                padding = width - chunk.cell_len - 1
                if padding > 0:
                    chunk.append(" " * padding)
                out.append(chunk)
        return out


RENDERER = MarkdownRenderer()
"""Process-wide cache; part ids are unique, so sharing is safe."""


__all__ = [
    "ArchiveMarkdown",
    "MarkdownRenderer",
    "MdBlock",
    "RENDERER",
    "highlight",
    "split_blocks",
]
