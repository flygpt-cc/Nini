"""T956 — 「按码授权只对该码生效」:钉住**闸门**,不只是快照。

三层解析的唯一实现是 `GuestPolicy.state()`（`guest_policy.py:571-584`）::

    code 覆盖  >  用户模板  >  default  >  内置默认

每次请求现查（contract §43.1 / §43.9.2）。T834 的
`test_effective_policy_api.py` 钉住的是 **`/api/info.effective` 的快照**;这里钉住
**闸门本身**（`rpc._guest_gate` → `policy.state(cap, actor["code_id"])`,
`rpc.py:210`）,因为两者错法的后果不同:快照错了只是按钮亮着,闸门错了是
**一个访客拿到另一个访客的权限**,而且**静默**（没有 500、没有日志,只有 201）。

四条矩阵（卡片原话）:

1. `deny(A) + allow(B)` → A 拒、B 过;
2. `allow(A) + deny(B)` → 反过来（同一对活通道,不重连）;
3. `allow` 只在 default 层 → 两码都过（证明继承）;
4. `deny` 在码层 + `allow` 在 default 层 → 该码被拒（证明码层能**收窄**）。

**为什么必须走密封通道**:`code_id` 只来自
`SecureChannel.pairing_digest`(`guest_policy.py:422-435` → `actor_from_socket`),
而该字段由 §17 握手填(`e2e.py:199-266`:逐条试 `derive_key(shared, digest, salt)`,
HMAC 命中的 digest 留下)。明文 relay(`NINI_E2E=off`)下
`RelayChannel.pairing_digest` 恒为 `None` → `code_id=null` → 只吃 default 层,
码层**不可达**。那是契约写明的降级(§43.1:「`e2e=off`（仅测试/可信本地跳）时
没有 digest，`code_id=null`，只吃 `default`」),由本文件最后一条测试单独钉住。

密封 harness 照抄 `test_e2e.bridge`（`RelayChannel` + 真 `RelayClient` +
`FakeConnector`）,不另造一套。
"""

from __future__ import annotations

import asyncio
import json
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from nini_service.guest_policy import ALLOW, DENY, default_states
from nini_service.pairing_store import code_sha256

CODE_A = "AAAAA-BBBBB"
CODE_B = "CCCCC-DDDDD"
#: `POST /api/sessions` 的位。T803 起出厂 deny:访客要开会话必须是主机**按码**给的,
#: 所以它同时是「码层 allow 生效」和「码层 deny 收窄」的探针。
CAP = "sessions.create"


# ------------------------------------------------------------------ harness
@asynccontextmanager
async def two_sealed_guests(workspace: Path, tmp_path: Path) -> Any:
    """两条**密封**通道,各自一张码,加**出厂默认档**。

    `test_e2e.bridge` 为了量传输层,会在 `home` 预置一份 allow-all 的
    `guest-policy.json`(它的注释说得很清楚:策略断言归 `test_guest_policy.py`)。
    矩阵要的是出厂默认（`sessions.create` = deny),所以进 lifespan 之后用公开 API
    改回 `default_states()`:`set_default` 存的是与内置默认的差异,改回默认即清空
    default 行,`default()` 于是逐位等于内置默认。
    """
    from test_e2e import bridge

    async with bridge(workspace, tmp_path / "home", codes=(CODE_A, CODE_B)) as (b, _runtime):
        policy = b.app.state.guest_policy
        policy.set_default(default_states())
        assert policy.default() == default_states(), "fixture did not reach the shipped default"
        assert policy.codes() == {}

        b.open("ch_a")
        client_a, _hello_a = await b.handshake(CODE_A, "ch_a")
        b.open("ch_b")
        client_b, _hello_b = await b.handshake(CODE_B, "ch_b")
        yield b, policy, client_a, client_b


def refusal_code_ids(b: Any, ch: str) -> set[str | None]:
    """This channel's audit entries' `code_id` — 闸门到底拿哪张码在查。

    `GuestAudit.record` 抄的是 `actor["code_id"]`（`guest_policy.py:459-468`）,
    也就是**密封通道握手命中的那张码的摘要**;匿名访客在这里是 `None`。
    """
    return {
        entry["code_id"] for entry in b.app.state.guest_audit.recent() if entry["channel"] == ch
    }


async def create_session(b: Any, client: Any, ch: str, frame_id: str) -> dict[str, Any]:
    """The probe: `POST /api/sessions`, sealed, only needs `sessions.create`."""
    return await b.rpc(client, frame_id, "POST", "/api/sessions", {"title": f"t-{ch}"}, ch=ch)


