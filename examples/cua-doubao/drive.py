#!/usr/bin/env python3
"""drive.py — feasibility spike: drive the Doubao desktop client (Chromium) with a
*window-scoped* screenshot + Vision-OCR feedback loop, using `nini-cu` for input.

WHAT THIS MEASURES
  How brittle "look at pixels, click, read pixels" is against a closed desktop chat
  client that offers no AX tree, no CLI and no MCP endpoint.

HARD LIMITS OF THE APPROACH (by design of the tools available):
  * no usable AX tree      -> targets are found by pixel coordinates (AX is *tried* first)
  * no OCR inside nini-cu  -> we shell out to the Vision helper built by build.sh
  * no element identity    -> the reply is asserted by *content*, never by stability

WHY THE SEMANTICS CHANGED (2026-12-11)
  The first pass declared success when two consecutive OCR reads were identical. A
  static page satisfies that trivially, and an OCR read of the *whole screen* could
  pick up a different app's window. Both produced false greens. Now:
    1. every frame is cropped to the Doubao window (`screencapture -R x,y,w,h`);
    2. the composer is focused (AX -> click) and the typed prompt must be read back
       from the window before Return is pressed;
    3. success requires a NEW text line (not in the pre-send baseline, not the echoed
       prompt) that contains the expected answer (`--expect`, default `只回复 X` -> X).

PHASES (each timed separately)
  preflight -> activate -> frontmost -> baseline -> new_chat -> focus+type -> send
  -> wait_for_answer -> report

USAGE
  python3 drive.py --prompt "只回复 ok" --expect ok --timeout 90
  python3 drive.py --prompt "只回复 ok" --no-window-scoped        # full-screen capture only
  python3 drive.py --dry-run                                      # preflight + windows only
  python3 drive.py --prompt x --screenshot-source 'cp /tmp/fx-a.png {out}'   # offline test seam

EXIT CODES (stable, used by the harness)
   0 success · 2 usage/environment · 10 no Screen Recording · 11 no Accessibility
   12 screen locked / not capturable · 13 OCR helper missing · 14 window not found
   15 input injection failed (prompt never showed up in the window) · 17 window not frontmost
   18 expected answer never appeared as a NEW line before timeout
   16 is retired (was "reply never stabilised"); it is no longer emitted.
"""

from __future__ import annotations

import argparse
import json
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_CU = Path.home() / ".nini/computer-use/bin/nini-cu"
DEFAULT_APP = "Doubao"
APP_HINTS = ("doubao", "豆包")

# Candidate argument spellings for each nini-cu subcommand. The helper's CLI is
# undocumented (`--help` is rejected, and permission checks fire before argument
# validation), so we probe: first form that does not answer `bad_arguments` wins,
# and the winning form is cached for the rest of the run.
ARG_FORMS = {
    "permissions": [[]],
    "windows": [[]],
    "frontmost": [[]],
    "position": [[]],
    "type": [["--text", "{text}"], ["--string", "{text}"], ["{text}"]],
    "key": [["--combo", "{combo}"], ["--keys", "{combo}"], ["{combo}"]],
    "click": [["--x", "{x}", "--y", "{y}"], ["{x}", "{y}"]],
    "move": [["--x", "{x}", "--y", "{y}"], ["{x}", "{y}"]],
    "screenshot": [["--out", "{out}"]],
}

BLOCKED_CODES = {
    "10": "Screen Recording permission missing (cannot screenshot / read window titles)",
    "11": "Accessibility permission missing (cannot move/click/type/scroll)",
    "12": "screen is locked or not capturable",
    "13": "OCR helper not built (`./build.sh`)",
    "14": "Doubao window not found",
    "15": "input injection failed (the prompt never appeared inside the window)",
    "16": "(retired) reply never stabilised before timeout — superseded by 18",
    "17": "Doubao window is not frontmost",
    "18": "expected answer never appeared as a new line before the timeout",
}

# Where the chat column starts inside the window, as a fraction of window width.
# Used to reject sidebar chrome (chat titles, nav labels) that happen to contain the
# expected token — `TikTok开发者赚钱方法` contains "ok".
DEFAULT_CHAT_LEFT = 0.20
# Where to click to focus the composer, as window-relative fractions. Measured on the
# 1460x868 Doubao window (2026-12-11): the composer pill spans x 0.20..0.65,
# y 0.77..0.90. Tried in order until the prompt reads back from the window.
COMPOSER_FRACTIONS = [(0.42, 0.885), (0.30, 0.885), (0.42, 0.90)]


class SpikeError(Exception):
    def __init__(self, code: int, msg: str, detail: dict | None = None):
        super().__init__(msg)
        self.code = code
        self.msg = msg
        self.detail = detail or {}


# ---------------------------------------------------------------- timing


@dataclass
class Phase:
    name: str
    t0: float = field(default_factory=time.perf_counter)
    ms: float = 0.0
    note: str = ""

    def end(self, note: str = "") -> Phase:
        self.ms = (time.perf_counter() - self.t0) * 1000
        self.note = note
        return self


def log(msg: str) -> None:
    print(f"[drive] {msg}", file=sys.stderr, flush=True)


# ---------------------------------------------------------------- nini-cu adapter


