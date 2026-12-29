"""Public share snapshots → TOS (T1335).

`POST /api/share` renders one message (or a session transcript) into a
self-contained read-only HTML page and uploads it as ``shares/<id>.html`` to the
private TOS bucket already configured for `skill-workstation` (``kb.json``). T1402
adds a third body shape — ``file_path`` — which publishes one local file (a
whitelisted image or UTF-8 text) as its own page instead of a transcript; the
file bytes are embedded inline (``data:`` URI / escaped ``<pre>``), so the page
stays a single self-contained document. The
object gets a per-object ``public-read`` ACL — the bucket ACL is never touched.
The returned URL is ``<public base>/s/<id>`` (default base
``https://nini.flygpt.cc``); a web front-end resolves ``/s/<id>``.

Safety rules:

* the HTML is static: no client data, and the page body loads no external
  asset except inside WeChat (the JS-SDK from `res.wx.qq.com`, plus a
  same-origin `GET /wx/jsconfig` for the card signature) and the Cloudflare
  Web Analytics beacon in `<head>` (one deferred script from
  `static.cloudflareinsights.com` carrying :data:`SHARE_CF_BEACON_TOKEN`; the
  same counter as the landing page / console; empty
  `$NINI_SHARE_CF_BEACON_TOKEN` removes it). Other absolute URLs are only
  WeChat / Open Graph link-card metadata (`og:url` and the brand `og:image`
  under `public_base()`);
* message text is rendered as Markdown (markdown-it-py, GFM tables /
  strikethrough / autolinks) with raw HTML **disabled**, so every tag in the
  text stays escaped text; links go through markdown-it's ``validateLink``
  (``javascript:`` / ``vbscript:`` / ``file:`` never become ``href``);
* only ``user`` / ``assistant`` messages and only their ``text`` parts are
  rendered — reasoning, tool calls, file parts and system rows never travel;
* the body is capped at :data:`SHARE_MAX_TEXT_BYTES` and a session share keeps
  at most :data:`SHARE_MAX_MESSAGES` messages, with an explicit "已截断" notice;
* missing TOS configuration is ``503 share_not_configured``; a TOS upload/delete
  failure is ``502 share_upload_failed`` with AK/SK scrubbed from the message.

``DELETE /api/share/{id}`` removes the object and is idempotent (an absent
object is still ``200 {"ok": true, "id": ...}``).

Restricted guests are denied by the existing `guest_policy` allow-list: no
``ROUTE_RULES`` entry maps ``/api/share``, so ``required_capabilities`` answers
``None`` and the rpc gate refuses the request before it reaches this module.
"""

from __future__ import annotations

import asyncio
import html
import json
import logging
import os
import re
import secrets
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field, model_validator

from nini_service.errors import ApiError
from nini_service.models import Message, iso
from nini_service.routes import (
    HISTORY_READ_LIMIT,
    _as_messages,
    _link_preview_service,
    _session_or_404,
)

log = logging.getLogger("nini_service.share_api")

router = APIRouter(prefix="/api")

