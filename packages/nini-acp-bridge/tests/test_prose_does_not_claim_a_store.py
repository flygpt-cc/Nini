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

**Scope, in T1067's own words: 守卫挡措辞，不挡行为** — this guards *wording*,
not *behaviour*. Somebody who actually started writing history back to the old
sqlite file would very likely leave this test green; catching that is
``test_no_transcripts_db_is_written``'s job, not this one's. The flip side is
deliberate: a benign note ("the old file is a leftover") must still *say* the
file is not read, because "leftover, ignore it" and "history lives there" read
the same to a newcomer who finds the file on disk. That makes some honest
sentences red, so the failure message below spells out the rewrite, with one
red sentence and one green sentence. A red here is therefore never answerable by
loosening :data:`NOT_USED` or by deleting this file: the rule is the only thing
standing between the six ``FORMER_CLAIMS`` sentences and a comeback.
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
    r"left (?:as-is|in place|untouched)|untouched|assert not|"
    # T1083: state "not in use" in the words this team actually writes in
    # Chinese, plus the two English adjectives that mean the same. Words that
    # only imply age or a move (legacy / deprecated / stale / 已迁移) are still
    # NOT enough: they do not tell a newcomer the file is not the source.
    r"未读|不读|未使用|不再使用|已废弃|已停用|不再读|不读取|不创建|不写入|"
    r"obsolete|unused",
    re.IGNORECASE,
)

SENTENCE_GAP = re.compile(r'(?<=[.:;])\s+|(?<=""")[ \t]+')
"""Where one sentence stops.

A docstring's closing quotes end a sentence too; otherwise the last line of a
docstring is glued onto the comment that follows it, and the failure prints a
sentence nobody wrote. Splitting *more* than ``re.split`` did is safe here: a
sentence that loses its "not used" clause becomes red, never green by accident.
"""

EXAMPLE_RED = f"# {NEEDLE} is a legacy file from 0.5; ignore it."
"""A sentence a well-meaning newcomer writes: names the file, says nothing about use."""

EXAMPLE_GREEN = f"# {NEEDLE} is a legacy file from 0.5 that is left as-is, never read."
"""The same fact, worded so the rule accepts it — pinned by the last test below."""

FIX_RECIPE = f"""\
how to fix — keep the sentence, change its wording; any ONE of these is enough:
  * say the file is *not read* / *not created* / *not written* / *not used*
  * say it *no longer* exists, or that it is *left as-is* / *in place* / *untouched*
  * 中文写「未读 / 不读 / 不再使用 / 已废弃 / 不再读」，或 `obsolete` / `unused`
  * put it inside the assertion that proves it: `assert not (state / "{NEEDLE}").exists()`

The "not used" words must sit in the SAME sentence as the file name: ``.`` ``:``
and ``;`` all end a sentence, so "left over from 0.5; it is left as-is" is still
red — the second half is a different sentence. "legacy" / "deprecated" /
"ignore it" never count either: they do not say the file is not read, so a
reader still cannot tell a leftover from the source of truth.

  - red:   {EXAMPLE_RED}
  + green: {EXAMPLE_GREEN}

do NOT answer this failure by loosening NOT_USED or by deleting this test: it is
what keeps the six former bridge.py claims (FORMER_CLAIMS below) from returning.
"""
"""Printed by a failure: the rewording, an example, and the reason not to relax it."""


def _sentences(text: str) -> list[tuple[int, str]]:
    """Every sentence in *text*, paired with the 1-based line it starts on."""
    flat = ""
    line_of: list[int] = []
    for number, line in enumerate(text.splitlines(), start=1):
        chunk = line.strip()
        if not chunk:
            continue
        if flat:
            flat += " "
            line_of.append(number)
        flat += chunk
        line_of.extend([number] * len(chunk))
    bounds: list[tuple[int, int]] = []
    start = 0
    for gap in SENTENCE_GAP.finditer(flat):
        bounds.append((start, gap.start()))
        start = gap.end()
    if start < len(flat):
        bounds.append((start, len(flat)))
    return [
        (
            line_of[start] if start < len(line_of) else len(line_of),
            " ".join(flat[start:end].split()),
        )
        for start, end in bounds
        if flat[start:end].strip()
    ]


def _complaints(text: str) -> list[str]:
    """Sentences that name the old file without saying it is unused."""
    return [
        sentence
        for _, sentence in _sentences(text)
        if NEEDLE in sentence and not NOT_USED.search(sentence)
    ]


def _sources() -> list[Path]:
    me = Path(__file__).resolve()
    return sorted(
        path
        for path in PACKAGE.rglob("*.py")
        if "__pycache__" not in path.parts and path.resolve() != me
    )


def test_only_named_to_say_the_old_file_is_unused() -> None:
    offenders = [
        f"{path.relative_to(PACKAGE)}:{line}: {sentence}"
        for path in _sources()
        for line, sentence in _sentences(path.read_text(encoding="utf-8"))
        if NEEDLE in sentence and not NOT_USED.search(sentence)
    ]
    assert not offenders, (
        "history lives in memory (history.py), so a sentence may only name the old "
        "sqlite file to say it is not used.\n\n"
        "offending sentences (file:line):\n" + "\n".join(offenders) + "\n\n" + FIX_RECIPE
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
    '``transcripts.db`` says "we have the messages" and this set says "the agent has the session".',
    "agent restart it only exists in transcripts.db, and ACP answers -32602 for it.",
]


def test_each_former_claim_is_still_flagged() -> None:
    missed = [claim for claim in FORMER_CLAIMS if not _complaints(claim)]
    assert not missed, "the guard would let this claim through again:\n" + "\n".join(missed)


# The failure message is the only documentation a newcomer reads. T1082 found it
# printing a "green" rewrite that was still red (the ``;`` split it in two), which
# is worse than printing nothing: it teaches a fix that does not work.
def test_the_recipe_it_prints_is_true() -> None:
    assert _complaints(EXAMPLE_RED), "FIX_RECIPE's red example no longer goes red"
    assert not _complaints(EXAMPLE_GREEN), "FIX_RECIPE's green example does not go green"


# T1083: four sentences a Chinese/English author naturally writes. Before the
# relaxation all four were red (friction); now the ones that *say it is not
# used* pass, while age/move-only words stay red.
SYNONYMS_ACCEPTED = [
    f"# {NEEDLE} 已废弃。",
    f"# {NEEDLE} 已经不再使用，历史都在内存缓存里。",
    f"# {NEEDLE} is obsolete and was never read by this process.",
    f"# {NEEDLE} is unused here.",
]
SYNONYMS_STILL_RED = [
    f"# {NEEDLE} 已迁移。",
    f"# {NEEDLE} is stale.",
    f"# {NEEDLE} is legacy.",
    f"# {NEEDLE} is deprecated.",
]


def test_synonyms_that_say_not_in_use_are_accepted() -> None:
    missed = [sentence for sentence in SYNONYMS_ACCEPTED if _complaints(sentence)]
    assert not missed, (
        "a sentence that clearly says the file is not used was rejected:\n" + "\n".join(missed)
    )


def test_synonyms_that_only_imply_age_or_a_move_stay_red() -> None:
    slipped = [sentence for sentence in SYNONYMS_STILL_RED if not _complaints(sentence)]
    assert not slipped, (
        "these words do not say the file is not used, so they must not satisfy the guard:\n"
        + "\n".join(slipped)
    )