class Cu:
    """Thin adapter over nini-cu with argument-form probing and cached winners."""

    def __init__(self, binary: Path):
        self.binary = str(binary)
        self._form: dict[str, list[str]] = {}
        self.calls = 0

    def _exec(self, argv: list[str]) -> tuple[int, str, str]:
        self.calls += 1
        p = subprocess.run([self.binary, *argv], capture_output=True, text=True, timeout=120)
        return p.returncode, p.stdout, p.stderr

    def run(self, sub: str, **kw) -> dict:
        """Invoke `nini-cu <sub>` trying candidate argument forms; return parsed JSON."""
        forms = [self._form[sub]] if sub in self._form else ARG_FORMS[sub]
        last: tuple[int, str, str] | None = None
        for form in forms:
            argv = [sub] + [t.format(**kw) for t in form]
            code, out, err = self._exec(argv)
            last = (code, out, err)
            blob = (out or "") + (err or "")
            if "bad_arguments" in blob and sub not in self._form:
                continue  # wrong spelling for this subcommand — try the next form
            self._form[sub] = form
            return self._parse(sub, code, out, err)
        assert last is not None
        return self._parse(sub, *last)

    @staticmethod
    def _parse(sub: str, code: int, out: str, err: str) -> dict:
        blob = (out or "").strip()
        data: dict = {}
        try:
            data = json.loads(blob) if blob.startswith("{") else {}
        except json.JSONDecodeError:
            data = {}
        if not data and err.strip().startswith("{"):
            try:
                data = json.loads(err.strip())
            except json.JSONDecodeError:
                data = {}

        if code == 0 and data.get("ok", True):
            return data

        text = f"{blob}\n{err}".lower()
        if "screen recording" in text:
            raise SpikeError(10, "nini-cu: Screen Recording permission is required", {"sub": sub})
        if "accessibility" in text:
            raise SpikeError(11, "nini-cu: Accessibility permission is required", {"sub": sub})
        raise SpikeError(
            15,
            f"nini-cu {sub} failed (exit {code})",
            {"sub": sub, "stdout": blob, "stderr": err.strip(), "parsed": data},
        )

    # -- typed helpers -------------------------------------------------
    def windows(self) -> list[dict]:
        data = self.run("windows")
        return extract_windows(data)

    def frontmost(self) -> dict:
        return self.run("frontmost")

    def screenshot(self, out: Path) -> dict:
        return self.run("screenshot", out=str(out))

    def type_text(self, text: str) -> None:
        self.run("type", text=text)

    def press(self, combo: str) -> None:
        self.run("key", combo=combo)

    def click(self, x: int, y: int) -> None:
        self.run("click", x=x, y=y)


def extract_windows(data: dict) -> list[dict]:
    """Tolerantly pull window records out of whatever `nini-cu windows` returns."""
    for key in ("windows", "items", "apps", "data", "results"):
        seq = data.get(key)
        if isinstance(seq, list):
            out = []
            for w in seq:
                if not isinstance(w, dict):
                    continue
                b = w.get("bounds") or w.get("frame") or w.get("rect") or {}
                out.append(
                    {
                        "app": str(w.get("app") or w.get("owner") or w.get("name") or ""),
                        "title": str(w.get("title") or w.get("window_title") or ""),
                        "bundle_id": str(w.get("bundle_id") or w.get("bundleId") or ""),
                        "pid": w.get("pid"),
                        "bounds": {
                            "x": b.get("x"),
                            "y": b.get("y"),
                            "w": b.get("w", b.get("width")),
                            "h": b.get("h", b.get("height")),
                        },
                        "raw": w,
                    }
                )
            return out
    if isinstance(data, list):
        return extract_windows({"windows": data})
    return []


def is_doubao(win: dict) -> bool:
    hay = " ".join(str(win.get(k, "")) for k in ("app", "title", "bundle_id")).lower()
    return any(h in hay for h in APP_HINTS)


def find_doubao(wins: list[dict]) -> dict | None:
    """Pick the largest Doubao window: a second window (or a tooltip) must not win."""
    cands = [w for w in wins if is_doubao(w) and (w["bounds"].get("w") or 0) > 200]
    if not cands:
        return None
    return max(cands, key=lambda w: (w["bounds"].get("w") or 0) * (w["bounds"].get("h") or 0))


# ---------------------------------------------------------------- OCR


class Ocr:
    def __init__(self, binary: Path):
        self.binary = str(binary)

    def read(self, png: Path) -> tuple[list[dict], int]:
        """Return (lines, ms). Each line: text/confidence/x/y/w/h (normalized, top-left)."""
        t0 = time.perf_counter()
        p = subprocess.run(
            [self.binary, str(png), "--json"], capture_output=True, text=True, timeout=120
        )
        ms = (time.perf_counter() - t0) * 1000
        if p.returncode != 0:
            raise SpikeError(
                13, f"OCR helper failed (exit {p.returncode})", {"stderr": p.stderr.strip()}
            )
        try:
            data = json.loads(p.stdout)
        except json.JSONDecodeError:
            raise SpikeError(
                13, "OCR helper returned non-JSON", {"stdout": p.stdout[:400]}
            ) from None
        lines = []
        for ln in data.get("lines", []):
            lines.append(
                {
                    "text": str(ln.get("text", "")),
                    "confidence": ln.get("confidence"),
                    "x": float(ln.get("x", 0.0)),
                    "y": float(ln.get("y", 0.0)),
                    "w": float(ln.get("w", 0.0)),
                    "h": float(ln.get("h", 0.0)),
                }
            )
        return lines, int(ms)


def norm_line(text: str) -> str:
    """Collapse whitespace so OCR jitter (spacing/punctuation churn) does not defeat
    comparisons. Line order is preserved by the caller."""
    return re.sub(r"\s+", " ", text).strip()


def norm(lines: list[dict]) -> str:
    return "\n".join(ln for ln in (norm_line(line["text"]) for line in lines) if ln)


# ---------------------------------------------------------------- frames / capture


@dataclass
class Frame:
    png: Path
    lines: list[dict]
    ms: int
    px: tuple[int, int]
    scoped: bool

    @property
    def text(self) -> str:
        return norm(self.lines)


