"""ADR-0010 measurement: trailing system directive vs a rewritten system prompt.

`deepseek-flash` (the default alias on this gateway) rejects any tool-round
request that does not echo `reasoning_content`; the dated aliases accept it, so
this probe uses `deepseek-flash-v4-1-261017` to measure the *tool-round* prefix
behaviour. See `README.md` for the numbers and the chat-shape control run.

Run from the repo root: `uv run python docs/evidence/adr0010/probe.py`
(needs a `deepseek-mainland` entry in `~/.nini/providers.json`; the key is never
printed).
"""

from __future__ import annotations

import json
import os
import time

import httpx

cfg = json.load(open(os.path.expanduser("~/.nini/providers.json")))
entry = cfg["providers"]["deepseek-mainland"]
KEY = entry.get("api_key") or os.environ.get(entry.get("api_key_env", ""), "")
URL = entry["base_url"].rstrip("/") + "/chat/completions"
MODEL = "deepseek-flash-v4-1-261017"

BASE_SYSTEM = (
    "You are Nini, an autonomous coding agent.\n"
    "You work inside a single workspace directory; every path you pass to a tool is "
    "resolved inside it and traversal outside is refused.\n"
    "Use the tools to inspect and modify files, run commands and search code. Prefer "
    "small, verifiable changes. When the task is done, answer with a short summary and "
    "no further tool calls.\n\n"
    + "\n".join(
        f"Operating rule {i}: keep the workspace tidy, prefer minimal diffs, never invent "
        f"file contents, and report what you verified with which command (rule id R{i:03d})."
        for i in range(1, 40)
    )
)
DIR_CONTINUE = (
    "Automatic continuation (engine notice, not a new user message): you are in the middle "
    "of the original task. Keep going from exactly where you stopped and do not summarise "
    "what is unfinished — use tools until the task is really done, then answer with a short "
    "summary."
)


# A full stored transcript: user -> assistant(tool_calls) -> tool result -> assistant(tool_calls)
# -> tool result. That is exactly what `_transcript` rebuilds mid-turn.
def history(nonce: str):
    """The stored transcript of this run; `nonce` keeps two runs' token prefixes apart."""
    return [
        {
            "role": "user",
            "content": f"Add the missing docstrings in module_007.py and verify. [run {nonce}]",
        },
        {
            "role": "assistant",
            "content": "",
            "reasoning_content": "I will read the file first.",
            "tool_calls": [
                {
                    "id": "c1",
                    "type": "function",
                    "function": {"name": "read", "arguments": '{"path":"module_007.py"}'},
                }
            ],
        },
        {"role": "tool", "tool_call_id": "c1", "content": "def f():\n    return 1\n" * 400},
        {
            "role": "assistant",
            "content": "",
            "reasoning_content": "Now I write the docstring.",
            "tool_calls": [
                {
                    "id": "c2",
                    "type": "function",
                    "function": {
                        "name": "edit",
                        "arguments": (
                            '{"path":"module_007.py","old":"def f():","new":"def f(): # doc"}'
                        ),
                    },
                }
            ],
        },
        {"role": "tool", "tool_call_id": "c2", "content": "edit applied"},
    ]


def post(messages, label):
    response = httpx.post(
        URL,
        headers={"Authorization": f"Bearer {KEY}"},
        json={"model": MODEL, "messages": messages, "max_tokens": 8, "stream": False},
        timeout=120,
    )
    if response.status_code != 200:
        print(f"{label}: HTTP {response.status_code} {response.text[:300]}")
        raise SystemExit(1)
    usage = response.json()["usage"]
    total = int(usage["prompt_tokens"])
    details = usage.get("prompt_tokens_details") or {}
    # DeepSeek-style counter first; this gateway's dated aliases only fill the
    # OpenAI-style `cached_tokens` (both are reported below, verbatim).
    hit = int(usage.get("prompt_cache_hit_tokens") or details.get("cached_tokens") or 0)
    miss = int(usage.get("prompt_cache_miss_tokens") or total - hit)
    print(f"{label}: prompt={total} hit={hit} miss={miss} hit_rate={hit / total * 100:.1f}%")
    print("   raw usage:", json.dumps(usage, ensure_ascii=False, sort_keys=True))
    return {"prompt": total, "hit": hit, "miss": miss, "raw": usage}


print(f"gateway={entry['base_url']} model={MODEL}")
results = {}
for run in ("r1", "r2"):
    warm = [{"role": "system", "content": BASE_SYSTEM}, *history(run)]
    results[f"{run}_warm"] = post(warm, f"{run} warm   ")
    time.sleep(4)
    results[f"{run}_b_tail"] = post(
        [
            *warm,
            {"role": "user", "content": "Continue."},
            {"role": "system", "content": DIR_CONTINUE},
        ],
        f"{run} B tail ",
    )
    time.sleep(4)
    results[f"{run}_a_rewrite"] = post(
        [
            {"role": "system", "content": BASE_SYSTEM + "\n\n" + DIR_CONTINUE},
            *history(run),
            {"role": "user", "content": "Continue."},
        ],
        f"{run} A rewrite",
    )
    time.sleep(4)

print("\n=== summary ===")
for key, item in results.items():
    print(f"{key:16s} prompt={item['prompt']:5d} hit={item['hit']:5d} miss={item['miss']:5d}")
print("\n=== raw ===")
print(json.dumps(results, ensure_ascii=False, indent=2, sort_keys=True))
