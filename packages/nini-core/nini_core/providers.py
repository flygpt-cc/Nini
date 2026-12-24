"""Provider catalog: ``~/.nini/providers.json`` plus imports from other tools.

The service used to answer "which model am I talking to?" from three environment
variables (``NINI_BASE_URL`` / ``NINI_API_KEY`` / ``NINI_MODEL``). That is fine
for CI but useless for a desktop app, where a user with four endpoints wants to
pick one from a list. This module adds exactly one layer in front of it:

    environment  >  providers.json  >  None (caller falls back to echo)

The file is a single JSON document (mode ``0600`` because it may hold a key)::

    {
      "default": "deepseek-mainland/deepseek-flash",
      "providers": {
        "deepseek-mainland": {
          "name": "DeepSeek (mainland)",
          "base_url": "https://nag.lumosolo.com/v1",
          "api_key_env": "NINI_DEEPSEEK_MAINLAND_KEY",
          "models": [{"id": "deepseek-flash", "context": 1000000,
                      "output": 384000, "reasoning": true}]
        }
      }
    }

Model references use the same ``provider/model`` syntax as opencode (a trailing
``#variant`` is passed through untouched in V1). Keys are never logged and never
printed in full: :func:`mask_key` keeps the first four characters and nothing
else.

Importing is deliberately not a read-modify-write of the other tool's files:
opencode's JSON is only read, cc-switch's sqlite is opened with ``mode=ro``, and
``providers.json`` is written atomically.
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import tempfile
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit

ENV_BASE_URL = "NINI_BASE_URL"
ENV_API_KEY = "NINI_API_KEY"
ENV_MODEL = "NINI_MODEL"
ENV_HOME = "NINI_HOME"

PROVIDERS_FILE = "providers.json"
OPENCODE_CONFIG = Path("~/.config/opencode/opencode.json")
CCSWITCH_DB = Path("~/.cc-switch/cc-switch.db")

PROVIDER_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
SOURCE_OPENCODE = "opencode"
SOURCE_CCSWITCH = "ccswitch"
SOURCE_MANUAL = "manual"

#: Built-in presets (contract §26). They carry a ``base_url`` and a few model
#: suggestions, **never** a key: the user brings their own and the API answers
#: ``key_required`` when a hosted preset is added without one.
PRESETS: tuple[dict[str, Any], ...] = (
    {
        "id": "openai",
        "name": "OpenAI",
        "base_url": "https://api.openai.com/v1",
        "api_key_required": True,
        "notes": "官方端点，OpenAI 兼容",
        "models": [
            {"id": "gpt-5", "name": "GPT-5"},
            {"id": "gpt-5-mini", "name": "GPT-5 mini"},
        ],
    },
    {
        "id": "deepseek",
        "name": "DeepSeek",
        "base_url": "https://api.deepseek.com/v1",
        "api_key_required": True,
        "notes": "便宜，工具调用可用",
        "models": [
            {"id": "deepseek-chat", "name": "DeepSeek Chat"},
            {"id": "deepseek-reasoner", "name": "DeepSeek Reasoner"},
        ],
    },
    {
        "id": "zhipu",
        "name": "智谱 GLM",
        "base_url": "https://open.bigmodel.cn/api/paas/v4",
        "api_key_required": True,
        "notes": "国内",
        "models": [
            {"id": "glm-4.6", "name": "GLM-4.6"},
            {"id": "glm-4.5-air", "name": "GLM-4.5 Air"},
        ],
    },
    {
        "id": "siliconflow",
        "name": "硅基流动",
        "base_url": "https://api.siliconflow.cn/v1",
        "api_key_required": True,
        "notes": "有免费模型档",
        "models": [
            {"id": "Qwen/Qwen3-235B-A22B", "name": "Qwen3 235B A22B"},
            {"id": "deepseek-ai/DeepSeek-V3", "name": "DeepSeek V3"},
        ],
    },
    {
        "id": "openrouter",
        "name": "OpenRouter",
        "base_url": "https://openrouter.ai/api/v1",
        "api_key_required": True,
        "notes": "`:free` 后缀模型有免费额度",
        "models": [
            {"id": "openai/gpt-5", "name": "GPT-5 (via OpenRouter)"},
            {"id": "deepseek/deepseek-chat:free", "name": "DeepSeek Chat (free)"},
        ],
    },
    {
        "id": "jojo",
        "name": "Jojo",
        "base_url": "https://jojo.flygpt.cc/model/v1",
        "api_key_required": True,
        "notes": "Jojo 网关：`auto` 由决策路由选模，`jojo:<能力域>` 按域取候选",
        "models": [
            {"id": "auto", "name": "Jojo 自动路由"},
            {"id": "jojo:chat", "name": "Jojo 对话"},
            {"id": "jojo:code", "name": "Jojo 代码"},
            {"id": "jojo:reasoning", "name": "Jojo 推理"},
            {"id": "jojo:vision", "name": "Jojo 视觉"},
        ],
    },
    {
        "id": "ollama",
        "name": "Ollama",
        "base_url": "http://127.0.0.1:11434/v1",
        "api_key_required": False,
        "notes": "本地推理，无需 key",
        "models": [
            {"id": "qwen3", "name": "Qwen3"},
            {"id": "llama3.3", "name": "Llama 3.3"},
        ],
    },
)


def provider_presets() -> list[dict[str, Any]]:
    """Deep copy of :data:`PRESETS` so callers cannot mutate the module table."""
    return json.loads(json.dumps(PRESETS))


def preset_for_base_url(base_url: str) -> dict[str, Any] | None:
    """The preset whose ``base_url`` matches *base_url* exactly (normalised)."""
    try:
        target = normalize_base_url(base_url)
    except ProviderConfigError:
        return None
    for preset in PRESETS:
        if preset["base_url"].rstrip("/") == target:
            return json.loads(json.dumps(preset))
    return None


def normalize_base_url(value: str) -> str:
    """Validate an OpenAI-compatible endpoint and drop any trailing slash.

    Only ``http``/``https`` with a host is accepted. The rest of the URL is
    preserved (a gateway may live under ``/openai/v1``); storing a trailing
    slash would make ``{base_url}/models`` a double-slash request that some
    proxies reject.
    """
    raw = (value or "").strip()
    if not raw:
        raise ProviderConfigError("base_url is required")
    parsed = urlsplit(raw)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ProviderConfigError("base_url must be an absolute http(s) URL")
    if parsed.query or parsed.fragment:
        raise ProviderConfigError("base_url must not carry a query or fragment")
    return raw.rstrip("/")


def slugify_provider_id(name: str) -> str:
    """``"My gateway"`` → ``"my-gateway"``; ``"智谱 GLM"`` → ``"glm"``.

    Returns an empty string when the name has no ASCII letters/digits; callers
    fall back to a generic id rather than inventing Unicode ids (the file, the
    CLI and ``provider/model`` refs all assume ASCII).
    """
    slug = re.sub(r"[^a-z0-9]+", "-", (name or "").lower()).strip("-")
    if slug and not slug[0].isalpha():
        slug = f"p-{slug}"
    return slug


def validate_provider_id(provider_id: str) -> str:
    if not isinstance(provider_id, str) or not PROVIDER_ID_RE.match(provider_id.strip()):
        raise ProviderConfigError("provider id must match [A-Za-z0-9][A-Za-z0-9._-]*")
    return provider_id.strip()


def models_from_payload(raw: Any) -> list[ModelSpec]:
    """Parse the ``models`` field of an API payload (list of objects/strings)."""
    if raw is None:
        return []
    if isinstance(raw, Mapping):
        raw = [dict(value or {}, id=key) for key, value in raw.items()]
    if not isinstance(raw, Iterable) or isinstance(raw, (str, bytes)):
        raise ProviderConfigError("models must be a list or object")
    models: list[ModelSpec] = []
    for index, item in enumerate(raw):
        model = _model_from_dict(item, f"models[{index}]")
        if model is not None:
            models.append(model)
    return models


class ProviderConfigError(Exception):
    """``providers.json`` exists but cannot be used, or a request is malformed."""


def nini_home(environ: Mapping[str, str] | None = None) -> Path:
    """State directory (``NINI_HOME`` or ``~/.nini``)."""
    env = os.environ if environ is None else environ
    base = env.get(ENV_HOME) or (Path.home() / ".nini")
    return Path(base).expanduser()


def providers_path(
    path: str | Path | None = None, *, environ: Mapping[str, str] | None = None
) -> Path:
    if path is not None:
        return Path(path).expanduser()
    home_file = nini_home(environ) / PROVIDERS_FILE
    if home_file.exists():
        return home_file
    # Provider credentials are machine-wide: a *workspace* NINI_HOME without its
    # own providers.json still uses ~/.nini/providers.json. Temp/unrelated homes
    # (tests, throwaway daemons) must stay isolated.
    workspaces = Path.home() / ".nini" / "workspaces"
    try:
        in_workspace = home_file.parent.is_relative_to(workspaces)
    except AttributeError:  # pragma: no cover - Python < 3.9
        in_workspace = str(home_file.parent).startswith(str(workspaces))
    root_file = Path.home() / ".nini" / PROVIDERS_FILE
    if in_workspace and root_file != home_file and root_file.exists():
        return root_file
    return home_file


def mask_key(key: str | None) -> str:
    """``sk-abcdef`` → ``sk-a…``; never returns more than four real characters."""
    if not key:
        return "-"
    return key[:4] + "…"


# --------------------------------------------------------------------------- #
# data model
# --------------------------------------------------------------------------- #


#: Key of the ADR-0010 capability: does the gateway accept a *trailing* system
#: message (a directive appended after the last message) and treat it as a
#: system instruction? ``True`` = verified, ``False`` = verified absent,
#: ``None`` = never tested — and "never tested" is handled as ``False``: a
#: conservative default costs cache hits, an optimistic default can silently
#: drop the engine's directive (or 400 the whole turn).
MID_SYSTEM_MESSAGE = "mid_system_message"


@dataclass(slots=True)
class ModelSpec:
    id: str
    name: str | None = None
    context: int | None = None
    output: int | None = None
    reasoning: bool = False
    #: ADR-0010 per-model override. ``None`` inherits the provider's flag (and
    #: still ``None`` there means "not verified", i.e. off).
    mid_system_message: bool | None = None

    def to_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {"id": self.id, "name": self.name or self.id}
        if self.context is not None:
            data["context"] = self.context
        if self.output is not None:
            data["output"] = self.output
        data["reasoning"] = bool(self.reasoning)
        if self.mid_system_message is not None:
            data["supports"] = {MID_SYSTEM_MESSAGE: self.mid_system_message}
        return data


@dataclass(slots=True)
class Provider:
    id: str
    base_url: str | None = None
    api_key: str | None = None
    api_key_env: str | None = None
    name: str | None = None
    models: list[ModelSpec] = field(default_factory=list)
    source: str | None = None
    #: ``None`` means "not recorded" and behaves as enabled; only an explicit
    #: ``False`` (PATCH ``{"enabled": false}``) is written to the file, so an
    #: import never re-enables a provider the user disabled on purpose.
    enabled: bool | None = None
    #: ADR-0010: the provider-level answer of "may a turn directive ride as a
    #: *trailing* system message on this gateway?". ``None`` = not verified.
    mid_system_message: bool | None = None

    def to_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {"name": self.name or self.id}
        if self.base_url:
            data["base_url"] = self.base_url
        if self.api_key:
            data["api_key"] = self.api_key
        if self.api_key_env:
            data["api_key_env"] = self.api_key_env
        if self.source:
            data["source"] = self.source
        if self.enabled is not None:
            data["enabled"] = bool(self.enabled)
        if self.mid_system_message is not None:
            data["supports"] = {MID_SYSTEM_MESSAGE: self.mid_system_message}
        data["models"] = [model.to_dict() for model in self.models]
        return data

    @property
    def is_enabled(self) -> bool:
        return self.enabled is not False

    def model(self, model_id: str) -> ModelSpec | None:
        base = model_id.split("#", 1)[0]
        for item in self.models:
            if item.id == base or item.id == model_id:
                return item
        return None

    def supports_mid_system_message(self, model_id: str | None = None) -> bool:
        """ADR-0010: ``True`` only when this gateway/model is *verified* to accept
        a trailing system message.

        Model override > provider flag > ``False`` (never tested). Anything
        other than an explicit ``True`` keeps the old behaviour
        (``agent._effective_system`` appends the directive as the 3rd system
        segment), so an unverified gateway can never lose the directive.
        """
        if model_id:
            spec = self.model(model_id)
            if spec is not None and spec.mid_system_message is not None:
                return spec.mid_system_message
        return self.mid_system_message is True


@dataclass(slots=True)
class ProvidersConfig:
    default: str | None = None
    providers: dict[str, Provider] = field(default_factory=dict)
    source: Path | None = None

    def to_dict(self, *, mask_secrets: bool = False) -> dict[str, Any]:
        providers = {}
        for pid, provider in self.providers.items():
            data = provider.to_dict()
            if mask_secrets and data.get("api_key"):
                data["api_key"] = mask_key(data["api_key"])
            providers[pid] = data
        return {"default": self.default, "providers": providers}

    def total_models(self) -> int:
        return sum(len(provider.models) for provider in self.providers.values())


@dataclass(frozen=True, slots=True)
class ResolvedProvider:
    """What the runtime needs to build an HTTP provider.

    ``source`` is ``"env"`` when the three ``NINI_*`` variables won, ``"file"``
    when the answer came from ``providers.json``.
    """

    base_url: str | None
    api_key: str | None
    model: str | None
    provider_id: str | None = None
    source: str = "none"
    #: ADR-0010: verified "trailing system message accepted" flag of the
    #: gateway this entry points at. ``False`` for env-only configuration and
    #: for every catalogue entry that never recorded it.
    mid_system_message: bool = False


@dataclass(slots=True)
class ImportReport:
    source: str
    imported: list[str] = field(default_factory=list)
    updated: list[str] = field(default_factory=list)
    skipped: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    models: int = 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "source": self.source,
            "imported": list(self.imported),
            "updated": list(self.updated),
            "skipped": list(self.skipped),
            "warnings": list(self.warnings),
            "models": self.models,
        }

    @property
    def changed(self) -> int:
        return len(self.imported) + len(self.updated)


# --------------------------------------------------------------------------- #
# load / save
# --------------------------------------------------------------------------- #


def _require_str(value: Any, where: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ProviderConfigError(f"{where} must be a non-empty string")
    return value


def _optional_str(value: Any, where: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ProviderConfigError(f"{where} must be a string")
    return value or None


def _optional_int(value: Any, where: str) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str) and value.strip().isdigit():
        return int(value.strip())
    if value is not None and not isinstance(value, str):
        raise ProviderConfigError(f"{where} must be an integer")
    return None


def _optional_bool(value: Any, where: str) -> bool | None:
    if value is None:
        return None
    if not isinstance(value, bool):
        raise ProviderConfigError(f"{where} must be a boolean")
    return value


def _supports_flag(raw: Mapping[str, Any], where: str) -> bool | None:
    """ADR-0010 capability from ``{"supports": {"mid_system_message": …}}``.

    An absent block, or an explicit ``null``, both mean "not verified" — the
    same conservative answer the runtime gives when no catalogue entry exists.
    """
    supports = raw.get("supports")
    if supports is None:
        return None
    if not isinstance(supports, Mapping):
        raise ProviderConfigError(f"{where}.supports must be an object")
    where_flag = f"{where}.supports.{MID_SYSTEM_MESSAGE}"
    return _optional_bool(supports.get(MID_SYSTEM_MESSAGE), where_flag)


def _model_from_dict(raw: Any, where: str) -> ModelSpec | None:
    if isinstance(raw, str):
        return ModelSpec(id=raw, name=raw)
    if not isinstance(raw, Mapping):
        raise ProviderConfigError(f"{where} must be an object")
    model_id = raw.get("id") or raw.get("name")
    if not isinstance(model_id, str) or not model_id.strip():
        return None
    limit = raw.get("limit") if isinstance(raw.get("limit"), Mapping) else {}
    context = raw.get("context", limit.get("context"))
    output = raw.get("output", limit.get("output"))
    return ModelSpec(
        id=model_id.strip(),
        name=_optional_str(raw.get("name"), f"{where}.name") or model_id.strip(),
        context=_optional_int(context, f"{where}.context"),
        output=_optional_int(output, f"{where}.output"),
        reasoning=bool(raw.get("reasoning") or False),
        mid_system_message=_supports_flag(raw, where),
    )


def _provider_from_dict(pid: str, raw: Any, where: str) -> Provider:
    if not isinstance(raw, Mapping):
        raise ProviderConfigError(f"{where} must be an object")
    models: list[ModelSpec] = []
    raw_models = raw.get("models") or []
    if isinstance(raw_models, Mapping):
        raw_models = [dict(value or {}, id=key) for key, value in raw_models.items()]
    if not isinstance(raw_models, Iterable) or isinstance(raw_models, (str, bytes)):
        raise ProviderConfigError(f"{where}.models must be a list or object")
    for index, item in enumerate(raw_models):
        model = _model_from_dict(item, f"{where}.models[{index}]")
        if model is not None:
            models.append(model)
    return Provider(
        id=pid,
        base_url=_optional_str(raw.get("base_url"), f"{where}.base_url"),
        api_key=_optional_str(raw.get("api_key"), f"{where}.api_key"),
        api_key_env=_optional_str(raw.get("api_key_env"), f"{where}.api_key_env"),
        name=_optional_str(raw.get("name"), f"{where}.name"),
        models=models,
        source=_optional_str(raw.get("source"), f"{where}.source"),
        enabled=_optional_bool(raw.get("enabled"), f"{where}.enabled"),
        mid_system_message=_supports_flag(raw, where),
    )


def load(
    path: str | Path | None = None, *, environ: Mapping[str, str] | None = None
) -> ProvidersConfig:
    """Read ``providers.json``; a missing file is an empty catalog, not an error."""
    resolved = providers_path(path, environ=environ)
    if not resolved.exists():
        return ProvidersConfig(source=None)
    try:
        text = resolved.read_text(encoding="utf-8")
    except OSError as exc:
        raise ProviderConfigError(f"cannot read {resolved}: {exc}") from exc
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ProviderConfigError(f"{resolved} is not valid JSON: {exc}") from exc
    if not isinstance(data, Mapping):
        raise ProviderConfigError(f"{resolved}: top level must be an object")

    default = data.get("default")
    if default is not None and (not isinstance(default, str) or not default.strip()):
        raise ProviderConfigError(f"{resolved}: `default` must be a provider/model string")
    raw_providers = data.get("providers") or {}
    if not isinstance(raw_providers, Mapping):
        raise ProviderConfigError(f"{resolved}: `providers` must be an object")

    config = ProvidersConfig(default=default or None, source=resolved)
    for pid, raw in raw_providers.items():
        if not isinstance(pid, str) or not pid.strip():
            raise ProviderConfigError(f"{resolved}: provider ids must be non-empty strings")
        config.providers[pid] = _provider_from_dict(pid, raw, f"{resolved}:providers.{pid}")
    return config


def save(
    config: ProvidersConfig,
    path: str | Path | None = None,
    *,
    environ: Mapping[str, str] | None = None,
) -> Path:
    """Atomically write the catalog with mode ``0600``; returns the file path."""
    target = providers_path(path if path is not None else config.source, environ=environ)
    payload = json.dumps(config.to_dict(), indent=2, ensure_ascii=False) + "\n"
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), prefix=".providers.", suffix=".tmp")
    tmp = Path(tmp_name)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, target)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
    os.chmod(target, 0o600)
    config.source = target
    return target


def upsert_provider(config: ProvidersConfig, provider: Provider) -> bool:
    """Insert or merge ``provider`` by id. Returns ``True`` when it was created.

    ``None`` on the incoming side never erases what the user already has: an
    import without ``--store-key`` must not delete a key they stored earlier.
    """
    existing = config.providers.get(provider.id)
    if existing is None:
        config.providers[provider.id] = provider
        return True
    config.providers[provider.id] = Provider(
        id=provider.id,
        base_url=provider.base_url or existing.base_url,
        api_key=provider.api_key or existing.api_key,
        api_key_env=existing.api_key_env or provider.api_key_env,
        name=provider.name or existing.name,
        models=list(provider.models) or list(existing.models),
        source=provider.source or existing.source,
        enabled=provider.enabled if provider.enabled is not None else existing.enabled,
        mid_system_message=(
            provider.mid_system_message
            if provider.mid_system_message is not None
            else existing.mid_system_message
        ),
    )
    return False


# --------------------------------------------------------------------------- #
# resolution
# --------------------------------------------------------------------------- #


def split_model_ref(ref: str) -> tuple[str, str]:
    """``"mainland/deepseek-flash#high"`` → ``("mainland", "deepseek-flash#high")``."""
    provider_id, sep, model_id = ref.partition("/")
    if not sep or not provider_id.strip() or not model_id.strip():
        raise ProviderConfigError(f"model reference must look like provider/model, got {ref!r}")
    return provider_id.strip(), model_id.strip()


def normalize_model_ref(
    model: str | None,
    provider_id: str | None,
    known_provider_ids: Iterable[str] = (),
    *,
    own_models: Iterable[str] = (),
) -> str | None:
    """Strip a ``provider/`` prefix that must not reach the gateway.

    Sessions (including the ones imported from opencode) store a model as
    ``provider/model``. An OpenAI-compatible gateway wants the bare model id, and
    sending the full ref is exactly the ``503 model_not_found`` this function
    exists to prevent:

    * ``deepseek-mainland/deepseek-flash`` with ``provider_id=deepseek-mainland``
      → ``deepseek-flash`` (the prefix is *this* provider);
    * ``deepseek-oversea/deepseek-flash`` while the default provider is
      ``deepseek-mainland`` → ``deepseek-flash`` (the prefix names *another*
      provider in ``providers.json`` — the stub gateway of the old provider has
      the same model names);
    * ``anthropic/claude-sonnet-4`` with neither ``anthropic`` known nor equal to
      the provider → untouched: OpenRouter-style namespaced ids are model ids,
      not provider refs.

    ``own_models`` is the catalogue entry of the *current* provider. When the
    full ref is one of its models (an aggregator such as OpenRouter listing
    ``deepseek/deepseek-chat:free``), the ref is kept verbatim even if a provider
    with that name exists — the catalogue is the authority on what to send.

    Anything without a slash, or with an empty side, is returned unchanged so a
    plain model id or a malformed ref never loses characters.
    """
    if not model or not isinstance(model, str):
        return model
    prefix, sep, rest = model.partition("/")
    if not sep or not prefix or not rest:
        return model
    if provider_id and prefix == provider_id:
        return rest
    known = (
        known_provider_ids
        if isinstance(known_provider_ids, (set, frozenset))
        else set(known_provider_ids)
    )
    if prefix not in known:
        return model
    own = own_models if isinstance(own_models, (set, frozenset)) else set(own_models)
    if model in own:
        return model
    return rest


def _env_value(environ: Mapping[str, str], name: str) -> str | None:
    value = environ.get(name)
    if value is None:
        return None
    value = value.strip()
    return value or None


def provider_api_key(provider: Provider, environ: Mapping[str, str] | None = None) -> str | None:
    """The key the runtime would use: stored plaintext wins over the env var."""
    if provider.api_key:
        return provider.api_key
    if provider.api_key_env:
        return _env_value(os.environ if environ is None else environ, provider.api_key_env)
    return None


def resolve_default(
    config: ProvidersConfig, environ: Mapping[str, str] | None = None
) -> ResolvedProvider | None:
    """Environment first, then ``providers.json``, then ``None`` (echo).

    Raises :class:`ProviderConfigError` when ``default`` names a provider that is
    not in the catalog: silently falling back to echo is exactly the confusion
    this file exists to prevent.
    """
    env = os.environ if environ is None else environ
    env_url = _env_value(env, ENV_BASE_URL)
    env_key = _env_value(env, ENV_API_KEY)
    env_model = _env_value(env, ENV_MODEL)
    if env_url or env_key or env_model:
        return ResolvedProvider(
            base_url=env_url,
            api_key=env_key,
            model=env_model,
            provider_id=None,
            source="env",
        )

    if not config.default:
        return None
    provider_id, model_id = split_model_ref(config.default)
    provider = config.providers.get(provider_id)
    if provider is None:
        raise ProviderConfigError(
            f"default model {config.default!r} points at unknown provider {provider_id!r}"
        )
    api_key = provider.api_key
    if not api_key and provider.api_key_env:
        api_key = _env_value(env, provider.api_key_env)
    return ResolvedProvider(
        base_url=provider.base_url,
        api_key=api_key,
        model=model_id,
        provider_id=provider_id,
        source="file",
        mid_system_message=provider.supports_mid_system_message(model_id),
    )


# --------------------------------------------------------------------------- #
# import: opencode / cc-switch share one blob parser
# --------------------------------------------------------------------------- #


def suggest_key_env(provider_id: str) -> str:
    """``deepseek-mainland`` → ``NINI_DEEPSEEK_MAINLAND_KEY``."""
    slug = re.sub(r"[^A-Za-z0-9]+", "_", provider_id).strip("_").upper()
    return f"NINI_{slug or 'PROVIDER'}_KEY"


def _blob_options(blob: Mapping[str, Any]) -> Mapping[str, Any]:
    options = blob.get("options")
    return options if isinstance(options, Mapping) else {}


def _blob_base_url(blob: Mapping[str, Any]) -> str | None:
    for value in (
        _blob_options(blob).get("baseURL"),
        _blob_options(blob).get("baseUrl"),
        _blob_options(blob).get("base_url"),
        blob.get("baseURL"),
        blob.get("base_url"),
    ):
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def _blob_models(blob: Mapping[str, Any]) -> list[ModelSpec]:
    raw = blob.get("models")
    if isinstance(raw, Mapping):
        pairs: Iterable[tuple[str, Any]] = raw.items()
        models = []
        for model_id, spec in pairs:
            data = dict(spec) if isinstance(spec, Mapping) else {}
            data.setdefault("id", model_id)
            model = _model_from_dict(data, f"models.{model_id}")
            if model is not None:
                models.append(model)
        return models
    if isinstance(raw, Iterable) and not isinstance(raw, (str, bytes)):
        models = []
        for index, spec in enumerate(raw):
            model = _model_from_dict(spec, f"models[{index}]")
            if model is not None:
                models.append(model)
        return models
    return []


def _provider_from_blob(
    provider_id: str,
    blob: Mapping[str, Any],
    *,
    source: str,
    store_key: bool,
    warnings: list[str],
    fallback_name: str | None = None,
) -> Provider | None:
    base_url = _blob_base_url(blob)
    if not base_url:
        warnings.append(f"{provider_id}: 没有 baseURL，已跳过")
        return None

    raw_key = _blob_options(blob).get("apiKey", blob.get("apiKey"))
    api_key: str | None = None
    api_key_env: str | None = None
    if isinstance(raw_key, str) and raw_key.strip():
        value = raw_key.strip()
        env_ref = re.fullmatch(r"\{env:([A-Za-z_][A-Za-z0-9_]*)\}", value)
        if env_ref:
            api_key_env = env_ref.group(1)
        elif store_key:
            api_key = value
            warnings.append(f"{provider_id}: 已把明文 key 写入 providers.json（0600）")
        else:
            api_key_env = suggest_key_env(provider_id)
            warnings.append(
                f"{provider_id}: 未落盘 apiKey（{mask_key(value)}），"
                f"请设置 {api_key_env}=<完整 key>，或加 --store-key 写入文件"
            )

    name = blob.get("name") if isinstance(blob.get("name"), str) else None
    return Provider(
        id=provider_id,
        base_url=base_url,
        api_key=api_key,
        api_key_env=api_key_env,
        name=name or fallback_name or provider_id,
        models=_blob_models(blob),
        source=source,
    )


def _apply(config: ProvidersConfig, provider: Provider, report: ImportReport) -> None:
    created = upsert_provider(config, provider)
    (report.imported if created else report.updated).append(provider.id)
    report.models += len(config.providers[provider.id].models)


def _iter_opencode_entries(doc: Mapping[str, Any]) -> Iterable[tuple[str, Mapping[str, Any]]]:
    """Both shapes share one parser: ``{"provider": {id: blob}}`` wrappers and a
    bare ``{id: blob}`` entry list."""
    raw = doc.get("provider")
    if isinstance(raw, Mapping):
        for pid, blob in raw.items():
            if isinstance(pid, str) and isinstance(blob, Mapping):
                yield pid, blob
    elif isinstance(doc.get("options"), Mapping) or isinstance(doc.get("models"), Mapping):
        provider_id = doc.get("id")
        if isinstance(provider_id, str):
            yield provider_id, doc


def import_from_opencode(
    config: ProvidersConfig | None = None,
    config_path: str | Path | None = None,
    *,
    store_key: bool = False,
    environ: Mapping[str, str] | None = None,
) -> ImportReport:
    """Read opencode's ``provider`` map (read-only) and upsert it into ``config``."""
    path = Path(config_path).expanduser() if config_path else OPENCODE_CONFIG.expanduser()
    config = config or load(environ=environ)
    report = ImportReport(source=SOURCE_OPENCODE)
    if not path.exists():
        report.warnings.append(f"未找到 opencode 配置：{path}")
        return report
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        report.warnings.append(f"无法读取 {path}：{exc}")
        return report
    if not isinstance(doc, Mapping):
        report.warnings.append(f"{path}: 顶层不是对象，已跳过")
        return report

    for provider_id, blob in _iter_opencode_entries(doc):
        provider = _provider_from_blob(
            provider_id,
            blob,
            source=SOURCE_OPENCODE,
            store_key=store_key,
            warnings=report.warnings,
        )
        if provider is None:
            report.skipped.append(provider_id)
            continue
        _apply(config, provider, report)
    if not report.changed and not report.skipped:
        report.warnings.append(f"{path}: 没有可导入的 provider")
    return report