def png_size(p: Path) -> tuple[int, int]:
    try:
        head = p.read_bytes()[:33]
        return int.from_bytes(head[16:20], "big"), int.from_bytes(head[20:24], "big")
    except Exception:  # noqa: BLE001 - diagnostics only
        return (0, 0)


class Source:
    """Where frames come from.

    `native` uses `screencapture -R <window bounds>` so OCR only ever sees the Doubao
    window; if that fails (TCC on the capturing process, odd display state) it falls
    back to the full-screen `nini-cu screenshot` and marks the frame unscoped.
    `cmd` is the offline test seam (no desktop required).
    """

    def __init__(
        self,
        cu: Cu | None,
        cmd: str | None,
        tmpdir: Path,
        ocr: Ocr | None = None,
        bounds: dict | None = None,
        scoped: bool = True,
        scale: int = 1,
    ):
        self.cu = cu
        self.cmd = cmd
        self.ocr = ocr
        self.tmpdir = tmpdir
        self.bounds = bounds
        self.scoped = scoped and bounds is not None and not cmd
        self.scale = scale
        self.n = 0
        self.shot_ms: list[int] = []
        self.px: list[tuple[int, int]] = []
        self.scope_fallbacks = 0

    def grab(self) -> Frame:
        assert self.ocr is not None
        self.n += 1
        out = self.tmpdir / f"frame-{self.n:03d}.png"
        t0 = time.perf_counter()
        scoped_ok = False
        if self.cmd:
            subprocess.run(
                shlex.split(self.cmd.format(out=str(out))),
                check=True,
                capture_output=True,
                text=True,
                timeout=60,
            )
        elif self.scoped and self.bounds:
            scoped_ok = self._capture_region(out)
            if not scoped_ok:
                self.scope_fallbacks += 1
                log("scoped capture failed — falling back to full-screen nini-cu screenshot")
                assert self.cu is not None
                self.cu.screenshot(out)
        else:
            assert self.cu is not None
            self.cu.screenshot(out)
        self.shot_ms.append(int((time.perf_counter() - t0) * 1000))
        if not out.exists() or out.stat().st_size == 0:
            raise SpikeError(15, "screenshot produced no file", {"path": str(out)})
        px = png_size(out)
        self.px.append(px)
        lines, ms = self.ocr.read(out)
        return Frame(png=out, lines=lines, ms=ms, px=px, scoped=scoped_ok)

    def _capture_region(self, out: Path) -> bool:
        b = self.bounds or {}
        x, y = int(b.get("x") or 0), int(b.get("y") or 0)
        w, h = int(b.get("w") or 0), int(b.get("h") or 0)
        if w < 50 or h < 50:
            return False
        p = subprocess.run(
            ["screencapture", "-x", "-R", f"{x},{y},{w},{h}", str(out)],
            capture_output=True,
            text=True,
            timeout=60,
        )
        if p.returncode != 0 or not out.exists() or out.stat().st_size == 0:
            log(f"screencapture -R {x},{y},{w},{h} failed: {p.stderr.strip()}")
            return False
        return True


# ---------------------------------------------------------------- preflight


def preflight(cu: Cu, ocr: Ocr, allow_locked: bool, offline: bool = False) -> dict:
    """Fail fast and precisely: the caller must be able to tell WHICH capability is missing."""
    facts: dict = {"offline": offline}
    if offline:
        return facts

    data = cu.run("permissions")
    facts["permissions"] = data
    sr = bool(data.get("screen_recording"))
    ax = bool(data.get("accessibility"))
    facts["screen_recording"] = sr
    facts["accessibility"] = ax
    if not sr:
        raise SpikeError(10, BLOCKED_CODES["10"], {"permissions": data})
    if not ax:
        raise SpikeError(11, BLOCKED_CODES["11"], {"permissions": data})

    locked = screen_locked()
    facts["screen_locked"] = locked
    if locked and not allow_locked:
        raise SpikeError(12, BLOCKED_CODES["12"], {"screen_locked": True})

    probe = Path(tempfile.mkdtemp(prefix="cua-probe-")) / "probe.png"
    try:
        shot = cu.screenshot(probe)
        facts["display"] = {
            "w": shot.get("width"),
            "h": shot.get("height"),
            "scale": shot.get("scale", 1),
            "display": shot.get("display", 0),
        }
        facts["probe_png_bytes"] = probe.stat().st_size
        lines, ms = ocr.read(probe)
        facts["probe_ocr_chars"] = len(norm(lines))
        facts["probe_ocr_ms"] = ms
    except SpikeError:
        raise
    except Exception as e:  # noqa: BLE001 - probe is diagnostic only
        facts["probe_error"] = repr(e)
    finally:
        shutil.rmtree(probe.parent, ignore_errors=True)

    # OCR works only if it can read *something*; a blank frame means the capture is wrong,
    # not that the pipeline is fine.
    if facts.get("probe_ocr_chars", 0) == 0:
        raise SpikeError(
            12, "screenshot captured but OCR found no text (blank/locked frame?)", facts
        )
    return facts


def screen_locked() -> bool:
    try:
        p = subprocess.run(
            ["ioreg", "-n", "Root", "-d1"], capture_output=True, text=True, timeout=20
        )
        return 'CGSSessionScreenIsLocked"=Yes' in p.stdout.replace(" ", "")
    except Exception:  # noqa: BLE001
        return False


# ---------------------------------------------------------------- window placement


def main_display_logical(facts: dict) -> tuple[int, int]:
    d = facts.get("display") or {}
    scale = int(d.get("scale") or 1) or 1
    w = int(d.get("w") or 0) // scale
    h = int(d.get("h") or 0) // scale
    return (w or 1470, h or 956)


