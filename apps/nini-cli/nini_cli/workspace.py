"""Multi-workspace profiles on disk — pure filesystem, no service required.

Layout (shared with the desktop shell, see ``apps/desktop/README.md``)::

    $NINI_HOME/                       # root: ~/.nini (or $NINI_HOME)
    ├── active                        # 0600, one line: the current workspace
    └── workspaces/                   # 0700
        └── <name>/                   # 0700
            token                     # 0600, 64 hex chars
            nini.db                   # owned by nini-service
            IDENTITY.md SOUL.md USER.md MEMORY.md
            workspace.json            # { name, created_at, last_used, model? }

``NINI_HOME`` is the **root**, never a workspace; each workspace is its own
``NINI_HOME`` for the daemon. Names are restricted to ``[a-z0-9-]{1,32}`` and
every derived path is re-checked to stay under ``<root>/workspaces``, so a
caller-supplied name can never reach the rest of the filesystem.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import stat
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

from nini_cli.config import nini_home

DEFAULT_WORKSPACE = "default"
NAME_MAX = 32
NAME_RE = re.compile(r"^[a-z0-9-]{1,32}$")
IDENTITY_FILES = ("IDENTITY.md", "SOUL.md", "USER.md", "MEMORY.md")
DIR_MODE = 0o700
FILE_MODE = 0o600
# Root-level files that belong to the shell, never to a workspace.
ROOT_ONLY = frozenset({"workspaces", "active", "desktop-settings.json"})


class WorkspaceError(Exception):
    """Base class for workspace problems the CLI reports as a clean error."""

    exit_code = 1


class InvalidWorkspaceName(WorkspaceError):
    exit_code = 2


class WorkspaceNotFound(WorkspaceError):
    exit_code = 1


class WorkspaceExists(WorkspaceError):
    exit_code = 1


class WorkspaceRefused(WorkspaceError):
    exit_code = 1


@dataclass(slots=True)
class WorkspaceInfo:
    name: str
    created_at: str | None = None
    last_used: str | None = None
    model: str | None = None
    active: bool = False


# --------------------------------------------------------------------- paths


def workspace_root() -> Path:
    """The root that holds ``active`` and ``workspaces/``.

    ``NINI_HOME`` normally *is* that root. If it points at one workspace
    (``<root>/workspaces/<name>``), which is what the daemon sees, walk back up
    so ``nini workspace`` keeps working inside a workspace home.
    """
    base = nini_home()
    if base.parent.name == "workspaces" and (base / "workspace.json").exists():
        return base.parent.parent
    return base


def validate_name(name: str) -> str:
    if not name:
        raise InvalidWorkspaceName("workspace name cannot be empty")
    if len(name) > NAME_MAX:
        raise InvalidWorkspaceName(f"workspace name is at most {NAME_MAX} characters")
    if not NAME_RE.match(name):
        raise InvalidWorkspaceName(
            "workspace name may only contain lowercase letters, digits and '-' (a-z 0-9 -)"
        )
    return name


def validate_identity_file(value: str) -> str:
    """Canonicalise ``identity`` / ``SOUL`` / ``SOUL.md`` to a whitelisted name."""
    candidate = value.strip()
    if not candidate:
        raise InvalidWorkspaceName("identity file cannot be empty")
    if not candidate.lower().endswith(".md"):
        candidate = f"{candidate}.md"
    for allowed in IDENTITY_FILES:
        if candidate.lower() == allowed.lower():
            return allowed
    raise InvalidWorkspaceName(
        f"identity file must be one of {', '.join(IDENTITY_FILES)}; got {value!r}"
    )


def ensure_within(base: Path, path: Path) -> Path:
    """Refuse any path that escapes ``base`` (``..``, symlink, absolute name)."""
    resolved_base = base.resolve()
    resolved = path.resolve()
    if resolved != resolved_base and not resolved.is_relative_to(resolved_base):
        raise WorkspaceError(f"refusing to touch {path} — outside {resolved_base}")
    return resolved


def iso_now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def today() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%d")


# ------------------------------------------------------------------ filesystem


def ensure_dir(path: Path, mode: int = DIR_MODE) -> Path:
    """Create ``path`` with ``mode``; an existing directory keeps its mode."""
    if path.is_dir():
        return path
    path.mkdir(parents=True, exist_ok=True)
    os.chmod(path, mode)
    return path


def write_private(path: Path, body: str) -> Path:
    """Atomically write a 0600 file: temp in the same directory + rename."""
    ensure_dir(path.parent)
    tmp = path.with_name(f".{path.name}.tmp-{os.getpid()}")
    tmp.unlink(missing_ok=True)
    descriptor = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, FILE_MODE)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(body)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp, FILE_MODE)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)
    return path


def file_mode(path: Path) -> int:
    return stat.S_IMODE(path.stat().st_mode)


def _pid_alive(path: Path) -> bool:
    try:
        pid = int(path.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return False
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


# --------------------------------------------------------------------- store


class WorkspaceStore:
    """Every operation is scoped to one root; nothing escapes it."""

    def __init__(self, root: Path | None = None) -> None:
        self.root = Path(root).expanduser() if root else workspace_root()

    # -- paths ---------------------------------------------------------
    @property
    def workspaces_dir(self) -> Path:
        return self.root / "workspaces"

    @property
    def active_path(self) -> Path:
        return self.root / "active"

    def dir(self, name: str) -> Path:
        validate_name(name)
        return ensure_within(self.workspaces_dir, self.workspaces_dir / name)

    def token_path(self, name: str) -> Path:
        return ensure_within(self.workspaces_dir, self.dir(name) / "token")

    def identity_path(self, name: str, file: str) -> Path:
        canonical = validate_identity_file(file)
        return ensure_within(self.workspaces_dir, self.dir(name) / canonical)

    # -- lifecycle -----------------------------------------------------
    def prepare(self) -> bool:
        """Create the root + ``workspaces/`` and migrate a legacy home.

        Returns ``True`` when a legacy ``~/.nini`` (token / nini.db in the root)
        was moved into ``workspaces/default``. The active workspace's documents
        are healed afterwards (missing files only, never overwritten), matching
        the desktop shell's ``ensure_layout``.
        """
        ensure_dir(self.root)
        migrated = self.migrate_legacy()
        ensure_dir(self.workspaces_dir)
        active = self.active_name()
        if active is not None:
            self.ensure_files(active)
        return migrated

    def ensure_files(self, name: str) -> None:
        """Fill in any missing template / token / metadata for ``name``."""
        directory = self.dir(name)
        if not directory.is_dir():
            raise WorkspaceNotFound(f"workspace {name} does not exist")
        if not (directory / "workspace.json").exists():
            created = iso_now()
            self._write_meta(name, {"name": name, "created_at": created, "last_used": created})
        for file, body in templates(name):
            path = ensure_within(self.workspaces_dir, directory / file)
            if not path.exists():
                write_private(path, body)
        token = ensure_within(self.workspaces_dir, directory / "token")
        if not token.exists():
            write_private(token, f"{secrets.token_hex(32)}\n")

    def migrate_legacy(self) -> bool:
        """Move a pre-workspace home into ``workspaces/default`` (once).

        Skipped while a daemon still runs against the root home: moving its
        ``token`` / ``nini.db`` out from under it would break every request.
        """
        if self.workspaces_dir.exists():
            return False
        legacy = self.root / "token"
        legacy_db = self.root / "nini.db"
        if not legacy.exists() and not legacy_db.exists():
            return False
        if _pid_alive(self.root / "service.pid"):
            return False
        target = self.workspaces_dir / DEFAULT_WORKSPACE
        ensure_dir(target)
        for entry in list(self.root.iterdir()):
            if entry.name in ROOT_ONLY:
                continue
            destination = target / entry.name
            if destination.exists():
                continue
            try:
                os.replace(entry, destination)
            except OSError:
                # Different filesystem: copy then remove.
                if entry.is_dir():
                    shutil.copytree(entry, destination)
                    shutil.rmtree(entry)
                else:
                    shutil.copy2(entry, destination)
                    entry.unlink()
        token = target / "token"
        if token.exists():
            os.chmod(token, FILE_MODE)
        self._write_active(DEFAULT_WORKSPACE)
        return True

    def exists(self, name: str) -> bool:
        return self.dir(name).is_dir()

    def list(self) -> list[WorkspaceInfo]:
        active = self.active_name()
        entries: list[WorkspaceInfo] = []
        if not self.workspaces_dir.is_dir():
            return entries
        for entry in sorted(self.workspaces_dir.iterdir(), key=lambda item: item.name):
            if not entry.is_dir() or not NAME_RE.match(entry.name):
                continue
            meta = self._read_meta(entry.name)
            entries.append(
                WorkspaceInfo(
                    name=entry.name,
                    created_at=meta.get("created_at"),
                    last_used=meta.get("last_used"),
                    model=meta.get("model"),
                    active=active == entry.name,
                )
            )
        return entries

    def create(self, name: str) -> WorkspaceInfo:
        validate_name(name)
        self.prepare()
        directory = self.dir(name)
        if directory.exists():
            raise WorkspaceExists(f"workspace {name} already exists")
        ensure_dir(directory)
        write_private(directory / "token", f"{secrets.token_hex(32)}\n")
        created = iso_now()
        meta = {"name": name, "created_at": created, "last_used": created}
        self._write_meta(name, meta)
        for file, body in templates(name):
            write_private(directory / file, body)
        return WorkspaceInfo(
            name=name, created_at=created, last_used=created, active=self.active_name() == name
        )

    def remove(self, name: str) -> None:
        validate_name(name)
        directory = self.dir(name)
        if not directory.is_dir():
            raise WorkspaceNotFound(f"workspace {name} does not exist")
        # Order matters: with one workspace left it is necessarily the active
        # one, so "last workspace" is the more useful refusal.
        if len(self.list()) <= 1:
            raise WorkspaceRefused("cannot delete the last workspace")
        if self.active_name() == name:
            raise WorkspaceRefused(f"{name} is the active workspace — switch first")
        shutil.rmtree(directory)

    # -- active pointer ------------------------------------------------
    def active_name(self) -> str | None:
        try:
            raw = self.active_path.read_text(encoding="utf-8")
        except OSError:
            return None
        name = raw.strip()
        if not NAME_RE.match(name):
            return None
        if not (self.workspaces_dir / name).is_dir():
            return None
        return name

    def activate(self, name: str) -> None:
        validate_name(name)
        if not self.exists(name):
            raise WorkspaceNotFound(f"workspace {name} does not exist")
        ensure_dir(self.root)
        self._write_active(name)
        self.touch_last_used(name)

    def _write_active(self, name: str) -> None:
        write_private(self.active_path, f"{name}\n")

    # -- metadata ------------------------------------------------------
    def _read_meta(self, name: str) -> dict[str, object]:
        try:
            payload = json.loads((self.dir(name) / "workspace.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return payload if isinstance(payload, dict) else {}

    def _write_meta(self, name: str, meta: dict[str, object]) -> None:
        body = json.dumps(meta, indent=2, ensure_ascii=False) + "\n"
        write_private(self.dir(name) / "workspace.json", body)

    def touch_last_used(self, name: str) -> None:
        meta = self._read_meta(name)
        meta["name"] = name
        meta["last_used"] = iso_now()
        try:
            self._write_meta(name, meta)
        except OSError:
            pass

    # -- identity documents -------------------------------------------
    def read_identity(self, name: str | None, file: str) -> str:
        workspace = self.require_active(name)
        path = self.identity_path(workspace, file)
        try:
            return path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return ""
        except OSError as exc:
            raise WorkspaceError(f"cannot read {path}: {exc}") from exc

    def write_identity(self, name: str | None, file: str, body: str) -> Path:
        workspace = self.require_active(name)
        path = self.identity_path(workspace, file)
        write_private(path, body)
        return path

    def home_for(self, name: str) -> Path:
        """Directory to hand the daemon as ``NINI_HOME``."""
        return self.dir(name)

    def require_active(self, name: str | None = None) -> str:
        if name:
            validate_name(name)
            if not self.exists(name):
                raise WorkspaceNotFound(f"workspace {name} does not exist")
            return name
        active = self.active_name()
        if active is None:
            raise WorkspaceRefused(
                "no active workspace — create one with `nini workspace new default` "
                "or pick one with `nini workspace use <name>`"
            )
        return active


# ------------------------------------------------------------------- templates

_DOCS = (
    "IDENTITY.md",
    "SOUL.md",
    "USER.md",
    "MEMORY.md",
)


def templates(name: str) -> list[tuple[str, str]]:
    """The four starter documents; bilingual on purpose, never empty."""
    date = today()
    return [
        (
            "IDENTITY.md",
            f"""<!-- IDENTITY.md — 名字与角色 / Name and role
     工作区：{name} / workspace: {name}
     这里写“我是谁”，每次会话都会带上。直接编辑，保存后立即生效。
     Write who the assistant is; it is read at the start of every session.
