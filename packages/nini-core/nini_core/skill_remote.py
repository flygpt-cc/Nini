"""Remote skill source: an http(s) catalogue with an on-disk cache.

ADR-0004 §4.4 wants remote skills with a 300 s TTL and an offline fallback, but
the design left the *state machine* underspecified (arch review P2-3 asked three
questions). This module is the answer, and it is deliberately a total function of
``(cache age, network result)`` — no hidden state, no timers, no background
thread:

``fresh → revalidate → stale → hard-fail``

============  ====================================  =======================
state         when                                  what the caller gets
============  ====================================  =======================
fresh         cache age < TTL                       cached entries, ``stale=False``
revalidate    cache missing, or age ≥ TTL           a live ``GET`` (never the cache —
                                                    an expired cache is a question,
                                                    not an answer)
stale         revalidate failed, cache exists       cached entries, ``stale=True``
hard-fail     revalidate failed, no cache          raises ``SkillSourceUnavailable``
============  ====================================  =======================

The three questions P2-3 raised, answered:

* **TTL expired but the network works** — go ask. Serving the cache first would
  make the TTL advisory and the catalogue permanently one edit behind.
* **How many cache versions** — exactly one snapshot per source, replaced
  atomically (``os.replace``) so a crash mid-write cannot leave a torn catalogue.
  A refreshed manifest also evicts bodies it no longer references; there is no
  second copy to garbage-collect and no unbounded body accumulator.
* **Is "timeout" a different branch from "offline"** — no. Every transient
  failure (connect error, timeout, 5xx, malformed JSON) lands on the *same*
  ``stale`` branch. Splitting them would only re-open the question of what to do
  when a proxy returns a 502 slowly.

Offline is not an error the user should ever see: a source that has worked once
keeps answering from cache forever, flagged. Only a source that has *never*
answered can hard-fail, and the registry drops it so one dead remote cannot
break a turn that never asked for it.
"""

from __future__ import annotations

import json
import os
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx

from .errors import SkillSourceUnavailable
from .skills import Skill, nini_home, normalize_skill_permission

MANIFEST_NAME = "manifest.json"
DEFAULT_TTL_SECONDS = 300.0
DEFAULT_TIMEOUT_SECONDS = 5.0
DEFAULT_RETRY_AFTER_SECONDS = 30.0
"""How long a source that just failed is left alone before revalidating again.

Without this, an expired TTL plus a dead origin means every `GET /api/skills`
blocks for the full timeout: the cache is served *after* waiting. The cooldown
keeps the answer instant and bounds traffic to one attempt per window.
"""
MAX_MANIFEST_BYTES = 512 * 1024
"""A catalogue bigger than this is a misconfiguration, not a skill list."""


@dataclass(frozen=True)
class Snapshot:
    """One cached catalogue: when it was fetched, and what it said."""

    fetched_at: float
    entries: tuple[dict[str, Any], ...]

    def age(self, now: float | None = None) -> float:
        return (time.time() if now is None else now) - self.fetched_at


def cache_root(environ: Mapping[str, str] | None = None) -> Path:
    return nini_home(environ) / "skills-cache"


def _safe_relpath(raw: str) -> str:
    """Reject anything that could climb out of the cache dir.

    The manifest is remote input; ``path: ../../.ssh/authorized_keys`` must never
    become a write target, and an absolute path or scheme must never be joined.
    """

    text = (raw or "").strip().lstrip("/")
    parts = [part for part in text.split("/") if part not in ("", ".")]
    if not parts or any(part == ".." for part in parts) or "://" in text:
        raise ValueError(f"unsafe skill path in manifest: {raw!r}")
    return "/".join(parts)