def outside_main(win: dict, main: tuple[int, int]) -> bool:
    b = win["bounds"]
    x, y = int(b.get("x") or 0), int(b.get("y") or 0)
    w, h = int(b.get("w") or 0), int(b.get("h") or 0)
    mw, mh = main
    # A window sitting entirely inside the main display is fine. Anything that pokes
    # out (e.g. x=2147 on a 1470-wide main display) must be brought back: a human has
    # to be able to look at what the robot is doing.
    return x < 0 or y < 0 or x + w > mw or y + h > mh


def ax_move_window(proc: str, pos: tuple[int, int], size: tuple[int, int]) -> dict:
    """Ask System Events (AX) to move/resize the app's front window. Best effort."""
    script = f'''
tell application "System Events"
  tell process "{proc}"
    try
      set position of window 1 to {{{pos[0]}, {pos[1]}}}
      set size of window 1 to {{{size[0]}, {size[1]}}}
      return "ok " & (position of window 1 as string) & " " & (size of window 1 as string)
    on error errMsg number errNum
      return "error " & errNum & ": " & errMsg
    end try
  end tell
end tell
'''
    return _osascript(script)


def _osascript(script: str, timeout: int = 12) -> dict:
    try:
        p = subprocess.run(
            ["osascript", "-e", script], capture_output=True, text=True, timeout=timeout
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "osascript timeout"}
    out = (p.stdout or "").strip()
    err = (p.stderr or "").strip()
    if p.returncode != 0:
        return {"ok": False, "error": err or f"osascript exit {p.returncode}"}
    return {"ok": not out.startswith("error"), "stdout": out}


def place_window(cu: Cu, target: dict, facts: dict) -> dict:
    """Keep the Doubao window fully on the main display; returns the (re-read) target."""
    main = main_display_logical(facts)
    facts["main_display_logical"] = list(main)
    moved = {"needed": outside_main(target, main), "moved": False}
    if moved["needed"]:
        mw, mh = main
        # 0,28 + (mw-10, mh-88) keeps the title bar reachable and the window inside.
        pos, size = (0, 28), (max(900, mw - 10), max(600, mh - 88))
        proc = target["app"] or "豆包"
        res = ax_move_window(proc, pos, size)
        moved["ax"] = res
        time.sleep(0.7)
        wins = cu.windows()
        re_target = find_doubao(wins)
        if re_target:
            target = re_target
            moved["moved"] = not outside_main(target, main)
        else:
            moved["error"] = "window disappeared after move"
        moved["bounds_after"] = target["bounds"]
    facts["window_placement"] = moved
    return target


# ---------------------------------------------------------------- composer focus


def ax_text_area(proc: str) -> dict:
    """Try AX for a text area (Chromium usually exposes none without VoiceOver)."""
    script = f'''
tell application "System Events"
  tell process "{proc}"
    try
      set els to entire contents of window 1
    on error errMsg number errNum
      return "error " & errNum & ": " & errMsg
    end try
    repeat with e in els
      try
        if role of e is "AXTextArea" then
          try
            set focused of e to true
          end try
          return "found " & (value of e as string)
        end if
      end try
    end repeat
    return "none"
  end tell
end tell
'''
    res = _osascript(script, timeout=15)
    out = res.get("stdout") or res.get("error") or ""
    return {"found": out.startswith("found"), "stdout": out[:400]}


def composer_point(bounds: dict, frac: tuple[float, float]) -> tuple[int, int]:
    return (
        int((bounds.get("x") or 0) + frac[0] * (bounds.get("w") or 0)),
        int((bounds.get("y") or 0) + frac[1] * (bounds.get("h") or 0)),
    )


def composer_band_text(frame: Frame, band_from: float = 0.70) -> str:
    return " ".join(
        norm_line(line["text"])
        for line in frame.lines
        if (line["y"] + line["h"] / 2.0) >= band_from
    )


def band_lines(frame: Frame, band_from: float = 0.70) -> list[dict]:
    return [line for line in frame.lines if (line["y"] + line["h"] / 2.0) >= band_from]


def prompt_in_composer(frame: Frame, base_band: list[dict], prompt_norm: str) -> tuple[bool, str]:
    """Did the prompt actually land in the input area at the bottom of the window?

    Only counts text that is NEW in the bottom band relative to the pre-typing frame:
    the sidebar keeps old chat titles around (one of them is literally `只回复 ok`), and
    a plain "does the string appear" test would be satisfied by the sidebar alone.
    """
    band = composer_band_text(frame)
    cands = new_lines(band_lines(frame), Counter(norm_line(line["text"]) for line in base_band))
    for ln in cands:
        key = ln["norm"]
        if prompt_norm and prompt_norm in key:
            return True, key
        if prompt_norm and re.sub(r"\s+", "", prompt_norm) in re.sub(r"\s+", "", key):
            return True, key
    return False, band


# ---------------------------------------------------------------- answer assertion


def expect_regex(expect: str) -> re.Pattern:
    """ASCII answers must match on token boundaries: "ok" must not match "TikTok"."""
    esc = re.escape(expect)
    if expect and expect[0].isascii() and expect[0].isalnum():
        return re.compile(rf"(?<![0-9A-Za-z]){esc}(?![0-9A-Za-z])", re.IGNORECASE)
    return re.compile(esc)


def derive_expect(prompt: str) -> str | None:
    """`只回复 ok` -> `ok`; `只回复: 42` -> `42`."""
    m = re.search(r"只回复\s*[:：]?\s*([^\s，。,．.！!？?]+)", prompt)
    return m.group(1) if m else None


def new_lines(lines: list[dict], baseline: Counter) -> list[dict]:
    """Multiset difference vs the pre-send baseline, in reading order.

    Multiset (not set) so a *second* identical reply in the same chat still counts,
    and so a chat title in the sidebar does not mask a reply with the same text.
    """
    remaining = Counter(baseline)
    out = []
    for ln in lines:
        key = norm_line(ln["text"])
        if not key:
            continue
        if remaining.get(key, 0) > 0:
            remaining[key] -= 1
            continue
        out.append({**ln, "norm": key, "key": key})
    return out


