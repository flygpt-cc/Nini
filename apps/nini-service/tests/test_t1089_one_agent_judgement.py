"""T1089: one implementation of "can this daemon bind this agent id".

T1049 noticed the debt and left it: a request naming an agent was judged **twice**
— `_require_bindable_agent` (directory-aware, T1034) and `_validate_agent` (a
pre-§51 copy that only knows "servable"). They happened to agree on every input
that reached the second one, but only because the first one ran first: the copy
answered ``422 unknown_agent`` for an id ``GET /api/agents`` lists (``nini`` on a
daemon that only proxies an adapter, or a router with no ``transport="core"``
profile) — the exact answer T1034 exists to prevent. Two copies that agree by
accident are a trap: the next edit to either splits create and PATCH **silently**.

This file pins the state after the merge:

* there is **one** judgement, and a structural tripwire fails if a second
  implementation of it comes back (the anti-proof: restoring the deleted copy
  turns `test_create_and_patch_reach_the_same_verdict` red);
* that one function reproduces the **documented** table (contract §51.2) over
  every runtime shape — unknown id / listed-but-unservable / servable / the
  built-in engine id / router shapes;
* ``POST /api/sessions {"agent": x}`` and ``PATCH /api/sessions/{id} {"agent": x}``
  reach the **same** verdict for the same ``x``: identical status and, for a
  refusal, a byte-identical JSON body (whole-dict equality, not "both carry a
  code").
"""

from __future__ import annotations

import ast
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.errors import ApiError
from nini_service.routes import _require_bindable_agent, _servable_agent_ids
from nini_service.runtime_stub import MemoryRuntime

ROUTES = Path(__file__).resolve().parents[1] / "nini_service" / "routes.py"


# --------------------------------------------------------------------- shapes
#
# Every shape below is a *runtime* the service can actually be wired to, minus
# the subprocesses: the in-process engine, a daemon proxying one adapter, and a
# router whose catalogue may or may not own a core store.


class _Registry:
    """The `AgentRegistry` surface the service reads (`describe`/`core_spec`/…)."""

    workspace = "."

    def __init__(self, ids: tuple[str, ...], *, core_id: str | None) -> None:
        self._ids = ids
        self._core_id = core_id

    def describe(self) -> dict[str, Any]:
        return {
            "default": self._ids[0],
            "items": [
                {"id": agent_id, "name": agent_id.upper(), "transport": "stdio", "default": not i}
                for i, agent_id in enumerate(self._ids)
            ],
        }

    def core_spec(self) -> Any:
        return (
            None if self._core_id is None else SimpleNamespace(id=self._core_id, transport="core")
        )

    def default_spec(self) -> Any:
        return SimpleNamespace(id=self._ids[0])

    def spec(self, agent_id: str) -> Any:
        raise KeyError(agent_id)

    def running(self) -> list[str]:
        return list(self._ids)

    def runtime(self, agent_id: str) -> Any:
        raise KeyError(agent_id)

    def release(self, agent_id: str) -> None:
        return None


class _Core(MemoryRuntime):
    """`nini_core` / stub: the daemon *is* the built-in engine — `nini` serves."""


class _SingleAdapter(MemoryRuntime):
    """One proxied adapter: its own id serves, the listed `nini` row does not."""

    def __init__(self, workspace: Path, own: str = "ext") -> None:
        super().__init__(workspace=workspace)
        self.agent_id = own
        self.spec = SimpleNamespace(id=own, transport="stdio")

    async def agents(self) -> dict[str, Any]:
        return {"default": self.agent_id, "items": [{"id": self.agent_id}]}


def _router(workspace: Path, ids: tuple[str, ...], *, core_id: str | None) -> MemoryRuntime:
    runtime = MemoryRuntime(workspace=workspace)
    runtime.registry = _Registry(ids, core_id=core_id)  # type: ignore[attr-defined]
    return runtime


