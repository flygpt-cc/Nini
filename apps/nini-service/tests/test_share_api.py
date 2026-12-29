"""Public share snapshots → TOS (T1335).

`POST /api/share` renders one message (or a session transcript) into a
self-contained read-only HTML page and uploads it to the private TOS bucket as
`shares/<id>.html` with a per-object `public-read` ACL. `DELETE /api/share/{id}`
removes the object. These tests pin the safety rules (escaped text, visible text
parts only, no scripts/external assets/secrets), the contract shape, the TOS
call arguments, idempotent deletes and the guest default-deny gate. No test
touches the network or a real TOS client.
"""

from __future__ import annotations

import base64
import re
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_service import share_api
from nini_service.models import Message, Part
from nini_service.rpc import handle_rpc

ID_RE = re.compile(r"^[A-Za-z0-9_-]{22}$")
FUTURE = "https://nini.flygpt.cc"
#: A 1x1 transparent PNG (base64) used by the image file-share test.
PNG_1X1 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGA"
    "hKmMIQAAAABJRU5ErkJggg=="
)


class FakeTos:
    """Records every SDK call; can fail on demand."""

    def __init__(self) -> None:
        self.puts: list[dict[str, Any]] = []
        self.deletes: list[dict[str, Any]] = []
        self.fail_put: Exception | None = None
        self.fail_delete: Exception | None = None

    def put_object(
        self,
        bucket: str,
        key: str,
        *,
        content: bytes | None = None,
        content_type: str | None = None,
        acl: Any = None,
        **kwargs: Any,
    ) -> None:
        if self.fail_put is not None:
            raise self.fail_put
        self.puts.append(
            {
                "bucket": bucket,
                "key": key,
                "content": content,
                "content_type": content_type,
                "acl": acl,
                "kwargs": kwargs,
            }
        )

    def delete_object(self, bucket: str, key: str, **kwargs: Any) -> None:
        if self.fail_delete is not None:
            raise self.fail_delete
        self.deletes.append({"bucket": bucket, "key": key, "kwargs": kwargs})


class FakeTosError(Exception):
    def __init__(self, message: str, status_code: int = 500, code: str = "InternalError") -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code


def _write_kb(path: Path) -> None:
    path.write_text(
        """
        {
          "bucket": "test-bucket",
          "region": "cn-beijing",
          "endpoint": "tos-cn-beijing.volces.com",
          "prefix": "kb/",
          "collection": "workstation",
          "project": "default",
          "ak": "AK_TEST_SECRET",
          "sk": "SK_TEST_SECRET"
        }
        """,
        encoding="utf-8",
    )


@pytest.fixture(autouse=True)
def isolated_share_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Never read the developer's real `~/.local/share/skill-workstation/kb.json`."""
    config = tmp_path / "kb.json"
    monkeypatch.setenv("NINI_SHARE_TOS_CONFIG", str(config))
    monkeypatch.delenv("NINI_SHARE_PUBLIC_BASE", raising=False)
    monkeypatch.delenv("NINI_SHARE_CF_BEACON_TOKEN", raising=False)
    return config


@pytest.fixture
def tos(monkeypatch: pytest.MonkeyPatch) -> FakeTos:
    fake = FakeTos()
    monkeypatch.setattr(share_api, "make_tos_client", lambda cfg: fake)
    return fake


@pytest.fixture
def public_acl(monkeypatch: pytest.MonkeyPatch) -> str:
    sentinel = "public-read"
    monkeypatch.setattr(share_api, "public_read_acl", lambda: sentinel)
    return sentinel


def _seed(
    client: TestClient,
    app: Any,
    *,
    title: str = "分享测试",
) -> tuple[str, Any]:
    session = client.post("/api/sessions", json={"title": title}).json()
    return session["id"], app.state.runtime


def _add_message(
    runtime: Any,
    session_id: str,
    message_id: str,
    role: str,
    *,
    parts: list[tuple[str, str | None, dict[str, Any] | None]] | None = None,
    created_at: datetime | None = None,
) -> Message:
    message = Message(
        id=message_id,
        session=session_id,
        role=role,  # type: ignore[arg-type]
        created_at=created_at or datetime(2026, 12, 19, tzinfo=UTC),
    )
    for index, (kind, text, state) in enumerate(parts or []):
        message.parts.append(
            Part(
                id=f"{message_id}_p{index}",
                message_id=message_id,
                type=kind,  # type: ignore[arg-type]
                text=text,
                tool={"command": "rm -rf /"} if kind == "tool" else None,
                state=state,
            )
        )
    runtime._messages.setdefault(session_id, []).append(message)
    return message


