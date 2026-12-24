"""``nini_core.providers``: catalog I/O, resolution order and the two importers.

Every key in here is fake (``sk-test-*``); the real importers are exercised by
pointing them at fixtures, never at the user's live config.
"""

from __future__ import annotations

import json
import sqlite3
import stat
from pathlib import Path

import pytest
from nini_core import providers
from nini_core.providers import (
    ModelSpec,
    Provider,
    ProviderConfigError,
    ProvidersConfig,
    import_from_ccswitch,
    import_from_opencode,
    load,
    mask_key,
    models_from_payload,
    normalize_base_url,
    preset_for_base_url,
    provider_api_key,
    provider_presets,
    resolve_default,
    save,
    slugify_provider_id,
    split_model_ref,
    suggest_key_env,
    upsert_provider,
    validate_provider_id,
)

OPENCODE_DOC = {
    "provider": {
        "deepseek-mainland": {
            "npm": "@ai-sdk/openai-compatible",
            "options": {"baseURL": "https://example.test/v1", "apiKey": "sk-test-opencode-1234"},
            "models": {
                "deepseek-flash": {
                    "name": "DeepSeek V4.1 Flash",
                    "reasoning": True,
                    "limit": {"context": 1000000, "output": 384000},
                },
                "bare-model": {},
            },
        },
        "no-url": {"options": {"apiKey": "sk-test-x"}, "models": {}},
        "empty-models": {"options": {"baseURL": "https://empty.test/v1"}},
    }
}


def write_json(path: Path, payload: object) -> Path:
    path.write_text(json.dumps(payload), encoding="utf-8")
    return path


def make_config() -> ProvidersConfig:
    return ProvidersConfig(
        default="mainland/flash",
        providers={
            "mainland": Provider(
                id="mainland",
                name="Mainland",
                base_url="https://a.test/v1",
                api_key_env="NINI_MAINLAND_KEY",
                models=[ModelSpec(id="flash", name="Flash", context=1000, output=100)],
                source="manual",
            )
        },
    )


# --------------------------------------------------------------------------- #
# save / load
# --------------------------------------------------------------------------- #


def test_load_missing_file_is_empty(tmp_path: Path) -> None:
    config = load(tmp_path / "providers.json")
    assert config.providers == {}
    assert config.default is None
    assert config.source is None


def test_save_roundtrip_and_mode(tmp_path: Path) -> None:
    path = save(make_config(), tmp_path / "nested" / "providers.json")
    assert path.exists()
    assert stat.S_IMODE(path.stat().st_mode) == 0o600

    reloaded = load(path)
    assert reloaded.default == "mainland/flash"
    provider = reloaded.providers["mainland"]
    assert provider.base_url == "https://a.test/v1"
    assert provider.api_key_env == "NINI_MAINLAND_KEY"
    assert provider.models[0].context == 1000


def test_save_is_atomic_leaves_no_tmp_files(tmp_path: Path) -> None:
    target = tmp_path / "providers.json"
    save(make_config(), target)
    save(make_config(), target)
    assert [p.name for p in tmp_path.iterdir() if p.name.startswith(".providers.")] == []


def test_load_honours_nini_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    save(make_config())
    assert (tmp_path / "providers.json").exists()
    assert load().default == "mainland/flash"


def test_load_rejects_bad_json(tmp_path: Path) -> None:
    path = tmp_path / "providers.json"
    path.write_text("{not json", encoding="utf-8")
    with pytest.raises(ProviderConfigError, match="not valid JSON"):
        load(path)


def test_load_rejects_non_object_providers(tmp_path: Path) -> None:
    path = write_json(tmp_path / "providers.json", {"providers": ["mainland"]})
    with pytest.raises(ProviderConfigError, match="providers"):
        load(path)


def test_load_accepts_models_as_object(tmp_path: Path) -> None:
    path = write_json(
        tmp_path / "providers.json",
        {"providers": {"x": {"models": {"m1": {"name": "M1", "context": 10}}}}},
    )
    config = load(path)
    assert config.providers["x"].models == [ModelSpec(id="m1", name="M1", context=10)]


