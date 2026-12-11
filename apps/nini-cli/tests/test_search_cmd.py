"""``nini search``: the CLI half of ``GET /api/search``.

The route is ``{items: [{sessionId, messageId, snippet, score}], hasMore,
degraded}``; a newer daemon adds ``cursor`` / ``restarted`` / ``degradedReason``.
None of those may become a requirement here: the optional keys are read when
present and ignored when absent, and ``--json`` is the route's payload verbatim.
"""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest
from nini_cli.app import app
from nini_cli.commands.search import SEARCH_DEFAULT_LIMIT, SEARCH_MAX_LIMIT, clamp_limit
from nini_cli.i18n import t
from typer.testing import CliRunner

pytestmark = pytest.mark.respx(assert_all_called=False)

runner = CliRunner()
BASE = "https://svc.test"


def env_for(tmp_path: Path, **extra: str) -> dict[str, str]:
    env = {
        "NINI_HOME": str(tmp_path),
        "NINI_TOKEN": "tok",
        "NO_COLOR": "1",
        "NINI_SERVICE_URL": BASE,
        "NINI_NO_AUTO_START": "1",
    }
    env.update(extra)
    return env


def payload(**overrides: object) -> dict:
    body: dict = {
        "items": [
            {
                "sessionId": "ses_0123456789abcdef",
                "messageId": "msg_1",
                "snippet": "…deploy the gateway with make deploy…",
                "score": 0.875,
            },
            {
                "sessionId": "ses_fedcba9876543210",
                "messageId": "msg_2",
                "snippet": "gateway rollout notes",
                "score": 0.25,
            },
        ],
        "hasMore": False,
        "degraded": False,
    }
    body.update(overrides)
    return body


def last_query(respx_mock) -> dict[str, str]:
    return dict(respx_mock.calls[-1].request.url.params)


