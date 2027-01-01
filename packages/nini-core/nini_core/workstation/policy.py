"""Acceptance contract, verification verdict and retry policy (core.verification.policy).

Reference: architecture doc §5.2 / §5.4. This module is pure domain logic — no
I/O except :func:`detect_contract`, which only reads small project files to
propose a *detected* contract (the planning model may propose, never relax).

Key invariants enforced here:

* ``required`` / ``optional`` are separate lists; a required check carrying an
  ``optional`` field is rejected;
* mutating tasks need non-empty ``required`` with a mandatory ``diff_scope``
  and either a valid deterministic command/probe or an explicit host ``waiver``
  (``{by, reason, at}``);
* no-op / denylist commands (``true``, ``:``, ``echo``, ``exit 0``, ``sleep``,
  ``pwd``, ``ls`` ...) are rejected; commands must reference a known test/build
  runner or a repo script; model-authored commands and waivers require host
  approval; auto-freeze only when every required check is ``detected``/``host``
  with at least one detected test/build/lint command, no waiver, no model
  command and no high-risk command;
* a verification ``pass`` requires every required check to have status=pass
  *and* evidence *and* the independent verifier to say ``pass``.
"""

from __future__ import annotations

import hashlib
import json
import re
import shlex
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any

from .models import PHASES, RecordBase, normalize_phase

CHECK_TYPES: frozenset[str] = frozenset({"diff_scope", "command", "probe"})
CHECK_SOURCES: frozenset[str] = frozenset({"detected", "host", "model"})
VERDICTS: frozenset[str] = frozenset({"pass", "fail", "error"})
FAILURE_CLASSES: frozenset[str] = frozenset(
    {"code", "test", "build", "contract", "conflict", "infra", "budget", "verifier_error"}
)

#: host-maintained denylist of no-op commands (cannot be removed by projects).
DEFAULT_HOST_DENYLIST: frozenset[str] = frozenset(
    {
        "true",
        ":",
        "echo",
        "printf",
        "exit",
        "sleep",
        "pwd",
        "ls",
        "dir",
        "whoami",
        "date",
        "uname",
        "id",
        "env",
        "printenv",
        "clear",
        "history",
        "alias",
        "yes",
        "seq",
        "test",
        "[",
        "[[",
    }
)

#: secret / junk paths a detected diff_scope denies by default.
DEFAULT_DIFF_DENY: tuple[str, ...] = (
    ".env",
    "**/.env",
    "**/.env.*",
    "**/*.pem",
    "**/*.key",
    "**/*.p12",
    "**/id_rsa",
    "**/id_ed25519",
)

# --- command allow-list vocabulary -----------------------------------------

_ENV_ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
_COMMAND_SPLIT_RE = re.compile(r"&&|\|\||;|\||\n")

#: shell builtins that may precede a real runner (``cd x && pytest``).
_PRELUDE_BASENAMES: frozenset[str] = frozenset(
    {"cd", "export", "unset", "set", "source", ".", "pushd", "popd", "umask", "ulimit", "exec"}
)
_WRAPPER_BASENAMES: frozenset[str] = frozenset({"time", "nice", "command", "nohup", "stdbuf"})
#: benign output filters allowed only when another segment is a valid runner.
_FILTER_BASENAMES: frozenset[str] = frozenset(
    {
        "tail",
        "head",
        "grep",
        "egrep",
        "fgrep",
        "rg",
        "wc",
        "sort",
        "uniq",
        "cut",
        "tr",
        "tee",
        "sed",
        "awk",
        "cat",
        "column",
        "jq",
    }
)
_DIRECT_RUNNERS: frozenset[str] = frozenset(
    {
        "pytest",
        "py.test",
        "py.test-3",
        "ruff",
        "mypy",
        "pyright",
        "tox",
        "nox",
        "jest",
        "vitest",
        "mocha",
        "ava",
        "eslint",
        "tsc",
        "xcodebuild",
        "gradle",
        "gradlew",
        "cmake",
        "dotnet",
        "swift",
        "mix",
    }
)
_PACKAGE_RUNNERS: frozenset[str] = frozenset({"npm", "pnpm", "yarn", "bun"})
_PYTHON_MODULES: frozenset[str] = frozenset(
    {"pytest", "unittest", "ruff", "mypy", "pyright", "build", "tox", "nox", "coverage"}
)
_UV_RUNNERS: frozenset[str] = frozenset({"pytest", "ruff", "mypy", "pyright", "tox", "nox"})
_NPX_TOOLS: frozenset[str] = frozenset(
    {"jest", "vitest", "tsc", "eslint", "prettier", "playwright", "mocha", "pytest", "ruff"}
)
_NODE_SCRIPT_SUFFIXES: tuple[str, ...] = (
    ".test.js",
    ".test.mjs",
    ".test.cjs",
    ".spec.js",
    ".spec.mjs",
    ".spec.cjs",
)
_PACKAGE_SCRIPT_WORDS: frozenset[str] = frozenset(
    {
        "test",
        "build",
        "lint",
        "typecheck",
        "type-check",
        "check",
        "verify",
        "ci",
        "vitest",
        "jest",
        "eslint",
        "tsc",
        "format",
        "format:check",
    }
)
_CARGO_SUBCOMMANDS: frozenset[str] = frozenset({"test", "build", "clippy", "check"})
_GO_SUBCOMMANDS: frozenset[str] = frozenset({"test", "build", "vet"})
_SCRIPT_DIRS: frozenset[str] = frozenset({"scripts", "tools", "bin", "ci"})
_SCRIPT_SUFFIXES: tuple[str, ...] = (".sh", ".py", ".js", ".mjs", ".cjs", ".ts", ".rb")

