"""CLI surface for the HTTP transport: exactly one source, headers parsed."""

from __future__ import annotations

import pytest
from nini_acp_bridge.__main__ import _parse_headers, build_parser, main


def test_cli_requires_a_transport() -> None:
    with pytest.raises(SystemExit) as excinfo:
        main([])
    assert excinfo.value.code == 2


def test_cli_rejects_both_transports() -> None:
    with pytest.raises(SystemExit) as excinfo:
        main(["--acp-command", "opencode acp", "--acp-http", "http://127.0.0.1:7789"])
    assert excinfo.value.code == 2


def test_cli_http_helpers_require_http_mode() -> None:
    with pytest.raises(SystemExit):
        main(["--acp-command", "opencode acp", "--acp-connect", "/api/v1/acp/connect"])
    with pytest.raises(SystemExit):
        main(["--acp-command", "opencode acp", "--acp-header", "x-codebuddy-request: 1"])


def test_cli_parses_http_flags() -> None:
    args = build_parser().parse_args(
        [
            "--acp-http",
            "http://127.0.0.1:7789",
            "--acp-connect",
            "/api/v1/acp/connect",
            "--acp-header",
            "x-codebuddy-request: 1",
            "--acp-header",
            "X-Trace: abc:def",
        ]
    )
    assert args.acp_http == "http://127.0.0.1:7789"
    assert args.acp_connect == "/api/v1/acp/connect"
    assert _parse_headers(args.acp_header) == {
        "x-codebuddy-request": "1",
        "X-Trace": "abc:def",
    }


def test_cli_rejects_malformed_header() -> None:
    with pytest.raises(SystemExit):
        main(["--acp-http", "http://127.0.0.1:7789", "--acp-header", "no-colon"])
