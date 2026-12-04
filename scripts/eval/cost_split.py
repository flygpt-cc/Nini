#!/usr/bin/env python3
"""Split production cost into cache-read / output+reasoning / non-cache input.

Reads ``opencode.db`` read-only and reuses the market price table from the
``opencode-usage`` skill (``prices.json``). This is the derivation behind the
"cache read is 62.5% of cost" and "non-cache is 37.5%" statements.

Usage::

    python3 scripts/eval/cost_split.py
"""

from __future__ import annotations

import argparse
import json
import sqlite3
from pathlib import Path

DEFAULT_DB = Path.home() / ".local/share/opencode/opencode.db"
DEFAULT_PRICES = Path.home() / "skill-workstation/skills/opencode-usage/prices.json"
FX_USD_CNY = 7.1
FALLBACK = {"input": 4.5, "cache_read": 0.15, "output": 13.5, "currency": "CNY"}


def price_for(model: str, prices: dict) -> dict:
    name = model.split("/", 1)[-1]
    if "#v:" in name:
        name = name.split("#v:")[0]
    if name in prices:
        return prices[name]
    for key, value in prices.items():
        if key.split("/", 1)[-1] == name:
            return value
    return FALLBACK


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--prices", type=Path, default=DEFAULT_PRICES)
    args = parser.parse_args()

    prices = json.loads(args.prices.read_text(encoding="utf-8")) if args.prices.exists() else {}
    conn = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    buckets = {"input": 0.0, "output": 0.0, "cache_read": 0.0}
    try:
        rows = conn.execute("select data from session_message where type='assistant'").fetchall()
    finally:
        conn.close()

    for (raw,) in rows:
        data = json.loads(raw)
        tokens = data.get("tokens") or {}
        cache = tokens.get("cache") or {}
        model = data.get("model") or {}
        key = f"{model.get('providerID', '?')}/{model.get('id', '?')}"
        if model.get("variant") and model.get("variant") != "default":
            key += f"#v:{model['variant']}"
        price = price_for(key, prices)
        fx = FX_USD_CNY if price.get("currency", "CNY") == "USD" else 1.0
        buckets["input"] += int(tokens.get("input") or 0) * price["input"] / 1e6 * fx
        buckets["output"] += (
            (int(tokens.get("output") or 0) + int(tokens.get("reasoning") or 0))
            * price["output"]
            / 1e6
            * fx
        )
        buckets["cache_read"] += int(cache.get("read") or 0) * price["cache_read"] / 1e6 * fx

    total = sum(buckets.values())
    labels = {
        "cache_read": "缓存读取",
        "output": "输出 + 推理",
        "input": "非缓存输入",
    }
    print("| 部分 | 金额 | 占比 |")
    print("| --- | ---: | ---: |")
    for key in ("cache_read", "output", "input"):
        print(f"| {labels[key]} | ¥{buckets[key]:.2f} | {buckets[key] / total * 100:.1f}% |")
    print(f"| 合计 | ¥{total:.2f} | 100% |")
    print(f"\n非缓存成本占比：{(buckets['input'] + buckets['output']) / total * 100:.1f}%")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