#: 16 random bytes → 22 URL-safe characters (`secrets.token_urlsafe(16)`).
SHARE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{22}$")
SHARE_ID_BYTES = 16
#: v1 caps: a session share carries at most this many messages and the rendered
#: body text at most this many UTF-8 bytes (both add an explicit truncation note).
SHARE_MAX_MESSAGES = 200
SHARE_MAX_TEXT_BYTES = 512 * 1024
SHARE_OBJECT_PREFIX = "shares/"
SHARE_CONTENT_TYPE = "text/html; charset=utf-8"
SHARE_PUBLIC_BASE_DEFAULT = "https://nini.flygpt.cc"
#: Link-card (WeChat / Open Graph) share image: the brand 1200x630 asset that
#: the web console serves from `apps/web/public/brand/`, glued to `public_base()`.
SHARE_OG_IMAGE_PATH = "/brand/og-image-1200x630.png"
SHARE_OG_IMAGE_WIDTH = 1200
SHARE_OG_IMAGE_HEIGHT = 630
#: Card description: first visible message text, whitespace collapsed and cut
#: to this many characters (WeChat shows one grey line under the card title).
SHARE_DESCRIPTION_CHARS = 120
SHARE_DESCRIPTION_FALLBACK = "Nini 对话分享 · 点击查看完整内容"
#: Page title (tab title / WeChat card title): the opening words of the *body*,
#: i.e. the first visible message text, cut to this many characters. Session
#: titles are machine-generated or stale, so the transcript leads instead.
SHARE_TITLE_CHARS = 40
#: T1402 file share: one page embeds the file itself (image → `data:` URI in an
#: `<img>`, text → escaped `<pre>`), because a shared object is a single HTML
#: document with no sibling asset. The byte ceiling keeps that object small
#: (base64 inflates ~4/3); longer text is cut with an explicit notice.
SHARE_FILE_MAX_BYTES = 4 * 1024 * 1024
SHARE_FILE_TEXT_MAX_BYTES = 128 * 1024
SHARE_FILE_CARD_DESCRIPTION = "Nini 文件分享 · 点击查看"
#: WeChat in-app browser JS-SDK: loaded by the share page *only* when the UA is
#: WeChat, so the card title / description / thumbnail can be pinned (see
#: `_WX_SHARE_SCRIPT`). Nothing breaks when the relay has no 公众号 credentials:
#: the signature endpoint answers 404 and the script stays silent.
SHARE_WX_SDK_URL = "https://res.wx.qq.com/open/js/jweixin-1.6.0.js"
#: Same-origin signature endpoint (`nini.flygpt.cc/wx/jsconfig` → local relay).
SHARE_WX_JSCONFIG_PATH = "/wx/jsconfig"
#: Cloudflare Web Analytics (RUM) site token for nini.flygpt.cc: the same
#: counter as the landing page / console (`apps/web`), the iPhone install pages
#: (`scripts/ios-ota.sh`) and the NGE game page (`apps/nini-game-runtime`).
#: The token is public by design — it ships inside every page. The Caddy CSP
#: for /s/<id> allows exactly `static.cloudflareinsights.com` (script) +
#: `cloudflareinsights.com` (connect), so enabling the beacon needs no Caddy
#: change. `$NINI_SHARE_CF_BEACON_TOKEN` overrides it; an empty string turns
#: the tag off (self-hosted forks).
SHARE_CF_BEACON_TOKEN = "a90a214e0bc64ffe84a59f7c7497dccf"
SHARE_CF_BEACON_TOKEN_ENV = "NINI_SHARE_CF_BEACON_TOKEN"
SHARE_CF_BEACON_URL = "https://static.cloudflareinsights.com/beacon.min.js"
SHARE_TOS_CONFIG_ENV = "NINI_SHARE_TOS_CONFIG"
SHARE_PUBLIC_BASE_ENV = "NINI_SHARE_PUBLIC_BASE"
DEFAULT_TOS_CONFIG = Path.home() / ".local" / "share" / "skill-workstation" / "kb.json"
#: The five fields a `kb.json` must carry for sharing; kb-only fields (prefix,
#: collection, project, kb_endpoint, api_key) are ignored.
TOS_CONFIG_FIELDS = ("bucket", "region", "endpoint", "ak", "sk")
VISIBLE_ROLES = frozenset({"user", "assistant"})
TITLE_FALLBACK = "Nini 分享"


# --------------------------------------------------------------------- TOS config
def _not_configured(message: str) -> ApiError:
    return ApiError(503, "share_not_configured", message)


def tos_config_path() -> Path:
    """`$NINI_SHARE_TOS_CONFIG` if set, else the workstation `kb.json`."""
    raw = os.environ.get(SHARE_TOS_CONFIG_ENV)
    if raw and raw.strip():
        return Path(raw.strip()).expanduser()
    return DEFAULT_TOS_CONFIG.expanduser()


def load_tos_config() -> dict[str, str]:
    """Read `bucket/region/endpoint/ak/sk` or raise `503 share_not_configured`."""
    path = tos_config_path()
    if not path.is_file():
        raise _not_configured(
            f"分享功能未配置：找不到 TOS 配置文件（{path}）。请设置 {SHARE_TOS_CONFIG_ENV} "
            "或创建 kb.json（bucket/region/endpoint/ak/sk）。"
        )
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise _not_configured(f"分享功能未配置：无法读取 TOS 配置文件（{path}）。") from None
    if not isinstance(raw, Mapping):
        raise _not_configured("分享功能未配置：TOS 配置文件格式不正确。")
    config: dict[str, str] = {}
    for field in TOS_CONFIG_FIELDS:
        value = raw.get(field)
        if not isinstance(value, str) or not value.strip():
            raise _not_configured(f"分享功能未配置：kb.json 缺少 {field}。")
        config[field] = value.strip()
    return config


