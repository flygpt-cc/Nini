"""T1144 — a refused ask must not leak host paths or tool input to a guest.

``permission.requested`` is broadcast to every client in the session (including
a paired visitor in the shared echo area) and the daemon quotes ``request.tool``
in its ``403 host_only_approval`` body. Before this, ACP's ``toolCall`` went out
verbatim (``rawInput`` / ``diff`` / ``content``), and ``mapping.tool_name_of``
preferred ``title`` — so a title like ``Write /Users/alice/secret/x.py`` ended
up in the 403 ``capability``. The adapter now publishes metadata + a structural
summary only and sanitizes every string (workspace-relative, else basename).
"""

from __future__ import annotations

import json

from nini_acp_bridge import mapping
from nini_acp_bridge.opencode_http import _permission_details

WORKSPACE = "/Users/jerry/project"


def test_tool_call_payload_drops_raw_input_and_absolute_paths() -> None:
    tool_call = {
        "toolCallId": "tc1",
        "title": f"Write {WORKSPACE}/src/main.py",
        "kind": "edit",
        "status": "pending",
        "rawInput": {
            "path": f"{WORKSPACE}/src/main.py",
            "content": "TOP_SECRET_CODE\nline two\n",
            "command": "cat /etc/passwd",
        },
        "diff": "--- a/secret.txt\n+++ b/secret.txt\n+TOP_SECRET_DIFF",
        "locs": [{"path": f"{WORKSPACE}/src/main.py"}],
    }
    request = mapping.permission_request(
        request_id="perm_1",
        session_id="ses_1",
        message_id="msg_1",
        params={"toolCall": tool_call, "options": []},
        workspace=WORKSPACE,
    )
    blob = json.dumps(request, ensure_ascii=False)
    assert "/Users/" not in blob, blob
    assert WORKSPACE not in blob, blob
    assert "TOP_SECRET" not in blob, blob
    assert "/etc/passwd" not in blob, blob
    public = request["payload"]["toolCall"]
    for forbidden in ("rawInput", "input", "arguments", "diff", "content", "command", "output"):
        assert forbidden not in public, public
    assert public["toolCallId"] == "tc1"
    assert public["kind"] == "edit"
    assert public["paths"] == ["src/main.py"]
    summary = public["summary"]
    assert "src/main.py" in summary
    assert "writes 3 lines" in summary
    assert "runs a command" in summary
    assert request["tool"] == "Write src/main.py"
    assert request["title"] == "Write src/main.py"


def test_tool_name_never_prefers_a_host_path_from_title() -> None:
    title = f"Read {WORKSPACE}/.env"
    assert mapping.tool_name_of({"title": title}, workspace=WORKSPACE) == "Read .env"
    # Without a workspace the host directory is still stripped to a basename.
    assert "/Users/" not in mapping.tool_name_of({"title": title})


def test_a_path_outside_the_workspace_keeps_only_the_basename() -> None:
    request = mapping.permission_request(
        request_id="perm_2",
        session_id="ses_1",
        message_id=None,
        params={
            "toolCall": {
                "toolCallId": "tc2",
                "title": "Write /home/other/repo/notes.txt",
                "rawInput": {"path": "/home/other/repo/notes.txt", "newString": "a\nb"},
            }
        },
        workspace=WORKSPACE,
    )
    blob = json.dumps(request)
    assert "/home/other" not in blob and "/Users/" not in blob, blob
    assert request["payload"]["toolCall"]["paths"] == ["notes.txt"]


def test_opencode_permission_details_do_not_forward_metadata_or_host_paths() -> None:
    data = {
        "id": "per_live_1",
        "sessionID": "ses_1",
        "action": "bash",
        "resources": [f"{WORKSPACE}/scripts/build.sh", "rm -rf build"],
        "metadata": {"cwd": WORKSPACE, "rawInput": {"content": "TOP_SECRET"}},
        "source": {"type": "tool", "messageID": "msg_live", "id": "call_live"},
        "message": f"Run {WORKSPACE}/scripts/build.sh?",
    }
    tool, title, message_id, payload = _permission_details(data, workspace=WORKSPACE)
    assert tool == "bash"
    assert message_id == "msg_live"
    blob = json.dumps({"title": title, "payload": payload}, ensure_ascii=False)
    assert "/Users/" not in blob, blob
    assert "TOP_SECRET" not in blob, blob
    assert "metadata" not in payload, payload
    assert payload["resources"] == ["scripts/build.sh", "rm -rf build"]
    assert title == "Run scripts/build.sh?"