_RISKY_TOKENS: tuple[str, ...] = (
    "sudo ",
    "sudo\t",
    "curl ",
    "wget ",
    "nc ",
    "netcat",
    "ssh ",
    "scp ",
    "rsync ",
    "git push",
    "git reset --hard",
    "rm -rf",
    "mkfs",
    "dd if=",
    "chmod 777",
    "chown ",
    "docker ",
    "kubectl ",
    "npm publish",
    "pip install",
    "brew install",
    "apt-get",
    "apt install",
    "python -c",
    "python3 -c",
    "node -e",
    "bash -c",
    "sh -c",
    "/dev/tcp",
    "eval ",
    "> /dev/sd",
)


# ---------------------------------------------------------------------------
# schema records
# ---------------------------------------------------------------------------


@dataclass
class Check(RecordBase):
    """One acceptance check (``required`` / ``optional`` entry)."""

    id: str
    type: str = "command"  # diff_scope | command | probe
    cmd: str | None = None
    allow: list[str] = field(default_factory=list)
    deny: list[str] = field(default_factory=list)
    timeout_s: float | None = None
    source: str = "model"  # detected | host | model (default: untrusted)
    template_id: str | None = None
    #: unknown keys from the source dict (keeps e.g. a stray ``optional`` visible to
    #: the validator so ``required`` can never smuggle an ``optional: true``).
    extra: dict[str, Any] = field(default_factory=dict)

    _KNOWN_KEYS: frozenset[str] = frozenset(
        {"id", "type", "cmd", "allow", "deny", "timeout_s", "source", "template_id", "extra"}
    )

    @classmethod
    def from_dict(cls, raw: Check | Mapping[str, Any]) -> Check:
        if isinstance(raw, Check):
            return raw
        if not isinstance(raw, Mapping):
            raise ValueError(f"check must be an object, got {type(raw).__name__}")
        data = dict(raw)
        extra_raw = data.get("extra")
        extra: dict[str, Any] = dict(extra_raw) if isinstance(extra_raw, Mapping) else {}
        for key, value in data.items():
            if key not in cls._KNOWN_KEYS:
                extra[key] = value
        allow = data.get("allow", [])
        deny = data.get("deny", [])
        return cls(
            id=str(data.get("id") or ""),
            type=str(data.get("type") or "command"),
            cmd=data.get("cmd"),
            allow=list(allow) if isinstance(allow, (list, tuple)) else allow,
            deny=list(deny) if isinstance(deny, (list, tuple)) else deny,
            timeout_s=data.get("timeout_s"),
            source=str(data.get("source") or "model"),
            template_id=data.get("template_id"),
            extra=extra,
        )

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = dict(self.extra)
        out["id"] = self.id
        out["type"] = self.type
        if self.cmd is not None:
            out["cmd"] = self.cmd
        if self.allow:
            out["allow"] = list(self.allow) if isinstance(self.allow, (list, tuple)) else self.allow
        if self.deny:
            out["deny"] = list(self.deny) if isinstance(self.deny, (list, tuple)) else self.deny
        if self.timeout_s is not None:
            out["timeout_s"] = self.timeout_s
        out["source"] = self.source
        if self.template_id is not None:
            out["template_id"] = self.template_id
        return out


@dataclass
class AcceptanceContract(RecordBase):
    """Structured acceptance contract (``required`` / ``optional`` separated)."""

    version: int = 1
    required: list[Check] = field(default_factory=list)
    optional: list[Check] = field(default_factory=list)
    review: dict[str, Any] = field(default_factory=dict)
    browser: dict[str, Any] = field(default_factory=dict)
    waiver: dict[str, Any] | None = None

    @classmethod
    def from_dict(cls, raw: AcceptanceContract | Mapping[str, Any] | str) -> AcceptanceContract:
        if isinstance(raw, AcceptanceContract):
            return raw
        if isinstance(raw, str):
            raw = json.loads(raw)
        if not isinstance(raw, Mapping):
            raise ValueError(f"contract must be an object, got {type(raw).__name__}")
        required_raw = raw.get("required") or []
        optional_raw = raw.get("optional") or []
        for label, items in (("required", required_raw), ("optional", optional_raw)):
            if not isinstance(items, (list, tuple)):
                raise ValueError(f"contract.{label} must be a list")
        waiver = raw.get("waiver")
        review = raw.get("review")
        browser = raw.get("browser")
        return cls(
            version=raw.get("version", 1),
            required=[Check.from_dict(item) for item in required_raw],
            optional=[Check.from_dict(item) for item in optional_raw],
            review=dict(review) if isinstance(review, Mapping) else {},
            browser=dict(browser) if isinstance(browser, Mapping) else {},
            waiver=dict(waiver) if isinstance(waiver, Mapping) else waiver,
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "version": self.version,
            "required": [check.to_dict() for check in self.required],
            "optional": [check.to_dict() for check in self.optional],
            "review": self.review,
            "browser": self.browser,
            "waiver": self.waiver,
        }