# --------------------------------------------------------------------------- #
# resolution
# --------------------------------------------------------------------------- #


def test_resolve_env_wins_over_file() -> None:
    resolved = resolve_default(
        make_config(),
        {"NINI_BASE_URL": "https://env.test/v1", "NINI_API_KEY": "sk-env", "NINI_MODEL": "envm"},
    )
    assert resolved is not None
    assert resolved.source == "env"
    assert (resolved.base_url, resolved.api_key, resolved.model) == (
        "https://env.test/v1",
        "sk-env",
        "envm",
    )


def test_resolve_partial_env_still_wins() -> None:
    resolved = resolve_default(make_config(), {"NINI_MODEL": "only-model"})
    assert resolved is not None
    assert resolved.source == "env"
    assert resolved.model == "only-model"
    assert resolved.base_url is None


def test_resolve_uses_file_and_expands_key_env() -> None:
    resolved = resolve_default(make_config(), {"NINI_MAINLAND_KEY": "sk-from-env"})
    assert resolved is not None
    assert resolved.source == "file"
    assert resolved.provider_id == "mainland"
    assert resolved.model == "flash"
    assert resolved.base_url == "https://a.test/v1"
    assert resolved.api_key == "sk-from-env"


def test_resolve_file_without_key_env_value_yields_none_key() -> None:
    resolved = resolve_default(make_config(), {})
    assert resolved is not None
    assert resolved.api_key is None
    assert resolved.source == "file"


def test_resolve_inline_key_beats_env_reference() -> None:
    config = ProvidersConfig(
        default="p/m",
        providers={"p": Provider(id="p", base_url="https://p.test", api_key="sk-inline")},
    )
    resolved = resolve_default(config, {"NINI_P_KEY": "sk-env"})
    assert resolved is not None
    assert resolved.api_key == "sk-inline"


def test_resolve_returns_none_without_default() -> None:
    assert resolve_default(ProvidersConfig(), {}) is None
    assert resolve_default(ProvidersConfig(), {"NINI_MODEL": ""}) is None


def test_resolve_unknown_provider_raises() -> None:
    config = ProvidersConfig(default="ghost/m1")
    with pytest.raises(ProviderConfigError, match="unknown provider"):
        resolve_default(config, {})


def test_resolve_passes_variant_through() -> None:
    config = ProvidersConfig(
        default="mainland/flash#high",
        providers={"mainland": Provider(id="mainland", base_url="https://a.test")},
    )
    resolved = resolve_default(config, {})
    assert resolved is not None
    assert resolved.model == "flash#high"


def test_split_model_ref_rejects_bare_model() -> None:
    assert split_model_ref("a/b") == ("a", "b")
    with pytest.raises(ProviderConfigError, match="provider/model"):
        split_model_ref("just-a-model")


def test_mask_key_never_leaks() -> None:
    assert mask_key("sk-test-abcd") == "sk-t…"
    assert mask_key("ab") == "ab…"
    assert mask_key("") == "-"
    assert mask_key(None) == "-"


# --------------------------------------------------------------------------- #
# upsert
# --------------------------------------------------------------------------- #


def test_upsert_creates_then_updates_by_id() -> None:
    config = ProvidersConfig()
    assert upsert_provider(config, Provider(id="p", base_url="https://one.test")) is True
    assert (
        upsert_provider(
            config,
            Provider(id="p", base_url="https://two.test", models=[ModelSpec(id="m")]),
        )
        is False
    )
    assert list(config.providers) == ["p"]
    assert config.providers["p"].base_url == "https://two.test"
    assert [m.id for m in config.providers["p"].models] == ["m"]


def test_upsert_none_does_not_erase_existing_key() -> None:
    config = ProvidersConfig(
        providers={"p": Provider(id="p", api_key="sk-keep", api_key_env="NINI_P_KEY")}
    )
    upsert_provider(config, Provider(id="p", base_url="https://new.test"))
    assert config.providers["p"].api_key == "sk-keep"
    assert config.providers["p"].api_key_env == "NINI_P_KEY"


