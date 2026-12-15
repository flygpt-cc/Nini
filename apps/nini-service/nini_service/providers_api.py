"""Model-provider catalogue API: list, pick a default, list flat model refs.

Only the *catalogue* is exposed here — never a credential. ``providers.json``
may carry a plaintext ``api_key`` (mode ``0600``), so every payload is built by
hand from safe fields and answers ``has_key: true/false`` instead. The file
itself is owned by :mod:`nini_core.providers`; this module only reads/writes it
through that module so the CLI, the desktop app and the daemon cannot drift.

``PUT /api/providers/default`` is the only mutating route. It writes the file
atomically and then asks the live runtime to point **new** sessions at the new
``provider/model`` (``runtime.set_default_model``), so a running daemon does not
need a restart and already-open sessions keep the model recorded on their row.
"""

from __future__ import annotations

import logging
import os
import re
import time
from typing import Any

import httpx
from fastapi import APIRouter, Request
from nini_core import providers as catalog
from pydantic import BaseModel, Field

from nini_service.errors import ApiError
from nini_service.models import mask_model_pair

log = logging.getLogger("nini_service.providers_api")

router = APIRouter(prefix="/api")

#: Contract §26: `POST /api/providers/{id}/test` must not hang a UI. Kept as a
#: module constant (not a literal) so tests can shrink it without sleeping 10s.
TEST_TIMEOUT_SECONDS = 10.0
MAX_PROBE_MODELS = 500
_KEYLIKE_RE = re.compile(r"(sk|pk|ak|key)[-_][A-Za-z0-9._-]{6,}", re.IGNORECASE)


class SelectModelIn(BaseModel):
    # `provider/model`; a trailing `#variant` is preserved for the provider.
    model: str = Field(min_length=1)


class ModelIn(BaseModel):
    id: str = Field(min_length=1)
    name: str | None = None
    context: int | None = None
    output: int | None = None
    reasoning: bool = False


class ProviderCreateIn(BaseModel):
    id: str | None = None
    name: str = Field(min_length=1)
    base_url: str = Field(min_length=1)
    api_key: str | None = None
    api_key_env: str | None = None
    models: list[ModelIn] | None = None
    #: Best-effort `{base_url}/models` fetch; failures only log a warning.
    refresh_models: bool = False


class ProviderPatchIn(BaseModel):
    name: str | None = Field(default=None, min_length=1)
    base_url: str | None = Field(default=None, min_length=1)
    api_key: str | None = None
    api_key_env: str | None = None
    models: list[ModelIn] | None = None
    enabled: bool | None = None


def _runtime(request: Request) -> Any:
    return getattr(request.app.state, "runtime", None)


def _provider_runtime(request: Request) -> Any:
    """The runtime that actually owns ``providers.json``.

    Multi-agent mode binds an :class:`~nini_adapter.router.AgentRouter` as the
    daemon's runtime, but the catalogue belongs to the built-in engine and the
    router keeps it as ``core_runtime``. A hot swap aimed at the router would
    silently do nothing (no ``set_default_model`` there), leaving the *old*
    provider instance — and therefore the old API key — in every later turn:
    the edit looked saved but chat kept failing with an auth error. Resolve the
    core runtime first, exactly like ``app.state.importer`` already does.
    """
    runtime = _runtime(request)
    core = getattr(runtime, "core_runtime", None)
    return core if core is not None else runtime


def _runtime_info(request: Request) -> dict[str, Any]:
    runtime = _runtime(request)
    info = getattr(runtime, "info", None)
    if not callable(info):
        return {}
    try:
        return dict(info() or {})
    except Exception:  # noqa: BLE001 - a broken runtime must not break the catalogue
        log.warning("runtime.info() failed while reading model state", exc_info=True)
        return {}


def _has_key(provider: catalog.Provider) -> bool:
    """True when a key is stored in the file *or* present in its env var."""
    return bool(catalog.provider_api_key(provider, os.environ))