class HttpSkillSource:
    """A read-only remote catalogue, cached under ``<NINI_HOME>/skills-cache/<id>``.

    ``transport`` is the test seam: pass ``httpx.MockTransport`` to exercise
    offline/timeout behaviour without a socket (S5's acceptance criterion).
    """

    def __init__(
        self,
        base_url: str,
        *,
        source_id: str | None = None,
        cache_dir: Path | str | None = None,
        ttl: float = DEFAULT_TTL_SECONDS,
        timeout: float = DEFAULT_TIMEOUT_SECONDS,
        retry_after: float = DEFAULT_RETRY_AFTER_SECONDS,
        transport: httpx.AsyncBaseTransport | None = None,
        environ: Mapping[str, str] | None = None,
    ) -> None:
        url = (base_url or "").strip().rstrip("/")
        if not url.startswith(("http://", "https://")):
            raise ValueError(f"remote skill source must be http(s): {base_url!r}")
        self.base_url = url
        self.source_id = source_id or _slug(url)
        self.ttl = float(ttl)
        self.timeout = float(timeout)
        self.retry_after = float(retry_after)
        # When the last revalidation failed. In-memory on purpose: a restart is
        # exactly the moment an operator wants a fresh attempt.
        self._failed_at: float | None = None
        self._transport = transport
        root = Path(cache_dir) if cache_dir is not None else cache_root(environ)
        self._dir = root / self.source_id

    # -- cache ------------------------------------------------------------
    @property
    def snapshot_path(self) -> Path:
        return self._dir / "snapshot.json"

    def _bodies_dir(self) -> Path:
        return self._dir / "bodies"

    def cached(self) -> Snapshot | None:
        """The last good catalogue, or ``None``. A corrupt cache reads as ``None``."""

        try:
            raw = self.snapshot_path.read_text(encoding="utf-8")
            payload = json.loads(raw)
            fetched_at = float(payload["fetched_at"])
            entries = tuple(dict(item) for item in payload["entries"])
        except (OSError, ValueError, KeyError, TypeError):
            return None
        return Snapshot(fetched_at=fetched_at, entries=entries)

    def _write_snapshot(self, snapshot: Snapshot) -> None:
        self._dir.mkdir(parents=True, exist_ok=True)
        payload = {
            "base_url": self.base_url,
            "fetched_at": snapshot.fetched_at,
            "entries": [dict(item) for item in snapshot.entries],
        }
        tmp = self.snapshot_path.with_suffix(".tmp")
        # Atomic: a torn catalogue would parse as "no cache" and silently turn a
        # stale answer into a hard failure.
        tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, self.snapshot_path)
        self._evict_bodies(snapshot)

    def _evict_bodies(self, snapshot: Snapshot) -> None:
        """Keep exactly the bodies the current manifest references."""

        keep = {_body_name(str(entry.get("name", ""))) for entry in snapshot.entries}
        bodies = self._bodies_dir()
        try:
            present = list(bodies.iterdir())
        except OSError:
            return
        for path in present:
            if path.name not in keep:
                try:
                    path.unlink()
                except OSError:  # pragma: no cover - best effort GC
                    pass

    # -- network ----------------------------------------------------------
    async def _get(self, url: str, *, limit: int = MAX_MANIFEST_BYTES) -> str:
        async with httpx.AsyncClient(
            timeout=self.timeout, transport=self._transport, follow_redirects=True
        ) as client:
            response = await client.get(url)
            response.raise_for_status()
            if len(response.content) > limit:
                raise ValueError(f"{url} exceeded {limit} bytes")
            return response.text

    async def _fetch_manifest(self) -> Snapshot:
        text = await self._get(f"{self.base_url}/{MANIFEST_NAME}")
        payload = json.loads(text)
        if not isinstance(payload, list):
            raise ValueError("manifest.json must be a list")
        entries: list[dict[str, Any]] = []
        for item in payload:
            if not isinstance(item, dict):
                continue
            name = str(item.get("name") or "").strip()
            if not name:
                continue
            entries.append(
                {
                    "name": name,
                    "description": str(item.get("description") or "").strip(),
                    "triggers": [
                        str(trigger).strip()
                        for trigger in item.get("triggers") or []
                        if str(trigger).strip()
                    ],
                    "path": _safe_relpath(str(item.get("path") or "")),
                    # ADR-0004 §4.4 manifest field; omitted/invalid -> safe ask.
                    "permission": normalize_skill_permission(item.get("permission"), name=name),
                }
            )
        return Snapshot(fetched_at=time.time(), entries=tuple(entries))

    # -- state machine ----------------------------------------------------
    async def list(self, *, force: bool = False) -> tuple[list[Skill], bool]:
        """``(skills, stale)`` — never raises while a cache exists.

        ``force=True`` skips the fresh short-circuit (an explicit refresh button
        must not be swallowed by a TTL that has not expired yet).
        """

        snapshot = self.cached()
        if not force and snapshot is not None and snapshot.age() < self.ttl:
            return _to_skills(snapshot, self.source_id, stale=False), False
        if not force and snapshot is not None and self._in_cooldown():
            # Revalidated recently and it failed; do not stall the caller again.
            return _to_skills(snapshot, self.source_id, stale=True), True

        try:
            fresh = await self._fetch_manifest()
        except (httpx.HTTPError, ValueError, OSError) as exc:
            self._failed_at = time.time()
            if snapshot is not None:
                # The one branch timeout and offline share: answer with what we
                # last knew, and say so.
                return _to_skills(snapshot, self.source_id, stale=True), True
            raise SkillSourceUnavailable(self.source_id, str(exc) or type(exc).__name__) from exc

        self._failed_at = None
        self._write_snapshot(fresh)
        return _to_skills(fresh, self.source_id, stale=False), False

    def _in_cooldown(self, now: float | None = None) -> bool:
        if self._failed_at is None:
            return False
        return (time.time() if now is None else now) - self._failed_at < self.retry_after

    def body_path(self, name: str) -> Path:
        """Where *name*'s body is (or would be) cached on disk."""

        return self._bodies_dir() / _body_name(name)

    async def ensure_body(self, name: str) -> tuple[Path, bool]:
        """``(local path, stale)`` with the body on disk.

        ``@skill:`` expansion is synchronous and file-based (:func:`skill_body`
        opens ``Skill.path``), so a remote skill is usable only once its body is a
        real file. This is that step: fetch, cache atomically, return the path.
        """

        entry = self._entry(name)
        url = f"{self.base_url}/{entry['path']}"
        target = self.body_path(name)
        try:
            text = await self._get(url)
        except (httpx.HTTPError, ValueError, OSError) as exc:
            if target.is_file():
                return target, True
            # Never return "" — the model would invent the procedure.
            raise SkillSourceUnavailable(
                self.source_id, f"no cached body for {name!r}: {exc}"
            ) from exc
        self._bodies_dir().mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(".tmp")
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, target)
        return target, False

    async def read_body(self, name: str) -> tuple[str, bool]:
        """``(body, stale)`` for *name*, caching it on the first successful read."""

        path, stale = await self.ensure_body(name)
        try:
            return path.read_text(encoding="utf-8"), stale
        except OSError as exc:  # pragma: no cover - written under our own name
            raise SkillSourceUnavailable(self.source_id, f"unreadable body {name!r}") from exc

    def _entry(self, name: str) -> dict[str, Any]:
        snapshot = self.cached()
        for entry in snapshot.entries if snapshot else ():
            if entry.get("name") == name:
                return entry
        raise SkillSourceUnavailable(self.source_id, f"unknown skill {name!r}")


