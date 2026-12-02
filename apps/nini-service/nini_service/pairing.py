"""Pairing-code generation and hashing (contract v1.3 §16).

The service is the only place a pairing code exists in plaintext. It shows the
code to the user (`XXXXX-XXXXX`, 10 Crockford Base32 chars = 50 bits) and sends
the relay nothing but

    code_hash = base64url(sha256(utf8(canonical_code)))

Canonical form (shared with `nini_relay.pairing`, do not diverge): uppercase,
dashes/whitespace removed, Crockford confusions folded (I/L -> 1, O -> 0).

`client_token` is the reconnect credential the relay hands back on the first
route: clients present `sha256(client_token)` implicitly by sending the token as
`?ct=`, so a consumed single-use code does not lock an auto-reconnecting client
out.
"""

from __future__ import annotations

import base64
import hashlib
import secrets

CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
CODE_CHARS = 10  # 10 * 5 = 50 bits
_TRANSLATE = str.maketrans({"I": "1", "L": "1", "O": "0"})


def normalize_pairing_code(code: str) -> str:
    cleaned = "".join(ch for ch in code if not ch.isspace() and ch != "-")
    return cleaned.upper().translate(_TRANSLATE)


def generate_pairing_code() -> str:
    """50-bit Crockford Base32 code; the canonical (dash-free) form."""
    value = secrets.randbelow(1 << (CODE_CHARS * 5))
    chars = []
    for _ in range(CODE_CHARS):
        chars.append(CROCKFORD[value & 31])
        value >>= 5
    return "".join(reversed(chars))


def display_pairing_code(code: str) -> str:
    """`XXXXX-XXXXX` for humans; `nini pair` prints this verbatim."""
    canonical = normalize_pairing_code(code)
    return f"{canonical[:5]}-{canonical[5:]}" if len(canonical) == CODE_CHARS else canonical


def pairing_code_hash(code: str) -> str:
    """Unpadded base64url of sha256 over the canonical code."""
    digest = hashlib.sha256(normalize_pairing_code(code).encode("utf-8")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def client_token_hash(token: str) -> str:
    digest = hashlib.sha256(token.encode("utf-8")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


__all__ = [
    "CODE_CHARS",
    "CROCKFORD",
    "client_token_hash",
    "display_pairing_code",
    "generate_pairing_code",
    "normalize_pairing_code",
    "pairing_code_hash",
]