def public_base() -> str:
    """The share link base (`$NINI_SHARE_PUBLIC_BASE`, no trailing slash)."""
    raw = os.environ.get(SHARE_PUBLIC_BASE_ENV) or SHARE_PUBLIC_BASE_DEFAULT
    base = raw.strip().rstrip("/")
    return base or SHARE_PUBLIC_BASE_DEFAULT


def make_tos_client(config: Mapping[str, str]) -> Any:
    """Lazy `tos.TosClientV2` (so a daemon without `tos` still boots)."""
    try:
        import tos
    except ImportError:
        raise _not_configured("分享功能未配置：服务端缺少 tos 依赖（tos>=2.9,<3）。") from None
    return tos.TosClientV2(config["ak"], config["sk"], config["endpoint"], config["region"])


def public_read_acl() -> Any:
    """Per-object `public-read` ACL — never a bucket ACL change."""
    try:
        import tos
    except ImportError:
        raise _not_configured("分享功能未配置：服务端缺少 tos 依赖（tos>=2.9,<3）。") from None
    return tos.ACLType.ACL_Public_Read


def _safe_reason(exc: BaseException, config: Mapping[str, str]) -> str:
    """A short failure reason with credentials — and newlines — scrubbed."""
    reason = str(exc) or type(exc).__name__
    for key in ("ak", "sk"):
        secret_value = config.get(key)
        if secret_value:
            reason = reason.replace(secret_value, "***")
    reason = " ".join(reason.split())
    return reason[:200]


def _is_not_found(exc: BaseException) -> bool:
    status = getattr(exc, "status_code", None)
    code = str(getattr(exc, "code", "") or "")
    return status == 404 or code.lower() in {"nosuchkey", "notfound"}


# --------------------------------------------------------------------- snapshot
class ShareIn(BaseModel):
    """``POST /api/share`` body: one message, the whole session, or one file.

    T1402 adds ``file_path``: a local file to publish as its own read-only page
    (``session_id`` is then optional and only supplies the cwd a relative path
    resolves against). A body with neither is a ``422 validation_error``.
    """

    session_id: str | None = Field(default=None, min_length=1)
    message_id: str | None = None
    title: str | None = None
    file_path: str | None = Field(default=None, min_length=1)

    @model_validator(mode="after")
    def _needs_a_target(self) -> ShareIn:
        if not (self.file_path and self.file_path.strip()) and not self.session_id:
            raise ValueError("session_id or file_path is required")
        return self


def _field(row: Any, name: str) -> Any:
    if isinstance(row, Mapping):
        return row.get(name)
    return getattr(row, name, None)


def _share_title(requested: str | None, session: Any, entries: list[tuple[Message, str]]) -> str:
    """Title precedence: caller-supplied → body's opening text → session title.

    The body leads over the session title because a session title is often a
    placeholder («新会话») or was written for the sidebar, not for a stranger
    opening the link.
    """
    if isinstance(requested, str) and requested.strip():
        return requested.strip()
    opening = _plain_excerpt(entries, SHARE_TITLE_CHARS, "")
    if opening:
        return opening
    session_title = _field(session, "title")
    if isinstance(session_title, str) and session_title.strip():
        return session_title.strip()
    return TITLE_FALLBACK


def _visible_message(message: Message) -> bool:
    return str(message.role) in VISIBLE_ROLES


def _select_messages(messages: list[Message], message_id: str | None) -> tuple[list[Message], bool]:
    """Pick the shared rows; returns ``(rows, messages_truncated)``.

    A message share addresses one visible message (`404 message_not_found` for
    an unknown or non-visible row); a session share keeps the newest
    :data:`SHARE_MAX_MESSAGES` visible messages and reports truncation.
    """
    visible = [message for message in messages if _visible_message(message)]
    if message_id:
        for message in visible:
            if message.id == message_id:
                return [message], False
        raise ApiError(404, "message_not_found", f"message {message_id} not found")
    if len(visible) > SHARE_MAX_MESSAGES:
        return visible[-SHARE_MAX_MESSAGES:], True
    return visible, False