def _router_with_core(workspace: Path) -> MemoryRuntime:
    return _router(workspace, ("nini", "acp"), core_id="nini")


def _router_without_core(workspace: Path) -> MemoryRuntime:
    return _router(workspace, ("acp",), core_id=None)


#: shape -> (builder, servable ids, the one id the directory lists but this
#: shape cannot serve). `None` = this shape has no such row: a daemon that *is*
#: the built-in engine serves everything its directory lists.
SHAPES: dict[str, tuple[Any, set[str], str | None]] = {
    "core": (lambda ws: _Core(ws), {"nini"}, None),
    "single-adapter": (lambda ws: _SingleAdapter(ws), {"ext"}, "nini"),
    "router-with-core": (_router_with_core, {"nini", "acp"}, None),
    "router-without-core": (_router_without_core, {"acp"}, "nini"),
}

#: (shape, kind, id) — the four documented categories, per shape.
CASES: list[tuple[str, str, str]] = []
for _shape, (_build, _servable, _listed_only) in SHAPES.items():
    CASES.append((_shape, "servable", sorted(_servable)[0]))
    if _listed_only is not None:
        CASES.append((_shape, "listed-only", _listed_only))
    CASES.append((_shape, "ghost", "nope-not-an-agent"))

CASE_IDS = [f"{shape}-{kind}" for shape, kind, _agent in CASES]


# ------------------------------------------------------- one implementation


def _functions_naming(symbol: str) -> set[str]:
    """Module-level functions whose body mentions *symbol*."""
    tree = ast.parse(ROUTES.read_text(encoding="utf-8"))
    return {
        node.name
        for node in tree.body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        and any(isinstance(sub, ast.Name) and sub.id == symbol for sub in ast.walk(node))
    }


def _functions_with_constant(text: str) -> set[str]:
    """Module-level functions whose body contains the string constant *text*."""
    tree = ast.parse(ROUTES.read_text(encoding="utf-8"))
    return {
        node.name
        for node in tree.body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        and any(isinstance(sub, ast.Constant) and sub.value == text for sub in ast.walk(node))
    }


def _functions_raising(status: int, code: str) -> set[str]:
    """Module-level functions that `raise ApiError(status, code, …)`."""
    tree = ast.parse(ROUTES.read_text(encoding="utf-8"))
    found: set[str] = set()
    for node in tree.body:
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        for sub in ast.walk(node):
            if not isinstance(sub, ast.Raise) or not isinstance(sub.exc, ast.Call):
                continue
            call = sub.exc
            name = getattr(call.func, "id", getattr(call.func, "attr", ""))
            if name != "ApiError" or len(call.args) < 2:
                continue
            first, second = call.args[0], call.args[1]
            if (
                isinstance(first, ast.Constant)
                and first.value == status
                and isinstance(second, ast.Constant)
                and second.value == code
            ):
                found.add(node.name)
    return found


def test_there_is_exactly_one_agent_judgement() -> None:
    """A second copy of "is this id bindable" must fail here, not in production.

    T1089 deleted `_validate_agent`. If it (or any equivalent) comes back it has
    to ask `_servable_agent_ids` / the directory, and this tripwire sees it. The
    three names left are one judgement plus the two *read* paths §51.2 defines
    (`?agent=` filter and `GET /api/agents/{id}/sessions`), which answer with
    their own, documented shape (200-empty / 404) and never write.
    """
    assert _functions_naming("_servable_agent_ids") == {
        "list_sessions",  # §51.2 `?agent=` — read, 200 + that agent's real set
        "_require_known_agent",  # §51.2 read path — 404 only for an unlisted id
        "_require_bindable_agent",  # §51.2 writes — the one judgement
    }
    assert _functions_naming("_directory_agent_ids") == {
        "_require_known_agent",
        "_require_bindable_agent",
    }
    # ...and only the judgement may speak for the *writes*: the code a client
    # acts on (`agent_not_available`) exists exactly once.
    assert _functions_raising(422, "unknown_agent") == {"_require_bindable_agent"}
    assert _functions_with_constant("agent_not_available") == {"_require_bindable_agent"}

    names = {
        node.name
        for node in ast.parse(ROUTES.read_text(encoding="utf-8")).body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
    }
    assert "_validate_agent" not in names, (
        "the second judgement is back — merge it, do not stack it"
    )


