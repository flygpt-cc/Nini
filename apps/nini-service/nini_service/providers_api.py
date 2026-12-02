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
from typing import Any

from fastapi import APIRouter, Request
from nini_core import providers as catalog
from pydantic import BaseModel, Field

from nini_service.errors import ApiError

log = logging.getLogger("nini_service.providers_api")

router = APIRouter(prefix="/api")


class SelectModelIn(BaseModel):
    # `provider/model`; a trailing `#variant` is preserved for the provider.
    model: str = Field(min_length=1)


def _runtime(request: Request) -> Any:
    return getattr(request.app.state, "runtime", None)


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
    if provider.api_key:
        return True
    if provider.api_key_env:
        return bool((os.environ.get(provider.api_key_env) or "").strip())
    return False


def _model_payload(model: catalog.ModelSpec) -> dict[str, Any]:
    return {
        "id": model.id,
        "name": model.name or model.id,
        "context": model.context,
        "output": model.output,
        "reasoning": bool(model.reasoning),
    }


def _provider_payload(provider: catalog.Provider) -> dict[str, Any]:
    # Built by hand: `Provider.to_dict()` would include `api_key`.
    return {
        "id": provider.id,
        "name": provider.name or provider.id,
        "base_url": provider.base_url,
        "models": [_model_payload(model) for model in provider.models],
        "has_key": _has_key(provider),
        "source": provider.source,
    }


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

    return {
        "ok": True,
        "default": config.default,
        "model": info.get("model") or model_id,
        "model_source": info.get("model_source", "file"),
        "provider_id": info.get("provider_id") or provider_id,
    }


__all__ = ["router"]
