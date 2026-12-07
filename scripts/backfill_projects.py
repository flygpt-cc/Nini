#!/usr/bin/env python3
"""File core sessions that predate project filing (dry run by default).

Thin wrapper around :mod:`nini_service.projects_backfill` so the tool is reachable
from a checkout without installing anything::

    uv run python scripts/backfill_projects.py            # dry run (default)
    uv run python scripts/backfill_projects.py --apply    # write the filing

The rule (which row is filed under which root, what is skipped, why imported
mirrors are never touched) lives in :mod:`nini_core.projects_backfill`.
"""

from __future__ import annotations

import sys

from nini_service.projects_backfill import main

if __name__ == "__main__":
    sys.exit(main())
