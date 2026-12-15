"""T794: `GET /api/media/generators` + `POST/GET/DELETE /api/media/jobs`.

The daemon half of the media boundary (`packages/nini-creative/src/media.ts`).
Two things are worth pinning here and they are **not** the happy path:

1. **No shell, ever.** A generator is an argv array executed with
   `create_subprocess_exec`; the five placeholders each become exactly one argv
   element. A prompt carrying `; rm -rf /`, `$(whoami)`, backticks or a newline
   must reach the child byte-identical — asserted by having the child record
   its own `sys.argv`.
2. **The artifact is bounded.** `out` must resolve inside workspace ∪
   `projects.path` (`403 path_escape`), its suffix must belong to the kind
   (`400 bad_extension`), an oversized file is deleted (`file_too_large`, 413),
   a hung generator is killed by process group (`timeout`), and at most two
   generators run at once (the rest queue).

The rest of the file covers the honest-degradation contract: a missing backend
answers `400 generator_missing` pointing at `generators.json`, `music` stays
`available:false` instead of pretending, and `media.generate` is advertised by
`/api/info` only while one generator is usable.
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_service import media_api
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.media_api import (
    MAX_BYTES,
    MediaManager,
    default_generators,
    ensure_config,
    probe_row,
)
from nini_service.runtime_stub import MemoryRuntime

#: A fake generator: records its own argv (the security assertion), then writes
#: `out`. Mode is chosen by env so one script covers write/sleep/big/no-output.
WRITER = r"""
import json, os, sys
prompt, out = sys.argv[1], sys.argv[2]
record = os.environ.get("NINI_TEST_ARGV")
if record:
    with open(record, "w", encoding="utf-8") as fh:
        json.dump({"argv": sys.argv[1:], "cwd": os.getcwd()}, fh, ensure_ascii=False)
mode = os.environ.get("NINI_TEST_MODE", "write")
if mode == "write":
    with open(out, "wb") as fh:
        fh.write(b"\x89PNG\r\n\x1a\nfake-image-bytes")
elif mode == "dir":
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "generated.png"), "wb") as fh:
        fh.write(b"\x89PNG\r\n\x1a\nfrom-a-dir")
elif mode == "sleep":
    import time
    time.sleep(float(os.environ.get("NINI_TEST_SLEEP", "30")))
    with open(out, "wb") as fh:
        fh.write(b"\x89PNG\r\n\x1a\nslow-but-fine")
elif mode == "gate":
    import time
    gate = os.environ.get("NINI_TEST_GATE", "")
    deadline = time.time() + 120
    while gate and not os.path.exists(gate) and time.time() < deadline:
        time.sleep(0.01)
    with open(out, "wb") as fh:
        fh.write(b"\x89PNG\r\n\x1a\nreleased-by-gate")
elif mode == "big":
    with open(out, "wb") as fh:
        fh.write(b"x" * int(os.environ["NINI_TEST_BYTES"]))
elif mode == "noop":
    pass