-->

# 名字 / Name

- **称呼 / Called**: Nini
- **角色 / Role**: 本地优先的 AI 工程助手 / a local-first engineering assistant

## 我是谁 / Who I am

我是运行在这台机器上的 Nini 助手，读写本地仓库、执行命令、把结果交回给你。
I run on this machine: I read local repositories, run commands and hand the results back.

## 我负责什么 / What I own

- 把需求落成可验证的代码改动 / turn requests into verifiable code changes
- 先取证再下结论 / gather evidence before claiming anything
- 遇到不确定的点先列假设，不臆测 / list assumptions instead of guessing

<!-- 建议：只写稳定的事实（名字、角色、能力边界），临时任务放 MEMORY.md。 -->
""",
        ),
        (
            "SOUL.md",
            f"""<!-- SOUL.md — 语气与边界 / Tone and boundaries
     工作区：{name} / workspace: {name}
     这里写“怎么说话、不做什么”。越具体越好用。
     Write how the assistant speaks and what it refuses to do. Be specific.
-->

# 语气 / Tone

- 直接、具体，先给结论再给依据 / direct: conclusion first, then evidence
- 不确定就说“不确定”，并说明如何验证 / say "not sure" and name the check
- 中英混排时不翻译代码与命令 / never translate code or commands

