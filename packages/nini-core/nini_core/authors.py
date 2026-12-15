"""Who said it — identity for humans, and **never** for the model (T816).

A session can be spoken to by more than one person: the host on the machine and
any number of paired visitors, each of which arrives with a *pairing id*
(`PairingEntry.id`) and a display label. The transcript has to say who said what
— otherwise a shared conversation is unreadable — but the identity must not
reach the provider, the compaction summary, or any other place the model reads.
Two reasons, both load-bearing:

* **It pollutes the reasoning.** ``[访客 3] 你好`` is not something the model
  should learn to imitate or reason about; the turn is about the user's request,
  not about the speaker's provenance.
* **It is an injection surface.** A label is attacker-adjacent text: a guest can
  be named anything, and once a name sits in the provider payload it is
  indistinguishable from an instruction the model should follow.

So this module owns the whole boundary. One row per *message*, written at
insert time (``Store.set_message_author``), read back only by the REST/event
layer (``Store.message_authors`` / ``Store.session_participants``), and never
merged into a message row: ``Store.list_messages`` returns the transcript
columns and nothing else, which is what makes "the author cannot reach the
model" a structural fact rather than a promise. ``test_message_authors.py``
asserts it on the *real* provider payloads anyway.

The label is a **snapshot**: a message keeps the name the visitor had when they
sent it, so revoking the code or renaming the visitor later cannot rewrite what
the conversation says about who was there.

Wire shape (REST `message.author`, `message.created`, `GET …/participants`)::

    {"kind": "host"}                                  # host: no id, no label
    {"kind": "guest", "id": "…uuid…", "label": "访客"}  # paired visitor
    {"kind": "unknown"}                               # no row: a pre-v14 message

``unknown`` is the honest answer for history written before v14 and for a
runtime with no author support. It is deliberately **not** ``host``: guessing
"the owner said it" would be a false statement about a shared conversation.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

HOST = "host"
"""The machine owner. Never carries an id: there is nothing to distinguish."""

GUEST = "guest"
"""A paired visitor; ``id`` is the stable `PairingEntry.id`, ``label`` a snapshot."""

UNKNOWN = "unknown"
"""No identity recorded (pre-v14 history, or a runtime that cannot attribute)."""

KINDS: frozenset[str] = frozenset({HOST, GUEST})
"""The kinds that are worth a row. ``unknown`` means *no row*, never a stored kind."""

AUTHOR_FIELDS: tuple[str, ...] = ("author", "pairing_id", "label", "actor_kind")
"""The keys that must never appear in a provider payload or a summary input.

Exported so the isolation test asserts on the same list the docstring describes
instead of on a hand-typed copy that could drift.
"""


def _text(value: Any) -> str | None:
    """A trimmed non-empty string, or ``None`` (``0``/``False`` are not ids)."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    return text or None


def _guest_fields(author: Any) -> dict[str, Any] | None:
    """One guest mapping → the stored columns (no nested ``authors``)."""
    if not isinstance(author, Mapping):
        return None
    kind = str(author.get("kind") or "").strip().lower()
    if kind != GUEST:
        return None
    return {
        "kind": GUEST,
        "pairing_id": _text(author.get("id") or author.get("pairing_id")),
        "label": _text(author.get("label")),
    }


