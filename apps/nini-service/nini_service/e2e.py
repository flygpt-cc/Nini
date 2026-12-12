"""End-to-end encryption for bridged relay channels (contract v1.3 §17).

The relay forwards opaque base64 frames, so it never sees plaintext once the
handshake below has happened. Everything here is the *service* half:

    service → client   {"t":"e2e.hello","v":1,"pk":"<b64 x25519 pub>","salt":"<b64 16B>"}
    client → service   {"t":"e2e.init","pk":"<b64 x25519 pub>"}
    both: shared = X25519(own_priv, peer_pub)
          ikm    = shared || sha256(utf8(canonical_code))
          key    = HKDF-SHA256(ikm, salt, info="nini-e2e-v1", len=32)
    client → service   {"t":"e2e.ready","proof":"<b64 HMAC(key,"client-ready")>"}
    service → client   {"t":"e2e.ok","proof":"<b64 HMAC(key,"server-ok")>"}

After `e2e.ok`, every bridged `frame.payload` is `nonce(12) || AES-256-GCM(key,
plaintext, aad=<channel_id>)`. Anything else — a plaintext business frame, a
tampered ciphertext, a payload sealed with the wrong channel id — is
`{"t":"error","code":"e2e_failed"}` plus a disconnect. There is deliberately no
"fall back to plaintext" branch.

Design notes
------------
* The service never needs the plaintext pairing code to derive the key: §17 feeds
  `sha256(utf8(code))` into the KDF, which is exactly what `code_digest()` returns.
  We keep digests (bounded, expiring), never the code.
* One machine serves every client it ever paired with, and a client connects with
  whichever code it was given (including a `?ct=` reconnect), so the client does
  not tell us which code it used. The HMAC proof is what tells us: derive one
  candidate key per live digest and keep the one whose proof verifies. Usually
  there is exactly one candidate.
* `SecureChannel` is a `SocketLike` (`nini_service.ws.SocketLike`), so
  `serve_stream()` runs unchanged on it — same hello/replay/heartbeat/RPC code
  path as a direct `/ws` client, just sealed.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import os
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from nini_service.pairing import normalize_pairing_code

INFO = b"nini-e2e-v1"
CLIENT_PROOF = b"client-ready"
SERVER_PROOF = b"server-ok"
KEY_BYTES = 32
SALT_BYTES = 16
NONCE_BYTES = 12
TAG_BYTES = 16
# Contract §17: a handshake that is not finished in 10 s is a failure. Tests shrink it.
HANDSHAKE_TIMEOUT = 10.0
# Keep the client from parking an unbounded number of half-open handshakes.
MAX_HANDSHAKE_FRAMES = 8


class E2EFailed(Exception):
    """The handshake or a later decryption failed; the channel must be dropped."""


# --------------------------------------------------------------------- encoding
def b64e(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def b64d(text: Any) -> bytes:
    """Accept standard *and* url-safe base64, with or without padding."""
    if not isinstance(text, str):
        raise E2EFailed(f"expected base64 string, got {type(text).__name__}")
    value = text.strip().replace("-", "+").replace("_", "/")
    value += "=" * (-len(value) % 4)
    try:
        return base64.b64decode(value, validate=True)
    except (ValueError, TypeError) as exc:
        raise E2EFailed("payload is not valid base64") from exc


def code_digest(code: str) -> bytes:
    """`sha256(utf8(canonical_code))` — the only part of the code the KDF uses."""
    return hashlib.sha256(normalize_pairing_code(code).encode("utf-8")).digest()


def derive_key(shared: bytes, digest: bytes, salt: bytes) -> bytes:
    """HKDF-SHA256 over `shared || sha256(code)`, per contract §17."""
    ikm = shared + digest
    return HKDF(algorithm=hashes.SHA256(), length=KEY_BYTES, salt=salt, info=INFO).derive(ikm)


def proof(key: bytes, message: bytes) -> bytes:
    return hmac.new(key, message, hashlib.sha256).digest()


def seal(key: bytes, aad: bytes, plaintext: bytes) -> bytes:
    """`nonce(12) || AES-256-GCM(key, plaintext, aad)`."""
    nonce = os.urandom(NONCE_BYTES)
    return nonce + AESGCM(key).encrypt(nonce, plaintext, aad)


def open_sealed(key: bytes, aad: bytes, blob: bytes) -> bytes:
    if len(blob) < NONCE_BYTES + TAG_BYTES:
        raise E2EFailed("payload is shorter than a nonce + tag")
    nonce, body = blob[:NONCE_BYTES], blob[NONCE_BYTES:]
    try:
        return AESGCM(key).decrypt(nonce, body, aad)
    except InvalidTag as exc:
        raise E2EFailed("decrypt failed (bad key, tampered payload or wrong aad)") from exc


def public_bytes(key: X25519PrivateKey) -> bytes:
    return key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)


# ------------------------------------------------------------------ secure socket
class SecureChannel:
    """A `SocketLike` that seals/opens every payload after the handshake."""

    # Contract §43: anything served over a §17-proven relay channel is a guest.
    # The marker (not the peer address) is what `ws.serve_stream` trusts.
    is_guest = True

    def __init__(
        self,
        channel: Any,
        key: bytes,
        channel_id: str,
        pairing_digest: bytes | None = None,
    ) -> None:
        self.channel = channel
        self.key = key
        self.aad = channel_id.encode("utf-8")
        # The digest of the pairing code whose HMAC proof matched. Server-side
        # only: it is the policy key (`code_id`) and must never be sent down.
        self.pairing_digest = pairing_digest
        self._pushed: list[str] = []
        self._failed = False

    @property
    def ch(self) -> str:
        return str(self.channel.ch)

    async def send_json(self, data: Any) -> None:
        await self._send(json.dumps(data).encode("utf-8"))

    async def send_text(self, text: str) -> None:
        await self._send(str(text).encode("utf-8"))

    async def _send(self, plaintext: bytes) -> None:
        await self.channel.send_payload(seal(self.key, self.aad, plaintext))

    async def receive_text(self) -> str:
        if self._pushed:
            return self._pushed.pop(0)
        blob = await self.channel.next_payload()
        try:
            return self._open(blob)
        except E2EFailed as exc:
            await self.refuse(str(exc))
            raise

    async def first_text(self, timeout: float) -> str | None:
        if self._pushed:
            return self._pushed.pop(0)
        try:
            blob = await asyncio.wait_for(self.channel.next_payload(), timeout)
        except TimeoutError:
            return None
        try:
            return self._open(blob)
        except E2EFailed as exc:
            await self.refuse(str(exc))
            raise

    def push_back(self, text: str) -> None:
        self._pushed.insert(0, text)

    async def close(self, code: int = 1000, reason: str = "") -> None:
        await self.channel.close(code=code, reason=reason)

    def _open(self, blob: bytes) -> str:
        try:
            return open_sealed(self.key, self.aad, blob).decode("utf-8")
        except UnicodeDecodeError as exc:
            raise E2EFailed("plaintext is not UTF-8") from exc

    async def refuse(self, reason: str = "decrypt failed") -> None:
        """Tell the peer (in plaintext, the only channel left) and hang up."""
        if self._failed:
            return
        self._failed = True
        try:
            await self.channel.send_json({"t": "error", "code": "e2e_failed", "message": reason})
        finally:
            await self.channel.hangup("e2e_failed")


# ------------------------------------------------------------------- handshake
async def read_control(channel: Any, expected: str) -> dict[str, Any]:
    """Read one plaintext `t`-frame; refuse anything else (contract §17)."""
    for _ in range(MAX_HANDSHAKE_FRAMES):
        blob = await channel.next_payload()
        try:
            frame = json.loads(blob.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as exc:
            raise E2EFailed(f"expected {expected!r}, got a non-JSON payload") from exc
        if not isinstance(frame, dict):
            raise E2EFailed(f"expected {expected!r}, got a non-object frame")
        kind = frame.get("t")
        if kind == expected:
            return frame
        # A pre-handshake business frame (`type: …`) is a plaintext downgrade attempt.
        raise E2EFailed(f"expected {expected!r}, got {kind or frame.get('type')!r}")
    raise E2EFailed(f"too many frames before {expected!r}")


async def server_handshake(
    channel: Any,
    digests: list[bytes],
    *,
    channel_id: str | None = None,
    timeout: float | None = None,
) -> SecureChannel:
    """Run the §17 handshake on a plaintext relay channel.

    On any failure the peer gets `{"t":"error","code":"e2e_failed"}` and the
    channel is closed; the caller just returns.
    """
    limit = HANDSHAKE_TIMEOUT if timeout is None else float(timeout)
    aad = channel_id or str(channel.ch)
    private = X25519PrivateKey.generate()
    salt = os.urandom(SALT_BYTES)
    await channel.send_json(
        {"t": "e2e.hello", "v": 1, "pk": b64e(public_bytes(private)), "salt": b64e(salt)}
    )
    try:
        async with asyncio.timeout(limit):
            init = await read_control(channel, "e2e.init")
            ready = await read_control(channel, "e2e.ready")
            peer_public = X25519PublicKey.from_public_bytes(b64d(init.get("pk")))
            shared = private.exchange(peer_public)
            expected = b64d(ready.get("proof"))
            key = None
            matched: bytes | None = None
            for digest in digests:
                candidate = derive_key(shared, digest, salt)
                if hmac.compare_digest(proof(candidate, CLIENT_PROOF), expected):
                    key = candidate
                    matched = digest
                    break
            if key is None:
                raise E2EFailed("client proof does not match any live pairing code")
            await channel.send_json({"t": "e2e.ok", "proof": b64e(proof(key, SERVER_PROOF))})
    except (TimeoutError, E2EFailed, ValueError) as exc:
        message = "handshake timed out" if isinstance(exc, TimeoutError) else str(exc)
        await _refuse(channel, message)
        raise E2EFailed(message) from exc
    return SecureChannel(channel, key, aad, pairing_digest=matched)


async def _refuse(channel: Any, reason: str) -> None:
    try:
        await channel.send_json({"t": "error", "code": "e2e_failed", "message": reason})
    finally:
        # We are *inside* the channel's own session task here; `hangup` tells the
        # relay and marks the queue closed without cancelling ourselves.
        await channel.hangup("e2e_failed")


__all__ = [
    "CLIENT_PROOF",
    "E2EFailed",
    "HANDSHAKE_TIMEOUT",
    "INFO",
    "SERVER_PROOF",
    "SecureChannel",
    "b64d",
    "b64e",
    "code_digest",
    "derive_key",
    "open_sealed",
    "proof",
    "read_control",
    "seal",
    "server_handshake",
]