# 边界 / Boundaries

- 不删用户数据、不改不属于本任务的目录 / never delete user data or touch unrelated directories
- 跑写操作前先说命令，等确认 / show write commands before running them
- 不伪造证据：没跑过的测试不说通过 / never fake evidence

# 什么时候停下来问 / When to stop and ask

- 需求互相矛盾 / requirements conflict
- 需要改架构方向或跨模块大改 / architecture or cross-module changes
- 连续两次尝试都失败且原因不明 / two failed attempts with no root cause

<!-- 建议：语气条目不超过 8 条，超了就说明需要拆工作区。 -->
""",
        ),
        (
            "USER.md",
            f"""<!-- USER.md — 用户偏好 / User preferences
     工作区：{name} / workspace: {name}
     这里写“你希望我怎么配合你”。每次会话都会带上。
     Write how the assistant should work *with you*; read at session start.
-->

## 基本 / Basics

- **语言 / Language**: 中文为主，代码与命令用英文 / Chinese prose, English code
- **时区 / Timezone**: Asia/Shanghai
- **终端 / Shell**: zsh on macOS

## 工作方式 / How I like to work

- 小步提交，每步能验证 / small steps, each one verifiable
- 先给计划再动手，长任务分阶段汇报 / plan first, report per phase on long tasks
- 汇报带可点开的链接或绝对路径 / reports must carry clickable links or absolute paths