def _fit_budget(
    messages: list[Message], max_bytes: int = SHARE_MAX_TEXT_BYTES
) -> tuple[list[tuple[Message, str]], bool]:
    """Clip message text to the UTF-8 byte budget; returns ``(entries, clipped)``."""
    entries: list[tuple[Message, str]] = []
    used = 0
    for message in messages:
        text = message.text()  # only `type == "text"` parts; reasoning/tool/file ignored
        raw = text.encode("utf-8")
        remaining = max_bytes - used
        if remaining <= 0:
            return entries, True
        if len(raw) > remaining:
            piece = raw[:remaining].decode("utf-8", errors="ignore")
            entries.append((message, piece))
            return entries, True
        entries.append((message, text))
        used += len(raw)
    return entries, False


_CSS = """
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { margin: 0; padding: 16px; font-family: -apple-system, BlinkMacSystemFont,
  "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; line-height: 1.6;
  background: #f6f7f9; color: #1f2328; }
main { max-width: 760px; margin: 0 auto; }
h1 { font-size: 1.25rem; margin: 0 0 16px; word-break: break-word; }
.message { background: #fff; border: 1px solid #d8dee4; border-radius: 10px;
  padding: 12px 14px; margin: 0 0 12px; }
.meta { display: flex; gap: 8px; align-items: baseline; margin-bottom: 6px;
  font-size: 0.78rem; color: #57606a; }
.role { font-weight: 600; text-transform: uppercase; letter-spacing: 0.02em; }
.text { word-break: break-word; overflow-wrap: anywhere; margin: 0;
  font-size: 0.95rem; }
.text > :first-child { margin-top: 0; }
.text > :last-child { margin-bottom: 0; }
.text p { margin: 0.45em 0; }
.text ul, .text ol { margin: 0.4em 0; padding-left: 1.35em; }
.text li { margin: 0.15em 0; }
.text h1, .text h2, .text h3, .text h4, .text h5, .text h6 {
  margin: 0.8em 0 0.35em; line-height: 1.3; }
.text h1 { font-size: 1.35em; }
.text h2 { font-size: 1.2em; }
.text h3 { font-size: 1.05em; }
.text h4, .text h5, .text h6 { font-size: 1em; }
.text a { color: #0969da; text-underline-offset: 2px; }
.text code { background: #eff1f3; border-radius: 4px; padding: 1px 5px;
  font-size: 0.9em; }
.text pre { background: #eff1f3; border: 1px solid #d8dee4; border-radius: 8px;
  padding: 10px 12px; overflow-x: auto; margin: 0.55em 0; }
.text pre code { background: none; padding: 0; font-size: 0.82em;
  line-height: 1.5; }
.text blockquote { margin: 0.5em 0; padding-left: 10px;
  border-left: 3px solid #d0d7de; color: #57606a; }
.text table { border-collapse: collapse; margin: 0.5em 0; font-size: 0.85em;
  display: block; max-width: 100%; overflow-x: auto; }
.text th, .text td { border: 1px solid #d8dee4; padding: 4px 8px;
  text-align: left; }
.text hr { border: 0; border-top: 1px solid #d8dee4; margin: 0.8em 0; }
.text img { max-width: 100%; }
.notice { background: #fff8c5; border: 1px solid #d4a72c; border-radius: 8px;
  padding: 8px 12px; margin: 0 0 12px; font-size: 0.85rem; }
.empty { color: #57606a; font-size: 0.9rem; }
.file-text { white-space: pre-wrap; word-break: break-word; background: #fff;
  border: 1px solid #d8dee4; border-radius: 10px; padding: 12px 14px;
  margin: 0 0 12px; font-size: 0.85rem; line-height: 1.5; overflow-x: auto; }
.file-media { margin: 0 0 12px; }
.file-media img { display: block; max-width: 100%; height: auto;
  border-radius: 10px; }
footer { margin-top: 20px; padding-top: 12px; border-top: 1px solid #d8dee4;
  text-align: center; font-size: 0.78rem; color: #57606a; }
@media (prefers-color-scheme: dark) {
  body { background: #0d1117; color: #e6edf3; }
  .message, .file-text { background: #161b22; border-color: #30363d; }
  .file-text { color: #e6edf3; }
  .meta, .empty, footer { color: #8b949e; }
  footer { border-color: #30363d; }
  .notice { background: #2d2410; border-color: #9e6a03; color: #f0e3b8; }
  .text a { color: #58a6ff; }
  .text code, .text pre { background: #161b22; border-color: #30363d; }
  .text blockquote { border-color: #30363d; color: #8b949e; }
  .text th, .text td { border-color: #30363d; }
  .text hr { border-color: #30363d; }
}
""".strip()