def _model_payload(model: catalog.ModelSpec) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "id": model.id,
        "name": model.name or model.id,
        "context": model.context,
        "output": model.output,
        "reasoning": bool(model.reasoning),
    }
    # ADR-0010: only when recorded, so an untouched model's payload is unchanged.
    # `null` here means "inherits the provider flag".
    if model.mid_system_message is not None:
        payload["supports"] = {catalog.MID_SYSTEM_MESSAGE: model.mid_system_message}
    return payload


def _provider_payload(provider: catalog.Provider) -> dict[str, Any]:
    # Built by hand: `Provider.to_dict()` would include `api_key`.
    payload: dict[str, Any] = {
        "id": provider.id,
        "name": provider.name or provider.id,
        "base_url": provider.base_url,
        "models": [_model_payload(model) for model in provider.models],
        "has_key": _has_key(provider),
        "source": provider.source,
        "enabled": provider.is_enabled,
    }
    # ADR-0010: `null` (the default) = 未验证，按不支持处理; absent key = same.
    if provider.mid_system_message is not None:
        payload["supports"] = {catalog.MID_SYSTEM_MESSAGE: provider.mid_system_message}
    return payload


def _current_ref(info: dict[str, Any]) -> str | None:
    """The ref the live runtime will use for a *new* session, when knowable."""
    model = info.get("model")
    provider_id = info.get("provider_id")
    source = info.get("model_source")
    if not isinstance(model, str) or not model:
        return None
    if source == "file" and isinstance(provider_id, str) and provider_id:
        return f"{provider_id}/{model}"
    return None


def _load() -> catalog.ProvidersConfig:
    return catalog.load(environ=os.environ)


@router.get("/providers")
async def list_providers(request: Request) -> dict[str, Any]:
    """The catalogue, grouped by provider. Credentials are never included."""
    config = _load()
    return {
        "default": config.default,
        "providers": [_provider_payload(provider) for provider in config.providers.values()],
    }


@router.get("/models")
async def list_models(request: Request) -> list[dict[str, Any]]:
    """Flat ``provider/model`` list with the live selection marked ``current``."""
    config = _load()
    current = _current_ref(_runtime_info(request))
    items: list[dict[str, Any]] = []
    for provider in config.providers.values():
        for model in provider.models:
            ref = f"{provider.id}/{model.id}"
            items.append(
                {
                    "ref": ref,
                    "provider": provider.id,
                    "name": model.name or model.id,
                    "context": model.context,
                    "output": model.output,
                    "reasoning": bool(model.reasoning),
                    "current": current is not None and ref == current,
                }
            )
    return items


def _unprocessable(code: str, message: str) -> ApiError:
    return ApiError(422, code, message)


@router.put("/providers/default")
async def set_default(request: Request, body: SelectModelIn) -> dict[str, Any]:
    """Persist ``default`` and hot-swap the runtime's model for new sessions."""
    ref = body.model.strip()
    try:
        provider_id, model_id = catalog.split_model_ref(ref)
    except catalog.ProviderConfigError as exc:
        raise _unprocessable("invalid_model_ref", str(exc)) from None

    config = _load()
    provider = config.providers.get(provider_id)
    if provider is None:
        raise _unprocessable(
            "provider_not_found", f"unknown provider {provider_id!r} in providers.json"
        )
    if not provider.base_url:
        raise _unprocessable("provider_incomplete", f"provider {provider_id!r} has no base_url")
    if provider.models and provider.model(model_id) is None:
        raise _unprocessable(
            "model_not_found", f"provider {provider_id!r} does not list model {model_id!r}"
        )

    config.default = ref
    catalog.save(config, environ=os.environ)
    log.info("default model -> %s (providers.json updated)", ref)

    runtime = _runtime(request)
    setter = getattr(runtime, "set_default_model", None)
    info: dict[str, Any] = {}
    if callable(setter):
        try:
            info = dict(setter(ref) or {})
        except Exception as exc:  # noqa: BLE001 - map known core errors to 422
            code = str(getattr(exc, "code", "") or "")
            if code in {
                "provider_not_found",
                "model_not_found",
                "invalid_model_ref",
                "provider_incomplete",
            }:
                raise _unprocessable(code, str(exc)) from None
            raise
    if not info:
        info = _runtime_info(request)

    model, model_source = mask_model_pair(
        info.get("model") or model_id, info.get("model_source", "file")
    )
    return {
        "ok": True,
        "default": config.default,
        "model": model,
        "model_source": model_source,
        "provider_id": info.get("provider_id") or provider_id,
    }