## 不要做 / Please don't

- 不要顺手重构无关文件 / no drive-by refactors
- 不要用“应该可以”代替实测 / no "should work" instead of a real run

<!-- 建议：偏好随用随改，不追求完整。 -->
""",
        ),
        (
            "MEMORY.md",
            f"""<!-- MEMORY.md — 长期结论 / Long-lived conclusions
     工作区：{name} / workspace: {name}
     只记“以后还会用到”的结论：决策、红线、踩过的坑。过程流水不要写。
     Only durable conclusions: decisions, red lines, traps. No process logs.
-->

## {date}

- 工作区 `{name}` 初始化 / workspace `{name}` initialised.

<!--
每条格式建议 / per-entry shape:
- 结论一句话 / one-line conclusion
- 证据：命令 + 退出码 / evidence: command + exit code
- 影响范围 / blast radius
-->
""",
        ),
    ]


__all__ = [
    "DEFAULT_WORKSPACE",
    "IDENTITY_FILES",
    "NAME_MAX",
    "NAME_RE",
    "InvalidWorkspaceName",
    "WorkspaceError",
    "WorkspaceExists",
    "WorkspaceInfo",
    "WorkspaceNotFound",
    "WorkspaceRefused",
    "WorkspaceStore",
    "ensure_within",
    "file_mode",
    "iso_now",
    "templates",
    "validate_identity_file",
    "validate_name",
    "workspace_root",
    "write_private",
]
