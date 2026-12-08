#!/usr/bin/env python3
"""A stand-in ACP child for the "never leave the agent behind" tests.

It behaves like a CLI agent that does **not** exit on stdin EOF (the orphans in
the bug report were exactly that) and records what happened to it:

* ``--out PATH``        append ``TERM`` / ``INT`` / ``EXIT <code>`` lines;
* ``--info PATH``       write ``{"pid": …, "grandchild": …}`` once at startup;
* ``--ignore-term``     keep running after SIGTERM (forces the SIGKILL escalation);
* ``--grandchild``      fork one more process in the same group (proves ``killpg``);
* ``--acp``             the flag the reaper requires to recognise the command.

It never speaks ACP: the tests here only exercise process lifetime.
"""

from __future__ import annotations

import argparse
import json
import os
import signal
import subprocess
import sys
import time


def _append(path: str | None, line: str) -> None:
    if not path:
        return
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(line + "\n")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out")
    parser.add_argument("--info")
    parser.add_argument("--ignore-term", action="store_true")
    parser.add_argument("--grandchild", action="store_true")
    parser.add_argument("--acp", action="store_true")
    args, _unknown = parser.parse_known_args(argv)

    def on_term(signum: int, _frame: object) -> None:
        _append(args.out, "TERM")
        if not args.ignore_term:
            _append(args.out, "EXIT")
            raise SystemExit(0)

    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGINT, on_term)

    child: subprocess.Popen[bytes] | None = None
    if args.grandchild:
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    if args.info:
        with open(args.info, "w", encoding="utf-8") as handle:
            json.dump({"pid": os.getpid(), "grandchild": child.pid if child else None}, handle)
    while True:
        time.sleep(0.05)


if __name__ == "__main__":
    raise SystemExit(main())
