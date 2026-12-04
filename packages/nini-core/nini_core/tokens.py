"""Token estimation and per-model calibration (ADR-0012, W1.1).

Why this exists
---------------
``context.py`` budgets the provider transcript in **characters**. Characters are
not what the provider bills or limits, and the two diverge sharply by script: a
CJK character is roughly one token while four ASCII characters are. A single
character budget therefore either overflows (HTTP 400 / 422) on CJK sessions or
wastes half the window on English ones.

There is no local tokenizer on purpose (ADR-0012 rejects one: new dependency,
one tokenizer per model family, startup cost). Instead we use a **two-sided
character estimate that intentionally overestimates**, then correct it with the
provider's own ``input_tokens``:

    tokens_est_hi(text) = cjk_chars * 1.0 + other_chars / 3.5

* CJK is counted at ``1.0`` token/char (真实 0.6–1.0) → overestimate;
* everything else at ``1/3.5`` token/char (真实 1/3.5–1/4) → overestimate.

Overestimating is the safe direction for a *budget*: it can only make us drop a
little more history than strictly necessary, never send a request the gateway
rejects.

Calibration (``k``)
-------------------
``k = actual_input_tokens / est_hi``. ``est_hi`` overestimates, so ``k`` is
normally < 1. We smooth it with an EWMA (``α = 0.1``) and then **only allow it to
tighten** (``k`` may fall, never rise). Reasons:

* a rising ``k`` means "we under-estimated", which is the direction that causes
  400s; the estimator's own conservatism is the safety net, so we never trade it
  away for accuracy;
* a single outlier turn (a huge tool output counted differently by the gateway)
  would otherwise loosen the budget for every later request.

``k`` is clamped to ``[K_MIN=0.55, K_MAX=1.0]``. A raw ``k < K_MIN`` means the
provider counted *half* of what the estimate said, which is not calibration but
an anomaly (wrong model, truncated request, usage field reporting only the
non-cached half) — we keep the current ``k`` and leave a warning instead of
silently halving the budget.

Persistence
-----------
``~/.nini/token-calibration.json``, keyed ``"<provider>/<model>"``, written
atomically with mode ``0600`` (same discipline as ``providers.json``). A missing
or corrupt file means "no calibration yet" — ``k = 1.0``, i.e. pure ``est_hi``.
"""

from __future__ import annotations

import json
import logging
import os
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

log = logging.getLogger("nini_core.tokens")

#: CJK characters cost about one token each (real range 0.6–1.0).
CJK_TOKENS_PER_CHAR = 1.0
#: ASCII / code / prose cost about one token per 3.5 characters (real 3.5–4).
ASCII_CHARS_PER_TOKEN = 3.5

#: ``k`` is never allowed below this; below it we treat the sample as anomalous.
K_MIN = 0.55
K_MAX = 1.0
#: EWMA weight for a new sample.
K_ALPHA = 0.1

ENV_TOKEN_CALIBRATION = "NINI_TOKEN_CALIBRATION"

#: Scripts counted at ~1 token/char. Kept identical to
#: ``scripts/eval/replay_context.py`` so the replay script and the runtime agree
#: on what "CJK" means: CJK radicals + kana + CJK ideographs (U+3000–U+9FFF),
#: compatibility ideographs (U+F900–U+FAFF), fullwidth forms (U+FF00–U+FFEF),
#: and Hangul syllables (U+AC00–U+D7AF) — the last one is *not* inside
#: U+3000–U+9FFF, which the first version of this module got wrong.
_CJK_RANGES = (
    (0x3000, 0x9FFF),
    (0xAC00, 0xD7AF),
    (0xF900, 0xFAFF),
    (0xFF00, 0xFFEF),
)


def is_cjk(char: str) -> bool:
    code = ord(char)
    return any(low <= code <= high for low, high in _CJK_RANGES)


def tokens_est_hi(text: str) -> float:
    """Upper-bound token estimate for *text* (never underestimates by design)."""
    if not text:
        return 0.0
    cjk = 0
    other = 0
    for char in text:
        if is_cjk(char):
            cjk += 1
        else:
            other += 1
    return cjk * CJK_TOKENS_PER_CHAR + other / ASCII_CHARS_PER_TOKEN


def clamp_k(value: float) -> float:
    return max(K_MIN, min(K_MAX, value))