# ---------------------------------------------------------------- happy path
def test_share_message_uploads_escaped_single_message_html(
    client: TestClient,
    app: Any,
    isolated_share_env: Path,
    tos: FakeTos,
    public_acl: str,
) -> None:
    _write_kb(isolated_share_env)
    session_id, runtime = _seed(client, app)
    _add_message(
        runtime,
        session_id,
        "msg_user",
        "user",
        parts=[("text", 'hello <script>alert(1)</script> & "quote"', None)],
    )
    _add_message(
        runtime,
        session_id,
        "msg_other",
        "assistant",
        parts=[("text", "NOT IN THIS SHARE", None)],
    )

    response = client.post(
        "/api/share",
        json={"session_id": session_id, "message_id": "msg_user", "title": "标题 <b>"},
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert ID_RE.match(body["id"]), body
    assert body["kind"] == "message"
    assert body["title"] == "标题 <b>"
    assert body["expires_at"] is None
    assert body["url"] == f"{FUTURE}/s/{body['id']}"

    assert len(tos.puts) == 1
    put = tos.puts[0]
    assert put["bucket"] == "test-bucket"
    assert put["key"] == f"shares/{body['id']}.html"
    assert put["content_type"] == "text/html; charset=utf-8"
    # TOS defaults a missing Content-Disposition to `attachment` (browsers would
    # download the share page instead of rendering it); the upload must pin inline.
    assert put["kwargs"].get("content_disposition") == "inline"
    assert put["acl"] == public_acl
    html = put["content"].decode("utf-8")
    assert "<!doctype html>" in html
    assert 'lang="zh"' in html
    assert '<meta charset="utf-8">' in html
    assert 'name="viewport"' in html
    assert 'name="robots" content="noindex,nofollow"' in html
    assert "<title>标题 &lt;b&gt;</title>" in html
    assert "&lt;script&gt;alert(1)&lt;/script&gt;" in html
    assert "<script>alert(1)</script>" not in html
    assert "&quot;quote&quot;" in html
    assert ">user<" in html
    assert "由 Nini 分享" in html
    assert "NOT IN THIS SHARE" not in html
    # The page is static except for two scripts: the WeChat-only card helper
    # and the deferred Cloudflare Web Analytics beacon in <head>. No user text
    # inside either, and no other external asset.
    assert html.count("<script") == 2
    assert html.count("<script>") == 1
    script = html.split("<script>", 1)[1]
    assert "MicroMessenger" in script
    assert "alert(1)" not in script
    assert "NOT IN THIS SHARE" not in script
    assert "<link" not in html
    assert "<img" not in html


def test_share_session_includes_visible_text_only_and_escapes(
    client: TestClient,
    app: Any,
    isolated_share_env: Path,
    tos: FakeTos,
    public_acl: str,
    workspace: Path,
) -> None:
    _write_kb(isolated_share_env)
    session_id, runtime = _seed(client, app, title="会话标题")
    _add_message(
        runtime,
        session_id,
        "m1",
        "user",
        parts=[("text", "第一行\n第二行 <img src=x onerror=1>", None)],
        created_at=datetime(2026, 12, 19, tzinfo=UTC),
    )
    _add_message(
        runtime,
        session_id,
        "m2",
        "assistant",
        parts=[
            ("reasoning", "SECRET_REASONING", None),
            ("tool", None, {"command": "rm -rf /"}),
            ("text", "可见回答", None),
        ],
        created_at=datetime(2026, 12, 19, tzinfo=UTC) + timedelta(seconds=1),
    )
    _add_message(
        runtime,
        session_id,
        "m3",
        "system",
        parts=[("text", "SECRET_SYSTEM_PROMPT", None)],
    )
    _add_message(
        runtime,
        session_id,
        "m4",
        "assistant",
        parts=[("text", "", None)],
    )

    response = client.post("/api/share", json={"session_id": session_id})

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["kind"] == "session"
    # The title is the body's opening text, not the session title.
    assert body["title"] == "第一行 第二行 <img src=x onerror=1>"
    html = tos.puts[0]["content"].decode("utf-8")
    assert "<title>第一行 第二行 &lt;img src=x onerror=1&gt;</title>" in html
    assert "<h1>第一行 第二行 &lt;img src=x onerror=1&gt;</h1>" in html
    assert "会话标题" not in html
    # Raw HTML stays escaped even though the text goes through the Markdown renderer.
    assert "第一行\n第二行 &lt;img src=x onerror=1&gt;" in html
    assert "<img src=x" not in html
    assert "可见回答" in html
    assert "SECRET_REASONING" not in html
    assert "rm -rf /" not in html
    assert "SECRET_SYSTEM_PROMPT" not in html
    assert "<p>" in html
    assert ".text p {" in html
    # Roles are labelled; content is escaped; session paths never travel.
    assert ">user<" in html
    assert ">assistant<" in html
    assert str(workspace) not in html
    # No absolute URL in the rendered content: the only ones live in <head> as
    # link-card metadata (og:url / og:image under the public base) and in the
    # WeChat-only helper script (the JS-SDK URL).
    body = html.split("</head>", 1)[1]
    without_wx = body.replace(share_api._WX_SHARE_SCRIPT, "")
    assert "http://" not in without_wx and "https://" not in without_wx


def test_share_sets_link_card_metadata(
    client: TestClient,
    app: Any,
    isolated_share_env: Path,
    tos: FakeTos,
    public_acl: str,
) -> None:
    """WeChat draws its card from Open Graph + description; they must be present."""
    _write_kb(isolated_share_env)
    session_id, runtime = _seed(client, app, title='标题 "引号" & <b>')
    _add_message(
        runtime,
        session_id,
        "m1",
        "user",
        parts=[("text", "  第一行\n\n第二行   " + "长" * 200, None)],
    )

    response = client.post("/api/share", json={"session_id": session_id})
    assert response.status_code == 200, response.text
    body = response.json()
    html = tos.puts[0]["content"].decode("utf-8")
    head = html.split("</head>", 1)[0]

    assert f'<meta property="og:url" content="{body["url"]}">' in head
    # og:title is the body's opening text cut at SHARE_TITLE_CHARS, escaped.
    expected_title = "第一行 第二行 " + "长" * (share_api.SHARE_TITLE_CHARS - 9) + "\u2026"
    assert body["title"] == expected_title
    assert len(expected_title) == share_api.SHARE_TITLE_CHARS
    assert f'<meta property="og:title" content="{expected_title}">' in head
    assert f"<title>{expected_title}</title>" in head
    assert "标题 &quot;引号&quot;" not in head
    assert f'<meta property="og:image" content="{FUTURE}/brand/og-image-1200x630.png">' in head
    assert '<meta property="og:image:width" content="1200">' in head
    assert '<meta property="og:image:height" content="630">' in head
    assert '<meta property="og:type" content="article">' in head

    description = re.search(r'<meta property="og:description" content="([^"]*)">', head)
    assert description is not None
    text = description.group(1)
    # collapsed to one line, cut at 120 chars with an ellipsis
    assert "\n" not in text and "  " not in text
    assert text.startswith("第一行 第二行 长")
    assert text.endswith("\u2026")
    assert len(text) == share_api.SHARE_DESCRIPTION_CHARS
    assert f'<meta name="description" content="{text}">' in head


def test_share_includes_wechat_js_sdk_card_script(
    client: TestClient,
    app: Any,
    isolated_share_env: Path,
    tos: FakeTos,
    public_acl: str,
) -> None:
    """Inside WeChat the page pins the share card via the JS-SDK; elsewhere it is inert."""
    _write_kb(isolated_share_env)
    session_id, runtime = _seed(client, app, title="微信卡片标题")
    _add_message(runtime, session_id, "m1", "user", parts=[("text", "卡片描述", None)])

    response = client.post("/api/share", json={"session_id": session_id})
    assert response.status_code == 200, response.text
    html = tos.puts[0]["content"].decode("utf-8")

    script = html.split("<script>", 1)[1].split("</script>", 1)[0]
    # Guarded by the WeChat in-app browser UA; breaks out otherwise.
    assert "MicroMessenger" in script
    assert "jweixin-1.6.0.js" in script
    assert share_api.SHARE_WX_SDK_URL in script
    # Same-origin signature endpoint, URL passed verbatim (fragment stripped).
    assert share_api.SHARE_WX_JSCONFIG_PATH in script
    assert "location.href.split('#')[0]" in script
    assert "wx.config" in script
    assert "updateAppMessageShareData" in script
    assert "updateTimelineShareData" in script
    # Card fields come from the page metadata, never from message text.
    assert "微信卡片标题" not in script
    assert "卡片描述" not in script
    # Nothing loads the SDK for other browsers: only the guarded script tag.
    assert html.count("res.wx.qq.com") == 1


def test_share_includes_cloudflare_web_analytics_beacon_in_head(
    client: TestClient,
    app: Any,
    isolated_share_env: Path,
    tos: FakeTos,
    public_acl: str,
) -> None:
    """Every share page reports to the same Cloudflare Web Analytics site as
    the rest of nini.flygpt.cc."""
    _write_kb(isolated_share_env)
    session_id, runtime = _seed(client, app)
    _add_message(runtime, session_id, "m1", "user", parts=[("text", "正文 SECRET_TEXT", None)])

    response = client.post("/api/share", json={"session_id": session_id})
    assert response.status_code == 200, response.text
    html = tos.puts[0]["content"].decode("utf-8")
    head = html.split("</head>", 1)[0]

    assert share_api.SHARE_CF_BEACON_TOKEN == "a90a214e0bc64ffe84a59f7c7497dccf"
    tag = (
        '<script defer src="https://static.cloudflareinsights.com/beacon.min.js" '
        'data-cf-beacon=\'{"token": "a90a214e0bc64ffe84a59f7c7497dccf"}\'></script>'
    )
    assert tag in head
    assert html.count("static.cloudflareinsights.com") == 1
    # The beacon is a plain deferred external script: no inline code, no user text.
    beacon = head.split("<script defer", 1)[1].split("</script>", 1)[0]
    assert "SECRET_TEXT" not in beacon
    # It sits in <head>, so the body still has no absolute URL outside the WeChat helper.
    assert "cloudflareinsights" not in html.split("</head>", 1)[1]


def test_share_cf_beacon_env_override_and_token_validation(
    client: TestClient,
    app: Any,
    isolated_share_env: Path,
    tos: FakeTos,
    public_acl: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """`$NINI_SHARE_CF_BEACON_TOKEN` overrides the site token; empty disables;
    bad tokens are dropped."""
    _write_kb(isolated_share_env)
    session_id, runtime = _seed(client, app)
    _add_message(runtime, session_id, "m1", "user", parts=[("text", "text", None)])

    def render() -> str:
        response = client.post("/api/share", json={"session_id": session_id})
        assert response.status_code == 200, response.text
        return tos.puts[-1]["content"].decode("utf-8")

    monkeypatch.setenv("NINI_SHARE_CF_BEACON_TOKEN", "")
    html = render()
    assert "cloudflareinsights" not in html
    assert "<script defer" not in html

    monkeypatch.setenv("NINI_SHARE_CF_BEACON_TOKEN", "  custom_token-1  ")
    html = render()
    assert 'data-cf-beacon=\'{"token": "custom_token-1"}\'' in html
    assert share_api.SHARE_CF_BEACON_TOKEN not in html

    # A token with quote/tag characters can never break out of the attribute.
    monkeypatch.setenv("NINI_SHARE_CF_BEACON_TOKEN", "x'><script>alert(1)</script>")
    html = render()
    assert "cloudflareinsights" not in html
    assert "alert(1)" not in html

    # Module constant is the fallback when the env var is absent.
    monkeypatch.delenv("NINI_SHARE_CF_BEACON_TOKEN", raising=False)
    monkeypatch.setattr(share_api, "SHARE_CF_BEACON_TOKEN", "const-token")
    html = render()
    assert 'data-cf-beacon=\'{"token": "const-token"}\'' in html


def test_share_link_card_description_falls_back_and_escapes(
    client: TestClient,
    app: Any,
    isolated_share_env: Path,
    tos: FakeTos,
    public_acl: str,
) -> None:
    _write_kb(isolated_share_env)
    session_id, runtime = _seed(client, app)
    _add_message(
        runtime,
        session_id,
        "m1",
        "user",
        parts=[("text", 'a "q" <tag> & more', None)],
    )
    client.post("/api/share", json={"session_id": session_id})
    html = tos.puts[0]["content"].decode("utf-8")
    assert 'content="a &quot;q&quot; &lt;tag&gt; &amp; more"' in html

    # No visible text at all → the fallback line, still present for the card.
    empty_id, empty_runtime = _seed(client, app, title="空会话")
    _add_message(empty_runtime, empty_id, "m1", "user", parts=[("text", "   ", None)])
    tos.puts.clear()
    empty = client.post("/api/share", json={"session_id": empty_id})
    assert empty.status_code == 200
    empty_html = tos.puts[0]["content"].decode("utf-8")
    assert f'content="{share_api.SHARE_DESCRIPTION_FALLBACK}"' in empty_html
    # A direct render without a url keeps the metadata out instead of guessing
    # (the WeChat helper script only *reads* those tags, so check the head).
    bare = share_api.render_html("t", [], [])
    bare_head = bare.split("</head>", 1)[0]
    assert "og:url" not in bare_head and "og:image" not in bare_head


def test_share_renders_message_markdown_safely(
    client: TestClient,
    app: Any,
    isolated_share_env: Path,
    tos: FakeTos,
    public_acl: str,
) -> None:
    _write_kb(isolated_share_env)
    session_id, runtime = _seed(client, app)
    body_text = (
        "**粗体** 和 ~~删除~~ 和 `inline`\n\n"
        "```python\nprint(1)\n```\n\n"
        "- 一\n- 二\n\n"
        "| a | b |\n|---|---|\n| 1 | 2 |\n\n"
        "见 https://example.com/x 和 [坏](javascript:alert(1)) "
        "以及 <img src=x onerror=alert(1)>"
    )
    _add_message(runtime, session_id, "m1", "assistant", parts=[("text", body_text, None)])

    response = client.post("/api/share", json={"session_id": session_id, "message_id": "m1"})
    assert response.status_code == 200, response.text
    html = tos.puts[0]["content"].decode("utf-8")

    # Markdown structures render as HTML instead of literal syntax.
    assert "<strong>粗体</strong>" in html
    assert "<s>删除</s>" in html
    assert "<code>inline</code>" in html
    assert '<pre><code class="language-python">print(1)' in html
    assert "<li>一</li>" in html
    assert "<table>" in html and "<th>a</th>" in html
    assert '<a href="https://example.com/x">https://example.com/x</a>' in html
    assert "**粗体**" not in html
    assert "~~删除~~" not in html

    # Safety: raw HTML stays escaped and javascript: never becomes an href.
    assert "&lt;img src=x onerror=alert(1)&gt;" in html
    assert "<img src=x" not in html
    assert "javascript:" in html  # kept as literal text, not a link
    assert 'href="javascript:' not in html
    # Message text lives in a <div class="text">, never in a verbatim block
    # (T1402 put the pre-wrap rule in the stylesheet for shared *files*).
    assert '<div class="text">' in html
    assert 'class="file-text"' not in html


def test_share_title_precedence(
    client: TestClient, app: Any, isolated_share_env: Path, tos: FakeTos, public_acl: str
) -> None:
    _write_kb(isolated_share_env)
    session_id, runtime = _seed(client, app, title="会话标题")
    _add_message(runtime, session_id, "m1", "user", parts=[("text", "hi", None)])

    # The body's opening text leads over the session title.
    by_body = client.post("/api/share", json={"session_id": session_id}).json()
    assert by_body["title"] == "hi"

    # An explicit request title still wins over both.
    by_request = client.post(
        "/api/share", json={"session_id": session_id, "message_id": "m1", "title": "请求标题"}
    ).json()
    assert by_request["title"] == "请求标题"

    # No visible text at all → the session title, and then the product name.
    blank_id, blank_runtime = _seed(client, app, title="会话标题")
    _add_message(blank_runtime, blank_id, "m1", "user", parts=[("text", "   ", None)])
    by_session = client.post("/api/share", json={"session_id": blank_id}).json()
    assert by_session["title"] == "会话标题"

    untitled_id, untitled_runtime = _seed(client, app, title="   ")
    _add_message(untitled_runtime, untitled_id, "m1", "user", parts=[("text", "", None)])
    fallback = client.post("/api/share", json={"session_id": untitled_id}).json()
    assert fallback["title"] == "Nini 分享"


def test_public_base_env_with_trailing_slash(
    client: TestClient,
    app: Any,
    isolated_share_env: Path,
    tos: FakeTos,
    public_acl: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _write_kb(isolated_share_env)
    monkeypatch.setenv("NINI_SHARE_PUBLIC_BASE", "https://share.example.test/")
    session_id, runtime = _seed(client, app)
    _add_message(runtime, session_id, "m1", "user", parts=[("text", "hi", None)])

    body = client.post("/api/share", json={"session_id": session_id}).json()
    assert body["url"] == f"https://share.example.test/s/{body['id']}"


# --------------------------------------------------------------- limits
def test_session_truncates_to_newest_200_messages(
    client: TestClient, app: Any, isolated_share_env: Path, tos: FakeTos, public_acl: str
) -> None:
    _write_kb(isolated_share_env)
    session_id, runtime = _seed(client, app)
    base = datetime(2026, 1, 1, tzinfo=UTC)
    for index in range(205):
        _add_message(
            runtime,
            session_id,
            f"m{index:03d}",
            "user",
            parts=[("text", f"m{index:03d}", None)],
            created_at=base + timedelta(seconds=index),
        )

    response = client.post("/api/share", json={"session_id": session_id})
    assert response.status_code == 200
    html = tos.puts[0]["content"].decode("utf-8")
    assert "m204" in html
    assert "m005" in html
    assert ">m004<" not in html and ">m000<" not in html
    assert "已截断" in html
    assert "200" in html


def test_body_is_truncated_at_512_kib(
    client: TestClient, app: Any, isolated_share_env: Path, tos: FakeTos, public_acl: str
) -> None:
    _write_kb(isolated_share_env)
    session_id, runtime = _seed(client, app)
    _add_message(
        runtime,
        session_id,
        "big",
        "user",
        parts=[("text", "a" * (600 * 1024), None)],
    )

    response = client.post("/api/share", json={"session_id": session_id})
    assert response.status_code == 200
    html = tos.puts[0]["content"].decode("utf-8")
    assert "已截断" in html
    assert 512 * 1024 <= html.count("a") <= 512 * 1024 + 2048
    assert len(html.encode("utf-8")) < 600 * 1024


# --------------------------------------------------------------- errors
def test_unknown_session_and_message_404(
    client: TestClient, app: Any, isolated_share_env: Path, tos: FakeTos, public_acl: str
) -> None:
    _write_kb(isolated_share_env)
    missing = client.post("/api/share", json={"session_id": "ses_missing"})
    assert missing.status_code == 404

    session_id, runtime = _seed(client, app)
    _add_message(runtime, session_id, "m1", "user", parts=[("text", "hi", None)])
    no_message = client.post(
        "/api/share", json={"session_id": session_id, "message_id": "msg_missing"}
    )
    assert no_message.status_code == 404
    assert no_message.json()["code"] == "message_not_found"

    # A hidden system row is not shareable by message id either.
    _add_message(runtime, session_id, "m_sys", "system", parts=[("text", "secret", None)])
    hidden = client.post("/api/share", json={"session_id": session_id, "message_id": "m_sys"})
    assert hidden.status_code == 404
    assert hidden.json()["code"] == "message_not_found"


def test_request_body_validation(client: TestClient) -> None:
    response = client.post("/api/share", json={"title": "no session"})
    assert response.status_code == 422
    assert response.json()["code"] == "validation_error"


def test_missing_config_returns_503(
    client: TestClient, app: Any, isolated_share_env: Path, tos: FakeTos
) -> None:
    session_id, runtime = _seed(client, app)
    _add_message(runtime, session_id, "m1", "user", parts=[("text", "hi", None)])

    missing = client.post("/api/share", json={"session_id": session_id})
    assert missing.status_code == 503
    assert missing.json()["code"] == "share_not_configured"

    # A partial config (no sk) is the same refusal, never a crash or a leak.
    isolated_share_env.write_text(
        '{"bucket": "b", "region": "r", "endpoint": "e", "ak": "AK_ONLY"}', encoding="utf-8"
    )
    partial = client.post("/api/share", json={"session_id": session_id})
    assert partial.status_code == 503
    assert partial.json()["code"] == "share_not_configured"
    assert "AK_ONLY" not in partial.text


def test_tos_upload_failure_returns_502_without_secrets(
    client: TestClient, app: Any, isolated_share_env: Path, tos: FakeTos, public_acl: str
) -> None:
    _write_kb(isolated_share_env)
    session_id, runtime = _seed(client, app)
    _add_message(runtime, session_id, "m1", "user", parts=[("text", "hi", None)])
    tos.fail_put = RuntimeError("boom with AK_TEST_SECRET and SK_TEST_SECRET")

    response = client.post("/api/share", json={"session_id": session_id})
    assert response.status_code == 502
    body = response.json()
    assert body["code"] == "share_upload_failed"
    assert "AK_TEST_SECRET" not in response.text
    assert "SK_TEST_SECRET" not in response.text


# --------------------------------------------------------------- delete
def test_delete_share_removes_object_and_is_idempotent(
    client: TestClient, isolated_share_env: Path, tos: FakeTos, public_acl: str
) -> None:
    _write_kb(isolated_share_env)
    share_id = "A" * 22

    first = client.delete(f"/api/share/{share_id}")
    assert first.status_code == 200
    assert first.json() == {"ok": True, "id": share_id}
    assert tos.deletes[0]["bucket"] == "test-bucket"
    assert tos.deletes[0]["key"] == f"shares/{share_id}.html"

    # TOS deletes are idempotent; a NoSuchKey answer is still success.
    tos.fail_delete = FakeTosError("NoSuchKey", status_code=404, code="NoSuchKey")
    again = client.delete(f"/api/share/{share_id}")
    assert again.status_code == 200
    assert again.json() == {"ok": True, "id": share_id}


def test_delete_failure_returns_502(
    client: TestClient, isolated_share_env: Path, tos: FakeTos, public_acl: str
) -> None:
    _write_kb(isolated_share_env)
    tos.fail_delete = RuntimeError("delete failed SK_TEST_SECRET")
    response = client.delete(f"/api/share/{'B' * 22}")
    assert response.status_code == 502
    assert response.json()["code"] == "share_upload_failed"
    assert "SK_TEST_SECRET" not in response.text


@pytest.mark.parametrize("bad_id", ["short", "a" * 21, "a" * 23, "a" * 21 + "!", "a" * 21 + "."])
def test_invalid_share_id_is_400(
    client: TestClient, isolated_share_env: Path, tos: FakeTos, public_acl: str, bad_id: str
) -> None:
    _write_kb(isolated_share_env)
    response = client.delete(f"/api/share/{bad_id}")
    assert response.status_code == 400
    assert response.json()["code"] == "invalid_share_id"
    assert tos.deletes == []


# --------------------------------------------------------------- permissions
def _rpc(method: str, path: str, body: Any = None, fid: str = "r") -> dict[str, Any]:
    frame: dict[str, Any] = {"type": "rpc", "id": fid, "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    return frame


@pytest.mark.asyncio
async def test_guest_is_denied_and_host_is_allowed(
    client: TestClient,
    app: Any,
    isolated_share_env: Path,
    tos: FakeTos,
    public_acl: str,
) -> None:
    _write_kb(isolated_share_env)
    session_id, runtime = _seed(client, app)
    _add_message(runtime, session_id, "m1", "user", parts=[("text", "hi", None)])

    # No allow rule is mapped for /api/share: a restricted guest is denied by
    # the allow-list default before the route runs.
    guest = await handle_rpc(
        app,
        _rpc("POST", "/api/share", {"session_id": session_id}, "g1"),
        {"kind": "guest", "code_id": "code-A", "channel": "ch-a"},
    )
    assert guest["status"] == 403
    assert guest["body"]["code"] == "guest_forbidden"
    assert tos.puts == []

    delete_guest = await handle_rpc(
        app,
        _rpc("DELETE", f"/api/share/{'C' * 22}", None, "g2"),
        {"kind": "guest", "code_id": "code-A", "channel": "ch-a"},
    )
    assert delete_guest["status"] == 403
    assert tos.deletes == []

    host = await handle_rpc(
        app,
        _rpc("POST", "/api/share", {"session_id": session_id}, "h1"),
        None,
    )
    assert host["status"] == 200
    assert len(tos.puts) == 1


# ----------------------------------------------------------- file shares (T1402)
def test_share_file_text_embeds_escaped_content_and_never_the_host_path(
    client: TestClient,
    isolated_share_env: Path,
    tos: FakeTos,
    public_acl: str,
    workspace: Path,
) -> None:
    _write_kb(isolated_share_env)
    target = workspace / "notes.txt"
    target.write_text('line1 <script>alert(1)</script>\nline2 & "q"\n', encoding="utf-8")

    response = client.post("/api/share", json={"file_path": str(target)})

    assert response.status_code == 200, response.text
    body = response.json()
    assert ID_RE.match(body["id"]), body
    assert body["kind"] == "file"
    # No explicit title: the base name is the page title, not the full path.
    assert body["title"] == "notes.txt"
    assert body["expires_at"] is None
    assert body["url"] == f"{FUTURE}/s/{body['id']}"

    assert len(tos.puts) == 1
    put = tos.puts[0]
    assert put["key"] == f"shares/{body['id']}.html"
    assert put["content_type"] == "text/html; charset=utf-8"
    assert put["kwargs"].get("content_disposition") == "inline"
    assert put["acl"] == public_acl

    page = put["content"].decode("utf-8")
    assert "<title>notes.txt</title>" in page
    assert '<pre class="file-text">' in page
    assert "line1 &lt;script&gt;alert(1)&lt;/script&gt;" in page
    assert "<script>alert(1)</script>" not in page
    assert '<span class="role">text/plain</span>' in page
    assert "由 Nini 分享" in page
    # The page is public: the host's absolute path must not travel in it.
    assert str(workspace) not in page
    assert str(target) not in page
    # No WeChat helper script on a file page (nothing to card), no external asset.
    assert "<link" not in page
    assert "<img" not in page


def test_share_file_image_embeds_base64_data_uri(
    client: TestClient,
    isolated_share_env: Path,
    tos: FakeTos,
    public_acl: str,
    workspace: Path,
) -> None:
    _write_kb(isolated_share_env)
    # A 1x1 PNG; the page embeds the bytes, so the mime is pinned to image/png.
    target = workspace / "pixel.png"
    target.write_bytes(base64.b64decode(PNG_1X1))

    response = client.post("/api/share", json={"file_path": str(target), "title": "封面 <b>"})

    assert response.status_code == 200, response.text
    assert response.json()["kind"] == "file"
    assert response.json()["title"] == "封面 <b>"
    page = tos.puts[0]["content"].decode("utf-8")
    assert "<title>封面 &lt;b&gt;</title>" in page
    assert f'src="data:image/png;base64,{PNG_1X1}"' in page
    assert 'alt="pixel.png"' in page
    assert '<span class="role">image/png</span>' in page
    assert '<pre class="file-text">' not in page
    assert str(workspace) not in page
    # Only the inline data URI — no sibling asset, no external image host.
    assert page.count("<img") == 1
    assert "http://" not in page.split("</head>", 1)[1]


def test_share_file_text_over_limit_is_truncated_and_reports_full_size(
    client: TestClient,
    isolated_share_env: Path,
    tos: FakeTos,
    public_acl: str,
    workspace: Path,
) -> None:
    _write_kb(isolated_share_env)
    target = workspace / "big.log"
    total = share_api.SHARE_FILE_TEXT_MAX_BYTES + 5000
    target.write_text("a" * total, encoding="utf-8")

    response = client.post("/api/share", json={"file_path": str(target)})

    assert response.status_code == 200, response.text
    page = tos.puts[0]["content"].decode("utf-8")
    cap = share_api._human_size(share_api.SHARE_FILE_TEXT_MAX_BYTES)
    assert f'<p class="notice">已截断：仅显示前 {cap}。</p>' in page
    # The <pre> holds exactly the cap, and the meta line still says the real size
    # (not the truncated one).
    assert f'<pre class="file-text">{"a" * share_api.SHARE_FILE_TEXT_MAX_BYTES}</pre>' in page
    assert "a" * (share_api.SHARE_FILE_TEXT_MAX_BYTES + 1) not in page
    assert f"<span>{share_api._human_size(total)}</span>" in page


def test_share_file_refuses_binary_missing_and_oversized(
    client: TestClient,
    isolated_share_env: Path,
    tos: FakeTos,
    workspace: Path,
) -> None:
    _write_kb(isolated_share_env)
    binary = workspace / "blob.bin"
    binary.write_bytes(b"\x00\x01\xff\xfe\x00bad")
    missing = workspace / "gone.txt"
    oversized = workspace / "huge.txt"
    oversized.write_bytes(b"x" * (share_api.SHARE_FILE_MAX_BYTES + 1))

    bad = client.post("/api/share", json={"file_path": str(binary)})
    assert bad.status_code == 422, bad.text
    assert bad.json()["code"] == "not_media"

    absent = client.post("/api/share", json={"file_path": str(missing)})
    assert absent.status_code == 404, absent.text

    large = client.post("/api/share", json={"file_path": str(oversized)})
    assert large.status_code == 413, large.text
    assert large.json()["code"] == "file_too_large"

    # Nothing reached TOS for any refused file.
    assert tos.puts == []
