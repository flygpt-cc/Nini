"""Guard: no sentence here may claim history is answered from the old sqlite file.

``history.py`` keeps transcripts **in memory** and neither reads nor creates
``<state-dir>/transcripts.db``; ``test_agent_storeless.py`` pins that behaviour.
The drift this test prevents is *prose*: before T1067, ``bridge.py`` had six
docstrings saying ``messages.list`` / ``snapshot`` "answer from ``transcripts.db``".
A reader who believes them goes looking for a file that is never created, and
"why did my history shrink?" points at a database instead of the 200-session LRU
in ``history.py``.

Rule, per sentence: naming the old file is only allowed while saying it is not
used (``not read`` / ``never read`` / ``left as-is`` / …), or in the assertion
that proves it does not exist (``assert not``). Anything else is a claim that
history is stored there, which is false.
"""

from __future__ import annotations

import re
from pathlib import Path

PACKAGE = Path(__file__).resolve().parents[1]
"""``packages/nini-acp-bridge``: the module source and this package's tests."""

NEEDLE = "transcripts" + ".db"
"""Assembled from two pieces so this file never has to scan itself."""

NOT_USED = re.compile(
    r"not read|not created|not written|not used|no longer|"
    r"never (?:read|created|written|creates|writes|uses)|"
    r"left (?:as-is|in place|untouched)|untouched|assert not",
    re.IGNORECASE,
)


def _sources() -> list[Path]:
    me = Path(__file__).resolve()
    return sorted(
        path
        for path in PACKAGE.rglob("*.py")
        if "__pycache__" not in path.parts and path.resolve() != me
    )


def _complaints(text: str) -> list[str]:
    """Sentences that name the old file without saying it is unused."""
    flat = " ".join(line.strip() for line in text.splitlines())
    return [
        " ".join(sentence.split())
        for sentence in re.split(r"(?<=[.:;])\s+", flat)
        if NEEDLE in sentence and not NOT_USED.search(sentence)
    ]


def test_only_named_to_say_the_old_file_is_unused() -> None:
    offenders = [
        f"{path.relative_to(PACKAGE)}: {complaint}"
        for path in _sources()
        for complaint in _complaints(path.read_text(encoding="utf-8"))
    ]
    assert not offenders, (
        "transcripts live in memory (history.py), so a sentence may only name the old "
        "sqlite file to say it is not used:\n" + "\n".join(offenders)
    )


# The six sentences T1067 removed from bridge.py, kept verbatim: if the rule above
# ever stops flagging one of them, the guard has gone blind. This is the "verified
# red" half — no planted file needed.
FORMER_CLAIMS = [
    "``messages.list`` / ``snapshot`` answer from ``transcripts.db`` (sqlite under"
    " ``--state-dir``).",
    "an id exists only in ``transcripts.db`` and ``session/prompt`` answers"
    " ``-32602 session not found``.",
    "a bridge restart (or an agent restart) leaves the id only in ``transcripts.db``,"
    " so ``session/prompt`` for it answers ``-32602``.",
    "the frames are already in ``transcripts.db`` (that is exactly why nothing loaded"
    " the id in the first place).",
    "it answers from ``transcripts.db`` and returns ``local`` as soon as rows exist.",
    "agent restart it only exists in transcripts.db, and ACP answers -32602 for it.",
]


def test_each_former_claim_is_still_flagged() -> None:
    missed = [claim for claim in FORMER_CLAIMS if not _complaints(claim)]
    assert not missed, "the guard would let this claim through again:\n" + "\n".join(missed)