def pick_answer(
    candidates: list[dict],
    prompt_norm: str,
    rx: re.Pattern,
    chat_left: float,
    scoped: bool,
) -> dict | None:
    for ln in candidates:
        key = ln["norm"]
        # The echoed user turn is not the answer, even though it contains the token.
        if prompt_norm and prompt_norm in key:
            continue
        if not rx.search(key):
            continue
        # Geometry guard: sidebar chat titles / nav labels live left of the chat column
        # and are where "TikTok" style false positives come from.
        if scoped and ln["x"] < chat_left:
            continue
        return ln
    return None


# ---------------------------------------------------------------- driver state


@dataclass
class Result:
    ok: bool
    phase_ms: dict
    polls: int = 0
    first_text: str = ""
    final_text: str = ""
    changed: bool = False
    stable_hits: int = 0
    ocr_ms: list = field(default_factory=list)
    shot_ms: list = field(default_factory=list)
    shot_px: list = field(default_factory=list)
    cu_calls: int = 0
    new_lines: list = field(default_factory=list)
    input_evidence: dict = field(default_factory=dict)
    reply_evidence: dict = field(default_factory=dict)
    error: dict | None = None
    facts: dict = field(default_factory=dict)


def wait_for_answer(
    src: Source,
    timeout: float,
    interval: float,
    baseline_lines: list[dict],
    prompt_norm: str,
    expect: str,
    chat_left: float,
    scoped: bool,
) -> Result:
    """Poll until a NEW line carrying the expected answer appears, or timeout.

    No stability heuristic: a static page never satisfies this, and a mid-stream
    pause no longer looks like completion.
    """
    res = Result(ok=False, phase_ms={})
    rx = expect_regex(expect)
    base = Counter(norm_line(line["text"]) for line in baseline_lines if norm_line(line["text"]))
    t0 = time.perf_counter()
    first_text: str | None = None
    prev_text: str | None = None
    seen_fields: set[str] = set()
    while True:
        frame = src.grab()
        res.polls += 1
        res.ocr_ms.append(frame.ms)
        res.shot_px.append(list(frame.px))
        text = frame.text
        if first_text is None:
            first_text = text
        if prev_text is not None and text == prev_text:
            res.stable_hits += 1
        prev_text = text

        cands = new_lines(frame.lines, base)
        for ln in cands:
            if ln["key"] not in seen_fields:
                seen_fields.add(ln["key"])
                res.new_lines.append(
                    {
                        "text": ln["text"],
                        "norm": ln["key"],
                        "x": round(ln["x"], 4),
                        "y": round(ln["y"], 4),
                        "poll": res.polls,
                    }
                )
        hit = pick_answer(cands, prompt_norm, rx, chat_left, scoped)
        if hit:
            log(f"answer line seen at poll {res.polls}: {hit['text']!r}")
            # One settle frame: the line must still be there (guards against a
            # transient repaint being counted as a reply).
            time.sleep(interval)
            frame2 = src.grab()
            res.polls += 1
            res.ocr_ms.append(frame2.ms)
            res.shot_px.append(list(frame2.px))
            hit2 = pick_answer(new_lines(frame2.lines, base), prompt_norm, rx, chat_left, scoped)
            if hit2:
                res.ok = True
                res.changed = True
                res.first_text = first_text or ""
                res.final_text = frame2.text
                res.reply_evidence = {
                    "matched_text": hit["text"],
                    "matched_norm": hit["key"],
                    "matched_poll": res.polls,
                    "persisted": True,
                    "bbox": {k: round(hit[k], 4) for k in ("x", "y", "w", "h")},
                    "persisted_text": hit2["text"],
                }
                break
            log("match was transient (gone on the next frame) — keep polling")
            prev_text = frame2.text
            if time.perf_counter() - t0 >= timeout:
                res.first_text = first_text or ""
                res.final_text = frame2.text
                break
            continue

        if time.perf_counter() - t0 >= timeout:
            res.first_text = first_text or ""
            res.final_text = frame.text
            res.changed = bool(res.new_lines)
            break
        time.sleep(interval)

    res.phase_ms["wait"] = (time.perf_counter() - t0) * 1000
    res.shot_ms = list(src.shot_ms)
    return res


# ---------------------------------------------------------------- phases that need the desktop