def _to_skills(snapshot: Snapshot, source_id: str, *, stale: bool) -> list[Skill]:
    return [
        Skill(
            name=str(entry["name"]),
            description=str(entry.get("description") or ""),
            source=source_id,
            # Not a local file: this is the origin URL, and the body is fetched
            # through ``read_body`` rather than ``open()``.
            path=f"remote:{entry['path']}",
            triggers=tuple(str(t) for t in entry.get("triggers") or ()),
            stale=stale,
            permission=normalize_skill_permission(entry.get("permission"), name=str(entry["name"])),
        )
        for entry in snapshot.entries
    ]


def _body_name(name: str) -> str:
    safe = "".join(ch if ch.isalnum() or ch in "-_." else "_" for ch in name)
    return f"{safe or 'skill'}.md"


def _slug(url: str) -> str:
    return "".join(ch if ch.isalnum() or ch in "-_." else "-" for ch in url).strip("-")[-64:]


def sources_from_config(
    raw: str | None,
    *,
    ttl: float = DEFAULT_TTL_SECONDS,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    cache_dir: Path | str | None = None,
    environ: Mapping[str, str] | None = None,
) -> list[HttpSkillSource]:
    """Parse ``NINI_SKILL_REMOTES``: ``id=url`` pairs, comma or newline separated.

    Unparseable entries are skipped rather than raising: a typo in one remote
    must not take the whole skill list — and therefore `/api/skills` — down.
    """

    sources: list[HttpSkillSource] = []
    for chunk in (raw or "").replace("\n", ",").split(","):
        item = chunk.strip()
        if not item:
            continue
        source_id, _, url = item.partition("=")
        if not url:
            source_id, url = "", source_id
        try:
            sources.append(
                HttpSkillSource(
                    url,
                    source_id=source_id.strip() or None,
                    ttl=ttl,
                    timeout=timeout,
                    cache_dir=cache_dir,
                    environ=environ,
                )
            )
        except ValueError:
            continue
    return sources


async def collect(
    sources: Sequence[HttpSkillSource], *, force: bool = False
) -> tuple[list[Skill], list[str]]:
    """Merge several remotes; returns ``(skills, failed_source_ids)``.

    A source that has never answered is reported by id and skipped — one dead
    remote must not blank the catalogue, and silence about it would hide a
    misconfiguration. ``force`` bypasses each source's TTL.
    """

    skills: list[Skill] = []
    failed: list[str] = []
    for source in sources:
        try:
            entries, _stale = await source.list(force=force)
        except SkillSourceUnavailable:
            failed.append(source.source_id)
            continue
        skills.extend(entries)
    return skills, failed


__all__ = [
    "DEFAULT_RETRY_AFTER_SECONDS",
    "DEFAULT_TIMEOUT_SECONDS",
    "DEFAULT_TTL_SECONDS",
    "HttpSkillSource",
    "MANIFEST_NAME",
    "Snapshot",
    "cache_root",
    "collect",
    "sources_from_config",
]