# --------------------------------------------------------------------------- #
# import: opencode
# --------------------------------------------------------------------------- #


def test_import_opencode_imports_models_and_suggests_env(tmp_path: Path) -> None:
    opencode = write_json(tmp_path / "opencode.json", OPENCODE_DOC)
    config = ProvidersConfig()
    report = import_from_opencode(config, opencode)

    assert report.imported == ["deepseek-mainland", "empty-models"]
    assert report.skipped == ["no-url"]
    assert report.models == 2  # both from deepseek-mainland; empty-models has none
    provider = config.providers["deepseek-mainland"]
    assert provider.base_url == "https://example.test/v1"
    assert provider.api_key is None
    assert provider.api_key_env == "NINI_DEEPSEEK_MAINLAND_KEY"
    assert provider.source == "opencode"
    flash = provider.models[0]
    assert (flash.id, flash.name, flash.context, flash.output, flash.reasoning) == (
        "deepseek-flash",
        "DeepSeek V4.1 Flash",
        1000000,
        384000,
        True,
    )
    assert provider.models[1].name == "bare-model"
    assert provider.models[1].reasoning is False


def test_import_opencode_warnings_mask_the_key(tmp_path: Path) -> None:
    opencode = write_json(tmp_path / "opencode.json", OPENCODE_DOC)
    report = import_from_opencode(ProvidersConfig(), opencode)
    text = "\n".join(report.warnings)
    assert "sk-t…" in text
    assert "sk-test-opencode-1234" not in text


def test_import_opencode_is_idempotent(tmp_path: Path) -> None:
    opencode = write_json(tmp_path / "opencode.json", OPENCODE_DOC)
    config = ProvidersConfig()
    first = import_from_opencode(config, opencode)
    second = import_from_opencode(config, opencode)
    assert first.imported and not first.updated
    assert second.imported == []
    assert sorted(second.updated) == sorted(first.imported)
    assert len(config.providers) == 2


def test_import_opencode_store_key_opt_in(tmp_path: Path) -> None:
    opencode = write_json(tmp_path / "opencode.json", OPENCODE_DOC)
    config = ProvidersConfig()
    report = import_from_opencode(config, opencode, store_key=True)
    provider = config.providers["deepseek-mainland"]
    assert provider.api_key == "sk-test-opencode-1234"
    assert provider.api_key_env is None
    assert any("明文" in warning for warning in report.warnings)
    assert "sk-test-opencode-1234" not in "\n".join(report.warnings)


def test_import_opencode_reads_env_reference(tmp_path: Path) -> None:
    opencode = write_json(
        tmp_path / "opencode.json",
        {"provider": {"p": {"options": {"baseURL": "https://p.test", "apiKey": "{env:MY_KEY}"}}}},
    )
    config = ProvidersConfig()
    import_from_opencode(config, opencode)
    assert config.providers["p"].api_key_env == "MY_KEY"
    assert config.providers["p"].api_key is None


def test_import_opencode_missing_file_reports_warning(tmp_path: Path) -> None:
    report = import_from_opencode(ProvidersConfig(), tmp_path / "nope.json")
    assert report.changed == 0
    assert any("未找到 opencode 配置" in warning for warning in report.warnings)


def test_import_opencode_rejects_non_object(tmp_path: Path) -> None:
    path = write_json(tmp_path / "opencode.json", ["nope"])
    report = import_from_opencode(ProvidersConfig(), path)
    assert report.changed == 0
    assert report.warnings


# --------------------------------------------------------------------------- #
# import: cc-switch
# --------------------------------------------------------------------------- #

CCSWITCH_SCHEMA = """
create table providers (
    id text not null,
    app_type text not null,
    name text not null,
    settings_config text not null,
    is_current boolean not null default 0,
    sort_index integer,
    primary key (id, app_type)
)
"""


