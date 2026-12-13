"""T816 — `PairingEntry.id` / `label`: the public identity of a pairing.

`pairing_store` used to be digests only, and `as_json()` returned the two fields
that file needed (`machine_id`, `client_token_hash`). A message author needs
something a human can be shown and a client can join on, so the entry grew a
stable `id` (a uuid) and a `label` — and `as_json()` became the **public**
projection while `to_record()` kept the on-disk one.

What is pinned here:

* the id is stable across re-adds (a code is reused by CLI + web + mobile),
  across a restart (the file carries it) and across a *rename*;
* a file written before T816 gains an id exactly once — the second open does not
  mint a different one, which would strand history;
* `as_json()` never carries digest material (`code_sha256`, `machine_id`,
  `client_token_hash`) and the rename endpoint's answer does not either;
* labels are trimmed / bounded / defaulted to 「访客」.
"""

from __future__ import annotations

import json
from pathlib import Path

from nini_service.pairing_store import (
    DEFAULT_LABEL,
    LABEL_MAX,
    PairingStore,
    clean_label,
    code_sha256,
)

CODE = "AB12C-DE34F"


def _store(path: Path) -> PairingStore:
    """`path` is the daemon database; the legacy file is read from beside it."""
    return PairingStore(path, "mac-test")


def test_an_entry_gets_an_id_and_the_default_label(tmp_path: Path) -> None:
    entry = _store(tmp_path / "nini.db").add(CODE)
    assert entry.id
    assert entry.code_sha256 == code_sha256(CODE)
    assert entry.label == DEFAULT_LABEL == "访客"


def test_re_adding_the_same_code_keeps_its_identity(tmp_path: Path) -> None:
    """Pairing is multi-use: a second device must not become a second person."""
    store = _store(tmp_path / "nini.db")
    first = store.add(CODE, label="甲")
    again = store.add(CODE, label="甲")
    assert again.id == first.id
    assert again.code_sha256 == first.code_sha256
    # Two different codes really are two identities.
    other = store.add("ZZ999-11111")
    assert other.id != first.id


def test_the_identity_survives_a_restart(tmp_path: Path) -> None:
    path = tmp_path / "nini.db"
    first = _store(path).add(CODE, label="甲")
    reloaded = _store(path)
    assert reloaded.load() == 1
    entry = reloaded.entry_for(code_sha256(CODE))
    assert entry is not None
    assert (entry.id, entry.label) == (first.id, "甲")
    assert reloaded.by_id(first.id) is not None


def test_a_pre_t816_file_mints_an_id_once(tmp_path: Path) -> None:
    """The legacy shape has no `id`; it must be persisted, not re-minted (T824).

    The file becomes a `guest_users` row named `未命名` holding that one code;
    the minted id has to survive the *next* open, or every boot would hand
    history a different identity.
    """
    path = tmp_path / "pairing.json"
    path.write_text(
        json.dumps(
            {
                code_sha256(CODE): {
                    "machine_id": "mac-test",
                    "client_token_hash": None,
                    "expires_at": None,
                }
            }
        ),
        encoding="utf-8",
    )
    first = _store(tmp_path / "nini.db")
    assert first.load() == 1
    minted = first.entry_for(code_sha256(CODE))
    assert minted is not None and minted.id

    second = _store(tmp_path / "nini.db")
    second.load()
    again = second.entry_for(code_sha256(CODE))
    assert again is not None and again.id == minted.id


def test_the_public_projection_has_no_digest_material(tmp_path: Path) -> None:
    entry = _store(tmp_path / "nini.db").add(CODE, label="甲")
    public = entry.as_json()
    assert set(public) == {"id", "label", "expires_at"}
    serialized = json.dumps(public)
    assert code_sha256(CODE) not in serialized
    assert "sha256" not in serialized.lower()
    assert entry.machine_id not in serialized
    # ... while the on-disk record still carries what the loader needs.
    record = entry.to_record()
    assert {"machine_id", "client_token_hash", "expires_at", "id", "label"} == set(record)


def test_a_rename_is_not_retroactive_but_is_persisted(tmp_path: Path) -> None:
    path = tmp_path / "nini.db"
    store = _store(path)
    entry = store.add(CODE, label="甲")
    renamed = store.set_label(entry.id, "  乙   同学  ")
    assert renamed is not None
    assert renamed.label == "乙 同学"  # whitespace collapsed
    assert renamed.id == entry.id
    assert store.set_label("nope", "x") is None
    reloaded = _store(path)
    reloaded.load()
    assert reloaded.by_id(entry.id).label == "乙 同学"


def test_labels_are_trimmed_bounded_and_defaulted() -> None:
    assert clean_label("") == DEFAULT_LABEL
    assert clean_label("   ") == DEFAULT_LABEL
    assert clean_label(None) == DEFAULT_LABEL
    assert clean_label("a\nb") == "a b"
    assert len(clean_label("x" * (LABEL_MAX + 40))) == LABEL_MAX
