"""Import opencode history + config into Nini (``docs/IMPORT_OPENCODE.md``).

Design constraints that shape this module:

* **The source database is opened read-only** (``mode=ro`` + ``query_only``) and
  is never copied. Sessions are streamed one at a time, so a 1 GB database does
  not have to fit in memory and a running opencode process is not blocked.
* **The importer is idempotent.** Rows carry ``(source='opencode', source_id)``
  and every write is an ``INSERT … ON CONFLICT DO UPDATE`` (see
  :meth:`nini_core.store.SqliteStore.import_upsert`). A session cursor in
  ``import_state`` lets a re-run read only ``seq > last_message_seq``.
* **No events are published.** Importing 100k messages through the normal path
  would flood every connected client with ``message.created``; the REST report
  (and ``/api/import/opencode/status``) is the progress channel instead.

The mapping itself lives in :func:`map_messages` and :func:`map_session`, which
are pure functions so the golden tests can pin them without a database.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import sqlite3
import tempfile
import time
from collections import Counter
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote

log = logging.getLogger("nini_service.importers.opencode")

SOURCE = "opencode"
DEFAULT_BATCH_SIZE = 500
#: opencode `session_message.type` values that are real conversation content.
KEPT_TYPES = ("user", "assistant", "system", "shell")
#: Types that exist in the DB but are not dialogue (doc §2.2) — counted, skipped.
SKIPPED_TYPES = (
    "synthetic",
    "compaction",
    "idle",
    "model-switched",
    "location-switched",
)
#: Assistant content block types that become parts.
CONTENT_PART_TYPES = ("text", "reasoning", "tool")

DEFAULT_CONFIG_PATH = "~/.config/opencode/opencode.json"


class ImportUnavailable(Exception):
    """The runtime has no durable store that supports import (e.g. the stub)."""


class ImportSourceError(Exception):
    """The opencode database/config is missing or unreadable (``import_failed``)."""


@dataclass(slots=True)
class ImportOptions:
    dry_run: bool = False
    since: date | None = None
    session_ids: list[str] | None = None
    include_config: bool = True


@dataclass(slots=True)
class _Counters:
    sessions_created: int = 0
    sessions_updated: int = 0
    messages_created: int = 0
    messages_updated: int = 0
    parts_created: int = 0
    parts_updated: int = 0
    messages_read: int = 0
    skipped_types: Counter[str] = field(default_factory=Counter)

    def add(self, counts: dict[str, int]) -> None:
        for key in (
            "sessions_created",
            "sessions_updated",
            "messages_created",
            "messages_updated",
            "parts_created",
            "parts_updated",
        ):
            setattr(self, key, getattr(self, key) + int(counts.get(key) or 0))


# ---------------------------------------------------------------------------
# paths / io helpers
# ---------------------------------------------------------------------------


def opencode_db_path() -> Path:
    """``NINI_OPENCODE_DB`` wins; otherwise the XDG data dir (doc §1)."""
    override = os.environ.get("NINI_OPENCODE_DB")
    if override and override.strip():
        return Path(override).expanduser()
    data_home = os.environ.get("XDG_DATA_HOME") or "~/.local/share"
    return Path(data_home).expanduser() / "opencode" / "opencode.db"


def opencode_config_path() -> Path:
    override = os.environ.get("NINI_OPENCODE_CONFIG")
    if override and override.strip():
        return Path(override).expanduser()
    return Path(DEFAULT_CONFIG_PATH).expanduser()


def _connect_readonly(db_path: Path) -> sqlite3.Connection:
    """Open ``db_path`` without ever taking a write lock.

    ``mode=ro`` makes accidental writes an error at the SQLite level; the
    ``query_only`` pragma is a second belt so a typo cannot corrupt another
    agent's database.
    """
    uri = f"file:{quote(str(db_path))}?mode=ro"
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=10.0)
    except sqlite3.Error as exc:  # pragma: no cover - environmental
        raise ImportSourceError(f"cannot open opencode database {db_path}: {exc}") from exc
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only=ON")
    return conn


def _ms_to_iso(value: Any) -> str:
    try:
        stamp = float(value) / 1000.0
    except (TypeError, ValueError):
        stamp = time.time()
    return datetime.fromtimestamp(stamp, UTC).isoformat()


def _json_or_none(raw: Any) -> Any:
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return None


def _load_config_file(path: Path) -> dict[str, Any]:
    """Read opencode's JSON/JSONC config (comments and trailing commas tolerated)."""
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise ImportSourceError(f"cannot read opencode config {path}: {exc}") from exc
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        parsed = _loads_jsonc(text, path)
    if not isinstance(parsed, dict):
        raise ImportSourceError(f"opencode config {path} must be a JSON object")
    return parsed