def focus_and_type(
    cu: Cu, src: Source, target: dict, args, facts: dict, base: Frame
) -> tuple[dict, Frame]:
    """Put the caret in the composer, type the prompt, and prove it landed.

    Order: AX (`AXTextArea` -> set focused) first, then coordinate clicks at
    COMPOSER_FRACTIONS. Each attempt is verified by reading the prompt back out of
    the window's bottom band, so a click that silently missed cannot pass.
    """
    ev: dict = {"attempts": [], "prompt_seen": False, "prompt_norm": norm_line(args.prompt)}
    prompt_norm = ev["prompt_norm"]
    base_band = band_lines(base)
    assert src.ocr is not None

    def attempt_ax() -> None:
        info = ax_text_area(target["app"] or "豆包")
        ev["attempts"].append({"method": "ax", "result": info})
        if not info["found"]:
            return
        cu.type_text(args.prompt)

    def attempt_click(frac: tuple[float, float]) -> None:
        x, y = composer_point(target["bounds"], frac)
        cu.click(x, y)
        time.sleep(0.35)
        ev["attempts"].append({"method": "click", "point": [x, y], "frac": list(frac)})
        cu.type_text(args.prompt)

    plan: list = []
    if args.ax_focus:
        plan.append(("ax", None))
    plan += [("click", f) for f in args.composer_fractions]

    for method, frac in plan:
        if method == "ax":
            attempt_ax()
            if not ev["attempts"][-1]["result"].get("found"):
                continue  # nothing to verify — fall through to a click attempt
        else:
            attempt_click(frac)
        time.sleep(args.type_settle)
        frame = src.grab()
        ok, band = prompt_in_composer(frame, base_band, prompt_norm)
        ev["attempts"][-1]["prompt_seen"] = ok
        ev["attempts"][-1]["band_snippet"] = band[-300:]
        if ok:
            ev["prompt_seen"] = True
            ev["method"] = method
            ev["band_snippet"] = band[-300:]
            ev["click_point"] = ev["attempts"][-1].get("point")
            if band:
                ev["composer_line"] = next(
                    (
                        line["text"]
                        for line in frame.lines
                        if prompt_norm in norm_line(line["text"])
                        or prompt_norm.replace(" ", "") in norm_line(line["text"]).replace(" ", "")
                    ),
                    "",
                )
            log(f"composer focused via {method}; prompt read back from the window")
            return ev, frame
        # clear whatever landed in the wrong place before the next attempt
        log(f"prompt not visible after {method} attempt — clearing and retrying")
        cu.press("cmd+a")
        cu.press("delete")
        time.sleep(0.3)

    ev["error"] = "prompt never appeared inside the Doubao window"
    raise SpikeError(15, BLOCKED_CODES["15"], ev)


# ---------------------------------------------------------------- main


