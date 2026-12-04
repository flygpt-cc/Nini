"""Background shell jobs: start-and-return, stream on `/ws`, read back, kill.

The point of a job (vs. the interactive PTY) is that `POST /api/shell/jobs`
returns *before* the command finishes: every test here checks that ordering
explicitly, because a regression that turns it back into a blocking call would
still pass a naive "did the output appear" assertion.
"""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest
import websockets


async def post_job(live, **body) -> dict:
    async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
        response = await api.post("/api/shell/jobs", json=body)
        assert response.status_code == 200, response.text
        return response.json()


async def get_job(live, job_id: str, **params) -> dict:
    async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
        response = await api.get(f"/api/shell/jobs/{job_id}", params=params)
        assert response.status_code == 200, response.text
        return response.json()


async def wait_for_exit(live, job_id: str, deadline: float = 15.0) -> dict:
    """Poll the detail route until the job stops running (no WS needed)."""

    job: dict = {}
    loop = asyncio.get_running_loop()
    deadline += loop.time()
    while loop.time() < deadline:
        job = await get_job(live, job_id)
        if job["status"] != "running":
            return job
        await asyncio.sleep(0.05)
    raise AssertionError(f"job {job_id} did not finish: {job}")


def test_job_returns_immediately_and_streams_output(live) -> None:
    async def scenario() -> None:
        loop = asyncio.get_running_loop()
        started = loop.time()
        created = await post_job(live, command="sleep 2; echo late-output")
        # The 2 s command is still running when POST returns — that is the whole
        # feature: the caller (the prompt) is free again.
        assert loop.time() - started < 1.5
        assert created["job_id"].startswith("job_")
        assert created["status"] == "running"

        url = f"{live.ws}/ws?token={live.token}"
        async with websockets.connect(url) as ws:
            seen: list[str] = []
            while True:
                frame = json.loads(await asyncio.wait_for(ws.recv(), 10))
                seen.append(frame.get("type", ""))
                if frame.get("type") == "shell.output" and "late-output" in frame["data"]["data"]:
                    break
            assert "shell.started" in seen

        job = await wait_for_exit(live, created["job_id"])
        assert job["exit_code"] == 0
        assert "late-output" in job["output"]

    asyncio.run(scenario())


def test_job_captures_stderr_and_the_exit_code(live) -> None:
    async def scenario() -> None:
        created = await post_job(live, command="echo to-stdout; echo to-stderr >&2; exit 7")
        job = await wait_for_exit(live, created["job_id"])
        assert job["status"] == "exited"
        assert job["exit_code"] == 7
        assert "to-stdout" in job["output"] and "to-stderr" in job["output"]

    asyncio.run(scenario())


def test_job_output_can_be_tailed(live) -> None:
    async def scenario() -> None:
        created = await post_job(live, command="echo first; echo second; echo third")
        job_id = created["job_id"]
        await wait_for_exit(live, job_id)
        tail = await get_job(live, job_id, limit=6)
        assert tail["truncated"] is True
        assert tail["output"] == "third\n"

    asyncio.run(scenario())


def test_job_runs_in_the_requested_cwd_and_is_listed(live, workspace) -> None:
    async def scenario() -> None:
        created = await post_job(live, command="pwd", cwd=str(workspace / "src"), session="s1")
        job = await wait_for_exit(live, created["job_id"])
        assert str(workspace / "src") in job["output"]
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            listed = (await api.get("/api/shell/jobs", params={"session": "s1"})).json()["items"]
        assert [item["job_id"] for item in listed] == [created["job_id"]]

    asyncio.run(scenario())


def test_job_kill_is_idempotent_and_stops_the_process(live) -> None:
    async def scenario() -> None:
        created = await post_job(live, command="echo up; sleep 60")
        job_id = created["job_id"]
        await asyncio.sleep(0.4)
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=15) as api:
            first = (await api.delete(f"/api/shell/jobs/{job_id}")).json()
            second = (await api.delete(f"/api/shell/jobs/{job_id}")).json()
        assert first["status"] in {"killed", "exited"}
        assert second["status"] == first["status"]
        assert (await get_job(live, job_id))["status"] != "running"

    asyncio.run(scenario())


def test_job_timeout_kills_a_runaway_command(live) -> None:
    async def scenario() -> None:
        created = await post_job(live, command="sleep 60", timeout=0.3)
        job = await wait_for_exit(live, created["job_id"])
        assert job["status"] == "killed"
        assert job["timed_out"] is True

    asyncio.run(scenario())