# ------------------------------------------------------------------ rendering
def test_human_output_shows_session_snippet_and_score(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/search").mock(return_value=httpx.Response(200, json=payload()))
    result = runner.invoke(app, ["search", "gateway"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    output = result.stdout
    assert "ses_01234567" in output
    assert "make deploy" in output
    assert "0.875" in output
    assert "0.250" in output
    # One request, scoped to this daemon, with the keyword and the default page.
    query = last_query(respx_mock)
    assert query["q"] == "gateway"
    assert query["limit"] == str(SEARCH_DEFAULT_LIMIT)


def test_json_is_the_route_payload_verbatim(respx_mock, tmp_path: Path) -> None:
    body = payload(
        cursor="CURSOR2",
        restarted=True,
        restartReason="cursor_unreadable",
        degraded=True,
        degradedReason="index missing",
        extraField="kept",
    )
    respx_mock.get(f"{BASE}/api/search").mock(return_value=httpx.Response(200, json=body))
    result = runner.invoke(app, ["search", "gateway", "--json"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    printed = json.loads(result.stdout)
    assert printed == body, "no key is renamed, dropped or invented"
    assert printed["items"][0]["sessionId"] == "ses_0123456789abcdef"
    assert printed["items"][0]["messageId"] == "msg_1"


def test_json_keeps_an_explicit_null_cursor(respx_mock, tmp_path: Path) -> None:
    """A paging daemon sends `cursor: null` on the last page; that is data, not noise."""
    body = payload(cursor=None)
    respx_mock.get(f"{BASE}/api/search").mock(return_value=httpx.Response(200, json=body))
    result = runner.invoke(app, ["search", "gateway", "--json"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(result.stdout)["cursor"] is None


def test_json_stays_parseable_when_the_service_is_down(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/search").mock(side_effect=httpx.ConnectError("nobody home"))
    result = runner.invoke(app, ["search", "gateway", "--json"], env=env_for(tmp_path))
    assert result.exit_code == 1
    assert result.stdout.strip() == "", "stdout must stay empty for --json consumers"


def test_an_empty_result_says_so_instead_of_printing_nothing(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/search").mock(
        return_value=httpx.Response(200, json=payload(items=[]))
    )
    result = runner.invoke(app, ["search", "no-such-word"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert t("cli.search.empty", query="no-such-word") in result.stdout


def test_degraded_and_has_more_are_reported_without_a_cursor(respx_mock, tmp_path: Path) -> None:
    """A daemon that predates `cursor` still gets a useful "more results" line."""
    respx_mock.get(f"{BASE}/api/search").mock(
        return_value=httpx.Response(200, json=payload(hasMore=True, degraded=True))
    )
    result = runner.invoke(app, ["search", "gateway"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    combined = result.stdout + result.stderr
    assert t("cli.search.degraded") in combined
    assert t("cli.search.moreNoCursor", max=SEARCH_MAX_LIMIT) in combined


def test_cursor_and_reason_are_used_when_the_service_sends_them(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/search").mock(
        return_value=httpx.Response(
            200,
            json=payload(
                hasMore=True,
                degraded=True,
                degradedReason="like scan",
                restarted=True,
                restartReason="cursor_unreadable",
                cursor="C2",
            ),
        )
    )
    result = runner.invoke(app, ["search", "gateway"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    combined = result.stdout + result.stderr
    assert t("cli.search.degradedWhy", reason="like scan") in combined
    assert t("cli.search.restartedWhy", reason="cursor_unreadable") in combined
    assert t("cli.search.more", cursor="C2") in combined


def test_cursor_is_sent_only_when_asked_for(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/search").mock(return_value=httpx.Response(200, json=payload()))
    runner.invoke(app, ["search", "gateway"], env=env_for(tmp_path))
    assert "cursor" not in last_query(respx_mock), "the first page carries no cursor"

    result = runner.invoke(app, ["search", "gateway", "--cursor", "OPAQUE2"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert last_query(respx_mock)["cursor"] == "OPAQUE2"


def test_a_restarted_answer_is_still_a_success(respx_mock, tmp_path: Path) -> None:
    """`restarted: true` means "re-render from page 1", not a failed search."""
    respx_mock.get(f"{BASE}/api/search").mock(
        return_value=httpx.Response(200, json=payload(restarted=True, cursor=None))
    )
    result = runner.invoke(app, ["search", "gateway"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert t("cli.search.restarted") in result.stdout + result.stderr


def test_a_restart_reason_is_named_when_the_service_sends_it(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/search").mock(
        return_value=httpx.Response(
            200,
            json=payload(
                restarted=True, restartReason="cursor_unsupported", hasMore=True, cursor=None
            ),
        )
    )
    result = runner.invoke(app, ["search", "gateway", "--cursor", "OLD"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    combined = result.stdout + result.stderr
    assert t("cli.search.restartedWhy", reason="cursor_unsupported") in combined
    # A daemon that cannot page must not pretend to hand out a cursor.
    assert t("cli.search.moreNoCursor", max=SEARCH_MAX_LIMIT) in combined


# ---------------------------------------------------------------- exit codes
def test_an_unreachable_service_exits_one_with_an_actionable_hint(
    respx_mock, tmp_path: Path
) -> None:
    respx_mock.get(f"{BASE}/api/search").mock(side_effect=httpx.ConnectError("nobody home"))
    result = runner.invoke(app, ["search", "gateway"], env=env_for(tmp_path))
    assert result.exit_code == 1
    combined = result.stdout + result.stderr
    assert t("error.connect.title") in combined
    assert "Traceback" not in combined
    assert "hint: " in combined, "a dead daemon must say how to start it"


def test_a_rejected_token_exits_one_with_the_token_hint(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/search").mock(
        return_value=httpx.Response(401, json={"code": "unauthorized", "message": "bad token"})
    )
    result = runner.invoke(app, ["search", "gateway"], env=env_for(tmp_path))
    assert result.exit_code == 1
    combined = result.stdout + result.stderr
    assert t("cli.search.unauthorized") in combined
    assert t("cli.hint.token") in combined
    assert "Traceback" not in combined


def test_a_server_error_exits_one_with_the_status(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/search").mock(
        return_value=httpx.Response(500, json={"code": "boom", "message": "index exploded"})
    )
    result = runner.invoke(app, ["search", "gateway"], env=env_for(tmp_path))
    assert result.exit_code == 1
    assert t("cli.search.failed", status=500, detail="index exploded") in (
        result.stdout + result.stderr
    )


def test_a_non_object_body_is_an_error_not_a_crash(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/search").mock(return_value=httpx.Response(200, text="[]"))
    result = runner.invoke(app, ["search", "gateway"], env=env_for(tmp_path))
    assert result.exit_code == 1
    assert t("cli.search.badBody") in (result.stdout + result.stderr)
    assert "Traceback" not in result.stdout + result.stderr


@pytest.mark.parametrize("argv", [["search"], ["search", "   "]])
def test_an_empty_query_is_a_usage_error_and_sends_nothing(
    respx_mock, tmp_path: Path, argv: list[str]
) -> None:
    route = respx_mock.get(f"{BASE}/api/search").mock(
        return_value=httpx.Response(200, json=payload())
    )
    result = runner.invoke(app, argv, env=env_for(tmp_path))
    assert result.exit_code == 2
    assert route.called is False, "an empty keyword never reaches the daemon"
    if len(argv) > 1:
        assert t("cli.search.badQuery") in result.stdout + result.stderr


# -------------------------------------------------------------- limit clamp
@pytest.mark.parametrize(
    ("given", "expected"),
    [
        (0, 1),
        (-5, 1),
        (1, 1),
        (7, 7),
        (SEARCH_MAX_LIMIT, SEARCH_MAX_LIMIT),
        (999, SEARCH_MAX_LIMIT),
    ],
)
def test_limit_is_clamped_the_same_way_the_service_clamps_it(
    respx_mock, tmp_path: Path, given: int, expected: int
) -> None:
    respx_mock.get(f"{BASE}/api/search").mock(return_value=httpx.Response(200, json=payload()))
    result = runner.invoke(app, ["search", "gateway", "--limit", str(given)], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert last_query(respx_mock)["limit"] == str(expected)


def test_clamp_limit_mirrors_the_service() -> None:
    assert clamp_limit(None) == SEARCH_DEFAULT_LIMIT
    assert clamp_limit(0) == 1
    assert clamp_limit(-1) == 1
    assert clamp_limit(SEARCH_MAX_LIMIT + 1) == SEARCH_MAX_LIMIT
