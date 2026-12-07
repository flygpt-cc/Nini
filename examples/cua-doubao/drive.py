#!/usr/bin/env python3
"""drive.py — feasibility spike: drive the Doubao desktop client (Chromium) with
screenshot + Vision-OCR feedback, using the `nini-cu` helper for input.

WHAT THIS MEASURES
  How brittle "look at pixels, click, read pixels" is against a closed desktop chat
  client that offers no AX tree, no CLI and no MCP endpoint.

HARD LIMITS OF THE APPROACH (by design of the tools available):
  * no accessibility tree  -> targets can only be found by pixel coordinates
  * no OCR inside nini-cu  -> we shell out to the Vision helper built by build.sh
  * no element identity    -> "is the reply done?" is inferred from OCR text stability

PHASES (each timed separately)
  preflight -> activate -> new-chat -> type+send -> wait_for_stable -> report

USAGE
  python3 drive.py --prompt "只回复 ok" --timeout 60
  python3 drive.py --prompt "只回复 ok" --dry-run          # preflight + window discovery only
  python3 drive.py --prompt x --screenshot-source 'cp /tmp/fx-a.png {out}'   # offline test seam

EXIT CODES (stable, used by the harness)
   0 success · 2 usage/environment · 10 no Screen Recording · 11 no Accessibility
  12 screen locked · 13 OCR helper missing · 14 window not found · 15 input injection failed
  16 reply never stabilised before timeout · 17 window not frontmost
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
    "15": "input injection failed",
    "16": "reply never stabilised before timeout",
    "17": "Doubao window is not frontmost",
}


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

    def screenshot(self, out: Path) -> None:
        self.run("screenshot", out=str(out))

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
    for w in wins:
        if is_doubao(w) and (w["bounds"].get("w") or 0) > 200:
            return w
    return None


# ---------------------------------------------------------------- OCR


class Ocr:
    def __init__(self, binary: Path):
        self.binary = str(binary)

    def run(self, png: Path) -> tuple[str, int]:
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
        text = "\n".join(line["text"] for line in data.get("lines", []))
        return text, int(ms)


def norm(text: str) -> str:
    """Collapse whitespace so OCR jitter (spacing/punctuation churn) does not defeat the
    stability check. Line order is preserved."""
    lines = [re.sub(r"\s+", " ", ln).strip() for ln in text.splitlines()]
    return "\n".join(ln for ln in lines if ln)


def diff_ratio(a: str, b: str) -> float:
    """Cheap similarity for reporting: 1.0 = identical."""
    if a == b:
        return 1.0
    sa, sb = set(a.split()), set(b.split())
    if not sa and not sb:
        return 1.0
    if not sa or not sb:
        return 0.0
    return len(sa & sb) / len(sa | sb)


# ---------------------------------------------------------------- screenshots


class Source:
    """Where frames come from. `native` uses nini-cu; `cmd` is an offline test seam."""

    def __init__(self, cu: Cu | None, cmd: str | None, tmpdir: Path):
        self.cu = cu
        self.cmd = cmd
        self.tmpdir = tmpdir
        self.n = 0
        self.shot_ms: list[int] = []

    def grab(self) -> Path:
        self.n += 1
        out = self.tmpdir / f"frame-{self.n:03d}.png"
        t0 = time.perf_counter()
        if self.cmd:
            subprocess.run(
                shlex.split(self.cmd.format(out=str(out))),
                check=True,
                capture_output=True,
                text=True,
                timeout=60,
            )
        else:
            assert self.cu is not None
            self.cu.screenshot(out)
        self.shot_ms.append(int((time.perf_counter() - t0) * 1000))
        if not out.exists() or out.stat().st_size == 0:
            raise SpikeError(15, "screenshot produced no file", {"path": str(out)})
        return out


# ---------------------------------------------------------------- preflight


def preflight(cu: Cu, ocr: Ocr, allow_locked: bool, offline: bool = False) -> dict:
    """Fail fast and precisely: the caller must be able to tell WHICH capability is missing.

    In `offline` mode (--screenshot-source) the TCC gates and the live probe are skipped:
    that seam exists to exercise the poll/OCR/stability logic without a real desktop.
    """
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
        cu.screenshot(probe)
        facts["probe_png_bytes"] = probe.stat().st_size
        text, ms = ocr.run(probe)
        facts["probe_ocr_chars"] = len(text)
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


# ---------------------------------------------------------------- driver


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
    cu_calls: int = 0
    error: dict | None = None
    facts: dict = field(default_factory=dict)


def wait_for_stable(
    src: Source, ocr: Ocr, timeout: float, interval: float, baseline: str, min_chars: int = 1
) -> Result:
    """Poll every `interval`s until two consecutive OCR reads match, or timeout.

    Reports 'changed' so the caller can distinguish "stable because the reply landed"
    from "stable because nothing ever happened".
    """
    res = Result(ok=False, phase_ms={})
    t_start = time.perf_counter()
    prev: str | None = None
    first: str | None = None
    while True:
        png = src.grab()
        text, ms = ocr.run(png)
        res.ocr_ms.append(ms)
        n = norm(text)
        res.polls += 1
        if first is None:
            first = n
        if len(n) >= min_chars and prev is not None and n == prev:
            res.stable_hits += 1
            res.final_text = n
            res.first_text = first or ""
            res.changed = (first or "") != baseline_norm
            res.ok = res.changed
            break
        prev = n
        if time.perf_counter() - t_start >= timeout:
            res.first_text = first or ""
            res.final_text = prev or ""
            res.changed = (first or "") != baseline_norm
            break
        time.sleep(interval)
    res.phase_ms["wait"] = (time.perf_counter() - t_start) * 1000
    res.shot_ms = list(src.shot_ms)
    return res


baseline_norm = ""


def main() -> int:
    global baseline_norm

    ap = argparse.ArgumentParser(description="CUA spike driver for the Doubao desktop client")
    ap.add_argument("--prompt", default="只回复 ok")
    ap.add_argument("--timeout", type=float, default=60, help="seconds to wait for a stable reply")
    ap.add_argument("--interval", type=float, default=1.0, help="poll interval in seconds")
    ap.add_argument("--app", default=DEFAULT_APP)
    ap.add_argument("--cu", default=str(DEFAULT_CU))
    ap.add_argument("--ocr", default=str(HERE / "build/ocr"))
    ap.add_argument("--config", default=str(HERE / "coords.json"))
    ap.add_argument("--new-chat-key", default="cmd+n")
    ap.add_argument("--send-key", default="return")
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

    phases: list[Phase] = []
    result = Result(ok=False, phase_ms={})
    facts: dict = {"prompt": args.prompt, "timeout_s": args.timeout, "interval_s": args.interval}
    started = time.time()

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
        facts.update(preflight(cu, ocr, args.allow_locked, offline=bool(args.screenshot_source)))
        phases.append(p.end("Screen Recording + Accessibility + screen unlock + OCR probe"))
        log(
            f"preflight ok: screen_recording={facts.get('screen_recording')} "
            f"accessibility={facts.get('accessibility')} locked={facts.get('screen_locked')}"
        )

        # ---- phase 2: activate --------------------------------------------------
        p = Phase("activate")
        offline = bool(args.screenshot_source)
        if offline:
            # logic-test path: no real desktop, so pretend the window is already up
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
        facts["window"] = {k: target[k] for k in ("app", "title", "bounds")}
        phases.append(p.end(f"window {target['bounds']}"))
        log(f"window: {target['app']} | {target['title']} {target['bounds']}")

        if args.dry_run:
            result.ok = True
            result.facts = facts
            result.phase_ms = {ph.name: round(ph.ms, 1) for ph in phases}
            return emit(args, result, phases, facts, started, dry=True)

        # ---- phase 3: frontmost check -------------------------------------------
        p = Phase("frontmost")
        if offline:
            fm = {"app": "Doubao", "bundle_id": "(offline seam)"}
        else:
            fm = cu.frontmost()
        facts["frontmost"] = fm
        bundle = str(fm.get("bundle_id") or "")
        if not offline and target.get("bundle_id") and bundle and bundle != target["bundle_id"]:
            raise SpikeError(
                17, f"window is not frontmost (frontmost={fm.get('app')})", {"frontmost": fm}
            )
        phases.append(p.end(bundle))

        # ---- phase 4: baseline read ---------------------------------------------
        tmpdir = Path(tempfile.mkdtemp(prefix="cua-spike-"))
        src = Source(None if args.screenshot_source else cu, args.screenshot_source, tmpdir)
        p = Phase("baseline")
        base_png = src.grab()
        base_text, base_ms = ocr.run(base_png)
        baseline_norm = norm(base_text)
        facts["baseline_ocr_ms"] = base_ms
        facts["baseline_chars"] = len(baseline_norm)
        phases.append(p.end(f"{len(baseline_norm)} chars"))
        if not baseline_norm:
            raise SpikeError(
                12, "OCR read nothing from the client window — capture or focus is wrong", facts
            )

        # ---- phase 5: new chat ---------------------------------------------------
        p = Phase("new_chat")
        cfg = load_config(Path(args.config))
        how = "shortcut"
        if args.screenshot_source is None:
            try:
                cu.press(args.new_chat_key)
            except SpikeError as e:
                how = "shortcut_failed"
                if not args.allow_click_fallback or "new_chat" not in cfg:
                    msg = f"new-chat shortcut failed and no click fallback allowed: {e.msg}"
                    raise SpikeError(15, msg, {"config_keys": sorted(cfg), **e.detail}) from e
                x, y = resolve_point(cfg["new_chat"], target["bounds"])
                how = "click"
                cu.click(x, y)
        phases.append(p.end(how))
        facts["new_chat_via"] = how
        time.sleep(0.6)

        # ---- phase 6: type + send ------------------------------------------------
        p = Phase("type_send")
        if args.screenshot_source is None:
            if "composer" in cfg:
                x, y = resolve_point(cfg["composer"], target["bounds"])
                cu.click(x, y)  # focus the composer before typing
            cu.type_text(args.prompt)
            time.sleep(0.2)
            cu.press(args.send_key)
        sent_at = time.time()
        phases.append(p.end(f"{len(args.prompt)} chars"))
        facts["sent_at_epoch"] = round(sent_at, 3)

        # ---- phase 7: wait for a stable frame ------------------------------------
        p = Phase("wait_stable")
        result = wait_for_stable(src, ocr, args.timeout, args.interval, baseline_norm)
        phases.append(p.end(f"{result.polls} polls"))
        result.cu_calls = cu.calls
        result.facts = facts
        result.phase_ms.update({ph.name: round(ph.ms, 1) for ph in phases})

        if not result.ok:
            if result.stable_hits:
                reason = "frame stabilised but is identical to the pre-send baseline"
            else:
                reason = f"text never stabilised within {args.timeout}s ({result.polls} polls)"
            code = 16
            result.error = {"code": code, "message": reason, "stable_hits": result.stable_hits}
            emit(args, result, phases, facts, started)
            return code

        result.ok = True
        return emit(args, result, phases, facts, started)

    except SpikeError as e:
        result.error = {
            "code": e.code,
            "message": e.msg,
            "detail": e.detail,
            "hint": BLOCKED_CODES.get(str(e.code), ""),
        }
        result.facts = facts
        result.phase_ms = {ph.name: round(ph.ms, 1) for ph in phases}
        emit(args, result, phases, facts, started)
        return e.code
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
    payload = {
        "ok": result.ok,
        "dry_run": dry,
        "prompt": args.prompt,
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