#: Inline WeChat card script: only inside WeChat (`MicroMessenger`), load the
#: JS-SDK, fetch the same-origin signature for `location.href` (fragment
#: stripped — WeChat hashes the URL verbatim), then pin the chat / moments
#: card to the page's own title / description / og:image. Any failure (not
#: configured, offline, no signature) leaves the default card untouched.
_WX_SHARE_SCRIPT = f"""<script>
(function () {{
  if (!/MicroMessenger/i.test(navigator.userAgent)) return;
  var link = location.href.split('#')[0];
  function meta(name) {{
    var el = document.querySelector('meta[property="' + name + '"],meta[name="' + name + '"]');
    return el ? el.getAttribute('content') || '' : '';
  }}
  var s = document.createElement('script');
  s.src = '{SHARE_WX_SDK_URL}';
  s.onload = function () {{
    fetch('{SHARE_WX_JSCONFIG_PATH}?url=' + encodeURIComponent(link), {{ cache: 'no-store' }})
      .then(function (r) {{ return r.ok ? r.json() : null; }})
      .then(function (cfg) {{
        if (!cfg || !cfg.signature || typeof wx === 'undefined') return;
        wx.config({{
          debug: false,
          appId: cfg.appId,
          timestamp: cfg.timestamp,
          nonceStr: cfg.nonceStr,
          signature: cfg.signature,
          jsApiList: ['updateAppMessageShareData', 'updateTimelineShareData']
        }});
        wx.ready(function () {{
          var card = {{
            title: document.title,
            desc: meta('description'),
            link: link,
            imgUrl: meta('og:image')
          }};
          if (wx.updateAppMessageShareData) wx.updateAppMessageShareData(card);
          if (wx.updateTimelineShareData) {{
            wx.updateTimelineShareData({{
              title: card.title, link: card.link, imgUrl: card.imgUrl
            }});
          }}
        }});
      }})
      .catch(function () {{}});
  }};
  document.head.appendChild(s);
}})();
</script>"""


def cf_beacon_token() -> str:
    """Cloudflare Web Analytics site token (``$NINI_SHARE_CF_BEACON_TOKEN``).

    Defaults to the nini.flygpt.cc site token; setting the variable to an empty
    string ships share pages without the beacon (self-hosted forks).
    """
    if SHARE_CF_BEACON_TOKEN_ENV in os.environ:
        return os.environ[SHARE_CF_BEACON_TOKEN_ENV].strip()
    return SHARE_CF_BEACON_TOKEN


def _cf_beacon_script() -> str:
    """Cloudflare Web Analytics beacon tag, or ``""`` when no token is set.

    A plain (non-inline) deferred script in `<head>`: it sends one pageview for
    the share page to the same Cloudflare Web Analytics site as the landing
    page / console. The token is interpolated as JSON-ish text inside
    single-quoted `data-cf-beacon`; only `[A-Za-z0-9_-]` tokens are accepted so
    a stray quote (or a misconfigured env value) can never break out of the
    attribute.
    """
    token = cf_beacon_token()
    if not token:
        return ""
    if not all(ch.isalnum() or ch in "_-" for ch in token):
        return ""
    return (
        f'<script defer src="{SHARE_CF_BEACON_URL}" '
        f'data-cf-beacon=\'{{"token": "{token}"}}\'></script>'
    )


#: Markdown → HTML. Raw HTML stays *disabled* so message text can never inject
#: tags; ``linkify`` turns bare URLs into links like the web client's GFM
#: renderer (needs the optional ``linkify-it-py``). Created lazily so a daemon
#: without the wheel still boots (the share route then returns 503).
_MARKDOWN: Any = None


def _markdown() -> Any:
    global _MARKDOWN
    if _MARKDOWN is None:
        try:
            from markdown_it import MarkdownIt
        except ImportError:
            raise _not_configured(
                "分享功能未配置：服务端缺少 markdown 依赖（markdown-it-py>=3）。"
            ) from None
        options: dict[str, Any] = {"html": False, "breaks": False, "linkify": False}
        try:
            import linkify_it  # noqa: F401
        except ImportError:
            pass
        else:
            options["linkify"] = True
        md = MarkdownIt("commonmark", options).enable(["table", "strikethrough"])
        if options["linkify"]:
            md.enable("linkify")
        _MARKDOWN = md
    return _MARKDOWN