# ------------------------------------------- the one judgement, one table


@pytest.mark.asyncio
@pytest.mark.parametrize(("shape", "kind", "agent_id"), CASES, ids=CASE_IDS)
async def test_the_one_judgement_reproduces_the_documented_table(
    tmp_path: Path, shape: str, kind: str, agent_id: str
) -> None:
    """Contract §51.2, row by row, over every runtime shape.

    The pre-merge pair happened to agree here; this pins the *one* function to
    the documented answer, so a future edit cannot pick the deleted copy's
    answer instead.
    """
    build, _servable, _listed_only = SHAPES[shape]
    runtime = build(tmp_path / "ws")

    if kind == "servable":
        await _require_bindable_agent(runtime, agent_id)  # no raise: this daemon binds it
        return

    expected = "agent_not_available" if kind == "listed-only" else "unknown_agent"
    with pytest.raises(ApiError) as caught:
        await _require_bindable_agent(runtime, agent_id)
    assert (caught.value.status_code, caught.value.code) == (422, expected), caught.value.body()
    if expected == "agent_not_available":
        # The message must not claim the id is unknown — it is in the directory
        # the same client just read (that is what T1034 is about).
        assert "listed" in caught.value.message and agent_id in caught.value.message


@pytest.mark.parametrize("shape", sorted(SHAPES))
def test_the_shapes_really_have_the_rows_they_claim(tmp_path: Path, shape: str) -> None:
    """Guard the premise: "listed but unservable" must be a real shape, not a typo."""
    build, servable, listed_only = SHAPES[shape]
    runtime = build(tmp_path / "ws")
    assert _servable_agent_ids(runtime) == servable
    # `nini` is the built-in engine row every catalogue carries (§51.1), so on a
    # shape that cannot serve it, it is exactly the listed-but-unservable id.
    assert listed_only in (None, "nini")


# ------------------------------- create and PATCH reach the same verdict


@contextmanager
def _authed(app: Any) -> Iterator[TestClient]:
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        yield client


def _app(tmp_path: Path, runtime: Any) -> Any:
    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    return create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off"),
        runtime=runtime,
    )


@pytest.mark.parametrize(("shape", "kind", "agent_id"), CASES, ids=CASE_IDS)
def test_create_and_patch_reach_the_same_verdict(
    tmp_path: Path, shape: str, kind: str, agent_id: str
) -> None:
    """The same `agent` in either verb gets the **same** answer — whole dict equal.

    A client that already handles `POST`'s refusal must not need a second branch
    for `PATCH`, and a *servable* id must reach the same engine from both. This
    is the assertion the deleted second judgement could not survive: it answered
    `422 unknown_agent` where this one answers `422 agent_not_available`.
    """
    build, _servable, _listed_only = SHAPES[shape]
    app = _app(tmp_path, build(tmp_path / "ws"))

    with _authed(app) as client:
        row = client.post("/api/sessions", json={"title": "the row"}).json()
        from_create = client.post("/api/sessions", json={"agent": agent_id})
        from_patch = client.patch(f"/api/sessions/{row['id']}", json={"agent": agent_id})

        if from_create.status_code >= 400:
            assert from_patch.status_code == from_create.status_code, (
                from_create.text,
                from_patch.text,
            )
            assert from_patch.json() == from_create.json(), (
                from_create.json(),
                from_patch.json(),
            )
        else:
            # Same conclusion on the success side too: the *engine the client
            # gets* is the one it named, from both entry points (no absorption).
            assert from_create.status_code == 201, from_create.text
            assert from_patch.status_code == 200, from_patch.text
            assert from_patch.json()["session"]["engine"] == from_create.json()["engine"]


