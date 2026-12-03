"""``nini provider`` / ``nini model`` — the model catalog in ``~/.nini/providers.json``.

Every command here is local: it edits the file directly (no running service
required) so a user can configure a model before the daemon ever starts. The
only network-free imports are ``import opencode`` and ``import ccswitch``, which
read the other tool's config **read-only** and merge it into Nini's own file.

Resolution order at runtime is still ``NINI_*`` env > providers.json > echo;
``provider ls`` says so explicitly so nobody mistakes the echo demo for a model.
"""

from __future__ import annotations

import json
import os
import re
from typing import Annotated, Any

import typer
from nini_core import providers as catalog

from nini_cli import ui
from nini_cli.i18n import t

ECHO_NOTICE = "未配置真实模型，nini 当前使用 echo 演示模型"


def echo_notice() -> str:
    """``nini provider ls`` / ``model`` footer: "this is the echo demo"."""
    return t("cli.provider.echoNotice")


app = typer.Typer(
    help="管理模型 provider（~/.nini/providers.json）。",
    no_args_is_help=True,
    add_completion=False,
    rich_markup_mode=None,
)
model_app = typer.Typer(
    help="列出 / 切换模型（provider/model）。",
    no_args_is_help=True,
    add_completion=False,
    rich_markup_mode=None,
)
import_app = typer.Typer(
    help="从其他工具导入 provider（只读源文件 / 数据库）。",
    no_args_is_help=True,
    add_completion=False,
    rich_markup_mode=None,
)
app.add_typer(import_app, name="import")

ENV_VARS = (catalog.ENV_BASE_URL, catalog.ENV_API_KEY, catalog.ENV_MODEL)
ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def _fail(message: str, code: int = 2) -> typer.Exit:
    ui.error(message)
    return typer.Exit(code)


def _load() -> catalog.ProvidersConfig:
    try:
        return catalog.load()
    except catalog.ProviderConfigError as exc:
        raise _fail(str(exc)) from exc


def _save(config: catalog.ProvidersConfig) -> str:
    try:
        return str(catalog.save(config))
    except (catalog.ProviderConfigError, OSError) as exc:
        raise _fail(f"无法写入 providers.json：{exc}", 1) from exc


def _emit_json(payload: dict[str, Any]) -> None:
    ui.write(json.dumps(payload, indent=2, ensure_ascii=False) + "\n")


def _key_cell(provider: catalog.Provider) -> str:
    if provider.api_key:
        return catalog.mask_key(provider.api_key)
    if provider.api_key_env:
        state = "set" if os.environ.get(provider.api_key_env) else "unset"
        return f"env:{provider.api_key_env} ({state})"
    return "-"


def _env_override() -> dict[str, str]:
    return {name: os.environ[name] for name in ENV_VARS if os.environ.get(name)}


def _default_provider(config: catalog.ProvidersConfig) -> str | None:
    if not config.default:
        return None
    try:
        return catalog.split_model_ref(config.default)[0]
    except catalog.ProviderConfigError:
        return None


@app.command("ls")
def ls(
    json_out: Annotated[bool, typer.Option("--json", help="以 JSON 输出（key 仍脱敏）。")] = False,
) -> None:
    """表格：名称 / ID / 模型数 / baseURL / key / 来源 / 默认。"""
    config = _load()
    path = str(config.source or catalog.providers_path())
    if json_out:
        payload = config.to_dict(mask_secrets=True)
        payload.update({"path": path, "env_override": sorted(_env_override())})
        _emit_json(payload)
        return

    if not config.providers:
        ui.line(echo_notice())
        ui.line("hint: nini provider import opencode（或 nini provider add ...）", style="dim")
        return

    default_provider = _default_provider(config)
    rows = []
    for pid, provider in config.providers.items():
        mark = "*" if pid == default_provider else ""
        rows.append(
            [
                provider.name or pid,
                pid,
                str(len(provider.models)),
                provider.base_url or "-",
                _key_cell(provider),
                provider.source or "-",
                mark,
            ]
        )
    ui.table(["名称", "ID", "模型", "baseURL", "key", "来源", "默认"], rows)
    ui.line(
        f"default: {config.default}" if config.default else "default: （未设置）",
        style="dim",
    )
    override = _env_override()
    if override:
        ui.warn(
            "环境变量优先于 providers.json："
            + "、".join(f"{name}={_mask_env(name, value)}" for name, value in override.items())
        )
    ui.line(f"file: {path}", style="dim")


def _mask_env(name: str, value: str) -> str:
    return catalog.mask_key(value) if name == catalog.ENV_API_KEY else value