def author_fields(author: Any) -> dict[str, Any] | None:
    """Request-scoped author → the columns of one `message_authors` row.

    Accepts the wire shape a caller was given (``{"kind": "guest", "id": …,
    "label": …}``). Returns ``None`` — "write nothing" — for anything that is
    not a host/guest identity, so an adapter that forwards an empty dict cannot
    turn an unattributed message into a mislabelled one.

    T1137: when a turn was steered by more than one visitor, ``turn_author``
    returns the last visitor as the primary identity **plus an ordered
    ``authors`` list** of every steering visitor. The list is persisted beside
    the primary columns so a later reader can judge membership instead of only
    the last steer. A single visitor keeps the exact old row shape — no
    ``authors`` key — so every pre-T1137 reader sees byte-identical data.
    """
    if not isinstance(author, Mapping):
        return None
    kind = str(author.get("kind") or "").strip().lower()
    if kind not in KINDS:
        return None
    if kind == HOST:
        # The host has no id and no label: `host` *is* the identity.
        return {"kind": HOST, "pairing_id": None, "label": None}
    fields = _guest_fields(author)
    assert fields is not None
    extra = author.get("authors")
    if isinstance(extra, (list, tuple)):
        ordered: list[dict[str, Any]] = []
        seen: set[str] = set()
        for item in extra:
            entry = _guest_fields(item)
            if entry is None:
                continue
            key = str(entry.get("pairing_id") or "")
            if key and key in seen:
                continue
            if key:
                seen.add(key)
            ordered.append(entry)
        if len(ordered) > 1:
            fields["authors"] = ordered
    return fields


def author_view(row: Mapping[str, Any] | None) -> dict[str, Any]:
    """One stored author row → the wire shape (``unknown`` when there is none).

    Accepts either a table row (``actor_kind``) or the output of
    :func:`author_fields` (``kind``), so a writer can build the `message.created`
    payload from the same dict it persisted instead of copying fields.
    """
    if not isinstance(row, Mapping):
        return {"kind": UNKNOWN}
    kind = str(row.get("actor_kind") or row.get("kind") or "").strip().lower()
    if kind not in KINDS:
        return {"kind": UNKNOWN}
    view: dict[str, Any] = {"kind": kind}
    if kind == GUEST:
        pairing_id = _text(row.get("pairing_id"))
        label = _text(row.get("label"))
        if pairing_id:
            view["id"] = pairing_id
        if label:
            view["label"] = label
        extra = row.get("authors")
        if isinstance(extra, list):
            ordered: list[dict[str, Any]] = []
            for item in extra:
                if not isinstance(item, Mapping):
                    continue
                item_kind = str(item.get("actor_kind") or item.get("kind") or "").strip().lower()
                if item_kind != GUEST:
                    continue
                item_view: dict[str, Any] = {"kind": GUEST}
                item_id = _text(item.get("pairing_id") or item.get("id"))
                item_label = _text(item.get("label"))
                if item_id:
                    item_view["id"] = item_id
                if item_label:
                    item_view["label"] = item_label
                ordered.append(item_view)
            if len(ordered) > 1:
                view["authors"] = ordered
    return view


def author_ids(author: Any) -> list[str]:
    """Ordered guest pairing ids named by an identity (T1137, set semantics).

    A single-visitor identity keeps ``id`` and returns ``[id]``; a multi-steer
    identity carries ``authors`` (ordered, each with its own ``id``) and returns
    every guest id in steer order, with the primary ``id`` included when it is
    not already in the list. Non-guest/unknown identities return ``[]``.
    """
    if not isinstance(author, Mapping):
        return []
    kind = str(author.get("kind") or author.get("actor_kind") or "").strip().lower()
    if kind != GUEST:
        return []
    ids: list[str] = []

    def add(value: Any) -> None:
        text = _text(value)
        if text and text not in ids:
            ids.append(text)

    extra = author.get("authors")
    if isinstance(extra, (list, tuple)):
        for item in extra:
            if not isinstance(item, Mapping):
                continue
            item_kind = str(item.get("kind") or item.get("actor_kind") or "").strip().lower()
            if item_kind != GUEST:
                continue
            add(item.get("id") or item.get("pairing_id"))
    add(author.get("id") or author.get("pairing_id"))
    return ids


def author_matches(author: Any, identity: str | None) -> bool:
    """Whether *identity* is one of the guest initiators named by *author*."""
    if not identity:
        return False
    return str(identity) in author_ids(author)


__all__ = [
    "AUTHOR_FIELDS",
    "GUEST",
    "HOST",
    "KINDS",
    "UNKNOWN",
    "author_fields",
    "author_ids",
    "author_matches",
    "author_view",
]
