#!/usr/bin/env python3
"""Export every ``nini_protocol`` model to JSON Schema.

Usage (no install needed, the script adds ``packages/nini-protocol`` to sys.path):
    uv run python packages/nini-protocol/scripts/export_schema.py
    uv run python packages/nini-protocol/scripts/export_schema.py --check  # CI mode

Writes ``packages/nini-protocol/schema/<snake_case_model>.json`` plus
``index.json`` (model → file mapping + protocol version).  ``--check`` exits 1
when the checked-in schemas are stale instead of writing.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

PACKAGE_DIR = Path(__file__).resolve().parents[1]
if str(PACKAGE_DIR) not in sys.path:
    sys.path.insert(0, str(PACKAGE_DIR))

from nini_protocol import CORE_MODELS, PARAMETERIZED_MODELS, PROTOCOL_VERSION  # noqa: E402

SCHEMA_DIR = PACKAGE_DIR / "schema"


def snake_case(name: str) -> str:
    """``SessionUpdatedData`` → ``session_updated_data``."""
    first = re.sub(r"(.)([A-Z][a-z]+)", r"\1_\2", name)
    return re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", first).lower()


def schema_targets() -> dict[str, Any]:
    """``{file_stem: model}`` for every model that gets a schema file."""
    targets: dict[str, Any] = {snake_case(m.__name__): m for m in CORE_MODELS}
    targets.update(PARAMETERIZED_MODELS)  # concrete Items[T] envelopes
    return targets


def build_schemas() -> dict[str, dict[str, Any]]:
    """Return ``{file_stem: json_schema}`` for every registered model."""
    return {
        stem: model.model_json_schema(mode="serialization")
        for stem, model in schema_targets().items()
    }


def build_index(schemas: dict[str, dict[str, Any]]) -> dict[str, Any]:
    return {
        "protocol": PROTOCOL_VERSION,
        "models": {model.__name__: f"{stem}.json" for stem, model in schema_targets().items()},
        "count": len(schemas),
    }


def render_schema_files() -> dict[str, str]:
    """Render every generated schema file (``<stem>.json`` plus ``index.json``)."""
    schemas = build_schemas()
    files: dict[str, str] = {f"{stem}.json": _render(schema) for stem, schema in schemas.items()}
    files["index.json"] = _render(build_index(schemas))
    return files


def stale_schema_files(files: dict[str, str] | None = None) -> list[str]:
    """Every expected schema file whose committed text differs (sorted).

    **One** comparison for both ``--check`` and the sync test (T1133): reporting
    only the first mismatch hid the second file of a two-file model change.
    """
    files = render_schema_files() if files is None else files
    stale = []
    for name, content in sorted(files.items()):
        path = SCHEMA_DIR / name
        if not path.exists() or path.read_text(encoding="utf-8") != content:
            stale.append(name)
    return stale


def _render(schema: dict[str, Any]) -> str:
    return json.dumps(schema, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check",
        action="store_true",
        help="do not write; exit 1 if the checked-in schemas differ",
    )
    args = parser.parse_args(argv)

    files = render_schema_files()

    if args.check:
        stale = stale_schema_files(files)
        if stale:
            print(f"stale schemas ({len(stale)}): {', '.join(stale)}", file=sys.stderr)
            return 1
        print(f"schemas up to date ({len(files)} files)")
        return 0

    SCHEMA_DIR.mkdir(parents=True, exist_ok=True)
    for name, content in sorted(files.items()):
        (SCHEMA_DIR / name).write_text(content, encoding="utf-8")
    print(f"wrote {len(files)} schema files to {SCHEMA_DIR} (protocol v{PROTOCOL_VERSION})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