def contract_hash(contract: AcceptanceContract | Mapping[str, Any] | str) -> str:
    """Stable sha256 over the canonical JSON of a contract (binds verifications)."""
    parsed = AcceptanceContract.from_dict(contract)
    canonical = json.dumps(
        parsed.to_dict(), ensure_ascii=False, sort_keys=True, separators=(",", ":")
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


@dataclass
class ValidationResult:
    auto_freeze: bool
    requires_approval: bool
    errors: list[str] = field(default_factory=list)
    contract: AcceptanceContract = field(default_factory=AcceptanceContract)

    def to_dict(self) -> dict[str, Any]:
        return {
            "auto_freeze": self.auto_freeze,
            "requires_approval": self.requires_approval,
            "errors": list(self.errors),
            "contract": self.contract.to_dict(),
        }


# ---------------------------------------------------------------------------
# command validation
# ---------------------------------------------------------------------------


def _tokenize(segment: str) -> list[str]:
    try:
        return shlex.split(segment, posix=True)
    except ValueError:
        return segment.split()


def _split_segments(cmd: str) -> list[str]:
    return [part.strip() for part in _COMMAND_SPLIT_RE.split(cmd) if part.strip()]


def _strip_prefixes(tokens: list[str]) -> list[str]:
    index = 0
    while index < len(tokens):
        token = tokens[index]
        if _ENV_ASSIGN_RE.match(token) or Path(token).name in _WRAPPER_BASENAMES:
            index += 1
            continue
        break
    return tokens[index:]


def _is_repo_script(script: str) -> bool:
    text = script.strip()
    if text.startswith("./"):
        text = text[2:]
    if not text or text.startswith("/") or text.startswith("~"):
        return False
    parts = PurePosixPath(text).parts
    if len(parts) < 2 or any(part == ".." for part in parts):
        return False
    if parts[0] not in _SCRIPT_DIRS:
        return False
    return parts[-1].endswith(_SCRIPT_SUFFIXES)


def _runner_segment_ok(base: str, args: list[str]) -> bool:
    lowered = [arg.lower() for arg in args]
    if base in _DIRECT_RUNNERS:
        return True
    if base == "make":
        return bool([arg for arg in args if not arg.startswith("-")])
    if base in {"python", "python3"}:
        if "-m" in args:
            index = args.index("-m")
            if index + 1 < len(args) and args[index + 1].lower() in _PYTHON_MODULES:
                return True
        return False
    if base == "uv":
        if not args:
            return False
        head = args[0].lower()
        if head == "build":
            return True
        if head != "run":
            return False
        rest = args[1:]
        rest_low = [tok.lower() for tok in rest]
        if any(tok in _UV_RUNNERS for tok in rest_low):
            return True
        if ("python" in rest_low or "python3" in rest_low) and "-m" in rest:
            index = rest.index("-m")
            if index + 1 < len(rest) and rest[index + 1].lower() in _PYTHON_MODULES:
                return True
        return False
    if base in {"bash", "sh", "zsh"}:
        script = next((arg for arg in args if not arg.startswith("-")), "")
        return bool(script) and _is_repo_script(script)
    if base == "node":
        if "--test" in lowered:
            return True
        return any(low.endswith(_NODE_SCRIPT_SUFFIXES) for low in lowered)
    if base in _PACKAGE_RUNNERS:
        return any(tok in _PACKAGE_SCRIPT_WORDS for tok in lowered if not tok.startswith("-"))
    if base in {"npx", "bunx"}:
        tool = next((tok for tok in lowered if not tok.startswith("-")), "")
        return tool in _NPX_TOOLS
    if base == "cargo":
        sub = next((tok for tok in lowered if not tok.startswith("-")), "")
        return sub in _CARGO_SUBCOMMANDS
    if base == "go":
        sub = next((tok for tok in lowered if not tok.startswith("-")), "")
        return sub in _GO_SUBCOMMANDS
    return False


def _segment_kind(segment: str, denylist: frozenset[str]) -> str | None:
    """Classify one shell segment: noop | prelude | filter | runner | None (invalid)."""
    tokens = _strip_prefixes(_tokenize(segment))
    if not tokens:
        return "noop"
    base = PurePosixPath(tokens[0].replace("\\", "/")).name
    if base in denylist:
        return "noop"
    if base in _PRELUDE_BASENAMES:
        return "prelude"
    if base in _FILTER_BASENAMES:
        return "filter"
    if (
        base in _DIRECT_RUNNERS
        or base in _PACKAGE_RUNNERS
        or base
        in {
            "make",
            "python",
            "python3",
            "uv",
            "bash",
            "sh",
            "zsh",
            "node",
            "npx",
            "bunx",
            "cargo",
            "go",
        }
    ):
        return "runner" if _runner_segment_ok(base, tokens[1:]) else None
    return None


def _matches_host_allowlist(command: str, entries: Iterable[str]) -> bool:
    for entry in entries:
        if command == entry or command.startswith(entry + " "):
            return True
    return False


def command_error(
    cmd: Any,
    *,
    host_allowlist: Iterable[str] = (),
    host_denylist: Iterable[str] | None = None,
) -> str | None:
    """Return an error code when ``cmd`` is not an acceptable verification command.

    Error codes: ``empty_command``, ``trivial_command`` (only no-op / denylist
    segments), ``command_not_allowlisted`` (does not reference a known runner or
    a repo script). ``None`` means the command is acceptable.
    """
    if not isinstance(cmd, str) or not cmd.strip():
        return "empty_command"
    command = " ".join(cmd.split())
    custom = tuple(str(entry).strip() for entry in host_allowlist if str(entry).strip())
    deny = set(DEFAULT_HOST_DENYLIST)
    if host_denylist:
        deny.update(str(entry).strip() for entry in host_denylist if str(entry).strip())
    deny_set = frozenset(deny)
    if _matches_host_allowlist(command, custom):
        return None
    segments = _split_segments(command)
    if not segments:
        return "empty_command"
    kinds: list[str] = []
    for segment in segments:
        kind = _segment_kind(segment, deny_set)
        if kind is None:
            if _matches_host_allowlist(segment, custom):
                kind = "runner"
            else:
                return "command_not_allowlisted"
        kinds.append(kind)
    if "runner" not in kinds:
        if all(kind == "noop" for kind in kinds):
            return "trivial_command"
        return "command_not_allowlisted"
    return None


def validate_command(
    cmd: Any,
    *,
    host_allowlist: Iterable[str] = (),
    host_denylist: Iterable[str] | None = None,
) -> bool:
    """True when :func:`command_error` accepts the command."""
    return command_error(cmd, host_allowlist=host_allowlist, host_denylist=host_denylist) is None


def _is_high_risk(cmd: Any) -> bool:
    if not isinstance(cmd, str):
        return False
    text = f" {' '.join(cmd.lower().split())} "
    if any(token in text for token in _RISKY_TOKENS):
        return True
    return ">" in text and "/dev/" in text


def _is_test_build_lint(check: Check) -> bool:
    text = f"{check.id} {check.template_id or ''} {check.cmd or ''}".lower()
    return any(
        keyword in text
        for keyword in (
            "test",
            "build",
            "lint",
            "typecheck",
            "type-check",
            "check",
            "verify",
            "gate",
            "pytest",
            "ruff",
            "tsc",
            "eslint",
            "vitest",
            "jest",
            "mypy",
            "clippy",
        )
    )


# ---------------------------------------------------------------------------
# detected contract
# ---------------------------------------------------------------------------


def _read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def _has_uv(root: Path) -> bool:
    if (root / "uv.lock").is_file():
        return True
    pyproject = root / "pyproject.toml"
    if pyproject.is_file() and "[tool.uv" in _read_text(pyproject):
        return True
    return False


def _has_pytest(root: Path) -> bool:
    for name in ("pytest.ini", "conftest.py"):
        if (root / name).is_file():
            return True
    for name in ("pyproject.toml", "setup.cfg", "tox.ini", "requirements.txt"):
        path = root / name
        if path.is_file() and "pytest" in _read_text(path).lower():
            return True
    for name in ("tests", "test"):
        directory = root / name
        if directory.is_dir() and any(directory.glob("test_*.py")):
            return True
    packages = root / "packages"
    if packages.is_dir():
        for child in packages.iterdir():
            tests_dir = child / "tests"
            if tests_dir.is_dir() and any(tests_dir.glob("test_*.py")):
                return True
    return False


def _pytest_target(root: Path) -> str | None:
    for name in ("tests", "test", "packages", "apps"):
        if (root / name).is_dir():
            return name
    return None


def _has_ruff(root: Path) -> bool:
    if (root / "ruff.toml").is_file() or (root / ".ruff.toml").is_file():
        return True
    pyproject = root / "pyproject.toml"
    if pyproject.is_file() and "ruff" in _read_text(pyproject).lower():
        return True
    setup_cfg = root / "setup.cfg"
    return setup_cfg.is_file() and "ruff" in _read_text(setup_cfg).lower()


def _node_runner(root: Path) -> str:
    if (root / "pnpm-lock.yaml").is_file():
        return "pnpm"
    if (root / "yarn.lock").is_file():
        return "yarn"
    if (root / "bun.lockb").is_file() or (root / "bun.lock").is_file():
        return "bun"
    return "npm"


def detect_contract(cwd: str | Path) -> AcceptanceContract | None:
    """Probe a repository and propose a *detected* acceptance contract.

    Detects ``scripts/gate.sh``, ``package.json`` scripts (test / lint /
    typecheck / check / build), pytest and ruff. The returned contract always
    carries a required ``diff_scope`` plus at least one required command check,
    every check ``source=detected`` (so it can auto-freeze). Returns ``None``
    when no command probe could be detected (caller must then require a waiver
    or explicit host contract).
    """
    root = Path(cwd).expanduser()
    if not root.is_dir():
        return None
    required: list[Check] = []
    optional: list[Check] = []

    gate = root / "scripts" / "gate.sh"
    if gate.is_file():
        required.append(
            Check(
                id="gate",
                type="command",
                cmd="bash scripts/gate.sh",
                timeout_s=600,
                source="detected",
                template_id="scripts/gate.sh",
            )
        )

    package_json = root / "package.json"
    if package_json.is_file():
        try:
            package_data = json.loads(_read_text(package_json) or "{}")
        except ValueError:
            package_data = {}
        scripts = package_data.get("scripts") if isinstance(package_data, dict) else None
        if isinstance(scripts, dict):
            runner = _node_runner(root)
            for key in ("test", "lint", "typecheck", "check", "build"):
                script = scripts.get(key)
                if not isinstance(script, str) or not script.strip():
                    continue
                cmd = f"{runner} test" if key == "test" else f"{runner} run {key}"
                check = Check(
                    id=f"pkg_{key}",
                    type="command",
                    cmd=cmd,
                    timeout_s=600 if key == "test" else 300,
                    source="detected",
                    template_id=f"package.json:scripts.{key}",
                )
                (required if key != "build" else optional).append(check)

    prefix = "uv run " if _has_uv(root) else ""
    if _has_pytest(root):
        target = _pytest_target(root)
        cmd = f"{prefix}pytest -q" + (f" {target}" if target else "")
        required.append(
            Check(
                id="pytest",
                type="command",
                cmd=cmd,
                timeout_s=600,
                source="detected",
                template_id="detected:pytest",
            )
        )
    if _has_ruff(root):
        required.append(
            Check(
                id="ruff",
                type="command",
                cmd=f"{prefix}ruff check .",
                timeout_s=120,
                source="detected",
                template_id="detected:ruff",
            )
        )

    if not any(check.type == "command" for check in required):
        if optional:
            required.extend(optional)
            optional = []
        else:
            return None

    diff_check = Check(
        id="diff",
        type="diff_scope",
        allow=["**"],
        deny=list(DEFAULT_DIFF_DENY),
        source="detected",
        template_id="builtin.diff_scope",
    )
    return AcceptanceContract(
        version=1,
        required=[diff_check, *required],
        optional=list(optional),
        review={"enabled": True, "focus": ["接口契约", "回归风险", "错误处理"]},
        browser={"enabled": False},
    )


# ---------------------------------------------------------------------------
# validation
# ---------------------------------------------------------------------------


def validate_contract(
    contract: AcceptanceContract | Mapping[str, Any] | str,
    *,
    host_allowlist: Iterable[str] = (),
    host_denylist: Iterable[str] | None = None,
    mutates_files: bool = True,
) -> ValidationResult:
    """Deterministically validate a proposed contract and decide freeze mode.

    ``auto_freeze`` is True only when there are no errors AND every required
    check is ``source in {detected, host}``, at least one required check is a
    ``source=detected`` test/build/lint command, there is no waiver, no
    ``source=model`` check anywhere and no high-risk command.
    ``requires_approval`` is True for a valid contract that cannot auto-freeze
    (model-authored commands, waiver, host-only contract, high-risk command...).
    Any entry in ``errors`` means the contract is rejected (task should go to
    ``needs_human``).
    """
    try:
        parsed = AcceptanceContract.from_dict(contract)
    except (TypeError, ValueError, json.JSONDecodeError) as exc:
        return ValidationResult(
            auto_freeze=False,
            requires_approval=False,
            errors=[f"schema_error:{exc}"],
            contract=AcceptanceContract(),
        )

    errors: list[str] = []
    allow_entries = tuple(str(entry).strip() for entry in host_allowlist if str(entry).strip())
    deny: set[str] = set(DEFAULT_HOST_DENYLIST)
    if host_denylist:
        deny.update(str(entry).strip() for entry in host_denylist if str(entry).strip())
    deny_set = frozenset(deny)

    if (
        isinstance(parsed.version, bool)
        or not isinstance(parsed.version, int)
        or parsed.version < 1
    ):
        errors.append(f"invalid_version:{parsed.version!r}")

    all_checks = [*parsed.required, *parsed.optional]
    seen_ids: set[str] = set()
    for check in all_checks:
        cid = check.id.strip() if isinstance(check.id, str) else ""
        label = cid or "?"
        if not cid:
            errors.append("missing_check_id")
        elif cid in seen_ids:
            errors.append(f"duplicate_check_id:{cid}")
        else:
            seen_ids.add(cid)
        if check.type not in CHECK_TYPES:
            errors.append(f"invalid_check_type:{label}:{check.type!r}")
        if check.source not in CHECK_SOURCES:
            errors.append(f"invalid_check_source:{label}:{check.source!r}")
        if not isinstance(check.allow, (list, tuple)) or not all(
            isinstance(item, str) for item in check.allow
        ):
            errors.append(f"invalid_allow:{label}")
        if not isinstance(check.deny, (list, tuple)) or not all(
            isinstance(item, str) for item in check.deny
        ):
            errors.append(f"invalid_deny:{label}")
        if check.timeout_s is not None and (
            isinstance(check.timeout_s, bool)
            or not isinstance(check.timeout_s, (int, float))
            or check.timeout_s <= 0
        ):
            errors.append(f"invalid_timeout:{label}")
        if check.type in {"command", "probe"}:
            if not isinstance(check.cmd, str) or not check.cmd.strip():
                errors.append(f"missing_cmd:{label}")
            else:
                reason = command_error(
                    check.cmd, host_allowlist=allow_entries, host_denylist=deny_set
                )
                if reason:
                    errors.append(f"{reason}:{label}")

    for check in parsed.required:
        if isinstance(check.extra, Mapping) and check.extra.get("optional") is not None:
            errors.append(f"required_check_has_optional_field:{check.id or '?'}")

    waiver = parsed.waiver
    waiver_valid = False
    if waiver is not None:
        if isinstance(waiver, Mapping) and all(
            isinstance(waiver.get(key), str) and waiver.get(key, "").strip()
            for key in ("by", "reason", "at")
        ):
            waiver_valid = True
        else:
            errors.append("invalid_waiver")

    required = list(parsed.required)
    if mutates_files:
        if not required:
            errors.append("required_empty")
        if not any(check.type == "diff_scope" for check in required):
            errors.append("missing_diff_scope")

    valid_deterministic = [
        check
        for check in required
        if check.type in {"command", "probe"}
        and isinstance(check.cmd, str)
        and check.cmd.strip()
        and command_error(check.cmd, host_allowlist=allow_entries, host_denylist=deny_set) is None
    ]
    if not valid_deterministic and not waiver_valid:
        errors.append("missing_deterministic_check")

    ok = not errors
    required_sources = {check.source for check in required}
    all_required_trusted = bool(required) and required_sources <= {"detected", "host"}
    any_model_check = any(check.source == "model" for check in all_checks)
    has_detected_tbl = any(
        check.type == "command" and check.source == "detected" and _is_test_build_lint(check)
        for check in required
    )
    no_high_risk = not any(
        _is_high_risk(check.cmd)
        for check in all_checks
        if check.type in {"command", "probe"} and isinstance(check.cmd, str)
    )
    auto_freeze = bool(
        ok
        and all_required_trusted
        and has_detected_tbl
        and waiver is None
        and not any_model_check
        and no_high_risk
    )
    requires_approval = bool(ok and not auto_freeze)
    return ValidationResult(
        auto_freeze=auto_freeze,
        requires_approval=requires_approval,
        errors=errors,
        contract=parsed,
    )


# ---------------------------------------------------------------------------
# verdict aggregation + failure classification
# ---------------------------------------------------------------------------


@dataclass
class AggregateVerdict(RecordBase):
    verdict: str  # pass | fail | error
    failure_class: str | None = None
    failures: list[dict[str, Any]] = field(default_factory=list)
    warnings: list[dict[str, Any]] = field(default_factory=list)
    missing: list[str] = field(default_factory=list)


def classify_failure(
    check: Check | Mapping[str, Any], result: Mapping[str, Any] | None = None
) -> str:
    """Map a failed check/result to a failure class.

    Classes: ``infra`` (timeout / infra error / exit 124/137), ``contract``
    (diff_scope), ``build``, ``test``, ``code`` (lint and everything else).
    """
    parsed = Check.from_dict(check) if isinstance(check, Mapping) else check
    info = dict(result or {})
    status = str(info.get("status") or "").strip().lower()
    detail = f"{info.get('failure_class') or ''} {info.get('reason') or ''}".lower()
    if status == "missing":
        return _classify_by_check(parsed)
    if status in {"timeout", "infra", "error"}:
        return "infra"
    if info.get("exit_code") in (124, 137):
        return "infra"
    if "infra" in detail or "timeout" in detail:
        return "infra"
    return _classify_by_check(parsed)


def _classify_by_check(check: Check) -> str:
    if check.type == "diff_scope":
        return "contract"
    text = f"{check.id} {check.cmd or ''} {check.template_id or ''}".lower()
    if any(keyword in text for keyword in ("build", "compile", "bundle", "tsc", "webpack")):
        return "build"
    if any(
        keyword in text
        for keyword in ("lint", "ruff", "eslint", "flake", "format", "mypy", "typecheck")
    ):
        return "code"
    if any(keyword in text for keyword in ("test", "pytest", "vitest", "jest", "spec", "unittest")):
        return "test"
    return "code"


def _result_map(check_results: Any) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    if not check_results:
        return out
    if isinstance(check_results, Mapping):
        for check_id, raw in check_results.items():
            key = str(check_id)
            if isinstance(raw, Mapping):
                item = dict(raw)
                item.setdefault("id", key)
            else:
                item = {"id": key, "status": str(raw)}
            out[key] = item
        return out
    for raw in check_results:
        if not isinstance(raw, Mapping):
            continue
        item = dict(raw)
        check_id = str(item.get("id") or "")
        if not check_id:
            continue
        out[check_id] = item
    return out


def _has_evidence(result: Mapping[str, Any]) -> bool:
    if result.get("evidence"):
        return True
    if result.get("log_digest"):
        return True
    if result.get("artifact_ref") or result.get("artifact"):
        return True
    if result.get("exit_code") is not None:
        return True
    return False


def _normalize_verifier(verifier_verdict: Any) -> tuple[str, str | None, list[Any]]:
    if verifier_verdict is None:
        return "error", "verifier_error", []
    if isinstance(verifier_verdict, Mapping):
        verdict = str(verifier_verdict.get("verdict") or "").strip().lower()
        failures = verifier_verdict.get("failures") or []
        if not isinstance(failures, list):
            failures = [failures]
        if verdict not in VERDICTS:
            return "error", "verifier_error", failures
        failure_class = verifier_verdict.get("failure_class")
        if failure_class is not None:
            failure_class = str(failure_class)
            if failure_class not in FAILURE_CLASSES:
                failure_class = None
        return verdict, failure_class, failures
    verdict = str(verifier_verdict).strip().lower()
    if verdict not in VERDICTS:
        return "error", "verifier_error", []
    return verdict, None, []


def _verifier_failure_class(failures: list[Any]) -> str | None:
    keywords: tuple[tuple[str, str], ...] = (
        ("conflict", "conflict"),
        ("budget", "budget"),
        ("infra", "infra"),
        ("build", "build"),
        ("test", "test"),
        ("contract", "contract"),
        ("code", "code"),
    )
    for item in failures:
        if not isinstance(item, Mapping):
            continue
        declared = item.get("failure_class") or item.get("class")
        if declared in FAILURE_CLASSES:
            return str(declared)
        text = " ".join(
            str(item.get(key) or "") for key in ("type", "message", "reason", "summary")
        ).lower()
        for keyword, failure_class in keywords:
            if keyword in text:
                return failure_class
    return None


def aggregate_verdict(
    contract: AcceptanceContract | Mapping[str, Any] | str,
    check_results: Any,
    verifier_verdict: Any,
) -> AggregateVerdict:
    """Aggregate deterministic check results + verifier verdict into one verdict.

    ``pass`` iff every required check has ``status == "pass"`` with evidence AND
    the verifier says ``pass``. Missing results / missing evidence / failed
    required checks -> ``fail``; verifier ``error`` (or None / unparseable) with
    all required checks passing -> ``error`` with ``failure_class=verifier_error``
    (never a default pass). Optional failures only produce warnings.
    """
    parsed = AcceptanceContract.from_dict(contract)
    results = _result_map(check_results)
    failures: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []
    missing: list[str] = []
    required_classes: list[str] = []

    for check in parsed.required:
        check_id = check.id
        result = results.get(check_id)
        if result is None:
            missing.append(check_id)
            failure_class = classify_failure(
                check, {"status": "missing", "reason": "missing_result"}
            )
            failures.append(
                {"check": check_id, "reason": "missing_result", "failure_class": failure_class}
            )
            required_classes.append(failure_class)
            continue
        status = str(result.get("status") or "").strip().lower()
        if status != "pass":
            failure_class = classify_failure(check, result)
            failures.append(
                {
                    "check": check_id,
                    "status": status or "unknown",
                    "reason": result.get("reason"),
                    "failure_class": failure_class,
                }
            )
            required_classes.append(failure_class)
            continue
        if not _has_evidence(result):
            missing.append(check_id)
            failure_class = classify_failure(check, result)
            failures.append(
                {
                    "check": check_id,
                    "status": "pass",
                    "reason": "missing_evidence",
                    "failure_class": failure_class,
                }
            )
            required_classes.append(failure_class)

    for check in parsed.optional:
        result = results.get(check.id)
        if result is None:
            continue
        status = str(result.get("status") or "").strip().lower()
        if status != "pass":
            warnings.append(
                {
                    "check": check.id,
                    "status": status or "unknown",
                    "reason": result.get("reason"),
                    "failure_class": classify_failure(check, result),
                }
            )

    verifier, verifier_class, verifier_failures = _normalize_verifier(verifier_verdict)
    if required_classes:
        return AggregateVerdict(
            verdict="fail",
            failure_class=required_classes[0],
            failures=failures,
            warnings=warnings,
            missing=missing,
        )
    if verifier == "pass":
        return AggregateVerdict(
            verdict="pass",
            failure_class=None,
            failures=failures,
            warnings=warnings,
            missing=missing,
        )
    if verifier == "error":
        return AggregateVerdict(
            verdict="error",
            failure_class=verifier_class or "verifier_error",
            failures=failures,
            warnings=warnings,
            missing=missing,
        )
    return AggregateVerdict(
        verdict="fail",
        failure_class=verifier_class or _verifier_failure_class(verifier_failures) or "code",
        failures=failures,
        warnings=warnings,
        missing=missing,
    )


# ---------------------------------------------------------------------------
# retry / escalation decision
# ---------------------------------------------------------------------------


@dataclass
class RetryDecision(RecordBase):
    action: str  # retry | escalate | needs_human
    next_attempt: int | None = None
    use_escalate: bool = False
    reason: str | None = None


def retry_decision(
    attempt: int,
    max_attempts: int,
    failure_class: str | None,
    patch_sha_prev: str | None,
    patch_sha_now: str | None,
    failure_streak: int,
    escalate_after: int = 2,
) -> RetryDecision:
    """Decide what to do after a failed verification.

    * budget / conflict failures always go to ``needs_human``;
    * exhausted attempts (``attempt >= max_attempts``) -> ``needs_human``;
    * no progress (identical non-empty patch sha twice in a row while the
      failure streak is >= 2) -> ``needs_human``;
    * otherwise retry on ``attempt + 1``; when ``failure_streak >=
      escalate_after`` the next attempt uses the escalate model
      (``action="escalate"``, ``use_escalate=True``).
    """
    current = int(attempt)
    limit = int(max_attempts)
    streak = int(failure_streak)
    failure = (failure_class or "").strip().lower()
    if failure == "budget":
        return RetryDecision("needs_human", None, False, "budget_exhausted")
    if failure == "conflict":
        return RetryDecision("needs_human", None, False, "conflict")
    if current >= limit:
        return RetryDecision("needs_human", None, False, "attempts_exhausted")
    no_progress = (
        bool(patch_sha_prev)
        and bool(patch_sha_now)
        and patch_sha_prev == patch_sha_now
        and streak >= 2
    )
    if no_progress:
        return RetryDecision("needs_human", None, False, "no_progress")
    next_attempt = current + 1
    use_escalate = streak >= int(escalate_after)
    if use_escalate:
        return RetryDecision("escalate", next_attempt, True, "consecutive_failures")
    return RetryDecision("retry", next_attempt, False, "retry")


# ---------------------------------------------------------------------------
# task budget
# ---------------------------------------------------------------------------


def default_task_budget(
    per_attempt_tokens: int = 1_000_000,
    per_attempt_seconds: int = 3600,
    per_attempt_steps: int = 160,
    max_attempts: int = 3,
    reserve_ratio: float = 0.15,
) -> dict[str, Any]:
    """Default task budget = ``max_attempts x single-attempt turn limit``.

    Planning + execution together may consume at most ``1 - reserve_ratio``
    (85%); the verification reserve (>=15% of tokens and seconds) cannot be
    spent by planning/execution.
    """
    attempts = int(max_attempts)
    total_tokens = int(per_attempt_tokens) * attempts
    total_seconds = int(per_attempt_seconds) * attempts
    total_steps = int(per_attempt_steps) * attempts
    ratio = float(reserve_ratio)
    reserve_tokens = int(round(total_tokens * ratio))
    reserve_seconds = int(round(total_seconds * ratio))
    reserve_steps = int(round(total_steps * ratio))
    return {
        "per_attempt_tokens": int(per_attempt_tokens),
        "per_attempt_seconds": int(per_attempt_seconds),
        "per_attempt_steps": int(per_attempt_steps),
        "max_attempts": attempts,
        "reserve_ratio": ratio,
        "task_total_tokens": total_tokens,
        "task_total_seconds": total_seconds,
        "task_total_steps": total_steps,
        "verify_reserve_tokens": reserve_tokens,
        "verify_reserve_seconds": reserve_seconds,
        "execute_cap_tokens": total_tokens - reserve_tokens,
        "execute_cap_seconds": total_seconds - reserve_seconds,
        "execute_cap_steps": total_steps - reserve_steps,
    }


_USAGE_KEYS: dict[str, tuple[str, ...]] = {
    "tokens": (
        "tokens",
        "total_tokens",
        "tokens_used",
        "total_tokens_used",
        "used_tokens",
    ),
    "seconds": (
        "seconds",
        "active_seconds",
        "active_s",
        "time_s",
        "elapsed_seconds",
        "used_seconds",
    ),
    "steps": ("steps", "total_steps", "steps_used", "used_steps"),
}


def _usage_triplet(value: Any) -> tuple[float, float, float]:
    if value is None:
        return 0.0, 0.0, 0.0
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value), 0.0, 0.0
    if not isinstance(value, Mapping):
        return 0.0, 0.0, 0.0
    out: list[float] = []
    for name in ("tokens", "seconds", "steps"):
        number = 0.0
        for key in _USAGE_KEYS[name]:
            if value.get(key) is not None:
                try:
                    number = float(value[key])
                except (TypeError, ValueError):
                    number = 0.0
                break
        out.append(number)
    return out[0], out[1], out[2]