@pytest.mark.parametrize("shape", sorted(SHAPES))
def test_echo_is_a_judgement_refusal_in_both_verbs(tmp_path: Path, shape: str) -> None:
    """`echo` is server-only (`400 invalid_agent`) — decided *with* the judgement.

    On a runtime with no `bind_session_agent` PATCH used to answer `501
    agent_switch_unsupported` first, because the echo check sat behind the
    capability probe: the same body create calls `400` became "this daemon cannot
    rebind". Both verbs now decide it before any capability question.
    """
    build, _servable, _listed_only = SHAPES[shape]
    runtime = build(tmp_path / "ws")
    # Strip the rebind hook: the shape where the ordering used to leak a 501.
    runtime.bind_session_agent = None  # type: ignore[assignment]
    app = _app(tmp_path, runtime)

    with _authed(app) as client:
        row = client.post("/api/sessions", json={"title": "the row"}).json()
        from_create = client.post("/api/sessions", json={"agent": "echo"})
        from_patch = client.patch(f"/api/sessions/{row['id']}", json={"agent": "echo"})

        assert from_create.status_code == from_patch.status_code == 400, (
            from_create.text,
            from_patch.text,
        )
        assert from_patch.json() == from_create.json(), (from_create.json(), from_patch.json())
        assert from_patch.json()["code"] == "invalid_agent"


def test_blank_agent_stays_a_create_only_convenience(tmp_path: Path) -> None:
    """Pinned asymmetry, deliberately *not* unified (it is not an agent id).

    `POST {"agent": "  "}` reads as "no explicit engine" (pre-§43 shape, kept
    byte-for-byte). `PATCH {"agent": "  "}` cannot mean that — a PATCH names the
    field to change it, so a blank one is `400 invalid_agent` instead of a silent
    "leave it alone". Both are decided before the judgement (which has no id to
    judge), so neither can drift with it.
    """
    app = _app(tmp_path, _Core(tmp_path / "ws"))

    with _authed(app) as client:
        created = client.post("/api/sessions", json={"agent": "   "})
        assert created.status_code == 201, created.text
        assert created.json()["engine"] == "nini"

        row = created.json()
        refused = client.patch(f"/api/sessions/{row['id']}", json={"agent": "   "})
        assert refused.status_code == 400, refused.text
        assert refused.json()["code"] == "invalid_agent", refused.json()


# ------------------------------------------ T1108: the write-path invariant


class _BadDefaultRegistry(_Registry):
    """A registry whose declared default id is not in its own catalogue."""

    def default_spec(self) -> Any:
        return SimpleNamespace(id="ghost", transport="stdio")


def test_create_judges_the_resolved_binding_before_writing_anything(tmp_path: Path) -> None:
    """T1108 check 2: the id `_create_binding` resolves is judged before the write.

    The request names **no** agent, so check 1 (the explicit-request check) has
    nothing to judge; `_create_binding` falls back to the registry's default id
    (`ghost`), which this daemon cannot serve. The write-path invariant must
    refuse it with 422 and leave **no row** behind — deleting check 2 turns this
    into a 201 whose session is bound to an id nothing can run.
    """
    runtime = _router(tmp_path / "ws", ("acp",), core_id=None)
    runtime.registry = _BadDefaultRegistry(("acp",), core_id=None)  # type: ignore[attr-defined]
    runtime.echo_supported = lambda: False  # type: ignore[attr-defined]
    app = _app(tmp_path, runtime)

    with _authed(app) as client:
        assert client.get("/api/sessions").json()["items"] == []
        refused = client.post("/api/sessions", json={"title": "ghost default"})
        assert refused.status_code == 422, refused.text
        assert refused.json()["code"] == "unknown_agent", refused.json()
        assert client.get("/api/sessions").json()["items"] == []
