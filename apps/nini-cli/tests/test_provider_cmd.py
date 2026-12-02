"""``nini provider`` / ``nini model`` against a temporary ``NINI_HOME``.

The commands edit ``providers.json`` directly, so these tests are pure local
I/O: no service, no respx. Every key is fake and the assertions check the
opposite direction too — a full key must never reach stdout or the file unless
the user asked for ``--store-key``.
"""

from __future__ import annotations

import json
import sqlite3
import stat
from pathlib import Path

import pytest
from nini_cli.app import app
from typer.testing import CliRunner

runner = CliRunner()

FAKE_KEY = "sk-test-cli-abcdef123456"

OPENCODE_DOC = {
    "provider": {
        "deepseek-mainland": {
            "options": {"baseURL": "https://nag.example.test/v1", "apiKey": FAKE_KEY},
            "models": {
                "deepseek-flash": {
                    "name": "DeepSeek V4.1 Flash",
                    "reasoning": True,
                    "limit": {"context": 1000000, "output": 384000},
                }
            },
        },
        "glm-mainland": {
            "name": "GLM-mainland",
            "options": {"baseURL": "https://glm.example.test/v1", "apiKey": FAKE_KEY},
            "models": {"glm-5.3": {"name": "GLM-5.3"}},
        },
        "no-url": {"options": {}, "models": {}},
    }
}


@pytest.fixture
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.setenv("NO_COLOR", "1")
    for name in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(name, raising=False)
    return tmp_path


def invoke(*args: str):
    return runner.invoke(app, list(args))


def providers_file(home: Path) -> Path:
    return home / "providers.json"


def read_doc(home: Path) -> dict:
    return json.loads(providers_file(home).read_text(encoding="utf-8"))


def write_opencode(tmp_path: Path, payload: dict | None = None) -> Path:
    path = tmp_path / "opencode.json"
    path.write_text(json.dumps(OPENCODE_DOC if payload is None else payload), encoding="utf-8")
    return path


def write_ccswitch(tmp_path: Path) -> Path:
    db = tmp_path / "cc-switch.db"
    connection = sqlite3.connect(db)
    connection.execute(
        "create table providers (id text, app_type text, name text,"
        " settings_config text, is_current boolean default 0, sort_index integer)"
    )
    blob = {
        "options": {"baseURL": "https://cc.example.test/v1", "apiKey": FAKE_KEY},
        "models": {"glm-5.3": {"name": "GLM-5.3", "limit": {"context": 200000}}},
    }
    connection.execute(
        "insert into providers (id, app_type, name, settings_config) values (?,?,?,?)",
        ("glm-mainland", "opencode", "GLM-mainland", json.dumps(blob)),
    )
    connection.execute(
        "insert into providers (id, app_type, name, settings_config) values (?,?,?,?)",
        ("claude", "claude", "Claude", "{}"),
    )
    connection.commit()
    connection.close()
    return db


# --------------------------------------------------------------------------- #
# provider ls
# --------------------------------------------------------------------------- #


def test_ls_empty_home_says_echo_demo(home: Path) -> None:
    result = invoke("provider", "ls")
    assert result.exit_code == 0
    assert "未配置真实模型" in result.stdout
    assert "echo 演示模型" in result.stdout


def test_ls_empty_home_json(home: Path) -> None:
    result = invoke("provider", "ls", "--json")
    assert result.exit_code == 0
    payload = json.loads(result.stdout)
    assert payload["providers"] == {}
    assert payload["default"] is None


def test_ls_table_after_import_masks_keys(home: Path) -> None:
    import_path = write_opencode(home)
    assert invoke("provider", "import", "opencode", "--config", str(import_path)).exit_code == 0

    result = invoke("provider", "ls")
    assert result.exit_code == 0
    assert "deepseek-mainland" in result.stdout
    assert "env:NINI_DEEPSEEK_MAINLAND_KEY" in result.stdout
    assert FAKE_KEY not in result.stdout


def test_ls_json_masks_stored_key(home: Path) -> None:
    invoke(
        "provider",
        "add",
        "p",
        "--base-url",
        "https://x.test",
        "--model",
        "m",
        "--store-key",
        "--api-key",
        FAKE_KEY,
    )
    result = invoke("provider", "ls", "--json")
    assert result.exit_code == 0
    assert FAKE_KEY not in result.stdout
    payload = json.loads(result.stdout)
    assert payload["providers"]["p"]["api_key"] == "sk-t…"


def test_ls_marks_default_provider(home: Path) -> None:
    assert (
        invoke(
            "provider",
            "add",
            "mainland",
            "--base-url",
            "https://a.test/v1",
            "--model",
            "flash",
        ).exit_code
        == 0
    )
    result = invoke("provider", "ls")
    assert result.exit_code == 0
    assert "default: mainland/flash" in result.stdout


