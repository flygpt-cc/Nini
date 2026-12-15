"""T885 — the built-in video generator consumes storyboard panels (`inputs`).

The `ffmpeg-video` row used to draw only a synthetic test pattern: a playable
mp4 that ignored the prompt and every panel. With `compose: slideshow` it now
builds `-loop 1 -t <panel duration> -i <panel>` + `concat` in argv form (no
shell) and writes one mp4 whose duration is the sum of the panels. The shape
matches what `packages/nini-creative/src/media-plan.ts::videoSlot` submits:
`inputs` = `panel-NN.png` list, `params.duration` = total seconds, and the
prompt lines `N. assets/panel-NN.png —— <d>s` (+ optional `字幕烧入：<srt>`).
"""

from __future__ import annotations

import json
import subprocess
import time
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.media_api import MediaManager, default_generators
from nini_service.runtime_stub import MemoryRuntime

FFMPEG = "ffmpeg"
FFPROBE = "ffprobe"


class RecordingStream:
    def __init__(self) -> None:
        self.events: list[tuple[str, str | None, dict[str, Any]]] = []

    async def publish(
        self, type_: str, session: str | None = None, data: dict[str, Any] | None = None, **_: Any
    ) -> dict[str, Any]:
        self.events.append((type_, session, data or {}))
        return {"seq": len(self.events)}


def _solid_png(path: Path, color: str, *, size: str = "160x120") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            FFMPEG,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            f"color=c={color}:s={size}:d=0.1",
            "-frames:v",
            "1",
            str(path),
        ],
        check=True,
    )


def _frame_rgb(path: Path, at: float) -> tuple[int, int, int]:
    """One decoded frame at `at` seconds, scaled to a single RGB pixel."""
    proc = subprocess.run(
        [
            FFMPEG,
            "-v",
            "error",
            "-ss",
            f"{at:.3f}",
            "-i",
            str(path),
            "-frames:v",
            "1",
            "-vf",
            "scale=1:1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-",
        ],
        capture_output=True,
        check=True,
    )
    return proc.stdout[0], proc.stdout[1], proc.stdout[2]


