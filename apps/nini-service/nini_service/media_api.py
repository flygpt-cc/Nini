"""Media generation jobs: `GET /api/media/generators` + `POST/GET/DELETE /api/media/jobs`.

The creative pipeline (`packages/nini-creative`) already plans *what* to
produce (cover, panels, podcast segments, an episode video). This module is the
**daemon half** of that boundary: it turns one `(kind, prompt, out)` request
into one local process — an `arkcli` image call, `say` for speech, `ffmpeg` for
a video — and reports what actually landed on disk. It never plans a batch:
one job produces one file, and cancelling a job is one `DELETE`.

Three rules this module exists to keep:

1. **Never a shell.** A generator is an **argv array**, executed with
   :func:`asyncio.create_subprocess_exec`. There is no `shell=True`, no
   `sh -c`, and no shlex anywhere. The only substitution is the five documented
   placeholders (`{prompt}` / `{out}` / `{duration}` / `{size}` / `{seed}`), and
   each substituted value stays **one argv element** (a prompt containing
   `; rm -rf /`, `$(whoami)`, backticks or a newline arrives byte-identical).
2. **One writable tree is the boundary.** `out` resolves inside the same
   workspace ∪ `projects.path` set as `/api/files/*` (§R2.1); outside is
   `403 path_escape`, a suffix outside the kind's allow-list is
   `400 bad_extension`, and an oversized artifact is deleted before the job is
   answered (`413 file_too_large`, surfaced on the job, never as money).
3. **Honest availability.** A generator is `available` only when its binaries
   exist *and* (for the billed `arkcli` backend) a credential and an image
   resource are actually configured; probes are cached, so a client sees the
   same answer every time and a missing backend reads `available:false` with a
   fixable reason instead of a spinner. No amount of money is ever reported:
   accounting is wall time and bytes only.

The generated file lives next to the work directory it belongs to
(`<workspace>/nini-works/<work>/<out>` for a relative `out`), not under
`$NINI_HOME`: it is a deliverable the client previews through `files.raw`
(§41), not daemon state.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import math
import os
import re
import shutil
import signal
import subprocess
import time
import uuid
from collections import deque
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from nini_core.roots import RootNotAllowed, RootSet

from nini_service.errors import ApiError, bad_request, not_found
from nini_service.stream import Publisher

log = logging.getLogger("nini_service.media")

router = APIRouter(prefix="/api/media")

#: The capability bit a client gates the 「生成」 entry on (contract §50, and
#: `MEDIA_CAPABILITY` in packages/nini-creative). Advertised by `/api/info` only
#: while at least one generator is available.
MEDIA_CAPABILITY = "media.generate"

#: Default number of simultaneously running generators. Two keeps an image +
#: a podcast moving without letting a whole storyboard fork this machine; the
#: rest is **queued** (FIFO), never rejected and never run in parallel.
MAX_RUNNING = 2

#: One job writes one file. A finished job is kept for inspection; the oldest
#: are dropped so a long-lived daemon does not grow without bound.
KEEP_FINISHED = 40

#: Per-kind ceilings on the produced file. Over the limit the file is removed
#: and the job fails with `file_too_large` — a runaway generator must not fill
#: the disk of the machine that is also that user's laptop.
MAX_BYTES: dict[str, int] = {
    "image": 20 * 1024 * 1024,
    "audio": 100 * 1024 * 1024,
    "video": 500 * 1024 * 1024,
    "music": 100 * 1024 * 1024,
}

#: Suffix allow-list per kind. The client already knows which extension it
#: asked for (`media-plan`'s COVER_EXT/PANEL_EXT/SEGMENT_EXT/EPISODE_EXT), so a
#: mismatch is a client bug we can refuse before starting a process.
ALLOWED_EXT: dict[str, frozenset[str]] = {
    "image": frozenset({".png", ".jpg", ".webp"}),
    "audio": frozenset({".m4a", ".mp3", ".wav"}),
    "video": frozenset({".mp4"}),
    "music": frozenset({".m4a", ".mp3"}),
}

MEDIA_KINDS = ("image", "audio", "video", "music")

#: Placeholders a template may use. Anything else is a config error (the row is
#: reported unavailable with the offending token), never a silent empty string.
PLACEHOLDERS = frozenset({"prompt", "out", "duration", "size", "seed"})

#: Wall-clock caps, per kind, when a row does not pin its own `timeout`.
DEFAULT_TIMEOUT: dict[str, float] = {"image": 180.0, "audio": 300.0, "video": 900.0, "music": 300.0}

#: Default `params` when the request omits them.
DEFAULT_DURATION = 5
DEFAULT_SIZE = "1024x1024"
DEFAULT_SEED = 0

#: Cap on the prompt handed to a generator: argv is bounded by the OS anyway
#: (ARG_MAX ≈ 1 MiB), and a "prompt" that is a whole manuscript is a bug.
MAX_PROMPT_CHARS = 20_000

#: Bytes of a failed generator's output kept for the error message. Enough to
#: carry a CLI's complaint, not a whole model transcript.
STDERR_CHARS = 4_000

#: Job error codes that have a canonical HTTP status for the *artifact*.
_HTTP_STATUS = {"file_too_large": 413}

_SLUG_RE = re.compile(r"^[^\x00/\\]{1,96}$")
_SIZE_RE = re.compile(r"^\d{1,5}x\d{1,5}$")


# ---------------------------------------------------------------- the config
def default_generators() -> list[dict[str, Any]]:
    """The built-in rows written to `~/.nini/generators.json` on first boot.

    Deliberately four different levels of truth:

    * `arkcli` (image) — a billed external call. It is usable only with a
      credential *and* a configured image resource; the probe says so.
    * `say` (audio) — local speech synthesis, no network, no credential.
    * `ffmpeg` (video) — a real, playable mp4. With `inputs` (the generated
      storyboard panels) it composes them into one video (`compose: slideshow`,
      per-panel durations + optional subtitle track — T885); without inputs it
      still draws a synthetic test pattern, named honestly in `label`.
    * `music` — not installed here. `enabled:false` with a reason, so the client
      renders 「需要配置音乐生成器」 instead of an entry that can only fail.
    """

    return [
        {
            "id": "arkcli-image",
            "kind": "image",
            "label": "arkcli（方舟图像生成）",
            "enabled": True,
            "requires": ["arkcli"],
            # `--save-to` is a *directory* in arkcli; `out_mode: "dir"` makes the
            # daemon run it in a private staging dir and move the single result
            # onto `{out}` (so `{out}` is still one argv element, the dir).
            "out_mode": "dir",
            "output_ext": ".png",
            "timeout": 180,
            "argv_template": [
                "{arkcli}",
                "+gen",
                "{prompt}",
                "--modality",
                "image",
                "--size",
                "{size}",
                "--seed",
                "{seed}",
                "--save-to",
                "{out}",
                "--no-open",
                "--output-format",
                "png",
            ],
        },
        {
            "id": "say-speech",
            "kind": "audio",
            "label": "say（本机语音合成）",
            "enabled": True,
            "requires": ["say", "ffmpeg"],
            "out_mode": "file",
            "output_ext": ".m4a",
            "timeout": 300,
            "argv_template": ["/usr/bin/say", "-o", "{out}", "--", "{prompt}"],
        },
        {
            "id": "ffmpeg-video",
            "kind": "video",
            "label": "ffmpeg（分镜合成 / 测试图案）",
            "enabled": True,
            "requires": ["ffmpeg", "ffprobe"],
            "out_mode": "file",
            "output_ext": ".mp4",
            "timeout": 900,
            # T885: `inputs` are the storyboard images (in order). With inputs
            # the runner builds a `-loop 1 -t D -i panel` + `concat` filtergraph
            # in argv form; without inputs the `argv_template` test pattern runs.
            "accepts_inputs": True,
            "compose": "slideshow",
            "argv_template": [
                "ffmpeg",
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size={size}:rate=30:duration={duration}",
                "-pix_fmt",
                "yuv420p",
                "-c:v",
                "libx264",
                "{out}",
            ],
        },
        {
            "id": "music-local",
            "kind": "music",
            "label": "本机音乐生成器",
            "enabled": False,
            "reason": "需要配置音乐生成器（在 ~/.nini/generators.json 里加一条 kind=music 的条目）",
            "requires": [],
            "out_mode": "file",
            "output_ext": ".m4a",
            "timeout": 300,
            "argv_template": [],
        },
    ]


def _config_document(generators: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "version": 1,
        "comment": (
            "media generators — argv arrays only (never a shell). Placeholders: "
            "{prompt} {out} {duration} {size} {seed}. Set enabled:false + reason "
            "to keep a row visible but unavailable."
        ),
        "generators": generators,
    }


def ensure_config(path: Path) -> bool:
    """Write the built-in template when `path` is missing. True when written.

    A config file that exists but is unreadable/broken is **not** overwritten:
    the daemon reports `config_error` for every kind instead of silently
    replacing a user's hand-edited file with the template.
    """

    if path.exists():
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(_config_document(default_generators()), ensure_ascii=False, indent=2) + "\n"
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    with contextlib.suppress(OSError):
        os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    return True


# ------------------------------------------------------------------- probing
def _which(binary: str) -> str | None:
    if binary == "arkcli":
        # The documented install location; `which` still wins when PATH has it.
        found = shutil.which(binary)
        if found:
            return found
        fallback = "/opt/homebrew/bin/arkcli"
        return fallback if Path(fallback).is_file() else None
    if binary == "say":
        found = shutil.which(binary)
        return found or ("/usr/bin/say" if Path("/usr/bin/say").is_file() else None)
    return shutil.which(binary)


# Modules are imported once per test process and `arkcli auth status` is a
# ~200 ms subprocess; probing it per daemon would make the suite crawl. The
# answer is memoised per process (it is local config, not a network call).
_ARKCLI_STATUS: dict[str, Any] | None | bool = False


_ARKCLI_CONFIG: dict[str, Any] | None | bool = False


def _arkcli_local_config() -> dict[str, Any] | None:
    """`$HOME/.arkcli/config.yaml` read locally: instant and lock-free.

    `arkcli auth status` can spend seconds attempting an SSO token refresh (and
    under load, time out), which once made the daemon report 「未配置凭证」 on a
    machine that clearly had one. The credential and the profile type are right
    there on disk, so read them first and only fall back to the CLI when the
    file cannot answer. Cached once per process (it is a per-machine fact).
    """

    global _ARKCLI_CONFIG
    if _ARKCLI_CONFIG is not False:
        return _ARKCLI_CONFIG  # type: ignore[return-value]
    path = Path(os.environ.get("ARKCLI_HOME") or (Path.home() / ".arkcli")) / "config.yaml"
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        _ARKCLI_CONFIG = None
        return None
    key = re.search(r"(?m)^\s*api_key:\s*(ark-\S+)", text) or re.search(
        r"(?m)^\s*-\s*(ark-\S+)\s*$", text
    )
    profile_type = re.search(r"(?m)^\s*type:\s*([a-z][a-z-]*)\s*$", text)
    _ARKCLI_CONFIG = {
        "api_key": key.group(1) if key else None,
        "type": profile_type.group(1) if profile_type else None,
    }
    return _ARKCLI_CONFIG  # type: ignore[return-value]


@lru_cache(maxsize=4)
def _binary_version_ok(binary: str) -> bool:
    """`<binary> --version` exits 0. Cached per process: one spawn per daemon.

    The card's rule is that `--version` passing does **not** mean usable, not
    that it is useless: it is the cheapest way to tell "installed" from "a stub
    on PATH that cannot even answer". Credential/resource checks still gate
    `available` below.
    """

    try:
        proc = subprocess.run(
            [binary, "--version"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        return proc.returncode == 0
    except Exception:  # noqa: BLE001 - a broken binary is an unavailable one
        return False


def _arkcli_status(arkcli: str) -> dict[str, Any] | None:
    global _ARKCLI_STATUS
    if _ARKCLI_STATUS is not False:
        return _ARKCLI_STATUS  # type: ignore[return-value]
    try:
        proc = subprocess.run(
            [arkcli, "auth", "status", "--format", "json"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        payload = json.loads(proc.stdout.strip() or "{}")
        _ARKCLI_STATUS = payload if isinstance(payload, dict) else None
    except Exception:  # noqa: BLE001 - a probe must never break the daemon
        _ARKCLI_STATUS = None
    return _ARKCLI_STATUS  # type: ignore[return-value]


def _arkcli_has_credential(status: dict[str, Any]) -> bool:
    key = status.get("ark_api_key")
    if isinstance(key, dict) and str(key.get("key") or "").strip():
        return True
    profiles = status.get("profiles_summary")
    if isinstance(profiles, list):
        for row in profiles:
            if isinstance(row, dict) and int(row.get("api_key_count") or 0) > 0:
                return True
    return False


def _arkcli_profile(arkcli: str) -> dict[str, Any] | None:
    key = f"_ARKCLI_PROFILE::{arkcli}"
    cached = globals().get(key)
    if cached is not None:
        return cached  # type: ignore[return-value]
    try:
        proc = subprocess.run(
            [arkcli, "profile", "show", "--format", "json"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        payload = json.loads(proc.stdout.strip() or "{}")
        value = payload if isinstance(payload, dict) else None
    except Exception:  # noqa: BLE001
        value = None
    globals()[key] = value
    return value


def _arkcli_image_resource(profile: dict[str, Any] | None) -> bool:
    """Whether the active profile resolves *some* image resource.

    `arkcli profile set-default --modality image <id>` writes
    `Resources.image.Default`; `profile show` renders it (shape differs between
    platform and plan profiles, so the check walks the document instead of
    pinning one key). A plan profile ships its own defaults, so a non-platform
    profile only needs the credential.
    """

    if not isinstance(profile, dict):
        return False
    if str(profile.get("type") or "") != "platform":
        return True
    stack: list[Any] = [profile]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            for key, value in node.items():
                if str(key).lower() in {"resources", "resource"} and isinstance(value, dict):
                    image = value.get("image") or value.get("Image")
                    if (
                        isinstance(image, dict)
                        and str(image.get("default") or image.get("id") or "").strip()
                    ):
                        return True
                    if isinstance(image, str) and image.strip():
                        return True
                stack.append(value)
        elif isinstance(node, list):
            stack.extend(node)
    return False


def probe_row(row: dict[str, Any]) -> tuple[bool, str | None]:
    """`(available, reason)` for one configured generator.

    Order matters and every refusal is fixable by the user:

    1. a template that cannot be rendered is a config error;
    2. a disabled row keeps its own reason (the `music` case);
    3. every required binary must be on this machine;
    4. `arkcli` additionally needs a credential **and** an image resource —
       `arkcli --version` passing is not evidence of either.
    """

    if row.get("enabled") is False:
        return False, str(row.get("reason") or "该生成器已禁用")
    template = row.get("argv_template")
    if not isinstance(template, list) or not template:
        return False, "argv_template 为空（该行没有可执行的生成命令）"
    for index, element in enumerate(template):
        if not isinstance(element, str):
            return False, f"argv_template[{index}] 不是字符串"
        for token in _tokens(element):
            if token not in PLACEHOLDERS and token != "arkcli":
                return False, f"argv_template 含未知占位符 {{{token}}}"
    if Path(str(template[0])).name in {"sh", "bash", "zsh", "dash"}:
        return False, "generator 不能是 shell：argv 数组必须直接指向可执行文件"
    required = row.get("requires") or []
    if not isinstance(required, list):
        return False, "requires 必须是字符串数组"
    for binary in required:
        if _which(str(binary)) is None:
            return False, f"未安装 {binary}"
    if "arkcli" in required:
        arkcli = _which("arkcli")
        if arkcli is None:  # unreachable after the loop above, never surprise
            return False, "未安装 arkcli"
        if not _binary_version_ok(arkcli):
            return False, "arkcli 不可用（arkcli --version 失败）"
        local = _arkcli_local_config()
        credential = bool(local and local.get("api_key"))
        if not credential:
            status = _arkcli_status(arkcli)
            if status is None:
                return False, "无法确认 arkcli 凭证（arkcli auth status 超时或不可用）"
            if not _arkcli_has_credential(status):
                return False, "未配置 arkcli 凭证（arkcli auth status 没有可用的 API Key）"
        profile_type = str((local or {}).get("type") or "")
        if profile_type and profile_type != "platform":
            return True, None  # a plan profile ships its own image defaults
        profile = _arkcli_profile(arkcli)
        if _arkcli_image_resource(profile):
            return True, None
        if profile is None and local is None:
            return False, "无法确认 arkcli 图像资源（arkcli profile show 不可用）"
        return False, (
            "未配置 arkcli 图像资源（先 arkcli auth login volc-sso，"
            "再 arkcli profile set-default --modality image <ep-id>）"
        )
    return True, None


def _tokens(element: str) -> list[str]:
    return re.findall(r"\{([a-zA-Z_][a-zA-Z0-9_]*)\}", element)


# --------------------------------------------------------------------- jobs
@dataclass
class MediaJob:
    id: str
    kind: str
    work: str | None
    #: `out` exactly as the caller wrote it (relative to the work dir is the
    #: normal shape) — the key the client records in `meta.media`.
    out: str
    #: The absolute real path the bytes land on (`out` resolved in the roots).
    path: str
    session: str | None
    prompt: str
    params: dict[str, Any]
    generator: dict[str, Any]
    inputs: list[str] = field(default_factory=list)
    status: str = "queued"
    exit_code: int | None = None
    duration_ms: int | None = None
    bytes: int | None = None
    error: str | None = None
    error_code: str | None = None
    started_at: float | None = None
    finished_at: float | None = None
    proc: asyncio.subprocess.Process | None = None
    task: asyncio.Task[None] | None = None
    output: str = ""

    @property
    def running(self) -> bool:
        return self.status == "running"

    def snapshot(self) -> dict[str, Any]:
        return {
            "job_id": self.id,
            "kind": self.kind,
            "work": self.work,
            "out": self.out,
            "path": self.path,
            "session": self.session,
            "status": self.status,
            "exit_code": self.exit_code,
            "duration_ms": self.duration_ms,
            "bytes": self.bytes,
            "error": self.error,
            "error_code": self.error_code,
            # The HTTP status a *synchronous* submit would have answered with;
            # a job's verdict is polled, so the client reads it from here
            # (`413 file_too_large` is the only one today).
            "http_status": _HTTP_STATUS.get(self.error_code or ""),
            "started_at": self.started_at,
            "finished_at": self.finished_at,
        }


class MediaManager:
    """Detect generators once, then run at most `max_running` of them."""

    def __init__(
        self,
        home: str | Path,
        workspace: str | Path,
        stream: Publisher,
        *,
        roots: Callable[[], Awaitable[RootSet]] | None = None,
        config_path: str | Path | None = None,
        probe: Callable[[dict[str, Any]], tuple[bool, str | None]] | None = None,
        max_running: int = MAX_RUNNING,
        limits: dict[str, int] | None = None,
    ) -> None:
        self.home = Path(home).expanduser()
        self.workspace = Path(workspace).expanduser().resolve()
        self.stream = stream
        self.config_path = (
            Path(config_path).expanduser()
            if config_path is not None
            else self.home / "generators.json"
        )
        self._roots = roots
        self._probe = probe or probe_row
        self.max_running = max_running
        self.limits = dict(MAX_BYTES if limits is None else limits)
        self._rows: list[dict[str, Any]] | None = None
        self._config_error: str | None = None
        self._jobs: dict[str, MediaJob] = {}
        self._queue: deque[MediaJob] = deque()
        self._running = 0

    # ------------------------------------------------------------ generators
    def info(self) -> list[dict[str, Any]]:
        """The cached generator table (`GET /api/media/generators`)."""

        if self._rows is None:
            self._rows = self._detect()
        return [dict(row) for row in self._rows]

    def config_path_text(self) -> str:
        return str(self.config_path)

    def config_error(self) -> str | None:
        return self._config_error

    def any_available(self) -> bool:
        """Cached answer for `/api/info` — never spawns a probe itself.

        The daemon warms the table in its lifespan (`ensure_probed`), so the
        first `/api/info` already sees it; a caller that builds the manager by
        hand (a test) gets `False` until `info()`/`ensure_probed()` ran, which
        is the honest "not probed yet", never a fabricated `True`.
        """

        if self._rows is None:
            return False
        return any(row.get("available") for row in self._rows)

    async def ensure_probed(self) -> list[dict[str, Any]]:
        """Probe on a worker thread; subprocesses must not block the loop."""

        if self._rows is None:
            await asyncio.to_thread(self.info)
        return self.info()

    def _detect(self) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        self._config_error = None
        try:
            ensure_config(self.config_path)
            payload = json.loads(self.config_path.read_text(encoding="utf-8"))
            raw_rows = payload.get("generators") if isinstance(payload, dict) else None
            if not isinstance(raw_rows, list):
                raise ValueError("generators 必须是数组")
        except Exception as exc:  # noqa: BLE001 - a broken config is a reason, not a crash
            self._config_error = f"{type(exc).__name__}: {exc}"
            log.warning("media generators config unreadable at %s: %s", self.config_path, exc)
            return []
        for raw in raw_rows:
            if not isinstance(raw, dict):
                continue
            kind = str(raw.get("kind") or "")
            if kind not in MEDIA_KINDS:
                continue
            row = dict(raw)
            row["kind"] = kind
            row["id"] = str(raw.get("id") or f"{kind}-{len(rows)}")
            row["label"] = str(raw.get("label") or row["id"])
            try:
                available, reason = self._probe(row)
            except Exception as exc:  # noqa: BLE001
                available, reason = False, f"探测失败：{type(exc).__name__}: {exc}"
            row["available"] = bool(available)
            row["reason"] = None if available else (reason or "不可用")
            row["output_ext"] = str(row.get("output_ext") or _default_ext(kind))
            row["argv_template"] = [str(item) for item in raw.get("argv_template") or []]
            row["timeout"] = float(row.get("timeout") or DEFAULT_TIMEOUT.get(kind, 300.0))
            row["out_mode"] = "dir" if row.get("out_mode") == "dir" else "file"
            rows.append(row)
        return rows

    def _generator(self, kind: str) -> dict[str, Any]:
        rows = [row for row in self.info() if row["kind"] == kind]
        if not rows:
            raise ApiError(
                400,
                "generator_missing",
                f"本机没有 {kind} 生成器；在 {self.config_path} 里加一条 kind={kind} 的条目",
                extra={"config_path": str(self.config_path), "kind": kind},
            )
        for row in rows:
            if row.get("available"):
                return row
        reason = rows[0].get("reason") or "不可用"
        raise ApiError(
            400,
            "generator_missing",
            f"{kind} 生成器不可用：{reason}；配置文件 {self.config_path}",
            extra={"config_path": str(self.config_path), "kind": kind, "reason": reason},
        )

    # ---------------------------------------------------------------- submit
    async def submit(
        self,
        *,
        kind: str,
        work: str | None,
        prompt: str,
        out: str,
        params: dict[str, Any] | None = None,
        session: str | None = None,
        inputs: list[str] | None = None,
    ) -> MediaJob:
        if kind not in MEDIA_KINDS:
            raise bad_request(f"unknown media kind: {kind!r}", code="bad_kind")
        if not isinstance(prompt, str) or not prompt.strip():
            raise bad_request("prompt must be a non-empty string", code="invalid_prompt")
        if len(prompt) > MAX_PROMPT_CHARS:
            raise bad_request(
                f"prompt is longer than {MAX_PROMPT_CHARS} characters", code="invalid_prompt"
            )
        # Validate the *request* (kind → work → out → extension → params) before
        # asking the machine whether it has a generator: a path that escapes the
        # roots is `403 path_escape` on every machine, whether or not this host
        # happens to have a backend for the kind.
        clean_work = _validate_slug(work)
        target = await self._resolve_out(clean_work, out, kind)
        clean_params = self._validate_params(kind, params or {})
        resolved_inputs: list[str] = []
        if inputs:
            # `MediaJobSpec.inputs` (packages/nini-creative): every path must be
            # readable inside the same root set. A generator that does not
            # declare `accepts_inputs` still gets the list recorded; the video
            # slideshow (`compose: slideshow`, T885) consumes panel files.
            if not isinstance(inputs, list):
                raise bad_request("inputs must be an array", code="invalid_inputs")
            for item in inputs:
                if not isinstance(item, str) or not item:
                    raise bad_request("inputs must be strings", code="invalid_inputs")
                resolved_inputs.append(str(await self._resolve_input(clean_work, item)))
        # Only after the request itself has been validated: a machine without
        # ffmpeg must still answer `403 path_escape` for an escaping input, not
        # `400 generator_missing` (the comment above promises exactly that).
        generator = self._generator(kind)
        if generator.get("compose") == "slideshow" and resolved_inputs:
            await self._prepare_slideshow(clean_work, clean_params, prompt, resolved_inputs)
        job = MediaJob(
            id=f"mj_{uuid.uuid4().hex[:16]}",
            kind=kind,
            work=clean_work,
            out=str(out),
            path=str(target),
            session=session,
            prompt=prompt,
            params=clean_params,
            generator=generator,
            inputs=resolved_inputs,
        )
        self._jobs[job.id] = job
        self._prune()
        self._queue.append(job)
        self._kick()
        return job

    async def _resolve_out(self, work: str | None, out: Any, kind: str) -> Path:
        if not isinstance(out, str) or not out.strip():
            raise bad_request("out must be a non-empty path", code="invalid_out")
        roots = await self._root_set()
        candidate = Path(out).expanduser()
        if not candidate.is_absolute():
            base = self.workspace / "nini-works" / work if work else self.workspace
            candidate = base / candidate
        try:
            resolved = roots.resolve(candidate)
        except RootNotAllowed:
            raise ApiError(
                403,
                "path_escape",
                f"{out!r} 不在工作区或已登记的项目目录内（workspace ∪ projects.path）",
            ) from None
        suffix = resolved.suffix.lower()
        allowed = ALLOWED_EXT.get(kind, frozenset())
        if suffix not in allowed:
            raise ApiError(
                400,
                "bad_extension",
                f"{kind} 只接受 {', '.join(sorted(allowed))}；收到 {suffix or '(无扩展名)'}",
                extra={"allowed": sorted(allowed)},
            )
        return resolved

    async def _resolve_input(self, work: str | None, item: str) -> Path:
        roots = await self._root_set()
        candidate = Path(item).expanduser()
        if not candidate.is_absolute():
            base = self.workspace / "nini-works" / work if work else self.workspace
            candidate = base / candidate
        try:
            return roots.resolve(candidate)
        except RootNotAllowed:
            raise ApiError(
                403, "path_escape", f"input {item!r} 不在工作区或已登记的项目目录内"
            ) from None

    async def _prepare_slideshow(
        self,
        work: str | None,
        params: dict[str, Any],
        prompt: str,
        inputs: list[str],
    ) -> None:
        """Resolve per-panel durations + optional subtitle for the video composer.

        T885: `inputs` alone carries no durations on the wire (T795 sends the
        plan's `panel-NN.png` list + total `params.duration`, and lists each
        panel's duration in the prompt line `1. assets/panel-01.png —— 2s`).
        Resolution order: explicit `params.durations` → prompt lines matching
        the inputs → equal split of the total `params.duration`. Subtitle:
        explicit `params.subtitle` → prompt line `字幕烧入：<path>`.
        """
        explicit = params.get("durations")
        durations: list[float] | None = None
        if isinstance(explicit, list):
            durations = [float(value) for value in explicit]
            if len(durations) != len(inputs):
                raise bad_request(
                    "params.durations must have one entry per input panel",
                    code="invalid_inputs",
                )
        if durations is None:
            durations = _durations_from_prompt(prompt, inputs)
        if durations is None:
            total = float(params["duration"])
            durations = [total / len(inputs)] * len(inputs)
        if any(not math.isfinite(d) or d <= 0 for d in durations):
            raise bad_request("panel durations must be positive seconds", code="invalid_inputs")
        params["durations"] = durations
        params["total_duration"] = sum(durations)

        subtitle = params.get("subtitle")
        if not isinstance(subtitle, str) or not subtitle.strip():
            subtitle = _subtitle_from_prompt(prompt)
        if isinstance(subtitle, str) and subtitle.strip():
            resolved = await self._resolve_input(work, subtitle.strip())
            if not resolved.is_file():
                raise bad_request(
                    f"subtitle file {subtitle!r} does not exist", code="invalid_inputs"
                )
            params["subtitle"] = str(resolved)
        else:
            params["subtitle"] = None

    async def _root_set(self) -> RootSet:
        if self._roots is None:
            return RootSet(self.workspace)
        return await self._roots()

    def _validate_params(self, kind: str, params: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(params, dict):
            raise bad_request("params must be an object", code="invalid_params")
        duration = params.get("duration", DEFAULT_DURATION)
        if duration is None:
            duration = DEFAULT_DURATION
        if isinstance(duration, bool) or not isinstance(duration, (int, float)):
            raise bad_request("params.duration must be a number (seconds)", code="invalid_params")
        if not math.isfinite(float(duration)) or not 0 < float(duration) <= 3600:
            raise bad_request(
                "params.duration must be greater than 0 and at most 3600",
                code="invalid_params",
            )
        if isinstance(duration, float) and duration.is_integer():
            duration = int(duration)
        size = params.get("size", DEFAULT_SIZE)
        if size is None:
            size = DEFAULT_SIZE
        if not isinstance(size, str) or not _SIZE_RE.match(size):
            raise bad_request("params.size must look like 1024x1024", code="invalid_params")
        seed = params.get("seed", DEFAULT_SEED)
        if seed is None:
            seed = DEFAULT_SEED
        if isinstance(seed, bool) or not isinstance(seed, int):
            raise bad_request("params.seed must be an integer", code="invalid_params")
        clean: dict[str, Any] = {"duration": duration, "size": size, "seed": seed}
        if kind == "video":
            durations = params.get("durations")
            if durations is not None:
                if not isinstance(durations, list) or not durations:
                    raise bad_request(
                        "params.durations must be a non-empty number array",
                        code="invalid_params",
                    )
                for value in durations:
                    if (
                        isinstance(value, bool)
                        or not isinstance(value, (int, float))
                        or not math.isfinite(float(value))
                        or float(value) <= 0
                    ):
                        raise bad_request(
                            "params.durations must be positive seconds",
                            code="invalid_params",
                        )
                clean["durations"] = [float(value) for value in durations]
            subtitle = params.get("subtitle")
            if subtitle is not None and (not isinstance(subtitle, str) or not subtitle.strip()):
                raise bad_request("params.subtitle must be a non-empty path", code="invalid_params")
            if isinstance(subtitle, str):
                clean["subtitle"] = subtitle
        return clean

    # ------------------------------------------------------------- scheduler
    def _kick(self) -> None:
        while self._running < self.max_running and self._queue:
            job = self._queue.popleft()
            if job.status != "queued":
                continue
            self._running += 1
            job.task = asyncio.create_task(self._run(job), name=f"media-{job.id}")

    def list(self, *, session: str | None = None) -> list[dict[str, Any]]:
        jobs = [
            job.snapshot()
            for job in self._jobs.values()
            if session is None or job.session == session
        ]
        jobs.sort(key=lambda item: item["started_at"] or 0.0, reverse=True)
        return jobs

    def get(self, job_id: str) -> MediaJob:
        job = self._jobs.get(job_id)
        if job is None:
            raise not_found(f"no such media job: {job_id}")
        return job

    async def cancel(self, job_id: str) -> MediaJob:
        """Stop a job: a queued one never starts, a running one loses its group.

        A running job's `_run` finalises and publishes `media.job.finished` once
        the process is reaped (the status is already `cancelled`, so it can no
        longer be overwritten by `done`/`failed`). A queued job has no `_run`,
        so this method publishes its one event itself.
        """

        job = self.get(job_id)
        if job.status in {"done", "failed", "cancelled"}:
            return job
        was_queued = job.task is None
        job.status = "cancelled"
        job.error = "cancelled"
        job.error_code = "cancelled"
        if job.proc is not None:
            await self._kill_group(job.proc)
        if was_queued:
            job.finished_at = time.time()
            job.duration_ms = 0
            await self._publish_finished(job)
        elif job.task is not None:
            # The process is already reaped above; wait for `_run` to write the
            # final snapshot + the one `media.job.finished` event, so the
            # `DELETE` response is the same object a later `GET` would show.
            with contextlib.suppress(Exception):
                await asyncio.wait_for(asyncio.shield(job.task), timeout=5)
        return job

    async def stop_all(self) -> None:
        for job in list(self._jobs.values()):
            if job.status == "running" and job.proc is not None:
                job.status = "cancelled"
                with contextlib.suppress(Exception):
                    await self._kill_group(job.proc)
        for job in list(self._jobs.values()):
            if job.task is not None:
                job.task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await job.task

    def _prune(self) -> None:
        finished = [
            job for job in self._jobs.values() if job.status in {"done", "failed", "cancelled"}
        ]
        while len(finished) > KEEP_FINISHED:
            oldest = min(finished, key=lambda job: job.finished_at or 0.0)
            finished.remove(oldest)
            self._jobs.pop(oldest.id, None)

    # ----------------------------------------------------------------- runner
    async def _run(self, job: MediaJob) -> None:
        generator = job.generator
        started = time.time()
        job.started_at = started
        job.status = "running"

        out = Path(job.path)
        staging: Path | None = None
        target_arg = str(out)
        if generator.get("out_mode") == "dir":
            staging = out.parent / f".{out.stem}.{job.id}"
            with contextlib.suppress(FileNotFoundError):
                shutil.rmtree(staging)
            staging.mkdir(parents=True, exist_ok=True)
            target_arg = str(staging)
        try:
            out.parent.mkdir(parents=True, exist_ok=True)
            if generator.get("compose") == "slideshow" and job.inputs:
                argv = _slideshow_argv(job, target_arg)
            else:
                argv = _render_argv(generator["argv_template"], job, target_arg)
                if generator.get("accepts_inputs") and job.inputs:
                    # Each input path is its own argv element (never joined).
                    argv = [*argv, *job.inputs]
            timeout = float(generator.get("timeout") or DEFAULT_TIMEOUT.get(job.kind, 300.0))
            env = {**os.environ, "TERM": "dumb", "NO_COLOR": "1"}
            try:
                job.proc = await asyncio.create_subprocess_exec(
                    *argv,
                    cwd=str(staging or out.parent),
                    env=env,
                    stdin=asyncio.subprocess.DEVNULL,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.STDOUT,
                    # Own session: `DELETE` / a timeout kills the whole tree, and
                    # a generator's own children cannot outlive the job.
                    start_new_session=True,
                )
            except OSError as exc:
                self._finish(job, "failed", error=f"cannot start {argv[0]!r}: {exc}")
                await self._publish_finished(job)
                return

            # Published only once the process exists: a generator that cannot
            # even be spawned gets `finished` (failed) without a false `started`.
            await self._publish("media.job.started", job)
            if job.status == "cancelled":
                # `DELETE` landed between the queue slot and the fork; kill it
                # now instead of letting a cancelled job run to completion.
                await self._kill_group(job.proc)
            pump = asyncio.create_task(self._drain(job))
            try:
                await asyncio.wait_for(job.proc.wait(), timeout=timeout)
                job.exit_code = job.proc.returncode
            except TimeoutError:
                await self._kill_group(job.proc)
                with contextlib.suppress(Exception):
                    job.exit_code = await asyncio.wait_for(job.proc.wait(), timeout=5)
                self._finish(
                    job,
                    "failed",
                    error=f"timed out after {timeout:.0f}s",
                    error_code="timeout",
                )
                await self._publish_finished(job)
                return
            finally:
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await pump

            if job.status == "cancelled":
                self._finish(job, "cancelled", error="cancelled", error_code="cancelled")
                await self._publish_finished(job)
                return

            if staging is not None:
                produced = _newest_file(staging)
                if produced is None:
                    self._finish(
                        job,
                        "failed",
                        error=self._error_text(job, "generator produced no file"),
                        error_code="no_output",
                    )
                    await self._publish_finished(job)
                    return
                os.replace(produced, out)

            if job.exit_code not in (0, None):
                self._finish(
                    job,
                    "failed",
                    error=self._error_text(job, f"generator exited with code {job.exit_code}"),
                    error_code="generator_failed",
                )
                await self._publish_finished(job)
                return
            if not out.is_file():
                self._finish(
                    job,
                    "failed",
                    error=self._error_text(job, "generator produced no file"),
                    error_code="no_output",
                )
                await self._publish_finished(job)
                return

            size = out.stat().st_size
            limit = self.limits.get(job.kind, MAX_BYTES.get(job.kind, 100 * 1024 * 1024))
            if size > limit:
                with contextlib.suppress(OSError):
                    out.unlink()
                self._finish(
                    job,
                    "failed",
                    error=f"file_too_large: {size} bytes > limit {limit} bytes（已删除）",
                    error_code="file_too_large",
                )
                await self._publish_finished(job)
                return
            self._finish(job, "done", bytes=size)
            await self._publish_finished(job)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - one job must never kill the daemon
            log.exception("media job %s crashed", job.id)
            self._finish(job, "failed", error=f"{type(exc).__name__}: {exc}", error_code="internal")
            await self._publish_finished(job)
        finally:
            if staging is not None:
                with contextlib.suppress(OSError):
                    shutil.rmtree(staging)
            self._running -= 1
            self._kick()

    async def _drain(self, job: MediaJob) -> None:
        proc = job.proc
        assert proc is not None and proc.stdout is not None
        try:
            while True:
                chunk = await proc.stdout.read(4096)
                if not chunk:
                    return
                text = chunk.decode("utf-8", "replace")
                if len(job.output) < STDERR_CHARS:
                    job.output = (job.output + text)[:STDERR_CHARS]
        finally:
            with contextlib.suppress(Exception):
                proc.stdout.close()

    def _error_text(self, job: MediaJob, message: str) -> str:
        tail = job.output.strip()
        return f"{message}: {tail}" if tail else message

    def _finish(
        self,
        job: MediaJob,
        status: str,
        *,
        bytes: int | None = None,
        error: str | None = None,
        error_code: str | None = None,
    ) -> None:
        if job.status == "cancelled" and status != "cancelled":
            return
        job.status = status
        job.bytes = bytes
        job.error = error
        job.error_code = error_code
        job.finished_at = time.time()
        if job.started_at is not None:
            job.duration_ms = int((job.finished_at - job.started_at) * 1000)

    async def _publish_finished(self, job: MediaJob) -> None:
        await self._publish("media.job.finished", job)

    async def _kill_group(self, proc: asyncio.subprocess.Process) -> None:
        if proc.returncode is not None:
            return
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        try:
            await asyncio.wait_for(proc.wait(), timeout=2)
        except TimeoutError:
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(os.getpgid(proc.pid), signal.SIGKILL)

    async def _publish(self, event: str, job: MediaJob) -> None:
        payload = {
            "job_id": job.id,
            "kind": job.kind,
            "work": job.work,
            "out": job.out,
            "path": job.path,
            "session": job.session,
            "status": job.status,
            "exit_code": job.exit_code,
            "duration_ms": job.duration_ms,
            "bytes": job.bytes,
        }
        if job.error:
            payload["error"] = job.error
            payload["error_code"] = job.error_code
            payload["http_status"] = _HTTP_STATUS.get(job.error_code or "")
        with contextlib.suppress(Exception):
            await self.stream.publish(event, job.session, payload)


#: The wire shape of one generator row. Config-only keys (`enabled`,
#: `requires`, `out_mode`, `accepts_inputs`) stay server-side: a client asks
#: `available`/`reason`, it must not have to re-derive availability.
_PUBLIC_ROW_KEYS = (
    "id",
    "kind",
    "label",
    "available",
    "reason",
    "argv_template",
    "output_ext",
    "timeout",
)


def _public_row(row: dict[str, Any]) -> dict[str, Any]:
    return {key: row.get(key) for key in _PUBLIC_ROW_KEYS}


def _newest_file(root: Path) -> Path | None:
    best: Path | None = None
    best_mtime = -1.0
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        try:
            mtime = path.stat().st_mtime
        except OSError:
            continue
        if mtime > best_mtime:
            best, best_mtime = path, mtime
    return best


def _default_ext(kind: str) -> str:
    return {
        "image": ".png",
        "audio": ".m4a",
        "video": ".mp4",
        "music": ".m4a",
    }.get(kind, ".bin")


_PANEL_LINE_RE = re.compile(
    r"^\s*\d+\.\s+(?P<path>.+?)\s+——\s+(?P<seconds>[0-9]+(?:\.[0-9]+)?)s\s*$"
)
_SUBTITLE_LINE_RE = re.compile(r"字幕烧入[：:]\s*(?P<path>.+?)\s*$")


def _durations_from_prompt(prompt: str, inputs: list[str]) -> list[float] | None:
    """Per-panel seconds from T795's prompt lines (`1. assets/panel-01.png —— 2s`)."""
    by_path: dict[str, float] = {}
    for line in prompt.splitlines():
        match = _PANEL_LINE_RE.match(line)
        if match:
            by_path[match.group("path").strip()] = float(match.group("seconds"))
    if not by_path:
        return None
    durations: list[float] = []
    for path in inputs:
        name = Path(path).name
        seconds = by_path.get(path)
        if seconds is None:
            seconds = next(
                (value for key, value in by_path.items() if Path(key).name == name), None
            )
        if seconds is None:
            return None
        durations.append(seconds)
    return durations


def _subtitle_from_prompt(prompt: str) -> str | None:
    for line in reversed(prompt.splitlines()):
        match = _SUBTITLE_LINE_RE.search(line)
        if match:
            return match.group("path").strip()
    return None


def _slideshow_argv(job: MediaJob, out_arg: str) -> list[str]:
    """Build the ffmpeg slideshow argv (T885): one input per panel, hard cuts.

    Still an argv array (``create_subprocess_exec``), never a shell: every path
    is its own element. Per-panel `-loop 1 -framerate 30 -t <d> -i <image>`
    inputs feed a `concat=n=N:v=1:a=0` filtergraph scaled/padded to `params.size`.
    A subtitle file (optional) is muxed as a `mov_text` soft-subtitle track —
    this ffmpeg build has no libass `subtitles` filter. Duration bounds: `-t
    <sum>` so the container matches the sum of the panels.
    """
    width_text, height_text = str(job.params["size"]).lower().split("x", 1)
    width = int(width_text) // 2 * 2
    height = int(height_text) // 2 * 2
    durations = list(job.params["durations"])
    total = float(job.params.get("total_duration") or sum(durations))
    subtitle = job.params.get("subtitle")
    argv: list[str] = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
    for image, seconds in zip(job.inputs, durations, strict=True):
        argv.extend(
            [
                "-loop",
                "1",
                "-framerate",
                "30",
                "-t",
                f"{seconds:g}",
                "-i",
                image,
            ]
        )
    if subtitle:
        argv.extend(["-i", str(subtitle)])
    chains: list[str] = []
    labels: list[str] = []
    for index, seconds in enumerate(durations):
        chains.append(
            f"[{index}:v]scale={width}:{height}:force_original_aspect_ratio=decrease,"
            f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,"
            f"trim=duration={seconds:g},setpts=PTS-STARTPTS[v{index}]"
        )
        labels.append(f"[v{index}]")
    chains.append(f"{''.join(labels)}concat=n={len(labels)}:v=1:a=0[outv]")
    argv.extend(["-filter_complex", ";".join(chains), "-map", "[outv]"])
    if subtitle:
        argv.extend(["-map", f"{len(durations)}:s", "-c:s", "mov_text"])
    argv.extend(
        [
            "-pix_fmt",
            "yuv420p",
            "-c:v",
            "libx264",
            "-r",
            "30",
            "-t",
            f"{total:g}",
            out_arg,
        ]
    )
    if Path(argv[0]).name in {"sh", "bash", "zsh", "dash"}:
        raise ValueError("generator must not be a shell")
    return argv


def _render_argv(template: list[str], job: MediaJob, out_arg: str) -> list[str]:
    """Substitute the five placeholders — one element in, one element out.

    `str.replace` per element, never a split: a prompt with spaces, quotes,
    semicolons, `$(…)`, backticks or newlines stays exactly one argv element.
    An unknown placeholder is a config error and raises (the row was already
    reported unavailable by :func:`probe_row`).
    """

    values = {
        "prompt": job.prompt,
        "out": out_arg,
        "duration": str(job.params["duration"]),
        "size": str(job.params["size"]),
        "seed": str(job.params["seed"]),
    }
    arkcli = _which("arkcli")
    argv: list[str] = []
    for element in template:
        rendered = element
        for token in _tokens(element):
            if token == "arkcli":
                rendered = rendered.replace("{" + token + "}", arkcli or "arkcli")
                continue
            if token not in values:
                raise ValueError(f"unknown placeholder {{{token}}}")
            rendered = rendered.replace("{" + token + "}", values[token])
        argv.append(rendered)
    if not argv:
        raise ValueError("empty argv_template")
    if argv[0] in {"sh", "bash", "zsh", "/bin/sh", "/bin/bash", "/bin/zsh"}:
        raise ValueError("generator must not be a shell")
    return argv


def _validate_slug(work: Any) -> str | None:
    if work is None:
        return None
    if not isinstance(work, str) or not _SLUG_RE.match(work) or work in {".", ".."}:
        raise bad_request(
            "work must be one path segment (no slash, no '..', <= 96 chars)",
            code="invalid_work",
        )
    return work


# -------------------------------------------------------------------- routes
@router.get("/generators")
async def list_generators(request: Request) -> dict[str, Any]:
    """One row per configured backend, with its probe result.

    `{items: [...]}` (not a bare array): that is the shape
    `apps/mobile/src/creation/transport.ts` already reads, and an object leaves
    room for `config_path`/`error` without another route.
    """

    manager: MediaManager = request.app.state.media
    # Probing shells out (`arkcli --version`/`auth status`); never block the
    # event loop for it. Cached forever afterwards.
    await manager.ensure_probed()
    return {
        "items": [_public_row(row) for row in manager.info()],
        "config_path": manager.config_path_text(),
        "error": manager.config_error(),
    }


@router.post("/jobs")
async def submit_job(request: Request) -> dict[str, Any]:
    body = await _json_body(request)
    manager: MediaManager = request.app.state.media
    kind = body.get("kind")
    if not isinstance(kind, str):
        raise bad_request("kind must be a string", code="bad_kind")
    job = await manager.submit(
        kind=kind,
        work=body.get("work"),
        prompt=body.get("prompt"),
        out=body.get("out"),
        params=body.get("params"),
        session=body.get("session"),
        inputs=body.get("inputs"),
    )
    return {"job_id": job.id, "status": job.status}


@router.get("/jobs")
async def list_jobs(request: Request) -> dict[str, Any]:
    manager: MediaManager = request.app.state.media
    session = request.query_params.get("session")
    return {"items": manager.list(session=session or None)}


@router.get("/jobs/{job_id}")
async def get_job(request: Request, job_id: str) -> dict[str, Any]:
    manager: MediaManager = request.app.state.media
    return manager.get(job_id).snapshot()


@router.delete("/jobs/{job_id}")
async def cancel_job(request: Request, job_id: str) -> dict[str, Any]:
    manager: MediaManager = request.app.state.media
    return (await manager.cancel(job_id)).snapshot()


async def _json_body(request: Request) -> dict[str, Any]:
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001 - invalid JSON is the client's bug
        raise bad_request("body must be a JSON object", code="invalid_json") from None
    if not isinstance(body, dict):
        raise bad_request("body must be a JSON object", code="invalid_json")
    return body


__all__ = [
    "ALLOWED_EXT",
    "MAX_BYTES",
    "MEDIA_CAPABILITY",
    "MediaJob",
    "MediaManager",
    "default_generators",
    "ensure_config",
    "probe_row",
    "router",
]
