"""The engine version reported on ``turn.finished`` (contract §29 / §34).

One source of truth: the installed ``nini-core`` distribution metadata, which
``scripts/bump-version.py`` keeps in lockstep with ``pyproject.toml`` for every
release. Reading it here (instead of a second hand-maintained literal) is what
keeps ``turn.finished.agent_version`` honest across releases — the literal in
``__init__.py`` had already drifted to ``0.1.0`` while the package was ``0.3.1``.

The literal fallback only covers a source checkout that was never installed
(no dist metadata), so tests and ``PYTHONPATH=packages/nini-core`` runs still
report something parseable.
"""

from __future__ import annotations

from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as _dist_version

_FALLBACK = "0.4.2"


def resolve_version() -> str:
    """Installed ``nini-core`` version, or the last released fallback."""
    try:
        return _dist_version("nini-core")
    except PackageNotFoundError:  # pragma: no cover - uninstalled source tree
        return _FALLBACK


__version__ = resolve_version()
