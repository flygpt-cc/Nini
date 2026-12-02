"""Pairing-code canonical form and hashing (contract v1.3 §16).

The service owns pairing codes. A relay only ever sees
``code_hash = base64url(sha256(utf8(canonical_code)))`` and never the code
itself, so a leaked registry dump cannot be used to connect.

The canonical form is defined here once:

* uppercase;
* dashes / whitespace removed (``XXXXX-XXXXX`` -> ``XXXXXXXXXX``);
* Crockford confusions folded: ``I``/``L`` -> ``1``, ``O`` -> ``0``.

Clients must hash that canonical form. ``nini_service.pairing`` mirrors this
module verbatim (the two apps cannot import each other); the relay tests pin the
wire format so a drift is a test failure, not a silent pairing outage.
"""

from __future__ import annotations

import base64
import hashlib
import secrets

# Crockford Base32: no I, L, O, U.
CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
CODE_CHARS = 10  # 10 * 5 = 50 bits
HASH_BYTES = 32
HASH_CHARS = 43  # base64url of 32 bytes, unpadded
_TRANSLATE = str.maketrans({"I": "1", "L": "1", "O": "0"})


def normalize_pairing_code(code: str) -> str:
    """Canonical form used as the sha256 input on every end."""
    cleaned = "".join(ch for ch in code if not ch.isspace() and ch != "-")
    return cleaned.upper().translate(_TRANSLATE)


def pairing_code_hash(code: str) -> str:
    """``base64url(sha256(utf8(canonical_code)))`` without padding."""
    digest = hashlib.sha256(normalize_pairing_code(code).encode("utf-8")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def display_pairing_code(code: str) -> str:
    """``XXXXX-XXXXX`` for humans; the hash never uses this form."""
    canonical = normalize_pairing_code(code)
    return f"{canonical[:5]}-{canonical[5:]}" if len(canonical) == CODE_CHARS else canonical


def is_pairing_code_hash(value: str) -> bool:
    """True for a 43-char unpadded base64url sha256 digest."""
    if len(value) != HASH_CHARS:
        return False
    return all(ch.isascii() and (ch.isalnum() or ch in "-_") for ch in value)


def client_token_hash(token: str) -> str:
    """`base64url(sha256(utf8(token)))` — the relay stores only this."""
    digest = hashlib.sha256(token.encode("utf-8")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def new_client_token() -> str:
    """32 random bytes, urlsafe: a client's proof that it already paired."""
    return secrets.token_urlsafe(32)


def generate_pairing_code() -> str:
    """A 50-bit Crockford Base32 code (service side; the relay never mints these)."""
    value = secrets.randbelow(1 << (CODE_CHARS * 5))
    chars = []
    for _ in range(CODE_CHARS):
        chars.append(CROCKFORD[value & 31])
        value >>= 5
    return "".join(reversed(chars))


__all__ = [
    "CODE_CHARS",
    "CROCKFORD",
    "HASH_CHARS",
    "client_token_hash",
    "display_pairing_code",
    "generate_pairing_code",
    "new_client_token",
    "is_pairing_code_hash",
    "normalize_pairing_code",
    "pairing_code_hash",
]