def _loads_jsonc(text: str, path: Path) -> dict[str, Any]:
    """Minimal JSONC support: strip line/block comments and trailing commas."""
    out: list[str] = []
    index = 0
    in_string = False
    escaped = False
    length = len(text)
    while index < length:
        char = text[index]
        nxt = text[index + 1] if index + 1 < length else ""
        if in_string:
            out.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            index += 1
            continue
        if char == '"':
            in_string = True
            out.append(char)
            index += 1
            continue
        if char == "/" and nxt == "/":
            while index < length and text[index] not in "\r\n":
                index += 1
            continue
        if char == "/" and nxt == "*":
            end = text.find("*/", index + 2)
            index = length if end == -1 else end + 2
            continue
        out.append(char)
        index += 1
    cleaned = "".join(out)
    # Drop a comma that is only followed by whitespace + a closing bracket.
    result: list[str] = []
    in_string = False
    escaped = False
    for idx, char in enumerate(cleaned):
        if in_string:
            result.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            continue
        if char == '"':
            in_string = True
            result.append(char)
            continue
        if char == ",":
            rest = cleaned[idx + 1 :]
            if rest.lstrip()[:1] in ("}", "]"):
                continue
        result.append(char)
    try:
        value = json.loads("".join(result))
    except json.JSONDecodeError as exc:
        raise ImportSourceError(f"invalid JSON in opencode config {path}: {exc}") from exc
    if not isinstance(value, dict):
        raise ImportSourceError(f"opencode config {path} must be a JSON object")
    return value


# ---------------------------------------------------------------------------
# pure mapping functions (unit-testable without sqlite)
# ---------------------------------------------------------------------------


def model_display(model: Any) -> str | None:
    """opencode model JSON/string -> ``provider/model`` (doc §2.1)."""
    if isinstance(model, str) and model.strip():
        return model.strip()
    if not isinstance(model, dict):
        return None
    model_id = model.get("id") or model.get("modelID") or model.get("model")
    provider = model.get("providerID") or model.get("provider")
    if isinstance(model_id, str) and model_id.strip():
        if isinstance(provider, str) and provider.strip():
            return f"{provider.strip()}/{model_id.strip()}"
        return model_id.strip()
    return None


def session_title(title: Any, directory: Any) -> str:
    """Blank titles fall back to the directory's last segment (doc §2.1)."""
    if isinstance(title, str) and title.strip():
        return title.strip()
    if isinstance(directory, str) and directory.strip():
        name = Path(directory.rstrip("/")).name
        if name:
            return name
    return "opencode session"


def map_session(row: Any) -> dict[str, Any]:
    """One ``session_v2`` row -> a Nini session row (``id = oc_<opencode id>``)."""
    source_id = str(row["id"])
    directory = row["directory"] if "directory" in row.keys() else None
    model = _json_or_none(row["model"]) if "model" in row.keys() else None
    return {
        "id": f"oc_{source_id}",
        "source_id": source_id,
        "title": session_title(row["title"] if "title" in row.keys() else None, directory),
        "cwd": directory,
        "model": model_display(model),
        "status": "idle",
        "created_at": _ms_to_iso(row["time_created"]),
        "updated_at": _ms_to_iso(row["time_updated"]),
    }


