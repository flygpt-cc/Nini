"""T1303 — `nini pair --host` (host-level pairing code).

The CLI must send `{"host": true}` to `/api/relay/pair`, require the response to
report `role == "host"` (never print an older service's member/admin code as a
host code), refuse the legacy `/api/pair` fallback, and reject `--host --admin`
together with exit 2. Default and `--admin` behaviour stay unchanged.
"""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest
from nini_cli.app import app
from nini_cli.i18n import CATALOG, t
from support import env_for
from typer.testing import CliRunner

pytestmark = pytest.mark.respx(assert_all_called=False)

runner = CliRunner()

HOST_KEYS = (
    "cli.pair.hostBadge",
    "cli.pair.hostHint",
    "cli.pair.hostUnsupported",
    "cli.pair.hostLegacyUnsupported",
    "cli.pair.hostAdminConflict",
)


def test_host_i18n_keys_are_paired_in_zh_and_en() -> None:
    for key in HOST_KEYS:
        assert key in CATALOG, key
        zh, en = CATALOG[key]
        assert zh.strip() and en.strip(), (key, zh, en)


def test_pair_host_sends_host_true_and_prints_host_badge(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    route = respx_mock.post(f"{base}/api/relay/pair").mock(
        return_value=httpx.Response(
            200,
            json={
                "code": "HST12-34567",
                "role": "host",
                "expires_at": "2026-12-16T06:00:00.000Z",
                "relay_url": "wss://relay.test/v1/agent",
                "machine_id": "mac-1",
            },
        )
    )
    result = runner.invoke(app, ["pair", "--host"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(route.calls[0].request.content) == {"host": True}
    output = result.stdout + result.stderr
    assert t("cli.pair.hostBadge", code="HST12-34567") in output
    assert t("cli.pair.hostHint") in output
    assert t("cli.pair.adminBadge", code="HST12-34567") not in output


def test_pair_host_refuses_a_service_that_did_not_return_host_role(
    respx_mock, tmp_path: Path
) -> None:
    base = "https://svc.test"
    for payload in ({"code": "MEM12-34567"}, {"code": "ADM12-34567", "role": "admin"}):
        respx_mock.post(f"{base}/api/relay/pair").mock(
            return_value=httpx.Response(200, json=payload)
        )
        result = runner.invoke(app, ["pair", "--host"], env=env_for(tmp_path, base))
        assert result.exit_code != 0
        output = result.stdout + result.stderr
        assert t("cli.pair.hostUnsupported") in output
        assert payload["code"] not in output


def test_pair_host_and_admin_together_exit_2_without_a_request(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    route = respx_mock.post(f"{base}/api/relay/pair").mock(
        return_value=httpx.Response(200, json={"code": "ANY12-34567", "role": "host"})
    )
    result = runner.invoke(app, ["pair", "--host", "--admin"], env=env_for(tmp_path, base))
    assert result.exit_code == 2
    assert not route.called
    assert t("cli.pair.hostAdminConflict") in result.stdout + result.stderr


def test_pair_host_refuses_legacy_pair_fallback(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    respx_mock.post(f"{base}/api/relay/pair").mock(
        return_value=httpx.Response(404, json={"detail": "Not Found"})
    )
    legacy = respx_mock.post(f"{base}/api/pair").mock(
        return_value=httpx.Response(200, json={"code": "123456", "expires_in": 300})
    )
    result = runner.invoke(
        app, ["pair", "--host", "--relay", "wss://relay.test"], env=env_for(tmp_path, base)
    )
    assert result.exit_code == 2
    assert not legacy.called
    output = result.stdout + result.stderr
    assert t("cli.pair.hostLegacyUnsupported") in output
    assert "123456" not in output


def test_pair_default_and_admin_redirect_unchanged(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    member_route = respx_mock.post(f"{base}/api/relay/pair").mock(
        return_value=httpx.Response(200, json={"code": "MEM12-34567", "role": "member"})
    )
    result = runner.invoke(app, ["pair"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(member_route.calls[0].request.content) == {}
    assert t("cli.pair.hostBadge", code="MEM12-34567") not in result.stdout

    admin_base = "https://svc2.test"
    admin_route = respx_mock.post(f"{admin_base}/api/relay/pair").mock(
        return_value=httpx.Response(200, json={"code": "ADM12-34567", "role": "admin"})
    )
    result = runner.invoke(app, ["pair", "--admin"], env=env_for(tmp_path, admin_base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(admin_route.calls[0].request.content) == {"admin": True}
    assert t("cli.pair.adminHint") in result.stdout + result.stderr