def main() -> int:
    ap = argparse.ArgumentParser(description="CUA spike driver for the Doubao desktop client")
    ap.add_argument("--prompt", default="只回复 ok")
    ap.add_argument(
        "--expect",
        default=None,
        help="answer the reply must contain; default: the X of `只回复 X` in --prompt",
    )
    ap.add_argument("--timeout", type=float, default=90, help="seconds to wait for the answer")
    ap.add_argument("--interval", type=float, default=1.0, help="poll interval in seconds")
    ap.add_argument("--app", default=DEFAULT_APP)
    ap.add_argument("--cu", default=str(DEFAULT_CU))
    ap.add_argument("--ocr", default=str(HERE / "build/ocr"))
    ap.add_argument("--config", default=str(HERE / "coords.json"))
    ap.add_argument("--new-chat-key", default="cmd+n")
    ap.add_argument("--send-key", default="return")
    ap.add_argument(
        "--window-scoped",
        dest="window_scoped",
        action="store_true",
        default=True,
        help="crop every frame to the Doubao window with `screencapture -R` (default)",
    )
    ap.add_argument(
        "--no-window-scoped",
        dest="window_scoped",
        action="store_false",
        help="capture the whole screen instead (diagnostic only — lets other apps leak in)",
    )
    ap.add_argument(
        "--chat-left",
        type=float,
        default=DEFAULT_CHAT_LEFT,
        help="fraction of window width where the chat column starts (sidebar filter)",
    )
    ap.add_argument("--composer-rx", type=float, default=None, help="override composer click rx")
    ap.add_argument("--composer-ry", type=float, default=None, help="override composer click ry")
    ap.add_argument("--ax-focus", dest="ax_focus", action="store_true", default=True)
    ap.add_argument("--no-ax-focus", dest="ax_focus", action="store_false")
    ap.add_argument(
        "--type-settle", type=float, default=0.8, help="seconds after typing before OCR"
    )
    ap.add_argument(
        "--allow-click-fallback",
        action="store_true",
        help="permit the coordinate-based new-chat fallback (blind clicking)",
    )
    ap.add_argument("--dry-run", action="store_true", help="preflight + window discovery only")
    ap.add_argument(
        "--allow-locked", action="store_true", help="continue even if the screen is locked"
    )
    ap.add_argument(
        "--screenshot-source",
        default=None,
        help="offline test seam: shell command producing a PNG at {out}",
    )
    ap.add_argument("--json-out", default=None)
    args = ap.parse_args()

    # --expect: explicit wins, otherwise derive from the prompt. Refuse to run with no
    # assertion at all — "anything changed" is exactly the false-green we are removing.
    if args.expect:
        expect, expect_source = args.expect, "cli"
    else:
        derived = derive_expect(args.prompt)
        if not derived:
            print(
                "drive.py: cannot derive an expected answer from --prompt; pass --expect <text>",
                file=sys.stderr,
            )
            return 2
        expect, expect_source = derived, "prompt"
    if args.composer_rx is not None or args.composer_ry is not None:
        args.composer_fractions = [
            (
                args.composer_rx if args.composer_rx is not None else 0.42,
                args.composer_ry if args.composer_ry is not None else 0.885,
            )
        ]
    else:
        args.composer_fractions = list(COMPOSER_FRACTIONS)

    phases: list[Phase] = []
    result = Result(ok=False, phase_ms={})
    facts: dict = {
        "prompt": args.prompt,
        "expect": expect,
        "expect_source": expect_source,
        "timeout_s": args.timeout,
        "interval_s": args.interval,
        "window_scoped_requested": args.window_scoped,
    }
    started = time.time()
    offline = bool(args.screenshot_source)

    try:
        cu_path = Path(args.cu)
        if not cu_path.exists():
            raise SpikeError(2, f"nini-cu not found at {cu_path}", {})
        ocr_path = Path(args.ocr)
        if not ocr_path.exists():
            raise SpikeError(13, f"OCR helper not found at {ocr_path} — run ./build.sh", {})

        cu = Cu(cu_path)
        ocr = Ocr(ocr_path)

        # ---- phase 1: preflight ------------------------------------------------
        p = Phase("preflight")
        facts.update(preflight(cu, ocr, args.allow_locked, offline=offline))
        phases.append(p.end("Screen Recording + Accessibility + unlock + OCR probe"))
        log(
            f"preflight ok: screen_recording={facts.get('screen_recording')} "
            f"accessibility={facts.get('accessibility')} locked={facts.get('screen_locked')}"
        )

        # ---- phase 2: activate / locate window ---------------------------------
        p = Phase("activate")
        if offline:
            target = {
                "app": "Doubao",
                "title": "(offline seam)",
                "bundle_id": "",
                "bounds": {"x": 0, "y": 0, "w": 1200, "h": 800},
                "raw": {},
            }
            wins = [target]
        else:
            subprocess.run(["open", "-a", args.app], check=False, capture_output=True, timeout=30)
            wins = []
            target = None
            deadline = time.time() + 15
            while time.time() < deadline:
                wins = cu.windows()
                target = find_doubao(wins)
                if target:
                    break
                time.sleep(0.5)
            if target is None:
                seen = [f"{w['app']} | {w['title']}" for w in wins][:20]
                raise SpikeError(14, BLOCKED_CODES["14"], {"windows_seen": seen})
            target = place_window(cu, target, facts)
        facts["window"] = {
            "app": target["app"],
            "title": target["title"],
            "bundle_id": target["bundle_id"],
            "bounds": target["bounds"],
            "pid": target.get("pid"),
        }
        phases.append(p.end(f"window {target['bounds']}"))
        log(f"window: {target['app']} | {target['title']} {target['bounds']}")

        if args.dry_run:
            result.ok = True
            result.phase_ms = {ph.name: round(ph.ms, 1) for ph in phases}
            result.facts = facts
            return emit(args, result, phases, facts, started, dry=True)

        # ---- phase 3: frontmost check -------------------------------------------
        # `open -a` is asynchronous; give the activation a couple of seconds and nudge it
        # via AX before declaring failure (a stale frontmost is a false blocker).
        p = Phase("frontmost")
        if offline:
            fm = {"app": "Doubao", "bundle_id": "(offline seam)"}
        else:
            fm = cu.frontmost()
            for attempt in range(6):
                bundle = str(fm.get("bundle_id") or "")
                if not target.get("bundle_id") or not bundle or bundle == target["bundle_id"]:
                    break
                if attempt == 2:
                    _osascript(
                        f'tell application "System Events" to set frontmost of process '
                        f'"{target["app"]}" to true',
                        timeout=8,
                    )
                time.sleep(0.5)
                fm = cu.frontmost()
        facts["frontmost"] = fm
        bundle = str(fm.get("bundle_id") or "")
        if not offline and target.get("bundle_id") and bundle and bundle != target["bundle_id"]:
            raise SpikeError(
                17, f"window is not frontmost (frontmost={fm.get('app')})", {"frontmost": fm}
            )
        phases.append(p.end(bundle))

        # ---- phase 4: capture source + baseline read ----------------------------
        tmpdir = Path(tempfile.mkdtemp(prefix="cua-spike-"))
        scale = int((facts.get("display") or {}).get("scale") or 1)
        src = Source(
            cu=None if offline else cu,
            cmd=args.screenshot_source,
            tmpdir=tmpdir,
            ocr=ocr,
            bounds=target["bounds"] if args.window_scoped else None,
            scoped=args.window_scoped,
            scale=scale,
        )
        facts["source_scoped"] = src.scoped
        facts["window_scoped"] = src.scoped
        p = Phase("baseline")
        base = src.grab()
        baseline_norm = base.text
        facts["baseline_ocr_ms"] = base.ms
        facts["baseline_chars"] = len(baseline_norm)
        facts["baseline_lines"] = len(base.lines)
        phases.append(p.end(f"{len(baseline_norm)} chars"))
        if not baseline_norm:
            raise SpikeError(
                12, "OCR read nothing from the client window — capture or focus is wrong", facts
            )

        # ---- phase 5: new chat ---------------------------------------------------
        p = Phase("new_chat")
        cfg = load_config(Path(args.config))
        how = "skipped"
        if not offline and args.new_chat_key:
            try:
                cu.press(args.new_chat_key)
                how = "shortcut"
            except SpikeError as e:
                how = "shortcut_failed"
                if not args.allow_click_fallback or "new_chat" not in cfg:
                    msg = f"new-chat shortcut failed and no click fallback allowed: {e.msg}"
                    raise SpikeError(15, msg, {"config_keys": sorted(cfg), **e.detail}) from e
                x, y = resolve_point(cfg["new_chat"], target["bounds"])
                how = "click"
                cu.click(x, y)
            time.sleep(0.6)
            # cmd+N may open a new window (or do nothing, as in Doubao 2026-12): re-read
            # so the capture rect always follows the live window.
            wins2 = cu.windows()
            re_target = find_doubao(wins2)
            if re_target and re_target["bounds"] != target["bounds"]:
                target = place_window(cu, re_target, facts)
                facts["window"] = {**facts["window"], "bounds": target["bounds"]}
                if src.scoped:
                    src.bounds = target["bounds"]
                how += "+window_rebound"
        phases.append(p.end(how))
        facts["new_chat_via"] = how

        # ---- phase 6: focus composer + type + verify ----------------------------
        p = Phase("focus_type")
        if offline:
            input_ev = {"skipped": "offline seam (no desktop input)", "prompt_seen": None}
            typed_frame = None
        else:
            input_ev, typed_frame = focus_and_type(cu, src, target, args, facts, base)
        result.input_evidence = input_ev
        phases.append(p.end(input_ev.get("method") or input_ev.get("skipped", "")))

        # ---- phase 7: send -------------------------------------------------------
        p = Phase("send")
        if not offline:
            cu.press(args.send_key)
        sent_at = time.time()
        phases.append(p.end(f"{len(args.prompt)} chars"))
        facts["sent_at_epoch"] = round(sent_at, 3)

        # ---- phase 8: wait for the expected answer -------------------------------
        p = Phase("wait_answer")
        # The baseline for "new line" is the frame captured *before* typing, so the
        # echoed user turn counts as new text — pick_answer drops it explicitly.
        result = wait_for_answer(
            src=src,
            timeout=args.timeout,
            interval=args.interval,
            baseline_lines=base.lines,
            prompt_norm=norm_line(args.prompt),
            expect=expect,
            chat_left=args.chat_left,
            scoped=src.scoped,
        )
        result.input_evidence = input_ev
        phases.append(p.end(f"{result.polls} polls"))
        result.cu_calls = cu.calls
        result.facts = facts
        result.phase_ms.update({ph.name: round(ph.ms, 1) for ph in phases})
        facts["scope_fallbacks"] = src.scope_fallbacks

        if not result.ok:
            msg = (
                f"expected {expect!r} never appeared as a new line inside the "
                f"{'window' if src.scoped else 'screen'} within {args.timeout}s "
                f"({result.polls} polls, {len(result.new_lines)} new lines seen)"
            )
            result.error = {
                "code": 18,
                "message": msg,
                "expected": expect,
                "new_lines": [line["text"] for line in result.new_lines][:10],
            }
            emit(args, result, phases, facts, started)
            return 18

        return emit(args, result, phases, facts, started)

    except SpikeError as e:
        result.error = {
            "code": e.code,
            "message": e.msg,
            "detail": e.detail,
            "hint": BLOCKED_CODES.get(str(e.code), ""),
        }
        result.facts = facts
        if not result.input_evidence:
            result.input_evidence = {}
        if isinstance(e.detail, dict) and "attempts" in e.detail and not result.input_evidence:
            result.input_evidence = e.detail
        result.phase_ms = {ph.name: round(ph.ms, 1) for ph in phases}
        emit(args, result, phases, facts, started)
        return e.code
    except subprocess.CalledProcessError as e:
        result.error = {"code": 2, "message": f"subprocess failed: {e}"}
        emit(args, result, phases, facts, started)
        return 2
    except Exception as e:  # noqa: BLE001 - spike: surface everything
        result.error = {"code": 99, "message": f"unexpected: {e!r}"}
        emit(args, result, phases, facts, started)
        return 99