# --------------------------------------------------------------------------- #
# create / update / delete / probe / presets (contract §26)
# --------------------------------------------------------------------------- #

_MODEL_NOT_FOUND_CODES = {
    "provider_not_found",
    "model_not_found",
    "invalid_model_ref",
    "provider_incomplete",
}


def _invalid_base_url(exc: Exception) -> ApiError:
    return ApiError(422, "invalid_base_url", str(exc))


def _key_conflict() -> ApiError:
    return ApiError(422, "key_conflict", "api_key and api_key_env are mutually exclusive")


def _require_provider(config: catalog.ProvidersConfig, provider_id: str) -> catalog.Provider:
    provider = config.providers.get(provider_id)
    if provider is None:
        raise ApiError(404, "provider_not_found", f"unknown provider {provider_id!r}")
    return provider


def _default_provider_id(config: catalog.ProvidersConfig) -> str | None:
    if not config.default:
        return None
    try:
        return catalog.split_model_ref(config.default)[0]
    except catalog.ProviderConfigError:
        return None


def _key_values(api_key: str | None, api_key_env: str | None) -> tuple[str | None, str | None]:
    key = (api_key or "").strip() or None
    env_name = (api_key_env or "").strip() or None
    if key and env_name:
        raise _key_conflict()
    return key, env_name


def _requested_models(items: list[ModelIn] | None) -> list[catalog.ModelSpec] | None:
    if items is None:
        return None
    return catalog.models_from_payload([item.model_dump() for item in items])


def _scrub(text: str, api_key: str | None) -> str:
    """Remove anything key-shaped before an error reaches a log or a response."""
    if api_key:
        text = text.replace(api_key, "***")
    text = _KEYLIKE_RE.sub("***", text)
    return text[:300]


def _probe_result(
    ok: bool,
    status: int | None,
    started: float,
    models: list[dict[str, Any]],
    error: str | None = None,
) -> dict[str, Any]:
    result: dict[str, Any] = {
        "ok": ok,
        "status": status,
        "latency_ms": int((time.perf_counter() - started) * 1000),
        "models": models,
    }
    if error is not None:
        result["error"] = error
    return result


def _parse_model_list(payload: Any) -> list[dict[str, Any]] | None:
    """Accept OpenAI (`{"data":[...]}`), Ollama-ish (`{"models":[...]}`) and bare lists."""
    items = payload
    if isinstance(items, dict):
        for key in ("data", "models"):
            if isinstance(items.get(key), list):
                items = items[key]
                break
    if not isinstance(items, list):
        return None
    models: list[dict[str, Any]] = []
    for item in items[:MAX_PROBE_MODELS]:
        if isinstance(item, str) and item.strip():
            models.append({"id": item.strip()})
        elif isinstance(item, dict):
            model_id = item.get("id") or item.get("name")
            if isinstance(model_id, str) and model_id.strip():
                models.append({"id": model_id.strip()})
    return models


async def _probe(base_url: str, api_key: str | None) -> dict[str, Any]:
    """GET ``{base_url}/models`` with a hard timeout; never echoes the key."""
    url = f"{base_url.rstrip('/')}/models"
    headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
    started = time.perf_counter()
    try:
        async with httpx.AsyncClient(timeout=TEST_TIMEOUT_SECONDS, follow_redirects=True) as client:
            response = await client.get(url, headers=headers)
    except httpx.TimeoutException:
        return _probe_result(False, None, started, [], "timeout")
    except httpx.HTTPError as exc:
        return _probe_result(False, None, started, [], _scrub(str(exc), api_key))
    if response.status_code >= 400:
        return _probe_result(
            False, response.status_code, started, [], f"http_{response.status_code}"
        )
    try:
        payload = response.json()
    except ValueError:
        return _probe_result(False, response.status_code, started, [], "invalid_response")
    models = _parse_model_list(payload)
    if models is None:
        return _probe_result(False, response.status_code, started, [], "invalid_response")
    return _probe_result(True, response.status_code, started, models)