def test_timeout_still_applies_after_stdout_is_redirected_away(live) -> None:
    """A job that redirects its own stdout must not outlive its `timeout`.

    `exec 1>log 2>&1; cmd` is ordinary usage (send a long build to a file).
    Once the pipe is closed the read loop hits EOF, and the pump then waits on
    the process — if that wait ignores the deadline, the job runs forever, stays
    `running`, and permanently holds one of the `MAX_RUNNING` slots.
    """

    async def scenario() -> None:
        created = await post_job(live, command="exec 1>/dev/null 2>&1; sleep 60", timeout=0.3)
        job = await wait_for_exit(live, created["job_id"])
        assert job["status"] == "killed"
        assert job["timed_out"] is True

    asyncio.run(scenario())


def test_a_redirected_job_reports_its_real_exit_code(live) -> None:
    """The EOF path must carry the true code, including a successful 0.

    The pump now waits on the process after stdout reaches EOF (so `timeout`
    keeps applying). The tempting shortcut there is to leave `exit_code` unset —
    which the TUI would then render as "exit code unknown". A job that finished
    fine has to say `0`, and a failing one its real number.
    """

    async def scenario() -> None:
        ok = await post_job(live, command="exec 1>/dev/null 2>&1; exit 0")
        ok_job = await wait_for_exit(live, ok["job_id"])
        assert ok_job["exit_code"] == 0
        assert ok_job["status"] == "exited"
        assert ok_job["timed_out"] is False

        bad = await post_job(live, command="exec 1>/dev/null 2>&1; exit 3")
        bad_job = await wait_for_exit(live, bad["job_id"])
        assert bad_job["exit_code"] == 3

    asyncio.run(scenario())


def test_expired_jobs_free_their_running_slots(live) -> None:
    """An expired job must not keep counting against MAX_RUNNING.

    This is the user-visible cost of the redirect bug: a job that ignored its
    `timeout` stayed `running` for good, so `MAX_RUNNING` such jobs made the
    daemon refuse *every* new command with 429 — permanently, since nothing ever
    reaped them.
    """

    async def scenario() -> None:
        jobs = [
            await post_job(live, command="exec 1>/dev/null 2>&1; sleep 60", timeout=0.2)
            for _ in range(3)
        ]
        for created in jobs:
            job = await wait_for_exit(live, created["job_id"])
            assert job["status"] == "killed"
            assert job["timed_out"] is True

        after = await post_job(live, command="echo still-accepted", timeout=5)
        assert after["job_id"]
        await wait_for_exit(live, after["job_id"])

    asyncio.run(scenario())


def test_job_refuses_empty_command_and_unknown_id(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            empty = await api.post("/api/shell/jobs", json={"command": "   "})
            assert empty.status_code == 422
            assert empty.json()["code"] == "invalid_command"
            missing = await api.get("/api/shell/jobs/job_nope")
            assert missing.status_code == 404

    asyncio.run(scenario())


def test_job_cwd_outside_the_roots_is_refused(live, tmp_path) -> None:
    """A background command cannot escape the writable roots (R4.2).

    Same refusal as an interactive terminal, with the `nini workspace add` hint:
    otherwise `!cmd` would be a hole in exactly the rule the PTY enforces.
    """

    async def scenario() -> None:
        outside = tmp_path / "outside"
        outside.mkdir(exist_ok=True)
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            response = await api.post(
                "/api/shell/jobs", json={"command": "pwd", "cwd": str(outside)}
            )
        assert response.status_code == 403, response.text
        body = response.json()
        assert body["code"] == "root_not_allowed"
        assert "nini workspace add" in (body.get("hint") or "")

    asyncio.run(scenario())


def test_info_advertises_background_shells(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            info = (await api.get("/api/info")).json()
        assert "shell.background" in info["capabilities"]

    asyncio.run(scenario())


def test_job_routes_404_when_the_adapter_owns_the_terminal(app) -> None:
    """An adapter with `capabilities.pty=true` serves no daemon shells (§25)."""

    from nini_service.errors import ApiError
    from nini_service.routes import _shelljobs

    app.state.shelljobs = None

    class _Request:
        class _App:
            state = app.state

        app = _App()

    with pytest.raises(ApiError) as excinfo:
        _shelljobs(_Request())
    assert excinfo.value.status_code == 404
    assert excinfo.value.code == "shell_unavailable"