def assert_granted(result: dict[str, Any]) -> None:
    assert result["status"] == 201, result


def assert_refused(result: dict[str, Any], capability: str = CAP) -> None:
    assert result["status"] == 403, result
    assert result["body"]["code"] == "guest_forbidden", result
    assert result["body"]["capability"] == capability, result
    assert result["body"]["reason"] == "deny", result


async def effective(b: Any, client: Any, ch: str, frame_id: str) -> dict[str, Any]:
    result = await b.rpc(client, frame_id, "GET", "/api/info", ch=ch)
    assert result["status"] == 200, result
    return result["body"]["effective"]


# ------------------------------------------------- 1. allow(A) must not reach B
def test_allow_on_one_code_does_not_reach_the_other(workspace: Path, tmp_path: Path) -> None:
    """给 A 开 `sessions.create`,B 不会因此拿到它 —— 这条错了就是越权。"""

    async def scenario() -> None:
        async with two_sealed_guests(workspace, tmp_path) as (b, policy, client_a, client_b):
            policy.set_code(code_sha256(CODE_A), {CAP: ALLOW})

            assert_granted(await create_session(b, client_a, "ch_a", "a1"))
            assert_refused(await create_session(b, client_b, "ch_b", "b1"))

            # 排查证据:拒绝记在 **B 的摘要**上。若 code_id 掉了(匿名),闸门
            # 只会给 default 层,而 A 也会被拒 —— 这两条断言各自钉住一半。
            assert refusal_code_ids(b, "ch_b") == {code_sha256(CODE_B)}
            assert refusal_code_ids(b, "ch_a") == set(), "A 没被拒过"

            # 快照与闸门对同一张码说同一句话(A 的 source=code,B 的 source=default)。
            assert (await effective(b, client_a, "ch_a", "ia"))["source"] == "code"
            assert CAP in (await effective(b, client_a, "ch_a", "ia2"))["capabilities"]
            assert (await effective(b, client_b, "ch_b", "ib"))["source"] == "default"
            assert CAP not in (await effective(b, client_b, "ch_b", "ib2"))["capabilities"]

    asyncio.run(scenario())


# ------------------------------------ 2. the reverse: allow(B) must not reach A
def test_allow_on_the_other_code_reverses_the_answer(workspace: Path, tmp_path: Path) -> None:
    """同一对活通道,把 allow 换到 B:A 拒、B 过 —— 证明答案跟着码走,不跟连接走。"""

    async def scenario() -> None:
        async with two_sealed_guests(workspace, tmp_path) as (b, policy, client_a, client_b):
            policy.set_code(code_sha256(CODE_B), {CAP: ALLOW})

            assert_refused(await create_session(b, client_a, "ch_a", "a1"))
            assert_granted(await create_session(b, client_b, "ch_b", "b1"))

            assert refusal_code_ids(b, "ch_a") == {code_sha256(CODE_A)}
            assert refusal_code_ids(b, "ch_b") == set(), "B 没被拒过"

            assert (await effective(b, client_b, "ch_b", "ib"))["source"] == "code"
            assert (await effective(b, client_a, "ch_a", "ia"))["source"] == "default"

    asyncio.run(scenario())


# ------------------------------------------- 3. a default-layer allow is inherited
def test_a_default_layer_allow_reaches_every_code(workspace: Path, tmp_path: Path) -> None:
    """`allow` 只在 default 层:两张码都过 —— 码层没有存储行就必须继承。"""

    async def scenario() -> None:
        async with two_sealed_guests(workspace, tmp_path) as (b, policy, client_a, client_b):
            policy.set_default({CAP: ALLOW})
            assert policy.codes() == {}, "默认层的变化不该写出码行"

            assert_granted(await create_session(b, client_a, "ch_a", "a1"))
            assert_granted(await create_session(b, client_b, "ch_b", "b1"))

            for ch, client, frame_id in (
                ("ch_a", client_a, "ia"),
                ("ch_b", client_b, "ib"),
            ):
                snapshot = await effective(b, client, ch, frame_id)
                assert snapshot["source"] == "default", (ch, snapshot)
                assert CAP in snapshot["capabilities"], (ch, snapshot)
            # 谁都没被拒过:继承是「放行」,不是「匿名兜底」。
            assert not [e for e in b.app.state.guest_audit.recent() if e["type"] == "guest.denied"]

    asyncio.run(scenario())


