"""Protocol-level tests: framing, handshake, error codes, notification rules.

These run the real ``McpServer`` over in-memory byte streams, so what is verified
is the exact wire behaviour an MCP client (nini-core, Claude Desktop, ...) sees.
"""

from __future__ import annotations

import io
import json
from typing import Any

import pytest
from nini_computer_use.server import (
    INVALID_PARAMS,
    INVALID_REQUEST,
    METHOD_NOT_FOUND,
    PARSE_ERROR,
    PROTOCOL_VERSION,
    McpServer,
)
from nini_computer_use.tools import TOOL_NAMES


def run_lines(lines: list[str], service: Any) -> list[dict[str, Any]]:
    stdin = io.BytesIO("".join(line + "\n" for line in lines).encode("utf-8"))
    stdout = io.BytesIO()
    server = McpServer(service, stdin=stdin, stdout=stdout, stderr=io.StringIO())
    server.serve_forever()
    return [json.loads(line) for line in stdout.getvalue().decode("utf-8").splitlines() if line]


def request(request_id: int, method: str, params: Any = None) -> str:
    payload: dict[str, Any] = {"jsonrpc": "2.0", "id": request_id, "method": method}
    if params is not None:
        payload["params"] = params
    return json.dumps(payload)


def test_initialize_negotiates_protocol_and_reports_server_info(service) -> None:
    out = run_lines(
        [
            request(
                1,
                "initialize",
                {
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": {"name": "pytest", "version": "0"},
                },
            ),
            '{"jsonrpc":"2.0","method":"notifications/initialized"}',
        ],
        service,
    )
    assert len(out) == 1, "initialized must not be answered"
    result = out[0]["result"]
    assert out[0]["id"] == 1
    assert result["protocolVersion"] == PROTOCOL_VERSION
    assert result["serverInfo"]["name"] == "nini-computer-use"
    assert "tools" in result["capabilities"]
    assert "audit" in result["instructions"]


def test_initialize_echoes_older_supported_protocol_and_falls_back_otherwise(service) -> None:
    out = run_lines(
        [
            request(1, "initialize", {"protocolVersion": "2024-11-05"}),
            request(2, "initialize", {"protocolVersion": "1999-01-01"}),
        ],
        service,
    )
    assert out[0]["result"]["protocolVersion"] == "2024-11-05"
    assert out[1]["result"]["protocolVersion"] == PROTOCOL_VERSION


def test_ping_and_multiple_requests_on_one_connection(service) -> None:
    out = run_lines(
        [
            request(1, "ping"),
            request(2, "tools/list"),
            request(3, "ping"),
        ],
        service,
    )
    assert [item["id"] for item in out] == [1, 2, 3]
    assert out[0]["result"] == {}
    assert out[2]["result"] == {}


def test_tools_list_exposes_every_tool_with_object_schema(service) -> None:
    out = run_lines([request(1, "tools/list")], service)
    tools = out[0]["result"]["tools"]
    names = [tool["name"] for tool in tools]
    assert names == list(TOOL_NAMES)
    assert len(tools) == len(TOOL_NAMES)
    for tool in tools:
        assert tool["name"] and tool["description"]
        assert tool["inputSchema"]["type"] == "object"
        assert isinstance(tool["inputSchema"].get("properties"), dict)
        assert tool["annotations"]["readOnlyHint"] in (True, False)
    screenshot = next(tool for tool in tools if tool["name"] == "screenshot")
    assert screenshot["annotations"]["readOnlyHint"] is True
    assert "region" in screenshot["inputSchema"]["properties"]


def test_notifications_are_never_answered(service) -> None:
    out = run_lines(
        [
            '{"jsonrpc":"2.0","method":"notifications/initialized"}',
            '{"jsonrpc":"2.0","method":"notifications/something_new"}',
        ],
        service,
    )
    assert out == []


def test_notifications_exit_stops_the_loop(service) -> None:
    out = run_lines(
        [
            '{"jsonrpc":"2.0","method":"notifications/exit"}',
            request(1, "ping"),
        ],
        service,
    )
    assert out == [], "requests after exit must not be processed"


def test_unknown_method_returns_method_not_found(service) -> None:
    out = run_lines([request(7, "resources/list")], service)
    assert out[0]["error"]["code"] == METHOD_NOT_FOUND
    assert out[0]["id"] == 7


def test_malformed_json_is_a_parse_error_with_null_id_and_stream_survives(service) -> None:
    out = run_lines(["{not json", request(2, "ping")], service)
    assert out[0]["error"]["code"] == PARSE_ERROR
    assert out[0]["id"] is None
    assert out[1]["id"] == 2 and out[1]["result"] == {}


def test_non_object_request_is_invalid_request(service) -> None:
    out = run_lines(["[1,2,3]", request(2, "ping")], service)
    assert out[0]["error"]["code"] == INVALID_REQUEST
    assert out[1]["result"] == {}


def test_tools_call_rejects_unknown_tool_with_param_error(service) -> None:
    out = run_lines(
        [
            request(1, "tools/call", {"name": "rm_rf", "arguments": {}}),
        ],
        service,
    )
    error = out[0]["error"]
    assert error["code"] == INVALID_PARAMS
    assert error["data"]["code"] == "bad_arguments"
    assert error["data"]["data"]["tools"] == list(TOOL_NAMES)


@pytest.mark.parametrize(
    "params",
    [
        {},
        {"name": ""},
        {"name": 42},
        {"name": "click", "arguments": [1, 2]},
    ],
)
def test_tools_call_rejects_malformed_params(service, params) -> None:
    out = run_lines([request(1, "tools/call", params)], service)
    assert out[0]["error"]["code"] == INVALID_PARAMS


def test_tools_call_invalid_arguments_are_jsonrpc_param_errors(service) -> None:
    out = run_lines(
        [request(1, "tools/call", {"name": "click", "arguments": {"x": "left"}})], service
    )
    error = out[0]["error"]
    assert error["code"] == INVALID_PARAMS
    assert error["data"]["code"] == "bad_arguments"
    assert "'x' must be an integer" in error["message"]