@app.command("add")
def add(
    provider_id: Annotated[str, typer.Argument(help="provider id，例如 deepseek-mainland")],
    base_url: Annotated[str, typer.Option("--base-url", help="OpenAI 兼容端点，例如 https://x/v1")],
    model: Annotated[
        list[str] | None, typer.Option("--model", help="模型 ID，可重复传多次")
    ] = None,
    name: Annotated[str | None, typer.Option("--name", help="展示名称")] = None,
    api_key_env: Annotated[
        str | None, typer.Option("--api-key-env", help="从哪个环境变量读取 key")
    ] = None,
    store_key: Annotated[
        bool, typer.Option("--store-key", help="把明文 key 写入 0600 的 providers.json")
    ] = False,
    api_key: Annotated[
        str | None, typer.Option("--api-key", help="明文 key（必须同时给 --store-key）")
    ] = None,
    json_out: Annotated[bool, typer.Option("--json")] = False,
) -> None:
    """新增或更新一个 provider（按 id 幂等）。"""
    if not catalog.PROVIDER_ID_RE.match(provider_id):
        raise _fail(
            f"provider id 不合法：{provider_id!r}"
            "（只允许字母、数字、'.'、'_'、'-'，且不得以符号开头）"
        )
    if not base_url.startswith(("http://", "https://")):
        raise _fail(f"--base-url 必须以 http:// 或 https:// 开头，收到 {base_url!r}")
    models = [item.strip() for item in (model or []) if item.strip()]
    if not models:
        raise _fail("至少给一个 --model")
    if api_key and not store_key:
        raise _fail("--api-key 需要同时加 --store-key（否则 key 不落盘，请改用 --api-key-env）")
    if store_key and not api_key:
        raise _fail("--store-key 需要同时给 --api-key")
    if api_key_env and not ENV_NAME_RE.match(api_key_env):
        raise _fail(f"--api-key-env 不是合法环境变量名：{api_key_env!r}")

    config = _load()
    provider = catalog.Provider(
        id=provider_id,
        name=name or provider_id,
        base_url=base_url.rstrip("/"),
        api_key=api_key,
        api_key_env=api_key_env,
        models=[catalog.ModelSpec(id=item, name=item) for item in models],
        source=catalog.SOURCE_MANUAL,
    )
    created = catalog.upsert_provider(config, provider)
    chosen_default = None
    if config.default is None:
        config.default = f"{provider_id}/{models[0]}"
        chosen_default = config.default
    path = _save(config)

    if json_out:
        _emit_json(
            {
                "created": created,
                "provider": config.providers[provider_id].to_dict()
                | {"api_key": catalog.mask_key(api_key) if api_key else None},
                "default": config.default,
                "path": path,
            }
        )
        return
    ui.ok(f"{'已添加' if created else '已更新'} provider {provider_id}（{len(models)} 个模型）")
    if chosen_default:
        ui.line(f"default → {chosen_default}")
    if api_key and store_key:
        ui.line(f"key: {catalog.mask_key(api_key)}（明文已写入 0600 文件）")
        ui.warn("明文 key 已写入 providers.json（0600）；建议改用 --api-key-env")
    if provider.api_key_env and not os.environ.get(provider.api_key_env):
        ui.warn(f"环境变量 {provider.api_key_env} 当前未设置，运行时将拿不到 key")


@app.command("rm")
def rm(
    provider_id: Annotated[str, typer.Argument(help="要删除的 provider id")],
    json_out: Annotated[bool, typer.Option("--json")] = False,
) -> None:
    """删除一个 provider；若它是默认 provider，同时清空 default。"""
    config = _load()
    if provider_id not in config.providers:
        raise _fail(f"provider 不存在：{provider_id}", 1)
    cleared = bool(config.default) and config.default.partition("/")[0] == provider_id
    del config.providers[provider_id]
    if cleared:
        config.default = None
    path = _save(config)
    if json_out:
        _emit_json({"removed": provider_id, "default": config.default, "path": path})
        return
    ui.ok(f"已删除 provider {provider_id}")
    if cleared:
        ui.warn(echo_notice())


def _use(ref: str) -> None:
    ref = ref.strip()
    try:
        provider_id, model_id = catalog.split_model_ref(ref)
    except catalog.ProviderConfigError as exc:
        raise _fail(str(exc)) from exc
    config = _load()
    provider = config.providers.get(provider_id)
    if provider is None:
        raise _fail(f"provider 不存在：{provider_id}（先用 nini provider ls 看看）", 1)
    if provider.models and provider.model(model_id) is None:
        ui.warn(f"模型 {model_id} 不在 {provider_id} 的模型清单里，仍按透传写入")
    config.default = ref
    path = _save(config)
    ui.ok(f"默认模型 → {ref}")
    ui.line(f"file: {path}", style="dim")
    ui.line("重启 nini service 后生效：nini serve --detach", style="dim")