def _probe(path: Path) -> dict[str, Any]:
    proc = subprocess.run(
        [
            FFPROBE,
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-show_entries",
            "stream=codec_name,codec_type,width,height",
            "-of",
            "json",
            str(path),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(proc.stdout)


@pytest.fixture
def video_daemon(workspace: Path, tmp_path: Path):
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    config = home / "generators.json"
    config.write_text(
        json.dumps({"version": 1, "generators": default_generators()}, ensure_ascii=False),
        encoding="utf-8",
    )
    app = create_app(
        settings=Settings(home=home, workspace=workspace, e2e="off"),
        runtime=MemoryRuntime(workspace=workspace),
    )
    manager = MediaManager(home, workspace, RecordingStream(), config_path=config)
    app.state.media = manager
    client = TestClient(app)
    client.__enter__()
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    yield client, workspace
    client.__exit__(None, None, None)


def _wait(client: TestClient, job_id: str, timeout: float = 60.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    body: dict[str, Any] = {}
    while time.monotonic() < deadline:
        body = client.get(f"/api/media/jobs/{job_id}").json()
        if body["status"] not in ("queued", "running"):
            return body
        time.sleep(0.05)
    return body


def test_video_slideshow_composes_two_panels_with_their_durations(
    video_daemon, tmp_path: Path
) -> None:
    """Two solid PNGs + 0.5s each -> one 1.0s h264 mp4 at params.size."""
    client, workspace = video_daemon
    _solid_png(workspace / "panels" / "panel-01.png", "red")
    _solid_png(workspace / "panels" / "panel-02.png", "blue")
    # The exact prompt shape T795's `videoSlot` builds.
    prompt = "\n".join(
        [
            "按 2 格分镜合成 1 秒视频，每格按标注时长停留，切换用硬切。",
            "1. panels/panel-01.png —— 0.5s",
            "2. panels/panel-02.png —— 0.5s",
        ]
    )
    response = client.post(
        "/api/media/jobs",
        json={
            "kind": "video",
            "prompt": prompt,
            "out": "episode.mp4",
            "inputs": ["panels/panel-01.png", "panels/panel-02.png"],
            # T885: the total here is deliberately wrong (0.5s); the composed
            # duration must come from the two panel durations (1.0s). The old
            # synthetic-pattern generator ignored the panels and produced 0.5s.
            "params": {"duration": 0.5, "size": "320x240"},
        },
    )
    assert response.status_code == 200, response.text
    finished = _wait(client, response.json()["job_id"])
    assert finished["status"] == "done", finished
    out = Path(finished["path"])
    assert out.exists() and out.stat().st_size > 0
    info = _probe(out)
    video_streams = [s for s in info["streams"] if s["codec_type"] == "video"]
    assert len(video_streams) == 1, info
    stream = video_streams[0]
    assert (stream["codec_name"], stream["width"], stream["height"]) == (
        "h264",
        320,
        240,
    ), info
    assert abs(float(info["format"]["duration"]) - 1.0) < 0.2, info
    # The first half is the red panel, the second half the blue panel — a
    # synthetic test pattern would not be either colour.
    first = _frame_rgb(out, 0.2)
    second = _frame_rgb(out, 0.8)
    assert first[0] > 180 and first[1] < 90 and first[2] < 90, first
    assert second[2] > 180 and second[0] < 90 and second[1] < 90, second


def test_video_slideshow_muxes_the_optional_subtitle_file(video_daemon) -> None:
    """`assets/episode.srt` is accepted and muxed as a soft `mov_text` track."""
    client, workspace = video_daemon
    _solid_png(workspace / "assets" / "panel-01.png", "green")
    subtitle = workspace / "assets" / "episode.srt"
    subtitle.write_text("1\n00:00:00,000 --> 00:00:00,500\nhello panel\n", encoding="utf-8")
    prompt = "\n".join(
        [
            "按 1 格分镜合成 0.5 秒视频，每格按标注时长停留，切换用硬切。",
            "1. assets/panel-01.png —— 0.5s",
            "字幕烧入：assets/episode.srt",
        ]
    )
    response = client.post(
        "/api/media/jobs",
        json={
            "kind": "video",
            "prompt": prompt,
            "out": "assets/episode-with-sub.mp4",
            "inputs": ["assets/panel-01.png"],
            "params": {"duration": 0.5, "size": "160x120"},
        },
    )
    assert response.status_code == 200, response.text
    finished = _wait(client, response.json()["job_id"])
    assert finished["status"] == "done", finished
    info = _probe(Path(finished["path"]))
    assert any(
        stream["codec_type"] == "subtitle" and stream["codec_name"] == "mov_text"
        for stream in info["streams"]
    ), info


def test_video_slideshow_accepts_explicit_durations_and_rejects_mismatch(
    video_daemon,
) -> None:
    client, workspace = video_daemon
    _solid_png(workspace / "p" / "a.png", "red")
    _solid_png(workspace / "p" / "b.png", "blue")
    bad = client.post(
        "/api/media/jobs",
        json={
            "kind": "video",
            "prompt": "two panels",
            "out": "bad.mp4",
            "inputs": ["p/a.png", "p/b.png"],
            "params": {"duration": 1, "durations": [0.5]},
        },
    )
    assert bad.status_code == 400
    assert bad.json()["code"] == "invalid_inputs"

    ok = client.post(
        "/api/media/jobs",
        json={
            "kind": "video",
            "prompt": "two panels without the plan lines",
            "out": "ok.mp4",
            "inputs": ["p/a.png", "p/b.png"],
            "params": {"duration": 1, "durations": [0.5, 0.5], "size": "160x120"},
        },
    )
    assert ok.status_code == 200, ok.text
    finished = _wait(client, ok.json()["job_id"])
    assert finished["status"] == "done", finished
    assert abs(float(_probe(Path(finished["path"]))["format"]["duration"]) - 1.0) < 0.2


def test_video_slideshow_input_cannot_escape_the_roots(video_daemon) -> None:
    """An input outside workspace/projects is still `403 path_escape`."""
    client, _workspace = video_daemon
    response = client.post(
        "/api/media/jobs",
        json={
            "kind": "video",
            "prompt": "nope",
            "out": "escape.mp4",
            "inputs": ["/etc/hosts"],
            "params": {"duration": 1},
        },
    )
    assert response.status_code == 403
    assert response.json()["code"] == "path_escape"
