"""Client for the ``/api/import/opencode`` routes (``docs/IMPORT_OPENCODE.md`` §5).

Two frozen routes:

* ``POST /api/import/opencode`` ``{dry_run?, since?, session_ids?, include_config?}``
  → one report (counts, config decisions, per-session skips, elapsed time);
* ``GET  /api/import/opencode/status`` → ``{last_run_at, cursor, counts}``.

Parsing opencode's SQLite database lives in ``nini-service`` and nowhere else —
the CLI and the desktop window are both thin clients of these two routes, so
there is exactly one implementation of the mapping. A service that predates the
routes answers 404/405/501, which is reported as :class:`ImportUnsupported`
("service 版本不支持导入，请升级", exit 2) instead of a traceback.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import httpx
from nini_protocol import trust_env_for_url

from nini_cli.config import Config
from nini_cli.i18n import t
from nini_cli.relay_api import error_message, headers, json_body

IMPORT_PATH = "/api/import/opencode"
STATUS_PATH = "/api/import/opencode/status"
UNSUPPORTED_STATUS = {404, 405, 501}


class ImportError(Exception):
    """The service answered but the import failed (exit 1)."""

    exit_code = 1


class ImportUnsupported(ImportError):
    """No import surface at all on this service (exit 2, "please upgrade")."""

    exit_code = 2


# ------------------------------------------------------------------ transport


def client(cfg: Config, timeout: float | httpx.Timeout = 30.0) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        base_url=cfg.service_url,
        headers=headers(),
        timeout=timeout,
        trust_env=trust_env_for_url(cfg.service_url),
    )


def check(response: httpx.Response) -> None:
    if response.status_code < 400:
        return
    if response.status_code in UNSUPPORTED_STATUS:
        raise ImportUnsupported(t("import.error.unsupported"))
    raise ImportError(f"HTTP {response.status_code}: {error_message(response)}")


def request_body(
    *,
    dry_run: bool = False,
    relink: bool = False,
    since: str | None = None,
    session_ids: list[str] | None = None,
    include_config: bool = True,
) -> dict[str, Any]:
    """The POST body, with absent filters omitted rather than sent as ``null``."""
    body: dict[str, Any] = {"dry_run": dry_run, "include_config": include_config}
    if relink:
        body["relink"] = True
    if since:
        body["since"] = since
    if session_ids:
        body["session_ids"] = list(session_ids)
    return body


async def _post(cfg: Config, body: dict[str, Any]) -> Report:
    # A full import of ~100k messages is documented at < 60 s; the read timeout
    # is generous so a slow disk is not mistaken for a broken service.
    timeout = httpx.Timeout(10.0, connect=10.0, read=900.0, write=30.0, pool=10.0)
    async with client(cfg, timeout=timeout) as http:
        response = await http.post(IMPORT_PATH, json=body)
    check(response)
    return Report.from_payload(json_body(response) or {}, dry_run=bool(body.get("dry_run")))


async def scan(
    cfg: Config,
    *,
    since: str | None = None,
    session_ids: list[str] | None = None,
    include_config: bool = True,
) -> Report:
    """``dry_run=true``: counts + the session list + what config would change."""
    return await _post(
        cfg,
        request_body(
            dry_run=True, since=since, session_ids=session_ids, include_config=include_config
        ),
    )


async def run(
    cfg: Config,
    *,
    relink: bool = False,
    since: str | None = None,
    session_ids: list[str] | None = None,
    include_config: bool = True,
) -> Report:
    """The real import (idempotent: a re-run only updates rows)."""
    return await _post(
        cfg,
        request_body(
            dry_run=False,
            relink=relink,
            since=since,
            session_ids=session_ids,
            include_config=include_config,
        ),
    )


async def status(cfg: Config, *, timeout: float = 5.0) -> dict[str, Any] | None:
    """``GET /status`` payload, or ``None`` when the route is missing/unreachable."""
    state, payload = await status_probe(cfg, timeout=timeout)
    return payload if state == "ok" else None


async def status_probe(cfg: Config, *, timeout: float = 5.0) -> tuple[str, dict[str, Any] | None]:
    """``(state, payload)`` with ``state ∈ {ok, unsupported, unreachable}``.

    `nini doctor` needs to tell "no route yet" from "service is down", so this
    never raises: a probe must not turn a health check into a traceback.
    """
    try:
        async with client(cfg, timeout=timeout) as http:
            response = await http.get(STATUS_PATH)
    except httpx.HTTPError:
        return "unreachable", None
    except Exception:  # noqa: BLE001 - a probe must never break `nini doctor`
        return "unreachable", None
    if response.status_code in UNSUPPORTED_STATUS:
        return "unsupported", None
    if response.status_code >= 400:
        return "unreachable", None
    payload = json_body(response)
    return ("ok", payload) if payload is not None else ("unreachable", None)


async def watch_progress(
    cfg: Config,
    sink: Any,
    *,
    interval: float,
    stop: asyncio.Event,
    timeout: float = 5.0,
) -> None:
    """Poll ``/status`` every ``interval`` seconds until ``stop`` is set.

    The import POST is a single long request with no streaming body, so "how many
    sessions have been processed" has to come from the status route. Ticks are
    best effort: a failed probe is skipped, not fatal.
    """
    while True:
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
            return
        except TimeoutError:
            pass
        payload = await status(cfg, timeout=timeout)
        if payload is not None:
            sink(payload)


def import_with_progress(
    cfg: Config,
    *,
    relink: bool = False,
    since: str | None = None,
    session_ids: list[str] | None = None,
    include_config: bool = True,
    sink: Any | None = None,
    interval: float = 2.0,
) -> Report:
    """Blocking import; ``sink`` receives each status snapshot while it runs."""

    async def _run() -> Report:
        stop = asyncio.Event()
        watcher: asyncio.Task[None] | None = None
        if sink is not None:
            watcher = asyncio.create_task(watch_progress(cfg, sink, interval=interval, stop=stop))
        try:
            return await run(
                cfg,
                relink=relink,
                since=since,
                session_ids=session_ids,
                include_config=include_config,
            )
        finally:
            stop.set()
            if watcher is not None:
                watcher.cancel()
                try:
                    await watcher
                except (asyncio.CancelledError, Exception):  # noqa: BLE001
                    pass

    return asyncio.run(_run())


# --------------------------------------------------------------------- models


@dataclass(slots=True)
class SessionRow:
    """One opencode session, as listed by the scan (dry-run) response."""

    id: str
    title: str = ""
    directory: str = ""
    created_at: str | None = None
    message_count: int | None = None
    imported: bool | None = None
    parent_id: str | None = None
    kind: str | None = None
    label: str | None = None

    @classmethod
    def from_payload(cls, payload: dict[str, Any]) -> SessionRow:
        identifier = payload.get("id") or payload.get("session_id") or payload.get("source_id")
        return cls(
            id=str(identifier or ""),
            title=str(payload.get("title") or ""),
            directory=str(payload.get("directory") or payload.get("cwd") or ""),
            created_at=_first_str(payload, "created_at", "time_created", "updated_at"),
            message_count=_first_int(payload, "message_count", "messages", "messages_total"),
            imported=_first_bool(payload, "imported", "already_imported"),
            parent_id=_first_str(payload, "parent_id"),
            kind=_first_str(payload, "kind"),
            label=_first_str(payload, "label"),
        )

    def to_json(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "title": self.title,
            "directory": self.directory,
            "created_at": self.created_at,
            "message_count": self.message_count,
            "imported": self.imported,
            "parent_id": self.parent_id,
            "kind": self.kind,
            "label": self.label,
        }


@dataclass(slots=True)
class Report:
    """A normalised import/scan response (missing fields default to zero/empty)."""

    dry_run: bool = False
    relink: bool = False
    sessions_imported: int = 0
    sessions_updated: int = 0
    sessions_root: int = 0
    sessions_subagent: int = 0
    subagents_imported: int = 0
    subagents_updated: int = 0
    orphaned_parents: int = 0
    relinked: int = 0
    roots: int = 0
    unmatched: int = 0
    matched: int = 0
    messages_imported: int = 0
    parts_imported: int = 0
    sessions_scanned: int | None = None
    messages_scanned: int | None = None
    skipped: list[dict[str, Any]] = field(default_factory=list)
    mcp_imported: list[str] = field(default_factory=list)
    mcp_skipped: list[str] = field(default_factory=list)
    model: str | None = None
    warnings: list[str] = field(default_factory=list)
    elapsed_ms: float = 0.0
    sessions: list[SessionRow] = field(default_factory=list)
    raw: dict[str, Any] = field(default_factory=dict)

    # -- construction ----------------------------------------------------
    @classmethod
    def from_payload(cls, payload: dict[str, Any], *, dry_run: bool = False) -> Report:
        config = payload.get("config")
        config = config if isinstance(config, dict) else {}
        skipped_raw = payload.get("skipped")
        skipped = [
            item if isinstance(item, dict) else {"session_id": str(item), "reason": "skipped"}
            for item in (skipped_raw if isinstance(skipped_raw, list) else [])
        ]
        sessions_raw = payload.get("sessions")
        sessions = [
            SessionRow.from_payload(item)
            for item in (sessions_raw if isinstance(sessions_raw, list) else [])
            if isinstance(item, dict)
        ]
        report = cls(
            dry_run=bool(payload.get("dry_run", dry_run)),
            relink=bool(payload.get("relink", False)),
            sessions_imported=_first_int(payload, "sessions_imported") or 0,
            sessions_updated=_first_int(payload, "sessions_updated") or 0,
            sessions_root=_first_int(payload, "sessions_root", "root_sessions_scanned") or 0,
            sessions_subagent=_first_int(payload, "sessions_subagent", "subagent_sessions_scanned")
            or 0,
            subagents_imported=_first_int(payload, "subagents_imported") or 0,
            subagents_updated=_first_int(payload, "subagents_updated") or 0,
            orphaned_parents=_first_int(payload, "orphaned_parents") or 0,
            relinked=_first_int(payload, "relinked") or 0,
            roots=_first_int(payload, "roots") or 0,
            unmatched=_first_int(payload, "unmatched") or 0,
            matched=_first_int(payload, "matched") or 0,
            messages_imported=_first_int(payload, "messages_imported") or 0,
            parts_imported=_first_int(payload, "parts_imported") or 0,
            sessions_scanned=_first_int(
                payload, "sessions_scanned", "sessions_total", "scanned_sessions"
            ),
            messages_scanned=_first_int(
                payload, "messages_scanned", "messages_total", "scanned_messages"
            ),
            skipped=skipped,
            mcp_imported=_names(config.get("mcp_imported")),
            mcp_skipped=_names(config.get("mcp_skipped")),
            model=_first_str(config, "model"),
            warnings=[str(item) for item in (config.get("warnings") or []) if str(item).strip()],
            elapsed_ms=float(_first_int(payload, "elapsed_ms") or 0.0),
            sessions=sessions,
            raw=payload,
        )
        if report.sessions_scanned is None and sessions:
            report.sessions_scanned = len(sessions)
        if report.messages_scanned is None and sessions:
            counts = [row.message_count for row in sessions if row.message_count]
            report.messages_scanned = sum(counts) if counts else None
        return report

    # -- derived ---------------------------------------------------------
    @property
    def manual_key_needed(self) -> bool:
        """A model is proposed but the key is never imported (see §2.3)."""
        return bool(self.model) or bool(self.warnings)

    @property
    def total_scanned_sessions(self) -> int:
        return self.sessions_scanned if self.sessions_scanned is not None else len(self.sessions)

    def to_json(self) -> dict[str, Any]:
        return {
            "dry_run": self.dry_run,
            "relink": self.relink,
            "sessions_imported": self.sessions_imported,
            "sessions_updated": self.sessions_updated,
            "sessions_root": self.sessions_root,
            "sessions_subagent": self.sessions_subagent,
            "subagents_imported": self.subagents_imported,
            "subagents_updated": self.subagents_updated,
            "orphaned_parents": self.orphaned_parents,
            "relinked": self.relinked,
            "roots": self.roots,
            "unmatched": self.unmatched,
            "matched": self.matched,
            "messages_imported": self.messages_imported,
            "parts_imported": self.parts_imported,
            "sessions_scanned": self.sessions_scanned,
            "messages_scanned": self.messages_scanned,
            "skipped": self.skipped,
            "config": {
                "mcp_imported": self.mcp_imported,
                "mcp_skipped": self.mcp_skipped,
                "model": self.model,
                "warnings": self.warnings,
            },
            "elapsed_ms": self.elapsed_ms,
            "sessions": [row.to_json() for row in self.sessions],
        }


# ------------------------------------------------------------------ helpers


def opencode_db_path() -> Path:
    """Where opencode keeps its SQLite database (``NINI_OPENCODE_DB`` overrides).

    Only ever ``stat``-ed here: the schema is the service's business.
    """
    import os

    override = os.environ.get("NINI_OPENCODE_DB")
    if override:
        return Path(override).expanduser()
    data_home = os.environ.get("XDG_DATA_HOME") or "~/.local/share"
    return Path(data_home).expanduser() / "opencode" / "opencode.db"


def _first_int(payload: dict[str, Any], *keys: str) -> int | None:
    for key in keys:
        value = payload.get(key)
        if isinstance(value, bool):
            continue
        if isinstance(value, int):
            return value
        if isinstance(value, float):
            return int(value)
        if isinstance(value, str) and value.strip().lstrip("-").isdigit():
            return int(value.strip())
    return None


def _first_str(payload: dict[str, Any], *keys: str) -> str | None:
    for key in keys:
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def _first_bool(payload: dict[str, Any], *keys: str) -> bool | None:
    for key in keys:
        value = payload.get(key)
        if isinstance(value, bool):
            return value
    return None


def _names(value: Any) -> list[str]:
    """``["a", {"name": "b"}]`` → ``["a", "b"]``; anything else is dropped."""
    if not isinstance(value, list):
        return []
    names: list[str] = []
    for item in value:
        if isinstance(item, str) and item.strip():
            names.append(item.strip())
        elif isinstance(item, dict):
            name = item.get("name") or item.get("server") or item.get("title")
            if isinstance(name, str) and name.strip():
                names.append(name.strip())
    return names


__all__ = [
    "IMPORT_PATH",
    "STATUS_PATH",
    "ImportError",
    "ImportUnsupported",
    "Report",
    "SessionRow",
    "check",
    "client",
    "import_with_progress",
    "opencode_db_path",
    "request_body",
    "run",
    "scan",
    "status",
    "status_probe",
    "watch_progress",
]