def import_from_ccswitch(
    config: ProvidersConfig | None = None,
    db_path: str | Path | None = None,
    *,
    store_key: bool = False,
    environ: Mapping[str, str] | None = None,
) -> ImportReport:
    """Read ``providers`` rows with ``app_type='opencode'`` from cc-switch (read-only)."""
    path = Path(db_path).expanduser() if db_path else CCSWITCH_DB.expanduser()
    config = config or load(environ=environ)
    report = ImportReport(source=SOURCE_CCSWITCH)
    if not path.exists():
        report.warnings.append(f"未找到 cc-switch 数据库：{path}")
        return report
    try:
        connection: sqlite3.Connection = sqlite3.connect(
            f"file:{quote(str(path), safe='/')}?mode=ro", uri=True
        )
    except sqlite3.Error as exc:
        report.warnings.append(f"无法以只读方式打开 {path}：{exc}")
        return report
    try:
        connection.row_factory = sqlite3.Row
        rows = connection.execute(
            "select id, name, settings_config from providers"
            " where app_type='opencode' order by sort_index, id"
        ).fetchall()
    except sqlite3.Error as exc:
        report.warnings.append(f"{path}: 读取 providers 表失败：{exc}")
        return report
    finally:
        connection.close()

    for row in rows:
        row_id = str(row["id"])
        try:
            blob = json.loads(row["settings_config"] or "{}")
        except json.JSONDecodeError as exc:
            report.skipped.append(row_id)
            report.warnings.append(f"{row_id}: settings_config 不是合法 JSON（{exc}）")
            continue
        if not isinstance(blob, Mapping):
            report.skipped.append(row_id)
            report.warnings.append(f"{row_id}: settings_config 顶层不是对象")
            continue

        entries = list(_iter_opencode_entries(blob)) or [(row_id, blob)]
        for provider_id, entry in entries:
            provider = _provider_from_blob(
                provider_id,
                entry,
                source=SOURCE_CCSWITCH,
                store_key=store_key,
                warnings=report.warnings,
                fallback_name=str(row["name"]),
            )
            if provider is None:
                report.skipped.append(provider_id)
                continue
            _apply(config, provider, report)
    if not report.changed and not report.skipped:
        report.warnings.append(f"{path}: 没有 app_type='opencode' 的 provider")
    return report


__all__ = [
    "CCSWITCH_DB",
    "ENV_API_KEY",
    "ENV_BASE_URL",
    "ENV_MODEL",
    "ImportReport",
    "MID_SYSTEM_MESSAGE",
    "ModelSpec",
    "OPENCODE_CONFIG",
    "PRESETS",
    "PROVIDERS_FILE",
    "Provider",
    "ProviderConfigError",
    "ProvidersConfig",
    "ResolvedProvider",
    "SOURCE_CCSWITCH",
    "SOURCE_MANUAL",
    "SOURCE_OPENCODE",
    "import_from_ccswitch",
    "import_from_opencode",
    "load",
    "mask_key",
    "models_from_payload",
    "nini_home",
    "normalize_base_url",
    "normalize_model_ref",
    "preset_for_base_url",
    "provider_api_key",
    "provider_presets",
    "providers_path",
    "resolve_default",
    "save",
    "slugify_provider_id",
    "split_model_ref",
    "suggest_key_env",
    "upsert_provider",
    "validate_provider_id",
]