def _part(
    *,
    message: dict[str, Any],
    oc_message_id: str,
    ordinal: int,
    part_type: str,
    text: str | None = None,
    tool: dict[str, Any] | None = None,
    state: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        # `<message_id>:<ordinal>` is the frozen stable id (doc §2.2).
        "id": f"{message['id']}:{ordinal}",
        "source_id": f"{oc_message_id}:{ordinal}",
        "message_id": message["id"],
        "session": message["session"],
        "idx": ordinal,
        "type": part_type,
        "text": text,
        "tool": tool,
        "state": state,
        "created_at": message["created_at"],
    }


def _file_state(item: Any) -> dict[str, Any]:
    """Keep file metadata, drop the base64 payload (it would double the DB size)."""
    if not isinstance(item, dict):
        return {"data_omitted": True}
    keep = {
        "name": item.get("name"),
        "mime": item.get("mime"),
        "source": item.get("source"),
        "mention": item.get("mention"),
    }
    raw = item.get("data")
    if isinstance(raw, str):
        keep["encoded_bytes"] = len(raw)
    keep["data_omitted"] = True
    return {key: value for key, value in keep.items() if value is not None}


def map_messages(
    rows: Sequence[Any],
    *,
    nini_session_id: str,
    skipped_types: Counter[str] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Map ``session_message`` rows to Nini message + part rows.

    Pure function: ``rows`` only needs ``id``/``type``/``seq``/``time_created``/
    ``data`` keys (sqlite rows or dicts both work). Skipped message types are
    counted in ``skipped_types`` instead of raising.
    """
    skipped = skipped_types if skipped_types is not None else Counter()
    messages: list[dict[str, Any]] = []
    parts: list[dict[str, Any]] = []
    for row in rows:
        msg_type = str(row["type"])
        if msg_type not in KEPT_TYPES:
            skipped[msg_type] += 1
            continue
        oc_message_id = str(row["id"])
        created_at = _ms_to_iso(row["time_created"])
        data = _json_or_none(row["data"])
        if not isinstance(data, dict):
            skipped["invalid-json"] += 1
            continue
        message = {
            "id": f"oc_{oc_message_id}",
            "source_id": oc_message_id,
            "session": nini_session_id,
            "role": "user",
            "content": "",
            "data": {
                "source": SOURCE,
                "seq": int(row["seq"]),
                "opencode_type": msg_type,
            },
            "created_at": created_at,
        }
        message_parts: list[dict[str, Any]] = []
        if msg_type == "user":
            message["role"] = "user"
            text = data.get("text")
            if isinstance(text, str):
                message_parts.append(
                    _part(
                        message=message,
                        oc_message_id=oc_message_id,
                        ordinal=len(message_parts),
                        part_type="text",
                        text=text,
                    )
                )
            for item in _as_list(data.get("files")):
                message_parts.append(
                    _part(
                        message=message,
                        oc_message_id=oc_message_id,
                        ordinal=len(message_parts),
                        part_type="file",
                        state=_file_state(item),
                    )
                )
        elif msg_type == "assistant":
            message["role"] = "assistant"
            for block in _as_list(data.get("content")):
                if not isinstance(block, dict):
                    continue
                block_type = block.get("type")
                if block_type == "text":
                    message_parts.append(
                        _part(
                            message=message,
                            oc_message_id=oc_message_id,
                            ordinal=len(message_parts),
                            part_type="text",
                            text=block.get("text"),
                        )
                    )
                elif block_type == "reasoning":
                    message_parts.append(
                        _part(
                            message=message,
                            oc_message_id=oc_message_id,
                            ordinal=len(message_parts),
                            part_type="reasoning",
                            text=block.get("text"),
                        )
                    )
                elif block_type == "tool":
                    state = block.get("state") if isinstance(block.get("state"), dict) else None
                    tool = {
                        "name": block.get("name"),
                        "input": (state or {}).get("input"),
                    }
                    if block.get("id"):
                        tool["call_id"] = block["id"]
                    message_parts.append(
                        _part(
                            message=message,
                            oc_message_id=oc_message_id,
                            ordinal=len(message_parts),
                            part_type="tool",
                            tool=tool,
                            state=state,
                        )
                    )
                else:
                    skipped[f"content:{block_type}"] += 1
        elif msg_type == "system":
            message["role"] = "system"
            text = data.get("text")
            if isinstance(text, str):
                message_parts.append(
                    _part(
                        message=message,
                        oc_message_id=oc_message_id,
                        ordinal=0,
                        part_type="text",
                        text=text,
                    )
                )
        elif msg_type == "shell":
            message["role"] = "system"
            output = data.get("output")
            message_parts.append(
                _part(
                    message=message,
                    oc_message_id=oc_message_id,
                    ordinal=0,
                    part_type="tool",
                    tool={"name": "shell", "input": {"command": data.get("command")}},
                    state={
                        "status": data.get("status"),
                        "exit": data.get("exit"),
                        "output": output,
                    },
                )
            )
        message["content"] = "".join(
            part["text"] or "" for part in message_parts if part["type"] == "text"
        )
        messages.append(message)
        parts.extend(message_parts)
    return messages, parts


# ---------------------------------------------------------------------------
# importer
# ---------------------------------------------------------------------------


class OpencodeImporter:
    """Read-only opencode reader that writes through ``store.import_upsert``."""

    def __init__(
        self,
        *,
        db_path: Path | str | None = None,
        config_path: Path | str | None = None,
        mcp_path: Path | str | None = None,
        batch_size: int = DEFAULT_BATCH_SIZE,
    ) -> None:
        self.db_path = Path(db_path).expanduser() if db_path else opencode_db_path()
        self.config_path = Path(config_path).expanduser() if config_path else opencode_config_path()
        self.mcp_path = Path(mcp_path).expanduser() if mcp_path else None
        self.batch_size = max(1, int(batch_size))

    # -- scan --------------------------------------------------------------
    def scan_sessions(
        self, *, since: date | None = None, session_ids: Sequence[str] | None = None
    ) -> list[tuple[dict[str, Any], dict[str, int]]]:
        """Sessions that match the filters, with raw message/part counts."""
        if not self.db_path.exists():
            raise ImportSourceError(f"opencode database not found: {self.db_path}")
        sql = "SELECT id, title, directory, model, time_created, time_updated FROM session_v2"
        params: list[Any] = []
        if since is not None:
            midnight = datetime(since.year, since.month, since.day, tzinfo=UTC)
            sql += " WHERE time_updated >= ?"
            params.append(int(midnight.timestamp() * 1000))
        sql += " ORDER BY time_updated DESC, id"
        conn = _connect_readonly(self.db_path)
        try:
            rows = [dict(row) for row in conn.execute(sql, params).fetchall()]
            if session_ids:
                wanted = {str(item) for item in session_ids}
                rows = [row for row in rows if str(row["id"]) in wanted]
            counts = _message_counts(conn, [str(row["id"]) for row in rows])
        finally:
            conn.close()
        return [(row, counts.get(str(row["id"]), _empty_counts())) for row in rows]

    def import_session_rows(self, oc_session_id: str, *, after_seq: int = 0) -> dict[str, Any]:
        """Read + map one session in a worker thread (I/O + JSON parsing)."""
        if not self.db_path.exists():
            raise ImportSourceError(f"opencode database not found: {self.db_path}")
        conn = _connect_readonly(self.db_path)
        try:
            session_row = conn.execute(
                "SELECT id, title, directory, model, time_created, time_updated"
                " FROM session_v2 WHERE id=?",
                (oc_session_id,),
            ).fetchone()
            if session_row is None:
                raise ImportSourceError(f"session {oc_session_id} not found")
            rows = conn.execute(
                "SELECT id, type, seq, time_created, data FROM session_message"
                " WHERE session_id=? AND seq>? ORDER BY seq, id",
                (oc_session_id, int(after_seq)),
            ).fetchall()
        finally:
            conn.close()
        session = map_session(session_row)
        skipped: Counter[str] = Counter()
        messages, parts = map_messages(rows, nini_session_id=session["id"], skipped_types=skipped)
        max_seq = max((int(row["seq"]) for row in rows), default=int(after_seq))
        return {
            "session": session,
            "messages": messages,
            "parts": parts,
            "max_seq": max_seq,
            "read": len(rows),
            "skipped": skipped,
        }

    # -- config ------------------------------------------------------------
    def plan_config(self) -> tuple[dict[str, Any], dict[str, Any] | None]:
        """Return ``(report_config, merged_mcp_servers|None)`` without writing."""
        report: dict[str, Any] = {
            "mcp_imported": [],
            "mcp_skipped": [],
            "model": None,
            "warnings": [],
        }
        if not self.config_path.exists():
            report["warnings"].append(f"opencode 配置不存在：{self.config_path}")
            return report, None
        try:
            config = _load_config_file(self.config_path)
        except ImportSourceError as exc:
            report["warnings"].append(str(exc))
            return report, None
        report["model"] = model_display(config.get("model"))
        raw_mcp = config.get("mcp")
        if isinstance(raw_mcp, dict):
            for name, entry in raw_mcp.items():
                if not isinstance(name, str) or not name.strip():
                    report["warnings"].append(f"mcp 条目名称无效：{name!r}")
                    continue
                name = name.strip()
                if not isinstance(entry, dict):
                    report["warnings"].append(f"mcp.{name} 不是对象，已跳过")
                    report["mcp_skipped"].append(name)
                    continue
                if entry.get("type") != "local":
                    # Nini V1 speaks stdio only (doc §2.3).
                    report["mcp_skipped"].append(name)
                    continue
                server = _mcp_server(name, entry, report["warnings"])
                if server is None:
                    report["mcp_skipped"].append(name)
                    continue
                report["mcp_imported"].append(name)
                if report.get("servers") is None:
                    report["servers"] = {}
                report["servers"][name] = server
        merged = self._merge_mcp(report.pop("servers", {}) or {}, report["warnings"])
        return report, merged

    def _merge_mcp(self, imported: dict[str, Any], warnings: list[str]) -> dict[str, Any] | None:
        if not imported:
            return None
        if self.mcp_path is None:
            warnings.append("未配置 MCP 写入路径，跳过写入")
            return None
        existing: dict[str, Any] = {}
        if self.mcp_path is not None and self.mcp_path.exists():
            try:
                raw = self.mcp_path.read_text(encoding="utf-8")
                parsed = json.loads(raw) if raw.strip() else {}
            except (OSError, json.JSONDecodeError) as exc:
                warnings.append(f"无法读取 {self.mcp_path}，未写入 MCP：{exc}")
                return None
            if not isinstance(parsed, dict):
                warnings.append(f"{self.mcp_path} 不是 JSON 对象，未写入 MCP")
                return None
            existing = parsed
        servers = existing.get("mcpServers")
        servers = dict(servers) if isinstance(servers, dict) else {}
        servers.update(imported)
        merged = dict(existing)
        merged["mcpServers"] = servers
        return merged

    def write_mcp(self, merged: dict[str, Any]) -> None:
        assert self.mcp_path is not None
        self.mcp_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        payload = json.dumps(merged, indent=2, ensure_ascii=False) + "\n"
        target = self.mcp_path
        fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), prefix=".mcp-", suffix=".json")
        tmp = Path(tmp_name)
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(payload)
            os.replace(tmp, target)
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise
        os.chmod(target, 0o600)

    # -- run ---------------------------------------------------------------
    async def run(
        self,
        store: Any,
        *,
        options: ImportOptions,
        progress: Callable[[int, int], None] | None = None,
    ) -> dict[str, Any]:
        started = time.perf_counter()
        if not hasattr(store, "import_upsert"):
            raise ImportUnavailable("current runtime does not support import")

        scanned = await asyncio.to_thread(
            self.scan_sessions, since=options.since, session_ids=options.session_ids
        )
        existing = await store.imported_session_ids(SOURCE)
        present = {str(row["id"]) for row, _ in scanned}
        missing = [str(item) for item in (options.session_ids or []) if str(item) not in present]

        sessions_report = [
            {
                "id": str(row["id"]),
                "title": session_title(row.get("title"), row.get("directory")),
                "directory": row.get("directory") or "",
                "created_at": _ms_to_iso(row.get("time_created")),
                "message_count": int(counts["total"]),
                "imported": str(row["id"]) in existing,
            }
            for row, counts in scanned
        ]
        messages_scanned = sum(int(counts["total"]) for _, counts in scanned)
        messages_mapped = sum(int(counts["mapped"]) for _, counts in scanned)
        parts_planned = sum(int(counts["parts"]) for _, counts in scanned)

        report: dict[str, Any] = {
            "dry_run": bool(options.dry_run),
            "sessions_imported": 0,
            "sessions_updated": 0,
            "messages_imported": 0,
            "parts_imported": 0,
            "sessions_scanned": len(scanned),
            "messages_scanned": messages_scanned,
            "messages_read": 0,
            "messages_skipped": messages_scanned - messages_mapped,
            "skipped_types": {},
            "config": {
                "mcp_imported": [],
                "mcp_skipped": [],
                "model": None,
                "warnings": [],
            },
            "skipped": [
                {"session_id": item, "reason": "not found in opencode database"} for item in missing
            ],
            "elapsed_ms": 0,
            "sessions": sessions_report,
        }

        if options.include_config:
            config_report, merged_mcp = await asyncio.to_thread(self.plan_config)
            report["config"] = config_report
            if not options.dry_run and merged_mcp is not None:
                await asyncio.to_thread(self.write_mcp, merged_mcp)
        if options.dry_run:
            report["sessions_imported"] = sum(1 for row in sessions_report if not row["imported"])
            report["sessions_updated"] = sum(1 for row in sessions_report if row["imported"])
            report["messages_imported"] = messages_mapped
            report["parts_imported"] = parts_planned
            report["elapsed_ms"] = int((time.perf_counter() - started) * 1000)
            return report

        counters = _Counters()
        processed_sessions = 0
        processed_messages = 0
        for row, _counts in scanned:
            oc_id = str(row["id"])
            processed_sessions += 1
            try:
                state = await store.import_state(SOURCE, oc_id)
                after_seq = int((state or {}).get("last_message_seq") or 0)
                payload = await asyncio.to_thread(
                    self.import_session_rows, oc_id, after_seq=after_seq
                )
                await self._write_session(
                    store, payload, counters, previous_state=state is not None
                )
                counters.messages_read += int(payload["read"])
                counters.skipped_types.update(payload["skipped"])
            except Exception as exc:  # noqa: BLE001 - one bad session must not abort all
                log.warning("opencode session %s skipped: %s", oc_id, exc)
                report["skipped"].append({"session_id": oc_id, "reason": str(exc)})
            processed_messages = counters.messages_read
            if progress is not None:
                progress(processed_sessions, processed_messages)

        report["sessions_imported"] = counters.sessions_created
        report["sessions_updated"] = counters.sessions_updated
        report["messages_imported"] = counters.messages_created
        report["parts_imported"] = counters.parts_created
        report["messages_read"] = counters.messages_read
        report["skipped_types"] = dict(sorted(counters.skipped_types.items()))
        report["elapsed_ms"] = int((time.perf_counter() - started) * 1000)
        return report

    async def _write_session(
        self,
        store: Any,
        payload: dict[str, Any],
        counters: _Counters,
        *,
        previous_state: bool,
    ) -> None:
        session = payload["session"]
        counters.add(await store.import_upsert(source=SOURCE, sessions=[session]))
        messages: list[dict[str, Any]] = payload["messages"]
        parts_by_message: dict[str, list[dict[str, Any]]] = {}
        for part in payload["parts"]:
            parts_by_message.setdefault(part["message_id"], []).append(part)

        state_row = {
            "session_id": session["source_id"],
            "last_message_seq": int(payload["max_seq"]),
            "updated_at": datetime.now(UTC).isoformat(),
        }
        if not messages:
            if payload["max_seq"] and (not previous_state or payload["read"]):
                # Only skipped/invalid rows: advance the cursor so a re-run does
                # not rescan them, but there is nothing to write in the way of
                # messages or parts.
                await store.import_upsert(source=SOURCE, states=[state_row])
            return
        batch = self.batch_size
        for start in range(0, len(messages), batch):
            chunk = messages[start : start + batch]
            chunk_parts = [
                part for message in chunk for part in parts_by_message.get(message["id"], [])
            ]
            last = start + batch >= len(messages)
            counters.add(
                await store.import_upsert(
                    source=SOURCE,
                    messages=chunk,
                    parts=chunk_parts,
                    states=[state_row] if last else [],
                )
            )


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def _empty_counts() -> dict[str, int]:
    return {"total": 0, "mapped": 0, "parts": 0}


def _as_list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def _message_counts(
    conn: sqlite3.Connection, session_ids: Sequence[str]
) -> dict[str, dict[str, int]]:
    """Raw/mapped/part estimates per session, computed in SQL (dry-run fast path)."""
    result: dict[str, dict[str, int]] = {}
    ids = [str(item) for item in session_ids if item]
    for start in range(0, len(ids), 900):
        chunk = ids[start : start + 900]
        marks = ",".join("?" for _ in chunk)
        rows = conn.execute(
            "SELECT session_id,"
            " COUNT(*) AS total,"
            " SUM(CASE WHEN type IN ('user','assistant','system','shell')"
            "   AND json_valid(data) THEN 1 ELSE 0 END) AS mapped,"
            " SUM(CASE"
            "   WHEN type='user' THEN CASE WHEN json_valid(data)"
            "     THEN 1 + COALESCE(json_array_length(json_extract(data,'$.files')),0) ELSE 1 END"
            "   WHEN type='assistant' THEN CASE WHEN json_valid(data)"
            "     THEN COALESCE(json_array_length(json_extract(data,'$.content')),0) ELSE 0 END"
            "   WHEN type IN ('system','shell') THEN 1"
            "   ELSE 0 END) AS parts"
            f" FROM session_message WHERE session_id IN ({marks}) GROUP BY session_id",
            tuple(chunk),
        ).fetchall()
        for row in rows:
            result[str(row["session_id"])] = {
                "total": int(row["total"] or 0),
                "mapped": int(row["mapped"] or 0),
                "parts": int(row["parts"] or 0),
            }
    return result


def _mcp_server(name: str, entry: dict[str, Any], warnings: list[str]) -> dict[str, Any] | None:
    command = entry.get("command")
    if isinstance(command, list) and command:
        parts = [str(item) for item in command if str(item).strip()]
    elif isinstance(command, str) and command.strip():
        parts = [command.strip(), *[str(item) for item in entry.get("args") or []]]
    else:
        warnings.append(f"mcp.{name} 缺少 command，已跳过")
        return None
    if not parts:
        warnings.append(f"mcp.{name} command 为空，已跳过")
        return None
    server: dict[str, Any] = {"command": parts[0]}
    if len(parts) > 1:
        server["args"] = parts[1:]
    environment = entry.get("environment", entry.get("env"))
    if isinstance(environment, dict):
        server["env"] = {str(key): str(value) for key, value in environment.items()}
    if entry.get("enabled") is False or entry.get("disabled") is True:
        server["disabled"] = True
    if entry.get("cwd"):
        server["cwd"] = str(entry["cwd"])
    return server


def summarize_skips(skipped: Iterable[dict[str, Any]]) -> list[str]:
    return [f"{item.get('session_id')}: {item.get('reason')}" for item in skipped]


__all__ = [
    "ImportOptions",
    "ImportSourceError",
    "ImportUnavailable",
    "OpencodeImporter",
    "SOURCE",
    "map_messages",
    "map_session",
    "model_display",
    "opencode_config_path",
    "opencode_db_path",
    "session_title",
    "summarize_skips",
]