@app.command("use")
def use(
    ref: Annotated[
        str, typer.Argument(help="provider/model，例如 deepseek-mainland/deepseek-flash")
    ],
) -> None:
    """把 provider/model 写成默认模型。"""
    _use(ref)


def _print_report(report: catalog.ImportReport, path: str | None) -> None:
    ui.ok(
        t(
            "cli.provider.imported",
            source=report.source,
            added=len(report.imported),
            updated=len(report.updated),
            skipped=len(report.skipped),
            models=report.models,
        )
    )
    if path and report.changed:
        ui.line(f"file: {path}", style="dim")
    for item in report.imported:
        ui.line(f"  + {item}", style="dim")
    for item in report.updated:
        ui.line(f"  ~ {item}", style="dim")
    for item in report.skipped:
        ui.line(f"  - {item}{t('cli.provider.skippedSuffix')}", style="dim")
    for message in report.warnings:
        ui.warn(message)
    if report.changed:
        ui.line("hint: nini model use <provider/model> 设置默认模型", style="dim")


@import_app.command("opencode")
def import_opencode(
    store_key: Annotated[
        bool, typer.Option("--store-key", help="把明文 key 写入 providers.json（默认只写 env 名）")
    ] = False,
    config: Annotated[
        str | None,
        typer.Option("--config", help="opencode.json 路径（默认 ~/.config/opencode）"),
    ] = None,
    json_out: Annotated[bool, typer.Option("--json")] = False,
) -> None:
    """从 ~/.config/opencode/opencode.json 导入 provider（只读源文件）。"""
    cfg = _load()
    report = catalog.import_from_opencode(cfg, config_path=config, store_key=store_key)
    path = _save(cfg) if report.changed else (str(cfg.source) if cfg.source else None)
    if json_out:
        _emit_json(report.to_dict() | {"path": path})
        return
    _print_report(report, path)


@import_app.command("ccswitch")
def import_ccswitch(
    store_key: Annotated[
        bool, typer.Option("--store-key", help="把明文 key 写入 providers.json（默认只写 env 名）")
    ] = False,
    db: Annotated[
        str | None, typer.Option("--db", help="cc-switch.db 路径（默认 ~/.cc-switch/cc-switch.db）")
    ] = None,
    json_out: Annotated[bool, typer.Option("--json")] = False,
) -> None:
    """从 ~/.cc-switch/cc-switch.db 导入 app_type='opencode' 的 provider（只读）。"""
    cfg = _load()
    report = catalog.import_from_ccswitch(cfg, db_path=db, store_key=store_key)
    path = _save(cfg) if report.changed else (str(cfg.source) if cfg.source else None)
    if json_out:
        _emit_json(report.to_dict() | {"path": path})
        return
    _print_report(report, path)


@model_app.command("ls")
def model_ls(
    provider: Annotated[str | None, typer.Argument(help="只看某个 provider")] = None,
    json_out: Annotated[bool, typer.Option("--json")] = False,
) -> None:
    """列出模型：provider/model、上下文、输出上限、是否推理。"""
    config = _load()
    if provider is not None and provider not in config.providers:
        raise _fail(f"provider 不存在：{provider}", 1)

    default_ref = config.default
    rows = []
    payload = []
    for pid, item in config.providers.items():
        if provider is not None and pid != provider:
            continue
        if not item.models:
            rows.append([f"{pid}/*", "-", "-", "-", "-", "-"])
            continue
        for model in item.models:
            ref = f"{pid}/{model.id}"
            mark = "*" if ref == default_ref else ""
            rows.append(
                [
                    ref,
                    model.name or model.id,
                    str(model.context) if model.context else "-",
                    str(model.output) if model.output else "-",
                    "yes" if model.reasoning else "-",
                    mark,
                ]
            )
            payload.append(
                {
                    "ref": ref,
                    "provider": pid,
                    "id": model.id,
                    "name": model.name,
                    "context": model.context,
                    "output": model.output,
                    "reasoning": model.reasoning,
                    "default": ref == default_ref,
                }
            )

    if json_out:
        _emit_json({"default": default_ref, "models": payload})
        return
    if not rows:
        ui.line(echo_notice())
        ui.line("hint: nini provider ls", style="dim")
        return
    ui.table(["model", "名称", "context", "output", "reasoning", "默认"], rows)
    ui.line(f"default: {default_ref or '（未设置）'}", style="dim")


@model_app.command("use")
def model_use(
    ref: Annotated[
        str, typer.Argument(help="provider/model，例如 deepseek-mainland/deepseek-flash")
    ],
) -> None:
    """切换默认模型（写 providers.json 的 default）。"""
    _use(ref)


__all__ = ["app", "model_app"]