def _render_markdown(text: str) -> str:
    """Render one message body to HTML; raw HTML in the text stays escaped."""
    return _markdown().render(text)


_CARD_TAG_RE = re.compile(r"<[^>]*>")


def _plain_excerpt(entries: list[tuple[Message, str]], limit: int, fallback: str) -> str:
    """First visible text, collapsed to one line and cut to ``limit`` chars.

    Built from the rendered Markdown with the tags stripped, so the reader never
    sees raw syntax (`**bold**`, `#`, ``` fences). Shared by the card
    description and the page title (the latter uses a shorter limit).
    """
    for _, text in entries:
        plain = html.unescape(_CARD_TAG_RE.sub(" ", _render_markdown(text)))
        collapsed = " ".join(plain.split())
        if collapsed:
            if len(collapsed) > limit:
                return collapsed[: limit - 1].rstrip() + "\u2026"
            return collapsed
    return fallback


def _card_description(entries: list[tuple[Message, str]]) -> str:
    """WeChat / Open Graph card description: the page title's longer sibling."""
    return _plain_excerpt(entries, SHARE_DESCRIPTION_CHARS, SHARE_DESCRIPTION_FALLBACK)


def _human_size(size: int) -> str:
    """`1234` → `1.2 KB`; plain bytes below 1 KiB (shown in the file page meta)."""
    if size < 1024:
        return f"{size} B"
    value = float(size)
    for unit in ("KB", "MB", "GB"):
        value /= 1024.0
        if value < 1024.0 or unit == "GB":
            return f"{value:.1f} {unit}"
    return f"{size} B"


def _document_head(
    title: str,
    description: str,
    *,
    url: str | None = None,
    image_url: str | None = None,
) -> list[str]:
    """`<head>` … `</head>` shared by the message and the file share pages.

    One definition on purpose: the CSP for `/s/<id>` (`deploy/server/Caddyfile`)
    and the WeChat / Open Graph card tags must stay identical for both kinds.
    """
    escaped_title = html.escape(title)
    escaped_description = html.escape(description)
    head: list[str] = [
        "<!doctype html>",
        '<html lang="zh">',
        "<head>",
        '<meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        '<meta name="robots" content="noindex,nofollow">',
        f'<meta name="description" content="{escaped_description}">',
        '<meta property="og:type" content="article">',
        '<meta property="og:site_name" content="Nini">',
        '<meta property="og:locale" content="zh_CN">',
        f'<meta property="og:title" content="{escaped_title}">',
        f'<meta property="og:description" content="{escaped_description}">',
    ]
    if url:
        head.append(f'<meta property="og:url" content="{html.escape(url)}">')
    if image_url:
        escaped_image = html.escape(image_url)
        head.extend(
            [
                f'<meta property="og:image" content="{escaped_image}">',
                f'<meta property="og:image:width" content="{SHARE_OG_IMAGE_WIDTH}">',
                f'<meta property="og:image:height" content="{SHARE_OG_IMAGE_HEIGHT}">',
                '<meta property="og:image:type" content="image/png">',
                '<meta name="twitter:card" content="summary">',
                f'<meta name="twitter:title" content="{escaped_title}">',
                f'<meta name="twitter:description" content="{escaped_description}">',
                f'<meta name="twitter:image" content="{escaped_image}">',
            ]
        )
    head.extend(
        [
            f"<title>{escaped_title}</title>",
            f"<style>{_CSS}</style>",
        ]
    )
    beacon = _cf_beacon_script()
    if beacon:
        head.append(beacon)
    head.append("</head>")
    return head