def budget_allows_phase(
    budget: Mapping[str, Any] | None,
    used: Any,
    phase: str,
    projected: Any = 0,
) -> bool:
    """Whether ``phase`` may consume ``projected`` more within the task budget.

    ``plan`` / ``execute`` are capped at the 85% execute cap (the 15%
    verification reserve is untouchable); ``verify`` / ``deliver`` may draw on
    the reserve up to the full task total. ``used`` / ``projected`` accept a
    number (tokens) or a dict with ``tokens`` / ``seconds`` / ``steps``.
    """
    data = budget or {}
    phase_norm = normalize_phase(phase)
    used_tokens, used_seconds, used_steps = _usage_triplet(used)
    proj_tokens, proj_seconds, proj_steps = _usage_triplet(projected)

    total_tokens = data.get("task_total_tokens")
    total_seconds = data.get("task_total_seconds")
    total_steps = data.get("task_total_steps")

    if phase_norm in {"plan", "execute"}:
        cap_tokens = data.get("execute_cap_tokens")
        if cap_tokens is None and total_tokens is not None:
            cap_tokens = int(total_tokens) - int(data.get("verify_reserve_tokens") or 0)
        cap_seconds = data.get("execute_cap_seconds")
        if cap_seconds is None and total_seconds is not None:
            cap_seconds = int(total_seconds) - int(data.get("verify_reserve_seconds") or 0)
        cap_steps = data.get("execute_cap_steps")
        if cap_steps is None and total_steps is not None:
            ratio = float(data.get("reserve_ratio") or 0.0)
            cap_steps = int(round(int(total_steps) * (1.0 - ratio)))
    else:
        cap_tokens = total_tokens
        cap_seconds = total_seconds
        cap_steps = total_steps

    if cap_tokens is not None and used_tokens + proj_tokens > float(cap_tokens):
        return False
    if cap_seconds is not None and used_seconds + proj_seconds > float(cap_seconds):
        return False
    if cap_steps is not None and used_steps + proj_steps > float(cap_steps):
        return False
    return True


__all__ = [
    "CHECK_SOURCES",
    "CHECK_TYPES",
    "DEFAULT_DIFF_DENY",
    "DEFAULT_HOST_DENYLIST",
    "FAILURE_CLASSES",
    "PHASES",
    "VERDICTS",
    "AcceptanceContract",
    "AggregateVerdict",
    "Check",
    "RetryDecision",
    "ValidationResult",
    "aggregate_verdict",
    "budget_allows_phase",
    "classify_failure",
    "command_error",
    "contract_hash",
    "default_task_budget",
    "detect_contract",
    "retry_decision",
    "validate_command",
    "validate_contract",
]