async def _refresh_models(provider: catalog.Provider) -> None:
    """Best effort: a broken endpoint must not stop the save."""
    if not provider.base_url:
        return
    result = await _probe(provider.base_url, catalog.provider_api_key(provider, os.environ))
    if not result["ok"]:
        log.warning("provider %s: refresh_models failed (%s)", provider.id, result.get("error"))
        return
    known = {model.id for model in provider.models}
    for item in result["models"]:
        if item["id"] not in known:
            provider.models.append(catalog.ModelSpec(id=item["id"], name=item["id"]))
            known.add(item["id"])


def _hot_swap(request: Request, ref: str, *, strict: bool) -> dict[str, Any]:
    runtime = _provider_runtime(request)
    setter = getattr(runtime, "set_default_model", None)
    if not callable(setter):
        return {}
    try:
        return dict(setter(ref) or {})
    except Exception as exc:  # noqa: BLE001 - mapped or downgraded to a warning
        code = str(getattr(exc, "code", "") or "")
        if strict and code in _MODEL_NOT_FOUND_CODES:
            raise _unprocessable(code, str(exc)) from None
        log.warning("runtime hot-swap to %s failed: %s", ref, code or type(exc).__name__)
        return {}


def _reset_runtime(request: Request) -> None:
    """After deleting the default provider: fall back to env > echo."""
    runtime = _provider_runtime(request)
    clear = getattr(runtime, "clear_default_model", None)
    if callable(clear):
        try:
            clear()
            return
        except Exception:  # noqa: BLE001 - keep trying the generic path
            log.warning("runtime.clear_default_model() failed", exc_info=True)
    try:
        from nini_core.provider import provider_from_env

        replacement = provider_from_env()
        model = getattr(replacement, "model", None) or "echo"
        runtime.provider = replacement
        runtime.default_model = model
        agent = getattr(runtime, "agent", None)
        if agent is not None:
            agent.provider = replacement
            agent.model = model
    except Exception:  # noqa: BLE001 - the file is the source of truth
        log.warning("could not reset runtime after deleting the default provider", exc_info=True)


@router.get("/providers/presets")
async def list_presets() -> dict[str, Any]:
    """Built-in vendor presets (``base_url`` + model suggestions, never a key)."""
    return {"presets": catalog.provider_presets()}


@router.post("/providers", status_code=201)
async def create_provider(request: Request, body: ProviderCreateIn) -> dict[str, Any]:
    """Add one provider to ``~/.nini/providers.json`` (``0600``, atomic)."""
    try:
        base_url = catalog.normalize_base_url(body.base_url)
    except catalog.ProviderConfigError as exc:
        raise _invalid_base_url(exc) from None
    api_key, api_key_env = _key_values(body.api_key, body.api_key_env)

    name = body.name.strip()
    if not name:
        raise ApiError(422, "validation_error", "name must not be blank")
    config = _load()
    provider_id = (body.id or "").strip() or catalog.slugify_provider_id(name) or "provider"
    try:
        catalog.validate_provider_id(provider_id)
    except catalog.ProviderConfigError as exc:
        raise _unprocessable("invalid_provider_id", str(exc)) from None
    if provider_id in config.providers:
        raise ApiError(409, "provider_exists", f"provider {provider_id!r} already exists")

    if not api_key and not api_key_env:
        preset = catalog.preset_for_base_url(base_url)
        if preset is not None and preset.get("api_key_required"):
            raise ApiError(
                422,
                "key_required",
                f"preset {preset['id']!r} requires api_key or api_key_env",
            )

    provider = catalog.Provider(
        id=provider_id,
        name=name,
        base_url=base_url,
        api_key=api_key,
        api_key_env=api_key_env,
        models=_requested_models(body.models) or [],
        source=catalog.SOURCE_MANUAL,
    )
    if body.refresh_models:
        await _refresh_models(provider)

    config.providers[provider_id] = provider
    catalog.save(config, environ=os.environ)
    log.info("provider %s created with %d model(s)", provider_id, len(provider.models))
    return _provider_payload(provider)


