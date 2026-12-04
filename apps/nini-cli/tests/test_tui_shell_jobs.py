"""`!cmd` as a background job (`shell.background`) — the store half.

The daemon-side contract is `apps/nini-service/nini_service/shelljobs.py`: a
command starts, returns a `job_id` at once, and streams `shell.output` /
`shell.exited` on `/ws`. These cases pin what the TUI transcript does with
those frames:

* one job is one transcript block, rewritten in place — not one line per chunk;
* the newest :data:`SHELL_TAIL_CHARS` win, so `npm run dev` cannot grow the
  process without bound;
* frames for a job this client never started paint nothing (another client's
  shell, or a replay from a previous run);
* with no transcript open the block becomes chrome instead of vanishing.

The TUI half (a real pilot typing `!cmd`) is covered by `test_tui_shell_background`.
"""

from __future__ import annotations

from itertools import count
from typing import Any

from nini_cli.tui.store import SHELL_TAIL_CHARS, TuiStore

SESSION = "ses_1"
JOB = "job_1"

# One counter for the whole module: `seq` must keep rising, or the store's
# replay guard drops the very frames a case is about to assert on.
_seq = count(1)


def event(type_: str, data: dict[str, Any], session: str = SESSION) -> dict[str, Any]:
    return {
        "v": 1,
        "seq": next(_seq),
        "ts": "2026-12-02T10:00:02.000Z",
        "type": type_,
        "session": session,
        "data": data,
    }


def output(job_id: str, data: str, *, session: str = SESSION) -> dict:
    return event("shell.output", {"job_id": job_id, "data": data}, session)


def exited(
    job_id: str,
    *,
    exit_code: int | None = 0,
    status: str = "exited",
    timed_out: bool = False,
    session: str = SESSION,
) -> dict:
    return event(
        "shell.exited",
        {
            "job_id": job_id,
            "exit_code": exit_code,
            "status": status,
            "timed_out": timed_out,
        },
        session,
    )


def started_store() -> tuple[TuiStore, str]:
    """A store with one session open and one `!cmd` job already streaming."""

    store = TuiStore()
    store.active_session = SESSION
    store.begin_shell_job(JOB, "npm run dev", SESSION)
    view = store.shell_jobs[JOB]
    return store, view.part_id


def text_of(store: TuiStore, part_id: str) -> str:
    return store.parts[part_id].text


# --------------------------------------------------------------- streaming


def test_a_job_is_one_block_rewritten_in_place() -> None:
    store, part_id = started_store()
    assert len(store.messages[SESSION]) == 1

    store.apply_event(output(JOB, "vite v5.0.0\n"))
    store.apply_event(output(JOB, "  ➜  Local: http://localhost:5173/\n"))

    # Two chunks, still one message and one part: no line per chunk.
    assert len(store.messages[SESSION]) == 1
    assert len(store.part_order[store.messages[SESSION][0]]) == 1
    text = text_of(store, part_id)
    assert "npm run dev" in text
    assert "vite v5.0.0" in text and "Local: http://localhost:5173/" in text


def test_exit_freezes_a_footer_under_the_output() -> None:
    store, part_id = started_store()
    store.apply_event(output(JOB, "hello\n"))
    store.apply_event(exited(JOB, exit_code=2))

    text = text_of(store, part_id)
    footer = text.splitlines()[-1]
    # The footer follows the output, and carries the real code (zh copy is
    # pinned by conftest; `退出码` is the shipped wording).
    assert text.index("hello") < text.index(footer)
    assert "2" in footer
    assert store.shell_jobs[JOB].finished


def test_a_timed_out_job_says_so_instead_of_a_code() -> None:
    store, part_id = started_store()
    store.apply_event(exited(JOB, exit_code=None, timed_out=True, status="killed"))

    footer = text_of(store, part_id).splitlines()[-1]
    assert "超时" in footer


def test_a_missing_exit_code_is_unknown_not_zero() -> None:
    """A dropped `exit_code` must not be painted as a successful `exit 0`."""

    store, part_id = started_store()
    store.apply_event(exited(JOB, exit_code=None, status="exited"))

    footer = text_of(store, part_id).splitlines()[-1]
    assert "退出码未知" in footer
    # The lie to guard against: a bare 0 in the footer reads as success.
    assert "0" not in footer


def test_a_signal_death_names_the_signal_not_a_negative_code() -> None:
    store, part_id = started_store()
    store.apply_event(output(JOB, "partial\n"))
    store.apply_event(exited(JOB, exit_code=-9, status="exited"))

    footer = text_of(store, part_id).splitlines()[-1]
    assert "信号 9" in footer
    assert "-9" not in footer


def test_a_waiting_job_is_not_an_empty_block() -> None:
    store, part_id = started_store()
    # `begin_shell_job` renders before any chunk: the body must say something,
    # otherwise `!npm run dev` looks like a silent no-op for its first seconds.
    assert text_of(store, part_id).strip()


# ------------------------------------------------------------------ bounds


def test_only_the_newest_tail_is_kept() -> None:
    store, part_id = started_store()
    chunk = "x" * 1_000
    for _ in range(SHELL_TAIL_CHARS // 1_000 + 5):
        store.apply_event(output(JOB, chunk))

    tail = store.shell_jobs[JOB].tail
    assert len(tail) <= SHELL_TAIL_CHARS
    # The block is bounded too — the header and the tail, nothing older.
    assert len(text_of(store, part_id)) < SHELL_TAIL_CHARS + 200


# ------------------------------------------------------------- attribution


def test_frames_for_a_job_this_client_did_not_start_are_ignored() -> None:
    store, part_id = started_store()
    before = text_of(store, part_id)

    change = store.apply_event(output("job_someone_else", "not mine\n"))

    assert change.touched_messages == set()
    assert text_of(store, part_id) == before
    assert "job_someone_else" not in store.shell_jobs
    assert store.apply_event(exited("job_someone_else")).touched_messages == set()


def test_beginning_the_same_job_twice_does_not_duplicate_the_block() -> None:
    store, part_id = started_store()
    store.apply_event(output(JOB, "once\n"))

    # A reconnect replays `shell.started`; the block must be reused, not cloned.
    store.begin_shell_job(JOB, "npm run dev", SESSION)

    assert len(store.messages[SESSION]) == 1
    assert store.shell_jobs[JOB].part_id == part_id
    assert "once" in text_of(store, part_id)


# ---------------------------------------------------------------- chrome


def test_with_no_session_open_the_job_becomes_a_notice() -> None:
    store = TuiStore()
    change = store.begin_shell_job(JOB, "ls", None)

    # No transcript to append to: the welcome pane carries it, like any notice.
    assert change.structural
    assert store.shell_jobs == {}
    assert any("ls" in line for line in store.pending_notices)