def render_html(
    title: str,
    entries: list[tuple[Message, str]],
    notices: list[str],
    *,
    url: str | None = None,
    image_url: str | None = None,
) -> str:
    """The self-contained read-only page (title/notices escaped, text Markdown).

    ``url`` / ``image_url`` fill the link-card metadata: WeChat reads Open Graph
    (plus ``<meta name="description">``) when a shared link is pasted into a chat
    and draws a card from title + description + thumbnail. Inside WeChat the page
    also loads the JS-SDK and pins the card (see `_WX_SHARE_SCRIPT`); every page
    carries the Cloudflare Web Analytics beacon in `<head>` when a token is set
    (`_cf_beacon_script`).
    """
    escaped_title = html.escape(title)
    description = _card_description(entries)
    head = _document_head(title, description, url=url, image_url=image_url)
    head.extend(
        [
            "</head>",
            "<body>",
            "<main>",
            f"<h1>{escaped_title}</h1>",
        ]
    )
    parts: list[str] = head
    for notice in notices:
        parts.append(f'<p class="notice">{html.escape(notice)}</p>')
    if not entries:
        parts.append('<p class="empty">（暂无可显示的消息）</p>')
    for message, text in entries:
        role = str(message.role)
        stamp = iso(message.created_at)
        parts.append(f'<article class="message role-{html.escape(role)}">')
        parts.append(
            '<div class="meta">'
            f'<span class="role">{html.escape(role)}</span>'
            f'<time datetime="{html.escape(stamp)}">{html.escape(stamp)}</time>'
            "</div>"
        )
        parts.append(f'<div class="text">{_render_markdown(text)}</div>')
        parts.append("</article>")
    parts.extend(
        [
            "<footer>由 Nini 分享</footer>",
            "</main>",
            _WX_SHARE_SCRIPT,
            "</body>",
            "</html>",
        ]
    )
    return "\n".join(parts)


def render_file_html(
    name: str,
    title: str,
    *,
    kind: str,
    mime: str,
    content: str,
    size: int,
    truncated: bool = False,
    url: str | None = None,
    image_url: str | None = None,
) -> str:
    """The read-only page for one shared file (T1402).

    ``kind="image"`` embeds ``content`` (base64) as a ``data:`` URI — a share
    object is a single HTML document with no sibling asset, and the share host's
    CSP already allows ``img-src https: data:``. ``kind="text"`` embeds the
    text escaped inside ``<pre>``. Everything is escaped; no Markdown, so a
    shared file cannot inject markup. ``name`` is the base name only — the page
    is public, so the host's absolute path never travels.
    """
    escaped_title = html.escape(title)
    head = _document_head(title, SHARE_FILE_CARD_DESCRIPTION, url=url, image_url=image_url)
    parts: list[str] = head
    parts.extend(
        [
            "</head>",
            "<body>",
            "<main>",
            f"<h1>{escaped_title}</h1>",
            '<p class="meta">'
            f'<span class="role">{html.escape(mime)}</span>'
            f"<span>{html.escape(_human_size(size))}</span>"
            "</p>",
        ]
    )
    if truncated:
        parts.append(
            f'<p class="notice">已截断：仅显示前 '
            f"{html.escape(_human_size(SHARE_FILE_TEXT_MAX_BYTES))}。</p>"
        )
    if kind == "image":
        src = f"data:{mime};base64,{content}"
        parts.append(
            f'<figure class="file-media"><img alt="{html.escape(name)}" '
            f'src="{html.escape(src)}"></figure>'
        )
    else:
        parts.append(f'<pre class="file-text">{html.escape(content)}</pre>')
    parts.extend(
        [
            "<footer>由 Nini 分享</footer>",
            "</main>",
            "</body>",
            "</html>",
        ]
    )
    return "\n".join(parts)


def _new_share_id() -> str:
    return secrets.token_urlsafe(SHARE_ID_BYTES)


# ----------------------------------------------------------------------- routes
async def _upload_share_page(share_id: str, document: str) -> None:
    """Put ``shares/<id>.html`` to TOS as a public-read inline HTML object."""
    config = load_tos_config()
    key = f"{SHARE_OBJECT_PREFIX}{share_id}.html"
    try:
        client = make_tos_client(config)
        acl = public_read_acl()
        await asyncio.to_thread(
            client.put_object,
            config["bucket"],
            key,
            content=document.encode("utf-8"),
            content_type=SHARE_CONTENT_TYPE,
            # TOS 对没存 Content-Disposition 的对象回 `attachment`，浏览器会下载
            # 而不是渲染；显式存 `inline`，与 Caddy 的 header_down 双保险。
            content_disposition="inline",
            acl=acl,
        )
    except ApiError:
        raise
    except Exception as exc:  # noqa: BLE001 - TOS failures are a documented 502
        log.warning("share upload failed (%s)", type(exc).__name__)
        raise ApiError(
            502, "share_upload_failed", f"上传分享页失败：{_safe_reason(exc, config)}"
        ) from None