def load_config(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text())
    except json.JSONDecodeError as e:
        raise SpikeError(2, f"bad config {path}: {e}", {}) from e


def resolve_point(spec: dict, bounds: dict) -> tuple[int, int]:
    """Coordinate may be absolute {"x","y"} or window-relative {"rx","ry"} in 0..1."""
    if "rx" in spec or "ry" in spec:
        bx, by = bounds.get("x") or 0, bounds.get("y") or 0
        bw, bh = bounds.get("w") or 0, bounds.get("h") or 0
        return int(bx + float(spec.get("rx", 0)) * bw), int(by + float(spec.get("ry", 0)) * bh)
    if "x" not in spec or "y" not in spec:
        raise SpikeError(2, f"coordinate spec needs x/y or rx/ry: {spec}", {})
    return int(spec["x"]), int(spec["y"])


def emit(
    args, result: Result, phases: list[Phase], facts: dict, started: float, dry: bool = False
) -> int:
    wall = time.time() - started
    bounds = (facts.get("window") or {}).get("bounds") or {}
    scale = int((facts.get("display") or {}).get("scale") or 1) or 1
    bw, bh = int(bounds.get("w") or 0), int(bounds.get("h") or 0)
    expected_px = [bw * scale, bh * scale] if bw and bh else None
    first_px = result.shot_px[0] if result.shot_px else None
    last_px = result.shot_px[-1] if result.shot_px else None
    scoped = facts.get("source_scoped")
    if scoped is None:
        scoped = bool(facts.get("window_scoped_requested", True)) and not bool(
            args.screenshot_source
        )
    payload = {
        "ok": result.ok,
        "dry_run": dry,
        "prompt": args.prompt,
        "expect": facts.get("expect", getattr(args, "expect", None)),
        "expect_source": facts.get("expect_source"),
        "wall_ms": round(wall * 1000),
        "phases_ms": {ph.name: round(ph.ms, 1) for ph in phases},
        "phase_notes": {ph.name: ph.note for ph in phases if ph.note},
        "polls": result.polls,
        "stable_hits": result.stable_hits,
        "changed_vs_baseline": result.changed,
        "ocr_ms": result.ocr_ms,
        "screenshot_ms": result.shot_ms,
        "nini_cu_calls": result.cu_calls,
        "first_text": result.first_text,
        "final_text": result.final_text,
        # --- new in 2026-12-11: what makes this run trustworthy -------------
        "window_scoped": scoped,
        "screenshot_px": {
            "first": first_px,
            "last": last_px,
            "window_bounds_px_expected": expected_px,
            "display_scale": scale,
            "matches_window": bool(
                last_px
                and expected_px
                and abs(last_px[0] - expected_px[0]) <= 8
                and abs(last_px[1] - expected_px[1]) <= 8
            )
            if scoped
            else None,
        },
        "input_evidence": result.input_evidence,
        "reply_evidence": result.reply_evidence,
        "new_lines": result.new_lines[:20],
        "error": result.error,
        "facts": facts,
    }
    text = json.dumps(payload, ensure_ascii=False, indent=2)
    print(text)
    if args.json_out:
        Path(args.json_out).write_text(text + "\n")
    return 0 if result.ok else (result.error or {}).get("code", 1)


if __name__ == "__main__":
    sys.exit(main())
