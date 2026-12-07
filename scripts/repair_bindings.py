#!/usr/bin/env python3
"""Repair ``agents.json`` bindings that route to an agent that does not own them.

Thin wrapper around :mod:`nini_service.bindings_repair` so the tool is reachable
from a checkout without installing anything::

    uv run python scripts/repair_bindings.py            # dry run (default)
    uv run python scripts/repair_bindings.py --apply    # write + backup

The full description (what is considered a stale binding, why the agents' own
session lists are the only oracle, and the dry-run/apply contract) lives in the
module docstring.
"""

from __future__ import annotations

import sys

from nini_service.bindings_repair import main

if __name__ == "__main__":
    sys.exit(main())