def tokens_est_cal(est_hi: float, k: float = K_MAX) -> float:
    """Calibrated estimate: ``est_hi * k`` with *k* clamped to its legal band."""
    return est_hi * clamp_k(k)


def calibrate_k(current_k: float, actual: float, est_hi: float, *, alpha: float = K_ALPHA) -> float:
    """Fold one provider sample into *k*; returns the new ``k`` (**tighten only**).

    ``actual`` is the provider's ``input_tokens`` for a request whose
    ``tokens_est_hi`` was *est_hi*. A sample that would *loosen* ``k`` (i.e. raise
    it) is ignored: the estimator's overestimate is the safety margin.

    A raw ratio below :data:`K_MIN` is an anomaly, not calibration: the current
    ``k`` is returned unchanged so one bad usage record cannot halve the budget.
    """
    if est_hi <= 0 or actual <= 0:
        return clamp_k(current_k)
    raw = float(actual) / float(est_hi)
    if raw < K_MIN:
        log.warning(
            "token calibration anomaly: actual=%s est_hi=%.1f ratio=%.3f < K_MIN=%.2f;"
            " keeping k=%.3f",
            actual,
            est_hi,
            raw,
            K_MIN,
            current_k,
        )
        return clamp_k(current_k)
    blended = alpha * raw + (1.0 - alpha) * clamp_k(current_k)
    # Tighten only: a rising estimate never buys back budget headroom.
    return clamp_k(min(blended, clamp_k(current_k)))


@dataclass(slots=True)
class Calibration:
    """Persisted per-``provider/model`` calibration state."""

    k: float = K_MAX
    samples: int = 0
    updated_at: str | None = None

    def as_dict(self) -> dict[str, Any]:
        return {"k": round(self.k, 4), "samples": self.samples, "updated_at": self.updated_at}


def calibration_path(home: str | Path | None = None) -> Path:
    if home is None:
        raw = os.environ.get("NINI_HOME")
        home = Path(raw) if raw else Path.home() / ".nini"
    return Path(home).expanduser() / "token-calibration.json"


def load_calibration(provider: str, model: str, *, home: str | Path | None = None) -> Calibration:
    """Read ``k`` for ``provider/model``; missing/corrupt file means ``k = 1.0``."""
    path = calibration_path(home)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return Calibration()
    except (OSError, ValueError) as exc:
        log.warning("token calibration file %s unreadable (%s); using k=1.0", path, exc)
        return Calibration()
    entry = raw.get(f"{provider}/{model}") if isinstance(raw, dict) else None
    if not isinstance(entry, dict):
        return Calibration()
    try:
        k = clamp_k(float(entry.get("k", K_MAX)))
    except (TypeError, ValueError):
        return Calibration()
    samples = entry.get("samples")
    return Calibration(
        k=k,
        samples=int(samples) if isinstance(samples, int) else 0,
        updated_at=entry.get("updated_at") if isinstance(entry.get("updated_at"), str) else None,
    )


def save_calibration(
    provider: str,
    model: str,
    calibration: Calibration,
    *,
    home: str | Path | None = None,
) -> bool:
    """Atomically persist one entry; returns ``False`` if the write failed.

    A failed write must never break a turn, so every error is logged and
    swallowed — the next turn simply calibrates from ``k = 1.0`` again.
    """
    path = calibration_path(home)
    payload: dict[str, Any] = {}
    try:
        existing = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(existing, dict):
            payload = existing
    except (FileNotFoundError, OSError, ValueError):
        payload = {}
    payload[f"{provider}/{model}"] = calibration.as_dict()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        handle, temp_name = tempfile.mkstemp(dir=str(path.parent), prefix=".token-cal-")
        try:
            with os.fdopen(handle, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, ensure_ascii=False, indent=2, sort_keys=True)
                fh.write("\n")
            os.chmod(temp_name, 0o600)
            os.replace(temp_name, path)
        except BaseException:
            Path(temp_name).unlink(missing_ok=True)
            raise
    except OSError as exc:
        log.warning("could not persist token calibration to %s: %s", path, exc)
        return False
    return True


__all__ = [
    "ASCII_CHARS_PER_TOKEN",
    "CJK_TOKENS_PER_CHAR",
    "K_ALPHA",
    "K_MAX",
    "K_MIN",
    "Calibration",
    "calibrate_k",
    "calibration_path",
    "clamp_k",
    "is_cjk",
    "load_calibration",
    "save_calibration",
    "tokens_est_cal",
    "tokens_est_hi",
]