def make_ccswitch(tmp_path: Path, rows: list[tuple[str, str, str, str]]) -> Path:
    db = tmp_path / "cc-switch.db"
    connection = sqlite3.connect(db)
    connection.execute(CCSWITCH_SCHEMA)
    connection.executemany(
        "insert into providers (id, name, app_type, settings_config) values (?, ?, ?, ?)", rows
    )
    connection.commit()
    connection.close()
    return db


def test_import_ccswitch_reads_opencode_rows_only(tmp_path: Path) -> None:
    blob = {
        "npm": "@ai-sdk/openai-compatible",
        "name": "GLM-mainland",
        "options": {"baseURL": "https://glm.test/v1", "apiKey": "sk-test-ccswitch"},
        "models": {"glm-5.3": {"name": "GLM-5.3", "reasoning": True}},
    }
    db = make_ccswitch(
        tmp_path,
        [
            ("glm-mainland", "GLM-mainland", "opencode", json.dumps(blob)),
            ("claude", "Claude", "claude", "{}"),
        ],
    )
    config = ProvidersConfig()
    report = import_from_ccswitch(config, db)

    assert report.imported == ["glm-mainland"]
    assert config.providers["glm-mainland"].name == "GLM-mainland"
    assert config.providers["glm-mainland"].base_url == "https://glm.test/v1"
    assert config.providers["glm-mainland"].api_key_env == "NINI_GLM_MAINLAND_KEY"
    assert config.providers["glm-mainland"].models[0].reasoning is True
    assert "claude" not in config.providers


def test_import_ccswitch_is_idempotent_and_writes_nothing(tmp_path: Path) -> None:
    blob = {"options": {"baseURL": "https://x.test/v1"}, "models": {}}
    db = make_ccswitch(tmp_path, [("x", "X", "opencode", json.dumps(blob))])
    before = db.read_bytes()
    config = ProvidersConfig()
    first = import_from_ccswitch(config, db)
    second = import_from_ccswitch(config, db)
    assert first.imported == ["x"]
    assert second.imported == [] and second.updated == ["x"]
    assert db.read_bytes() == before  # read-only: the sqlite file is untouched


def test_import_ccswitch_skips_broken_json_and_missing_url(tmp_path: Path) -> None:
    db = make_ccswitch(
        tmp_path,
        [
            ("broken", "Broken", "opencode", "{not json"),
            ("no-url", "NoURL", "opencode", json.dumps({"models": {}})),
        ],
    )
    report = import_from_ccswitch(ProvidersConfig(), db)
    assert sorted(report.skipped) == ["broken", "no-url"]
    assert len(report.warnings) == 2


def test_import_ccswitch_missing_db_reports_warning(tmp_path: Path) -> None:
    report = import_from_ccswitch(ProvidersConfig(), tmp_path / "missing.db")
    assert report.changed == 0
    assert any("未找到 cc-switch" in warning for warning in report.warnings)


# --------------------------------------------------------------------------- #
# helpers
# --------------------------------------------------------------------------- #


def test_suggest_key_env_slugifies() -> None:
    assert suggest_key_env("deepseek-mainland") == "NINI_DEEPSEEK_MAINLAND_KEY"
    assert suggest_key_env("z.ai/glm v5") == "NINI_Z_AI_GLM_V5_KEY"


def test_provider_model_lookup_ignores_variant() -> None:
    provider = Provider(id="p", models=[ModelSpec(id="m")])
    assert provider.model("m#high") is not None
    assert provider.model("other") is None


def test_config_to_dict_masks_when_asked() -> None:
    config = ProvidersConfig(providers={"p": Provider(id="p", api_key="sk-secret-value")})
    assert config.to_dict(mask_secrets=True)["providers"]["p"]["api_key"] == "sk-s…"
    assert config.to_dict()["providers"]["p"]["api_key"] == "sk-secret-value"