def test_ls_warns_when_env_overrides_file(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("NINI_BASE_URL", "https://env.test/v1")
    monkeypatch.setenv("NINI_API_KEY", FAKE_KEY)
    invoke("provider", "add", "p", "--base-url", "https://a.test/v1", "--model", "m")
    result = invoke("provider", "ls")
    assert "环境变量优先" in result.stdout
    assert FAKE_KEY not in result.stdout


# --------------------------------------------------------------------------- #
# provider add / rm / use
# --------------------------------------------------------------------------- #


def test_add_creates_0600_file_and_default(home: Path) -> None:
    result = invoke(
        "provider",
        "add",
        "deepseek",
        "--base-url",
        "https://deepseek.test/v1/",
        "--model",
        "flash",
        "--model",
        "pro",
        "--name",
        "DeepSeek",
        "--api-key-env",
        "NINI_DEEPSEEK_KEY",
    )
    assert result.exit_code == 0, result.stdout
    path = providers_file(home)
    assert stat.S_IMODE(path.stat().st_mode) == 0o600

    doc = read_doc(home)
    assert doc["default"] == "deepseek/flash"
    provider = doc["providers"]["deepseek"]
    assert provider["base_url"] == "https://deepseek.test/v1"
    assert provider["name"] == "DeepSeek"
    assert provider["api_key_env"] == "NINI_DEEPSEEK_KEY"
    assert [m["id"] for m in provider["models"]] == ["flash", "pro"]


def test_add_is_idempotent_by_id(home: Path) -> None:
    invoke("provider", "add", "p", "--base-url", "https://one.test/v1", "--model", "a")
    result = invoke("provider", "add", "p", "--base-url", "https://two.test/v1", "--model", "b")
    assert result.exit_code == 0
    doc = read_doc(home)
    assert list(doc["providers"]) == ["p"]
    assert doc["providers"]["p"]["base_url"] == "https://two.test/v1"
    assert [m["id"] for m in doc["providers"]["p"]["models"]] == ["b"]


def test_add_rejects_bad_id(home: Path) -> None:
    result = invoke("provider", "add", ".bad", "--base-url", "https://x.test", "--model", "m")
    assert result.exit_code == 2
    assert "不合法" in result.stderr


def test_add_rejects_bad_url(home: Path) -> None:
    result = invoke("provider", "add", "p", "--base-url", "ftp://x.test", "--model", "m")
    assert result.exit_code == 2


def test_add_requires_model(home: Path) -> None:
    result = invoke("provider", "add", "p", "--base-url", "https://x.test")
    assert result.exit_code == 2
    assert "--model" in result.stderr


def test_add_api_key_requires_store_key(home: Path) -> None:
    result = invoke(
        "provider",
        "add",
        "p",
        "--base-url",
        "https://x.test",
        "--model",
        "m",
        "--api-key",
        FAKE_KEY,
    )
    assert result.exit_code == 2
    assert "--store-key" in result.stderr
    assert not providers_file(home).exists()


def test_add_store_key_writes_but_prints_masked(home: Path) -> None:
    result = invoke(
        "provider",
        "add",
        "p",
        "--base-url",
        "https://x.test",
        "--model",
        "m",
        "--store-key",
        "--api-key",
        FAKE_KEY,
    )
    assert result.exit_code == 0
    assert FAKE_KEY not in result.stdout
    assert "sk-t…" in result.stdout
    assert read_doc(home)["providers"]["p"]["api_key"] == FAKE_KEY


def test_rm_removes_provider_and_clears_default(home: Path) -> None:
    invoke("provider", "add", "p", "--base-url", "https://x.test", "--model", "m")
    result = invoke("provider", "rm", "p")
    assert result.exit_code == 0
    doc = read_doc(home)
    assert doc["providers"] == {}
    assert doc["default"] is None
    assert "未配置真实模型" in result.stdout


def test_rm_unknown_provider_exits_1(home: Path) -> None:
    result = invoke("provider", "rm", "ghost")
    assert result.exit_code == 1
    assert "不存在" in result.stderr


def test_use_sets_default(home: Path) -> None:
    invoke("provider", "add", "p", "--base-url", "https://x.test", "--model", "m")
    result = invoke("provider", "use", "p/m")
    assert result.exit_code == 0
    assert read_doc(home)["default"] == "p/m"
    assert "重启 nini service" in result.stdout


def test_use_unknown_provider_exits_1(home: Path) -> None:
    result = invoke("provider", "use", "ghost/m")
    assert result.exit_code == 1
    assert "不存在" in result.stderr


def test_use_warns_about_unlisted_model(home: Path) -> None:
    invoke("provider", "add", "p", "--base-url", "https://x.test", "--model", "m")
    result = invoke("provider", "use", "p/other#high")
    assert result.exit_code == 0
    assert "透传" in result.stdout
    assert read_doc(home)["default"] == "p/other#high"


# --------------------------------------------------------------------------- #
# provider import
# --------------------------------------------------------------------------- #


def test_import_opencode_creates_and_never_writes_key(home: Path) -> None:
    import_path = write_opencode(home)
    result = invoke("provider", "import", "opencode", "--config", str(import_path))
    assert result.exit_code == 0, result.stdout
    assert "2 新增 / 0 更新 / 1 跳过" in result.stdout
    assert FAKE_KEY not in result.stdout
    assert "sk-t…" in result.stdout

    raw = providers_file(home).read_text(encoding="utf-8")
    assert FAKE_KEY not in raw
    doc = json.loads(raw)
    assert doc["providers"]["deepseek-mainland"]["api_key_env"] == "NINI_DEEPSEEK_MAINLAND_KEY"
    assert doc["providers"]["glm-mainland"]["models"][0]["id"] == "glm-5.3"


def test_import_opencode_second_run_is_zero_new(home: Path) -> None:
    import_path = write_opencode(home)
    invoke("provider", "import", "opencode", "--config", str(import_path))
    result = invoke("provider", "import", "opencode", "--config", str(import_path))
    assert result.exit_code == 0
    assert "0 新增 / 2 更新" in result.stdout


def test_import_opencode_store_key_opt_in(home: Path) -> None:
    import_path = write_opencode(home)
    result = invoke("provider", "import", "opencode", "--config", str(import_path), "--store-key")
    assert result.exit_code == 0
    assert FAKE_KEY not in result.stdout
    doc = read_doc(home)
    assert doc["providers"]["deepseek-mainland"]["api_key"] == FAKE_KEY
    assert "明文" in result.stdout


def test_import_opencode_json_output(home: Path) -> None:
    import_path = write_opencode(home)
    result = invoke("provider", "import", "opencode", "--config", str(import_path), "--json")
    assert result.exit_code == 0
    payload = json.loads(result.stdout)
    assert sorted(payload["imported"]) == ["deepseek-mainland", "glm-mainland"]
    assert payload["skipped"] == ["no-url"]
    assert FAKE_KEY not in result.stdout


def test_import_opencode_missing_config_warns(home: Path) -> None:
    result = invoke("provider", "import", "opencode", "--config", str(home / "nope.json"))
    assert result.exit_code == 0
    assert "未找到 opencode 配置" in result.stdout
    assert not providers_file(home).exists()


def test_import_ccswitch_creates_then_updates(home: Path) -> None:
    db = write_ccswitch(home)
    first = invoke("provider", "import", "ccswitch", "--db", str(db))
    assert first.exit_code == 0, first.stdout
    assert "1 新增 / 0 更新" in first.stdout
    assert "claude" not in first.stdout
    assert FAKE_KEY not in first.stdout

    second = invoke("provider", "import", "ccswitch", "--db", str(db))
    assert "0 新增 / 1 更新" in second.stdout
    assert read_doc(home)["providers"]["glm-mainland"]["source"] == "ccswitch"


def test_import_ccswitch_missing_db_warns(home: Path) -> None:
    result = invoke("provider", "import", "ccswitch", "--db", str(home / "nope.db"))
    assert result.exit_code == 0
    assert "未找到 cc-switch 数据库" in result.stdout


# --------------------------------------------------------------------------- #
# model ls / use
# --------------------------------------------------------------------------- #


def test_model_ls_empty_home(home: Path) -> None:
    result = invoke("model", "ls")
    assert result.exit_code == 0
    assert "未配置真实模型" in result.stdout


def test_model_ls_lists_every_model(home: Path) -> None:
    import_path = write_opencode(home)
    invoke("provider", "import", "opencode", "--config", str(import_path))
    invoke("model", "use", "glm-mainland/glm-5.3")

    result = invoke("model", "ls")
    assert result.exit_code == 0
    assert "deepseek-mainland/deepseek-flash" in result.stdout
    assert "1000000" in result.stdout
    assert "GLM-5.3" in result.stdout
    assert "deepseek-mainland/deepseek-flash" in result.stdout


def test_model_ls_filters_by_provider(home: Path) -> None:
    import_path = write_opencode(home)
    invoke("provider", "import", "opencode", "--config", str(import_path))
    result = invoke("model", "ls", "glm-mainland")
    assert result.exit_code == 0
    assert "glm-mainland/glm-5.3" in result.stdout
    assert "deepseek-mainland/deepseek-flash" not in result.stdout


def test_model_ls_unknown_provider_exits_1(home: Path) -> None:
    result = invoke("model", "ls", "ghost")
    assert result.exit_code == 1


def test_model_ls_json(home: Path) -> None:
    invoke("provider", "add", "p", "--base-url", "https://x.test", "--model", "m")
    result = invoke("model", "ls", "--json")
    assert result.exit_code == 0
    payload = json.loads(result.stdout)
    assert payload["default"] == "p/m"
    assert payload["models"][0]["ref"] == "p/m"


def test_model_use_sets_default(home: Path) -> None:
    import_path = write_opencode(home)
    invoke("provider", "import", "opencode", "--config", str(import_path))
    result = invoke("model", "use", "deepseek-mainland/deepseek-flash")
    assert result.exit_code == 0
    assert read_doc(home)["default"] == "deepseek-mainland/deepseek-flash"


def test_broken_providers_file_is_reported(home: Path) -> None:
    providers_file(home).write_text("{broken", encoding="utf-8")
    result = invoke("provider", "ls")
    assert result.exit_code == 2
    assert "not valid JSON" in result.stderr