# ---------------------------------------- 4. a code-layer deny narrows the default
def test_a_code_layer_deny_narrows_a_default_allow(workspace: Path, tmp_path: Path) -> None:
    """default 允许 + A 的码行 deny → A 被拒、B 照过(码层能**收窄**)。"""

    async def scenario() -> None:
        async with two_sealed_guests(workspace, tmp_path) as (b, policy, client_a, client_b):
            policy.set_default({CAP: ALLOW})
            # 码层存的是「与它本该继承到的值」的差异,所以这里必须真的落一行。
            policy.set_code(code_sha256(CODE_A), {CAP: DENY})
            assert policy.codes() == {code_sha256(CODE_A): {CAP: DENY}}, policy.codes()

            assert_refused(await create_session(b, client_a, "ch_a", "a1"))
            assert_granted(await create_session(b, client_b, "ch_b", "b1"))

            snapshot = await effective(b, client_a, "ch_a", "ia")
            assert snapshot["source"] == "code", snapshot
            assert CAP not in snapshot["capabilities"], snapshot

    asyncio.run(scenario())


# --------------------------- 5. the plaintext caveat, pinned (not a regression)
async def plain_rpc(
    b: Any, ch: str, method: str, path: str, body: Any = None, timeout: float = 5.0
) -> dict[str, Any]:
    """Push one **plaintext** rpc frame and wait for its result (no handshake)."""
    frame_id = f"p-{method.replace('/', '_')}-{time.monotonic_ns()}"
    frame: dict[str, Any] = {"type": "rpc", "id": frame_id, "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    b.push(frame, ch)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for payload in b.payloads(ch):
            try:
                event = json.loads(payload)
            except (ValueError, UnicodeDecodeError):
                continue
            if (
                isinstance(event, dict)
                and event.get("type") == "rpc.result"
                and event.get("id") == frame_id
            ):
                return event
        await asyncio.sleep(0.01)
    raise AssertionError(f"no rpc.result for {frame_id}")


# ------------------------- 6. T964: one user, two codes, user template + code tier
@asynccontextmanager
async def one_user_two_codes(workspace: Path, tmp_path: Path) -> Any:
    """Two sealed codes **owned by the same user** (T964 combination cases).

    `bridge(codes=...)` gives each code its own `未命名` user; the combination
    this file needs is one person holding both codes, so the store row is
    seeded directly before the app opens it.
    """
    from nini_service.pairing_store import PairingStore
    from test_e2e import bridge

    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    store = PairingStore(home / "nini.db", "mac-test")
    try:
        user = store.create_user(name="甲")
        store.add_code(user.id, CODE_A)
        store.add_code(user.id, CODE_B)
    finally:
        store.close()
    async with bridge(workspace, home) as (b, _runtime):
        policy = b.app.state.guest_policy
        policy.set_default(default_states())
        assert policy.codes() == {}
        b.open("ch_a")
        client_a, _hello_a = await b.handshake(CODE_A, "ch_a")
        b.open("ch_b")
        client_b, _hello_b = await b.handshake(CODE_B, "ch_b")
        yield b, policy, user.id, client_a, client_b


def test_t964_user_template_deny_refuses_both_codes(workspace: Path, tmp_path: Path) -> None:
    """default allow + user template deny → both codes of that user are refused."""

    async def scenario() -> None:
        async with one_user_two_codes(workspace, tmp_path) as (b, policy, user_id, ca, cb):
            policy.set_default({CAP: ALLOW})
            policy.set_user(user_id, {CAP: DENY})
            assert_refused(await create_session(b, ca, "ch_a", "a1"))
            assert_refused(await create_session(b, cb, "ch_b", "b1"))

    asyncio.run(scenario())


def test_t964_code_override_can_widen_past_a_user_template_deny(
    workspace: Path, tmp_path: Path
) -> None:
    """user template keeps deny, only code A widened to allow → A passes, B refused."""

    async def scenario() -> None:
        async with one_user_two_codes(workspace, tmp_path) as (b, policy, user_id, ca, cb):
            policy.set_default({CAP: ALLOW})
            policy.set_user(user_id, {CAP: DENY})
            policy.set_code(code_sha256(CODE_A), {CAP: ALLOW})
            # The code row stores the absolute differing value, so it really is a
            # widening against the user template (not a no-op diff).
            assert policy.codes() == {code_sha256(CODE_A): {CAP: ALLOW}}, policy.codes()
            assert_granted(await create_session(b, ca, "ch_a", "a1"))
            assert_refused(await create_session(b, cb, "ch_b", "b1"))

    asyncio.run(scenario())


def test_t964_code_override_can_narrow_below_a_user_template_allow(
    workspace: Path, tmp_path: Path
) -> None:
    """user template allow, only code A narrowed to deny → A refused, B passes."""

    async def scenario() -> None:
        async with one_user_two_codes(workspace, tmp_path) as (b, policy, user_id, ca, cb):
            policy.set_default({CAP: DENY})
            policy.set_user(user_id, {CAP: ALLOW})
            policy.set_code(code_sha256(CODE_A), {CAP: DENY})
            assert_refused(await create_session(b, ca, "ch_a", "a1"))
            assert_granted(await create_session(b, cb, "ch_b", "b1"))

    asyncio.run(scenario())


def test_t964_changing_the_user_template_does_not_invert_a_code_override(
    workspace: Path, tmp_path: Path
) -> None:
    """T964: the code tier is a diff *against the user template*, stored as the
    absolute value of each differing bit — changing the user template later
    must not flip a code's existing override.

    Sequence: user template allows, code A denies (override `{CAP: deny}`), then
    the user template is changed to deny. Code A must stay **denied** — the old
    wrong implementation that stored a diff as a boolean against `default`
    would have kept "diff" and re-applied it to the new base, turning A into
    allow. B follows the new template (denied).
    """

    async def scenario() -> None:
        async with one_user_two_codes(workspace, tmp_path) as (b, policy, user_id, ca, cb):
            policy.set_default({CAP: DENY})
            policy.set_user(user_id, {CAP: ALLOW})
            policy.set_code(code_sha256(CODE_A), {CAP: DENY})
            assert_refused(await create_session(b, ca, "ch_a", "a1"))
            assert_granted(await create_session(b, cb, "ch_b", "b1"))

            # Change the user template (allow → deny).
            policy.set_user(user_id, {CAP: DENY})
            assert_refused(await create_session(b, ca, "ch_a", "a2"))
            assert_refused(await create_session(b, cb, "ch_b", "b2"))
            # The code row kept the absolute value of the bit it overrode.
            assert policy.codes() == {code_sha256(CODE_A): {CAP: DENY}}, policy.codes()

    asyncio.run(scenario())


def test_t964_the_reverse_sequence_stays_session_safe(workspace: Path, tmp_path: Path) -> None:
    """Reverse drift: code A allow while user denies, then user allows → A stays allow."""

    async def scenario() -> None:
        async with one_user_two_codes(workspace, tmp_path) as (b, policy, user_id, ca, cb):
            policy.set_default({CAP: DENY})
            policy.set_user(user_id, {CAP: DENY})
            policy.set_code(code_sha256(CODE_A), {CAP: ALLOW})
            assert_granted(await create_session(b, ca, "ch_a", "a1"))
            assert_refused(await create_session(b, cb, "ch_b", "b1"))

            policy.set_user(user_id, {CAP: ALLOW})
            assert_granted(await create_session(b, ca, "ch_a", "a2"))
            assert_granted(await create_session(b, cb, "ch_b", "b2"))

    asyncio.run(scenario())


def test_a_plaintext_guest_is_anonymous_so_the_code_tier_cannot_apply(
    workspace: Path, tmp_path: Path
) -> None:
    """`NINI_E2E=off` → 没有 digest → `code_id=null` → 只吃 default(契约 §43.1)。

    这不是缺陷,是契约写明的降级(「`e2e=off`（仅测试/可信本地跳）时没有 digest,
    `code_id=null`,只吃 `default`」)。T948 的明文 relay fixture 因此在审计里看到
    `code_id: None`,只能打 default 层。钉住它,是为了让「off 模式下码层也生效」这种
    假设在 CI 里当场失败,而不是在生产里静默无效。
    """

    async def scenario() -> None:
        from test_e2e import bridge

        async with bridge(workspace, tmp_path / "home", e2e="off", codes=(CODE_A,)) as (b, _r):
            policy = b.app.state.guest_policy
            policy.set_default(default_states())
            policy.set_code(code_sha256(CODE_A), {CAP: ALLOW})

            b.open("ch_p")
            # 明文模式没有 §17 握手:直接推业务帧,没人会给它填 pairing_digest。
            assert_refused(await plain_rpc(b, "ch_p", "POST", "/api/sessions", {"title": "x"}))

            entries = [e for e in b.app.state.guest_audit.recent() if e["channel"] == "ch_p"]
            assert entries, "拒绝必须留审计"
            assert {entry["code_id"] for entry in entries} == {None}, entries

    asyncio.run(scenario())