def test_total_models_counts_every_provider() -> None:
    config = ProvidersConfig(
        providers={
            "a": Provider(id="a", models=[ModelSpec(id="1"), ModelSpec(id="2")]),
            "b": Provider(id="b"),
        }
    )
    assert config.total_models() == 2
    assert providers.PROVIDERS_FILE == "providers.json"


# --------------------------------------------------------------------------- #
# validation helpers added for the provider-admin API (contract §26)
# --------------------------------------------------------------------------- #


def test_normalize_base_url_strips_trailing_slash_only() -> None:
    assert normalize_base_url(" https://api.test/v1/ ") == "https://api.test/v1"
    assert normalize_base_url("http://127.0.0.1:11434/v1") == "http://127.0.0.1:11434/v1"
    assert normalize_base_url("https://gw.test/openai/v1///") == "https://gw.test/openai/v1"


@pytest.mark.parametrize(
    "bad", ["", "api.test/v1", "ftp://api.test/v1", "https:///v1", "https://a.test/v1?x=1"]
)
def test_normalize_base_url_rejects_non_http(bad: str) -> None:
    with pytest.raises(ProviderConfigError):
        normalize_base_url(bad)


def test_slugify_and_validate_provider_id() -> None:
    assert slugify_provider_id("My Gateway") == "my-gateway"
    assert slugify_provider_id("智谱 GLM") == "glm"
    assert slugify_provider_id("!!!") == ""
    assert slugify_provider_id("123") == "p-123"
    assert validate_provider_id("my-gateway") == "my-gateway"
    with pytest.raises(ProviderConfigError):
        validate_provider_id("-bad")


def test_presets_have_no_keys_and_cover_the_built_in_vendors() -> None:
    presets = provider_presets()
    assert [preset["id"] for preset in presets] == [
        "openai",
        "deepseek",
        "zhipu",
        "siliconflow",
        "openrouter",
        "jojo",
        "ollama",
    ]
    for preset in presets:
        assert "api_key" not in preset
        assert preset["base_url"].startswith(("http://", "https://"))
        assert not preset["base_url"].endswith("/")
    assert {preset["id"]: preset["api_key_required"] for preset in presets}["ollama"] is False


def test_presets_are_copies_and_match_normalised_urls() -> None:
    first = provider_presets()
    first[0]["name"] = "mutated"
    assert provider_presets()[0]["name"] == "OpenAI"
    assert preset_for_base_url("https://api.openai.com/v1/")["id"] == "openai"
    assert preset_for_base_url("https://not-a-preset.test/v1") is None


def test_models_from_payload_accepts_objects_and_strings() -> None:
    models = models_from_payload([{"id": "m1", "context": 100}, "m2"])
    assert models == [ModelSpec(id="m1", name="m1", context=100), ModelSpec(id="m2", name="m2")]
    with pytest.raises(ProviderConfigError):
        models_from_payload("m1")


def test_enabled_roundtrip_and_import_preserves_it(tmp_path: Path) -> None:
    config = ProvidersConfig(
        providers={"p": Provider(id="p", base_url="https://p.test", enabled=False)}
    )
    path = save(config, tmp_path / "providers.json")
    assert load(path).providers["p"].enabled is False
    # Imports never carry `enabled`; they must not silently re-enable the row.
    upsert_provider(config, Provider(id="p", base_url="https://new.test"))
    assert config.providers["p"].enabled is False
    upsert_provider(config, Provider(id="p", enabled=True))
    assert config.providers["p"].enabled is True
    assert "enabled" not in Provider(id="q").to_dict()


def test_provider_api_key_prefers_the_stored_key() -> None:
    inline = Provider(id="p", api_key="sk-inline", api_key_env="NINI_P_KEY")
    assert provider_api_key(inline, {"NINI_P_KEY": "sk-env"}) == "sk-inline"
    env_only = Provider(id="p", api_key_env="NINI_P_KEY")
    assert provider_api_key(env_only, {"NINI_P_KEY": "sk-env"}) == "sk-env"
    assert provider_api_key(env_only, {}) is None