@router.patch("/providers/{provider_id}")
async def update_provider(
    request: Request, provider_id: str, body: ProviderPatchIn
) -> dict[str, Any]:
    """Partial update. Hot-swaps the runtime when the edited row is the default."""
    if not body.model_fields_set:
        raise ApiError(422, "validation_error", "no fields to update")
    config = _load()
    provider = _require_provider(config, provider_id)
    fields = body.model_fields_set
    is_default = _default_provider_id(config) == provider_id

    key_set = "api_key" in fields
    env_set = "api_key_env" in fields
    new_key = (body.api_key or "").strip() if key_set else ""
    new_env = (body.api_key_env or "").strip() if env_set else ""
    if key_set and env_set and new_key and new_env:
        raise _key_conflict()

    if "name" in fields and body.name is not None:
        name = body.name.strip()
        if not name:
            raise ApiError(422, "validation_error", "name must not be blank")
        provider.name = name
    if "base_url" in fields and body.base_url is not None:
        try:
            provider.base_url = catalog.normalize_base_url(body.base_url)
        except catalog.ProviderConfigError as exc:
            raise _invalid_base_url(exc) from None
    if key_set:
        provider.api_key = new_key or None
        if new_key:
            provider.api_key_env = None
    if env_set:
        provider.api_key_env = new_env or None
        if new_env:
            provider.api_key = None

    if "models" in fields and body.models is not None:
        models = _requested_models(body.models) or []
        default_model = None
        if is_default and config.default:
            _, default_model = catalog.split_model_ref(config.default)
        if models and default_model is not None:
            base_id = default_model.split("#", 1)[0]
            if all(model.id != base_id for model in models):
                raise _unprocessable(
                    "model_not_found",
                    f"default model {config.default!r} is not in the new model list",
                )
        provider.models = models
    if "enabled" in fields and body.enabled is not None:
        provider.enabled = bool(body.enabled)

    catalog.save(config, environ=os.environ)
    if is_default and config.default:
        _hot_swap(request, config.default, strict=False)
    log.info("provider %s updated", provider_id)
    return _provider_payload(provider)


@router.delete("/providers/{provider_id}")
async def delete_provider(request: Request, provider_id: str) -> dict[str, Any]:
    """Remove a provider; deleting the default clears it and falls back to echo."""
    config = _load()
    _require_provider(config, provider_id)
    was_default = _default_provider_id(config) == provider_id
    config.providers.pop(provider_id, None)
    if was_default:
        config.default = None
    catalog.save(config, environ=os.environ)
    if was_default:
        _reset_runtime(request)
    info = _runtime_info(request)
    log.info("provider %s deleted%s", provider_id, " (was default)" if was_default else "")
    # T855: deleting the default drops the runtime back to the reserved demo
    # engine (`echo`), which `_runtime_info` reports by name. Mask it through the
    # same shared function `/api/info` and `/api/agents` use — never a copy.
    model, model_source = mask_model_pair(info.get("model"), info.get("model_source"))
    return {
        "ok": True,
        "deleted": provider_id,
        "default": config.default,
        "model": model,
        "model_source": model_source,
    }


@router.post("/providers/{provider_id}/test")
async def test_provider(request: Request, provider_id: str) -> dict[str, Any]:
    """Probe ``{base_url}/models`` with the stored key (never returned)."""
    config = _load()
    provider = _require_provider(config, provider_id)
    if not provider.base_url:
        raise _unprocessable("provider_incomplete", f"provider {provider_id!r} has no base_url")
    return await _probe(provider.base_url, catalog.provider_api_key(provider, os.environ))


__all__ = ["router"]