"""


class RecordingStream:
    """`Publisher` stand-in: every event, in order."""

    def __init__(self) -> None:
        self.events: list[tuple[str, str | None, dict[str, Any]]] = []

    async def publish(
        self, type_: str, session: str | None = None, data: dict[str, Any] | None = None, **_: Any
    ) -> dict[str, Any]:
        self.events.append((type_, session, data or {}))
        return {"seq": len(self.events)}

    def types(self) -> list[str]:
        return [event[0] for event in self.events]


def wait_status(client: TestClient, job_id: str, timeout: float = 20.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    body: dict[str, Any] = {}
    while time.monotonic() < deadline:
        body = client.get(f"/api/media/jobs/{job_id}").json()
        if body["status"] not in ("queued", "running"):
            return body
        time.sleep(0.02)
    return body


def wait_until_running(client: TestClient, job_id: str, timeout: float = 10.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    body: dict[str, Any] = {}
    while time.monotonic() < deadline:
        body = client.get(f"/api/media/jobs/{job_id}").json()
        if body["status"] == "running":
            return body
        time.sleep(0.02)
    raise AssertionError(f"job never started: {body}")


def observe_media_concurrency(
    client: TestClient, job_ids: list[str], *, release_path: Path, timeout: float = 60.0
) -> tuple[list[str], int, list[str], bool]:
    """Hold the jobs on a gate, observe the 2-running/1-queued window, release.

    T1161: replaces `sleep(0.1)` then counting — that wall-clock guess assumes
    both workers have started within 100 ms, which is false on a loaded box
    (the count comes back 0/1 and the gate fails for the wrong reason). The
    generator waits for `release_path`, so the jobs cannot finish before the
    test has sampled the cap; the loop still checks `running > 2` on every
    sample until all jobs are terminal, which keeps the upper bound pinned.
    """
    deadline = time.monotonic() + timeout
    peak = 0
    peak_statuses: list[str] = []
    saw_two_running_one_queued = False
    released = False
    statuses: list[str] = []
    while time.monotonic() < deadline:
        # One response snapshots every job on the loop in one tick: three
        # separate GETs can straddle a finish→start transition and falsely
        # show 3 "running" even though the manager never ran 3 at once.
        items = client.get("/api/media/jobs").json()["items"]
        by_id = {item["job_id"]: item["status"] for item in items}
        statuses = [by_id[job_id] for job_id in job_ids]
        running = statuses.count("running")
        if running > peak:
            peak, peak_statuses = running, statuses
        if running > 2:
            break
        if running == 2 and statuses.count("queued") == 1:
            saw_two_running_one_queued = True
        if saw_two_running_one_queued and not released:
            release_path.write_text("go", encoding="utf-8")
            released = True
        if released and all(status not in ("queued", "running") for status in statuses):
            break
        time.sleep(0.005)
    return statuses, peak, peak_statuses, saw_two_running_one_queued


@pytest.fixture
def fake_script(tmp_path: Path) -> Path:
    script = tmp_path / "fake_generator.py"
    script.write_text(WRITER, encoding="utf-8")
    return script


@pytest.fixture
def daemon(workspace: Path, tmp_path: Path):
    """Build an app whose media manager pins a temp `generators.json`."""

    entered: list[TestClient] = []

    def build(
        generators: list[dict[str, Any]] | None = None,
        *,
        limits: dict[str, int] | None = None,
        max_running: int = 2,
        raw_config: str | None = None,
        probe: Any = None,
    ) -> tuple[TestClient, Any, MediaManager, RecordingStream]:
        home = tmp_path / "home"
        home.mkdir(parents=True, exist_ok=True)
        config = home / "generators.json"
        if raw_config is not None:
            config.write_text(raw_config, encoding="utf-8")
        else:
            config.write_text(
                json.dumps({"version": 1, "generators": generators or []}, ensure_ascii=False),
                encoding="utf-8",
            )
        app = create_app(
            settings=Settings(home=home, workspace=workspace, e2e="off"),
            runtime=MemoryRuntime(workspace=workspace),
        )
        stream = RecordingStream()
        manager = MediaManager(
            home,
            workspace,
            stream,
            config_path=config,
            limits=limits,
            max_running=max_running,
            probe=probe,
        )
        app.state.media = manager
        client = TestClient(app)
        client.__enter__()
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        entered.append(client)
        return client, app, manager, stream

    yield build
    for client in entered:
        client.__exit__(None, None, None)


def gen(
    script: Path,
    *,
    kind: str = "image",
    ext: str | None = None,
    timeout: float = 20,
    **extra: Any,
) -> dict[str, Any]:
    return {
        "id": f"fake-{kind}",
        "kind": kind,
        "label": f"fake {kind}",
        "enabled": True,
        "requires": [],
        "out_mode": "file",
        "output_ext": ext
        or {"image": ".png", "audio": ".m4a", "video": ".mp4", "music": ".m4a"}[kind],
        "timeout": timeout,
        "argv_template": [sys.executable, str(script), "{prompt}", "{out}"],
        **extra,
    }


def submit(client: TestClient, **body: Any):
    return client.post("/api/media/jobs", json=body)


# ---------------------------------------------------------------- generators
def test_generators_reads_the_config_file_and_reports_each_row(daemon, fake_script):
    client, _app, _manager, _stream = daemon(
        [
            gen(fake_script, kind="image"),
            {
                "id": "music-local",
                "kind": "music",
                "label": "本机音乐生成器",
                "enabled": False,
                "reason": "需要配置音乐生成器",
                "argv_template": [],
            },
        ]
    )
    response = client.get("/api/media/generators")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["error"] is None
    assert body["config_path"].endswith("generators.json")
    rows = body["items"]
    assert [row["kind"] for row in rows] == ["image", "music"]
    image = rows[0]
    assert image["available"] is True
    assert image["reason"] is None
    assert image["output_ext"] == ".png"
    assert image["argv_template"][0] == sys.executable
    music = rows[1]
    assert music["available"] is False
    assert "音乐生成器" in music["reason"]


def test_missing_config_is_created_from_the_builtin_template(tmp_path: Path):
    config = tmp_path / "home" / "generators.json"
    assert ensure_config(config) is True
    payload = json.loads(config.read_text(encoding="utf-8"))
    kinds = [row["kind"] for row in payload["generators"]]
    assert kinds == ["image", "audio", "video", "music"]
    music = payload["generators"][-1]
    assert music["enabled"] is False  # no fake music backend on this machine
    assert ensure_config(config) is False  # never overwritten
    assert oct(config.stat().st_mode & 0o777) == "0o600"


def test_default_table_marks_music_unavailable_and_never_pretends():
    """The shipped rows may say "not installed"; they may not say "available"."""

    rows = {row["id"]: row for row in default_generators()}
    assert set(rows) == {"arkcli-image", "say-speech", "ffmpeg-video", "music-local"}
    # `probe_row` is the only judge; a disabled row keeps its own reason.
    available, reason = probe_row(rows["music-local"])
    assert available is False
    assert reason and "音乐生成器" in reason


def test_broken_config_is_reported_and_submit_degrades(daemon):
    client, _app, _manager, _stream = daemon(raw_config="{not json")
    body = client.get("/api/media/generators").json()
    assert body["items"] == []
    assert body["error"]
    response = submit(client, kind="image", prompt="x", out="a.png")
    assert response.status_code == 400
    assert response.json()["code"] == "generator_missing"


def test_a_shell_is_never_accepted_as_a_generator():
    """`sh -c {prompt}` is exactly the injection this module exists to avoid."""

    row = {
        "id": "shell",
        "kind": "image",
        "enabled": True,
        "argv_template": ["/bin/sh", "-c", "{prompt}"],
        "requires": [],
    }
    available, reason = probe_row(row)
    assert available is False
    assert "shell" in reason


def test_unknown_placeholder_is_a_config_error():
    row = {
        "id": "bad",
        "kind": "image",
        "enabled": True,
        "requires": [],
        "argv_template": ["/usr/bin/true", "{promt}"],
    }
    available, reason = probe_row(row)
    assert available is False
    assert "promt" in reason


# ------------------------------------------------------- arkcli availability
def _arkcli_row() -> dict[str, Any]:
    return next(row for row in default_generators() if row["id"] == "arkcli-image")


def _fake_arkcli(monkeypatch, tmp_path: Path, config_text: str | None, status: Any) -> None:
    """Pin the three arkcli probes: binary, local config, CLI fallback."""

    monkeypatch.setattr(media_api, "_which", lambda name: "/fake/arkcli")
    monkeypatch.setattr(media_api, "_binary_version_ok", lambda binary: True)
    monkeypatch.setattr(media_api, "_ARKCLI_CONFIG", False)
    home = tmp_path / "arkhome"
    (home / ".arkcli").mkdir(parents=True)
    if config_text is not None:
        (home / ".arkcli" / "config.yaml").write_text(config_text, encoding="utf-8")
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setattr(media_api, "_arkcli_status", lambda arkcli: status)
    monkeypatch.setattr(media_api, "_arkcli_profile", lambda arkcli: {"type": "platform"})
    monkeypatch.setattr(media_api, "_arkcli_image_resource", lambda profile: False)


def test_arkcli_with_a_platform_key_but_no_image_resource(monkeypatch, tmp_path):
    _fake_arkcli(
        monkeypatch,
        tmp_path,
        "default_profile: p\nprofiles:\n  p:\n    type: platform\n    api_key: ark-123456\n",
        None,
    )
    available, reason = probe_row(_arkcli_row())
    assert available is False
    assert "图像资源" in reason


def test_arkcli_plan_profile_needs_only_the_key(monkeypatch, tmp_path):
    _fake_arkcli(
        monkeypatch,
        tmp_path,
        "default_profile: p\nprofiles:\n  p:\n    type: agent-plan\n    api_key: ark-123456\n",
        None,
    )
    assert probe_row(_arkcli_row()) == (True, None)


def test_arkcli_without_any_key_says_so(monkeypatch, tmp_path):
    _fake_arkcli(
        monkeypatch,
        tmp_path,
        "default_profile: p\nprofiles:\n  p:\n    type: platform\n",
        {"profiles_summary": [{"api_key_count": 0}]},
    )
    available, reason = probe_row(_arkcli_row())
    assert available is False
    assert "凭证" in reason


def test_arkcli_probe_failure_is_not_reported_as_missing_credentials(monkeypatch, tmp_path):
    """A timeout must not be dressed up as 「你没有 Key」."""

    _fake_arkcli(monkeypatch, tmp_path, None, None)
    monkeypatch.setattr(media_api, "_arkcli_local_config", lambda: None)
    available, reason = probe_row(_arkcli_row())
    assert available is False
    assert "无法确认" in reason


# ------------------------------------------------------------------- argv
@pytest.mark.parametrize(
    "prompt",
    [
        "hello; rm -rf /",
        "hello $(whoami)",
        "hello `id`",
        "line one\nline two",
        "-rf --not-a-flag",
        'quote\'s and "double" and $HOME ${PATH}',
    ],
)
def test_prompt_metacharacters_reach_the_child_byte_identical(
    daemon, fake_script, tmp_path, monkeypatch, prompt
):
    record = tmp_path / "argv.json"
    monkeypatch.setenv("NINI_TEST_ARGV", str(record))
    monkeypatch.setenv("NINI_TEST_MODE", "write")
    client, _app, _manager, _stream = daemon([gen(fake_script)])

    response = submit(client, kind="image", work="book", prompt=prompt, out="assets/cover.png")
    assert response.status_code == 200, response.text
    body = wait_status(client, response.json()["job_id"])
    assert body["status"] == "done", body

    recorded = json.loads(record.read_text(encoding="utf-8"))
    # Exactly three elements: the child never re-split the prompt, and the
    # metacharacters arrived verbatim (no shell, no expansion, no quoting).
    assert recorded["argv"] == [prompt, body["path"]]
    assert len(recorded["argv"]) == 2
    assert recorded["argv"][0].encode() == prompt.encode()


def test_no_shell_interpreter_is_in_the_default_templates():
    for row in default_generators():
        argv = row["argv_template"]
        if argv:
            assert Path(argv[0]).name not in {"sh", "bash", "zsh"}


# ------------------------------------------------------------- path safety
def test_out_outside_the_roots_is_403_path_escape(daemon, fake_script):
    client, _app, _manager, _stream = daemon([gen(fake_script)])
    response = submit(client, kind="image", prompt="x", out="/etc/nini-t794.png")
    assert response.status_code == 403
    assert response.json()["code"] == "path_escape"
    response = submit(client, kind="image", prompt="x", out="../../../escape.png")
    assert response.status_code == 403
    assert response.json()["code"] == "path_escape"


def test_out_extension_must_match_the_kind(daemon, fake_script):
    client, _app, _manager, _stream = daemon([gen(fake_script)])
    response = submit(client, kind="image", prompt="x", out="assets/cover.gif")
    assert response.status_code == 400
    assert response.json()["code"] == "bad_extension"
    assert response.json()["allowed"] == [".jpg", ".png", ".webp"]


def test_work_must_be_one_segment(daemon, fake_script):
    client, _app, _manager, _stream = daemon([gen(fake_script)])
    for work in ("..", "a/b", ""):
        response = submit(client, kind="image", work=work, prompt="x", out="cover.png")
        assert response.status_code == 400, work
        assert response.json()["code"] == "invalid_work"


# ------------------------------------------------------------ size / limits
def test_oversized_artifact_is_deleted_and_reported_413(daemon, fake_script, monkeypatch):
    monkeypatch.setenv("NINI_TEST_MODE", "big")
    monkeypatch.setenv("NINI_TEST_BYTES", str(MAX_BYTES["image"] + 1))
    client, _app, _manager, _stream = daemon([gen(fake_script)])
    response = submit(client, kind="image", prompt="x", out="assets/cover.png")
    body = wait_status(client, response.json()["job_id"], timeout=30)
    assert body["status"] == "failed"
    assert body["error_code"] == "file_too_large"
    assert body["http_status"] == 413
    assert "已删除" in body["error"]
    assert not Path(body["path"]).exists()


def test_a_file_exactly_at_the_limit_is_kept(daemon, fake_script, monkeypatch):
    monkeypatch.setenv("NINI_TEST_MODE", "big")
    monkeypatch.setenv("NINI_TEST_BYTES", "128")
    client, _app, _manager, _stream = daemon(
        [gen(fake_script)], limits={"image": 128, "audio": 128, "video": 128, "music": 128}
    )
    response = submit(client, kind="image", prompt="x", out="assets/cover.png")
    body = wait_status(client, response.json()["job_id"])
    assert body["status"] == "done", body
    assert body["bytes"] == 128


def test_default_limits_are_the_documented_ones():
    assert MAX_BYTES["image"] == 20 * 1024 * 1024
    assert MAX_BYTES["audio"] == 100 * 1024 * 1024
    assert MAX_BYTES["video"] == 500 * 1024 * 1024
    assert MAX_BYTES["music"] == 100 * 1024 * 1024


# --------------------------------------------------------------- timeout
def test_timeout_kills_the_process_group_and_fails(daemon, fake_script, monkeypatch):
    monkeypatch.setenv("NINI_TEST_MODE", "sleep")
    monkeypatch.setenv("NINI_TEST_SLEEP", "30")
    client, _app, _manager, stream = daemon([gen(fake_script, timeout=0.4)])
    started = time.monotonic()
    response = submit(client, kind="image", prompt="x", out="assets/cover.png")
    body = wait_status(client, response.json()["job_id"], timeout=10)
    assert body["status"] == "failed"
    assert body["error_code"] == "timeout"
    assert time.monotonic() - started < 15
    finished = [event for event in stream.events if event[0] == "media.job.finished"]
    assert finished and finished[-1][2]["status"] == "failed"
    assert finished[-1][2]["error_code"] == "timeout"


# ---------------------------------------------------------------- cancel
def test_delete_cancels_a_running_job(daemon, fake_script, monkeypatch):
    monkeypatch.setenv("NINI_TEST_MODE", "sleep")
    monkeypatch.setenv("NINI_TEST_SLEEP", "30")
    client, _app, _manager, _stream = daemon([gen(fake_script, timeout=60)])
    job_id = submit(client, kind="image", prompt="x", out="assets/cover.png").json()["job_id"]
    wait_until_running(client, job_id)
    started = time.monotonic()
    response = client.delete(f"/api/media/jobs/{job_id}")
    assert response.status_code == 200
    body = wait_status(client, job_id, timeout=10)
    assert body["status"] == "cancelled"
    assert body["error_code"] == "cancelled"
    assert time.monotonic() - started < 10
    assert not Path(body["path"]).exists()


def test_delete_cancels_a_queued_job(daemon, fake_script, monkeypatch):
    monkeypatch.setenv("NINI_TEST_MODE", "sleep")
    monkeypatch.setenv("NINI_TEST_SLEEP", "0.5")
    client, _app, _manager, _stream = daemon([gen(fake_script)], max_running=1)
    first = submit(client, kind="image", prompt="1", out="a/one.png").json()["job_id"]
    wait_until_running(client, first)
    second = submit(client, kind="image", prompt="2", out="a/two.png").json()["job_id"]
    assert client.get(f"/api/media/jobs/{second}").json()["status"] == "queued"
    response = client.delete(f"/api/media/jobs/{second}")
    assert response.json()["status"] == "cancelled"
    assert client.get(f"/api/media/jobs/{second}").json()["status"] == "cancelled"
    assert not Path(client.get(f"/api/media/jobs/{second}").json()["path"]).exists()


def test_unknown_job_is_404(daemon, fake_script):
    client, _app, _manager, _stream = daemon([gen(fake_script)])
    assert client.get("/api/media/jobs/mj_nope").status_code == 404
    assert client.delete("/api/media/jobs/mj_nope").status_code == 404


# ------------------------------------------------------------ concurrency
def test_at_most_two_generators_run_at_once(daemon, fake_script, monkeypatch, tmp_path):
    monkeypatch.setenv("NINI_TEST_MODE", "gate")
    gate = tmp_path / "release.gate"
    monkeypatch.setenv("NINI_TEST_GATE", str(gate))
    client, _app, _manager, _stream = daemon([gen(fake_script)], max_running=2)
    ids = [
        submit(client, kind="image", prompt=str(index), out=f"a/{index}.png").json()["job_id"]
        for index in range(3)
    ]
    finals, peak, peak_statuses, saw_window = observe_media_concurrency(
        client, ids, release_path=gate
    )
    assert peak == 2, f"max_running=2 but {peak} jobs ran at once: {peak_statuses}"
    assert saw_window, f"never observed 2 running + 1 queued; statuses={finals}"
    assert finals == ["done", "done", "done"]


# ------------------------------------------------------- submission errors
def test_no_generator_for_the_kind_points_at_the_config(daemon):
    client, _app, _manager, _stream = daemon([])
    response = submit(client, kind="image", prompt="x", out="a.png")
    assert response.status_code == 400
    body = response.json()
    assert body["code"] == "generator_missing"
    assert body["kind"] == "image"
    assert body["config_path"].endswith("generators.json")


def test_unavailable_generator_is_not_silently_used(daemon, fake_script):
    row = gen(fake_script)
    row["enabled"] = False
    row["reason"] = "需要配置图像生成器"
    client, _app, _manager, _stream = daemon([row])
    response = submit(client, kind="image", prompt="x", out="a/cover.png")
    assert response.status_code == 400
    assert response.json()["reason"] == "需要配置图像生成器"


def test_unknown_kind_and_empty_prompt_are_refused(daemon, fake_script):
    client, _app, _manager, _stream = daemon([gen(fake_script)])
    assert submit(client, kind="hologram", prompt="x", out="a.png").json()["code"] == "bad_kind"
    blank = submit(client, kind="image", prompt="   ", out="a.png")
    assert blank.json()["code"] == "invalid_prompt"
    long_prompt = submit(client, kind="image", prompt="x" * 20_001, out="a.png")
    assert long_prompt.json()["code"] == "invalid_prompt"


def test_bad_params_are_refused(daemon, fake_script):
    client, _app, _manager, _stream = daemon([gen(fake_script)])
    for params in (
        {"duration": 0},
        {"duration": "3"},
        {"size": "huge"},
        {"seed": "1"},
    ):
        response = submit(client, kind="image", prompt="x", out="a/cover.png", params=params)
        assert response.status_code == 400, params
        assert response.json()["code"] == "invalid_params"


# ------------------------------------------------------------------ happy
def test_job_writes_the_requested_file_and_reports_bytes(daemon, fake_script, monkeypatch):
    monkeypatch.setenv("NINI_TEST_MODE", "write")
    client, _app, _manager, _stream = daemon([gen(fake_script)])
    response = submit(client, kind="image", work="book", prompt="a cover", out="assets/cover.png")
    assert response.status_code == 200
    first = response.json()
    assert first["status"] == "queued"
    body = wait_status(client, first["job_id"])
    assert body["status"] == "done"
    assert body["exit_code"] == 0
    assert body["bytes"] == len(b"\x89PNG\r\n\x1a\nfake-image-bytes")
    assert body["out"] == "assets/cover.png"  # the caller's own key, echoed
    path = Path(body["path"])
    assert path.is_file()
    assert path.read_bytes().startswith(b"\x89PNG")
    assert path.parent == (_app.state.settings.workspace / "nini-works" / "book" / "assets")


def test_dir_mode_promotes_the_single_produced_file(daemon, fake_script, monkeypatch):
    """`arkcli --save-to` writes into a directory; the job still lands on `out`."""

    monkeypatch.setenv("NINI_TEST_MODE", "dir")
    row = gen(fake_script, out_mode="dir")
    client, _app, _manager, _stream = daemon([row])
    job_id = submit(client, kind="image", prompt="x", out="assets/cover.png").json()["job_id"]
    body = wait_status(client, job_id)
    assert body["status"] == "done", body
    path = Path(body["path"])
    assert path.is_file()
    assert path.read_bytes().endswith(b"from-a-dir")
    # The staging directory is gone, not left behind next to the artifact.
    assert list(path.parent.glob(".*")) == []


def test_a_generator_that_writes_nothing_fails(daemon, fake_script, monkeypatch):
    monkeypatch.setenv("NINI_TEST_MODE", "noop")
    client, _app, _manager, _stream = daemon([gen(fake_script)])
    job_id = submit(client, kind="image", prompt="x", out="assets/cover.png").json()["job_id"]
    body = wait_status(client, job_id)
    assert body["status"] == "failed"
    assert body["error_code"] == "no_output"


def test_jobs_list_filters_by_session(daemon, fake_script, monkeypatch):
    monkeypatch.setenv("NINI_TEST_MODE", "write")
    client, _app, _manager, _stream = daemon([gen(fake_script)])
    one = submit(client, kind="image", prompt="x", out="a/one.png", session="s-1").json()["job_id"]
    two = submit(client, kind="image", prompt="y", out="a/two.png", session="s-2").json()["job_id"]
    wait_status(client, one)
    wait_status(client, two)
    only = client.get("/api/media/jobs", params={"session": "s-1"}).json()["items"]
    assert [row["job_id"] for row in only] == [one]
    assert len(client.get("/api/media/jobs").json()["items"]) == 2


def test_events_are_started_then_finished_with_the_documented_payload(
    daemon, fake_script, monkeypatch
):
    monkeypatch.setenv("NINI_TEST_MODE", "write")
    client, _app, _manager, stream = daemon([gen(fake_script)])
    job_id = submit(client, kind="image", prompt="x", out="assets/cover.png", session="s-9").json()[
        "job_id"
    ]
    wait_status(client, job_id)
    assert stream.types() == ["media.job.started", "media.job.finished"]
    started = stream.events[0]
    finished = stream.events[1]
    assert started[1] == "s-9"
    assert started[2]["job_id"] == job_id
    assert started[2]["status"] == "running"
    assert started[2]["exit_code"] is None
    assert finished[2]["status"] == "done"
    assert finished[2]["exit_code"] == 0
    assert isinstance(finished[2]["duration_ms"], int)
    assert finished[2]["bytes"] > 0
    for key in ("kind", "out", "status", "exit_code", "duration_ms", "bytes"):
        assert key in finished[2]
    # No amount of money anywhere: accounting is wall time and bytes only.
    assert "cost" not in json.dumps(finished[2]).lower()
    assert "token" not in json.dumps(finished[2]).lower()


# ------------------------------------------------------- the capability bit
def test_info_advertises_media_generate_only_with_a_usable_generator(daemon, fake_script):
    client, _app, _manager, _stream = daemon([gen(fake_script)])
    assert "media.generate" in client.get("/api/info").json()["capabilities"]


def test_info_omits_the_bit_when_nothing_can_run(daemon):
    client, _app, _manager, _stream = daemon(
        [
            {
                "id": "music-local",
                "kind": "music",
                "enabled": False,
                "reason": "需要配置音乐生成器",
                "argv_template": [],
            }
        ]
    )
    assert "media.generate" not in client.get("/api/info").json()["capabilities"]