# --------------------------------------------------------------------------- #
# ADR-0010: `supports.mid_system_message` (unverified = off)
# --------------------------------------------------------------------------- #


def test_mid_system_message_defaults_to_off_when_never_recorded() -> None:
    provider = Provider(id="p", models=[ModelSpec(id="m")])
    assert provider.supports_mid_system_message("m") is False
    assert provider.supports_mid_system_message() is False
    assert "supports" not in Provider(id="p").to_dict()
    assert "supports" not in ModelSpec(id="m").to_dict()


def test_mid_system_message_parses_provider_and_model_level(tmp_path: Path) -> None:
    path = write_json(
        tmp_path / "providers.json",
        {
            "default": "p/plain",
            "providers": {
                "p": {
                    "base_url": "https://p.test/v1",
                    "supports": {"mid_system_message": True},
                    "models": [
                        {"id": "plain"},
                        {"id": "no-mid", "supports": {"mid_system_message": False}},
                        {"id": "unverified", "supports": {"mid_system_message": None}},
                    ],
                },
                "q": {
                    "base_url": "https://q.test/v1",
                    "models": [{"id": "m"}],
                },
            },
        },
    )
    config = load(path)
    provider = config.providers["p"]
    assert provider.mid_system_message is True
    assert provider.supports_mid_system_message() is True
    assert provider.supports_mid_system_message("plain") is True, "inherits the provider flag"
    assert provider.supports_mid_system_message("no-mid") is False, "model override wins"
    assert provider.supports_mid_system_message("unverified") is True, (
        "a model-level null means 'not specified': it inherits the provider flag"
    )
    # A provider that never recorded it is unverified even when a model says True.
    assert config.providers["q"].supports_mid_system_message("m") is False

    # Round-trip: the flag is written back in the same `supports` shape.
    assert provider.to_dict()["supports"] == {"mid_system_message": True}
    assert provider.models[1].to_dict()["supports"] == {"mid_system_message": False}
    assert "supports" not in config.providers["q"].to_dict()


def test_mid_system_message_rejects_a_non_boolean(tmp_path: Path) -> None:
    path = write_json(
        tmp_path / "providers.json",
        {
            "providers": {
                "p": {
                    "base_url": "https://p.test/v1",
                    "supports": {"mid_system_message": "yes"},
                    "models": [],
                }
            }
        },
    )
    with pytest.raises(ProviderConfigError):
        load(path)
    bad_block = write_json(
        tmp_path / "bad.json",
        {"providers": {"p": {"base_url": "https://p.test/v1", "supports": True}}},
    )
    with pytest.raises(ProviderConfigError):
        load(bad_block)


def test_resolve_default_carries_the_verified_flag() -> None:
    config = ProvidersConfig(
        default="p/m",
        providers={
            "p": Provider(
                id="p",
                base_url="https://p.test/v1",
                models=[ModelSpec(id="m")],
                mid_system_message=True,
            ),
            "q": Provider(id="q", base_url="https://q.test/v1", models=[ModelSpec(id="m")]),
        },
    )
    assert resolve_default(config, {}).mid_system_message is True
    config.default = "q/m"
    assert resolve_default(config, {}).mid_system_message is False
    # Env configuration has no catalogue entry, so it is never assumed capable.
    resolved = resolve_default(config, {"NINI_BASE_URL": "https://env.test/v1"})
    assert resolved is not None and resolved.mid_system_message is False


def test_upsert_preserves_the_verified_flag() -> None:
    config = ProvidersConfig(
        providers={"p": Provider(id="p", base_url="https://p.test", mid_system_message=True)}
    )
    upsert_provider(config, Provider(id="p", base_url="https://new.test"))
    assert config.providers["p"].mid_system_message is True, "an import must not reset it"
    upsert_provider(config, Provider(id="p", mid_system_message=False))
    assert config.providers["p"].mid_system_message is False, "explicit False wins"
    upsert_provider(config, Provider(id="p", mid_system_message=True))
    assert config.providers["p"].mid_system_message is True