async def _create_file_share(request: Request, body: ShareIn, path: str) -> dict[str, Any]:
    """T1402: publish one local file as its own read-only page.

    Scope comes from the same gate as the link previews
    (`_link_preview_service`): the host may share an absolute host path, a guest
    stays inside its scoped root, and relatives resolve against the session cwd
    (which is why ``session_id`` is optional here, not required).
    """
    service, allow_outside = await _link_preview_service(request, None, body.session_id)
    info = await asyncio.to_thread(
        service.read_link_share_file,
        path,
        allow_outside=allow_outside,
        max_bytes=SHARE_FILE_MAX_BYTES,
        text_max_bytes=SHARE_FILE_TEXT_MAX_BYTES,
    )
    title = (body.title or "").strip() or str(info["name"])
    share_id = _new_share_id()
    base = public_base()
    url = f"{base}/s/{share_id}"
    document = render_file_html(
        str(info["name"]),
        title,
        kind=str(info["kind"]),
        mime=str(info["mime"]),
        content=str(info["content"]),
        size=int(info["size"]),
        truncated=bool(info["truncated"]),
        url=url,
        image_url=f"{base}{SHARE_OG_IMAGE_PATH}",
    )
    await _upload_share_page(share_id, document)
    log.info("share created id=%s kind=file media=%s", share_id, info["kind"])
    return {
        "id": share_id,
        "url": url,
        "kind": "file",
        "title": title,
        "expires_at": None,
    }


@router.post("/share")
async def create_share(request: Request, body: ShareIn) -> dict[str, Any]:
    """Render a message/session snapshot (or one file) to HTML and upload it."""
    file_path = (body.file_path or "").strip()
    if file_path:
        return await _create_file_share(request, body, file_path)
    assert body.session_id  # guaranteed by ShareIn._needs_a_target
    session = await _session_or_404(request, body.session_id)
    runtime = request.app.state.runtime
    raw = await runtime.list_messages(body.session_id, limit=HISTORY_READ_LIMIT)
    if isinstance(raw, Mapping):
        raw = raw.get("items") or []
    messages = _as_messages(raw)
    selected, messages_truncated = _select_messages(messages, body.message_id)
    entries, text_truncated = _fit_budget(selected)

    title = _share_title(body.title, session, entries)
    notices: list[str] = []
    if messages_truncated:
        notices.append(f"已截断：仅显示最近 {SHARE_MAX_MESSAGES} 条消息。")
    if text_truncated:
        notices.append(f"已截断：正文超过 {SHARE_MAX_TEXT_BYTES // 1024} KiB 上限。")
    share_id = _new_share_id()
    base = public_base()
    url = f"{base}/s/{share_id}"
    document = render_html(
        title,
        entries,
        notices,
        url=url,
        image_url=f"{base}{SHARE_OG_IMAGE_PATH}",
    )
    await _upload_share_page(share_id, document)
    kind = "message" if body.message_id else "session"
    log.info("share created id=%s kind=%s", share_id, kind)
    return {
        "id": share_id,
        "url": url,
        "kind": kind,
        "title": title,
        "expires_at": None,
    }


@router.delete("/share/{share_id}")
async def delete_share(request: Request, share_id: str) -> dict[str, Any]:
    """Delete ``shares/<id>.html``; idempotent when the object is already gone."""
    if not SHARE_ID_RE.fullmatch(share_id):
        raise ApiError(400, "invalid_share_id", "非法分享 id：应为 22 位 URL-safe 字符")
    config = load_tos_config()
    key = f"{SHARE_OBJECT_PREFIX}{share_id}.html"
    try:
        client = make_tos_client(config)
        await asyncio.to_thread(client.delete_object, config["bucket"], key)
    except ApiError:
        raise
    except Exception as exc:  # noqa: BLE001 - TOS failures are a documented 502
        if _is_not_found(exc):
            return {"ok": True, "id": share_id}
        log.warning("share delete failed (%s)", type(exc).__name__)
        raise ApiError(
            502, "share_upload_failed", f"删除分享页失败：{_safe_reason(exc, config)}"
        ) from None
    log.info("share deleted id=%s", share_id)
    return {"ok": True, "id": share_id}


__all__ = [
    "SHARE_CONTENT_TYPE",
    "SHARE_FILE_MAX_BYTES",
    "SHARE_FILE_TEXT_MAX_BYTES",
    "SHARE_ID_RE",
    "SHARE_MAX_MESSAGES",
    "SHARE_MAX_TEXT_BYTES",
    "SHARE_OG_IMAGE_PATH",
    "ShareIn",
    "load_tos_config",
    "public_base",
    "public_read_acl",
    "render_file_html",
    "render_html",
    "router",
]
