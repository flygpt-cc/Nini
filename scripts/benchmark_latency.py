#!/usr/bin/env python3
"""End-to-end latency benchmark against the configured OpenAI-compatible gateway.

This is a *read-only* probe: it sends chat/completion requests with streaming
enabled and records cold/warm TTFT (time to first token), total time and the
usage fields the gateway reports (including prefix-cache hit tokens).

It never prints API keys. Provider resolution mirrors ``nini_core.providers``:
``NINI_*`` env, then ``~/.nini/providers.json``, and errors if neither exists.

Usage:
    python3 scripts/benchmark_latency.py                 # default scenarios, 2 runs each
    python3 scripts/benchmark_latency.py --scenarios nini_bare opencode_style
    python3 scripts/benchmark_latency.py --max-tokens 200 --runs 3
"""

from __future__ import annotations

import argparse
import json
import os
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path

# Same system prompt as nini_core.agent.DEFAULT_SYSTEM_PROMPT (keep in sync for
# a faithful comparison; do not import the package just for a constant).
NINI_SYSTEM_PROMPT = (
    "You are Nini, an autonomous coding agent.\n"
    "You work inside a single workspace directory; every path you pass to a tool is "
    "resolved inside it and traversal outside is refused.\n"
    "Use the tools to inspect and modify files, run commands and search code. "
    "Prefer small, verifiable changes. When the task is done, answer with a short summary "
    "and no further tool calls."
)

TASK = (
    "在仓库里定位 Nini 的上下文组装逻辑，说明它现在如何处理消息窗口、"
    "字符预算和前缀缓存。只回答，不要调用工具。"
)

OPENCODE_DIR = Path("~/.config/opencode").expanduser()
OPENCODE_AGENTS = OPENCODE_DIR / "AGENTS.md"

SCENARIOS: dict[str, dict[str, object]] = {
    "nini_bare": {
        "label": "nini: system + user",
        "messages": [
            {"role": "system", "content": NINI_SYSTEM_PROMPT},
            {"role": "user", "content": TASK},
        ],
    },
    "opencode_style": {
        "label": "opencode-style: AGENTS.md as system + user",
        "messages": [
            {
                "role": "system",
                "content": "AGENTS.md:\n" + OPENCODE_AGENTS.read_text(encoding="utf-8"),
            },
            {"role": "user", "content": TASK},
        ],
    },
    "synthetic_long": {
        "label": "synthetic 60k-char context",
        "messages": [
            {
                "role": "system",
                "content": "NINI_SYSTEM_PROMPT_PLACEHOLDER",
            },
            {"role": "user", "content": "TASK_PLACEHOLDER"},
        ],
    },
}

# Deterministic code-like filler so the long scenario is identical across runs
# (the per-run nonce still busts the prefix cache when --bust-cache is used).
_FILLER_UNIT = (
    "// generated context filler line {i:06d}: "
    "function handler_{i:06d}(req) {{ return validate(req, schema_{i:06d}); }}\n"
)
SCENARIOS["synthetic_long"]["messages"][0]["content"] = (
    NINI_SYSTEM_PROMPT + "\n" + "".join(_FILLER_UNIT.format(i=i) for i in range(600))
)
SCENARIOS["synthetic_long"]["messages"][1]["content"] = TASK


@dataclass
class Result:
    scenario: str
    run: int
    warm: bool
    status: int
    error: str = ""
    prompt_chars: int = 0
    t_headers: float = 0.0
    t_first_sse: float = 0.0
    t_first_content: float = 0.0
    t_first_text: float = 0.0
    t_done: float = 0.0
    chunks: int = 0
    prompt_tokens: int = 0
    output_tokens: int = 0
    reasoning_tokens: int = 0
    cached_tokens: int = 0
    finish_reason: str = ""


def resolve_target(args: argparse.Namespace) -> tuple[str, str, str]:
    """Return (base_url, api_key, model) without ever printing the key."""
    if args.base_url and args.model:
        return args.base_url.rstrip("/"), args.api_key or "", args.model

    if args.base_url or args.api_key or args.model:
        # NINI env fallback, same priority as provider_from_env.
        base = (
            args.base_url or os.environ.get("NINI_BASE_URL") or "https://api.openai.com/v1"
        ).rstrip("/")
        key = args.api_key if args.api_key is not None else os.environ.get("NINI_API_KEY", "")
        model = args.model or os.environ.get("NINI_MODEL") or "gpt-4o-mini"
        return base, key, model

    path = Path(args.providers_file).expanduser()
    if not path.exists():
        raise SystemExit(f"no provider config at {path}; pass --base-url/--model/--api-key")
    cfg = json.loads(path.read_text(encoding="utf-8"))
    ref = args.model or cfg.get("default")
    if not ref or "/" not in ref:
        raise SystemExit("providers.json has no usable default; pass --model provider/model")
    provider_id, model = ref.split("/", 1)
    provider = (cfg.get("providers") or {}).get(provider_id)
    if provider is None:
        raise SystemExit(f"provider {provider_id!r} not found in {path}")
    return provider["base_url"].rstrip("/"), provider.get("api_key") or "", model


def prompt_chars(messages: list[dict[str, object]]) -> int:
    return sum(len(str(m.get("content") or "")) for m in messages)


def stream_once(
    base_url: str,
    api_key: str,
    model: str,
    messages: list[dict[str, object]],
    max_tokens: int,
    *,
    nonce: str | None = None,
) -> Result:
    if nonce:
        # Prefix-cache buster: changing the first message invalidates every
        # cached prefix, so the run measures a true cold prefill.
        messages = [dict(m) for m in messages]
        first = dict(messages[0])
        first["content"] = f"[nonce:{nonce}]\n{first.get('content') or ''}"
        messages[0] = first
    url = f"{base_url}/chat/completions"
    payload = {
        "model": model,
        "messages": messages,
        "stream": True,
        "stream_options": {"include_usage": True},
        "max_tokens": max_tokens,
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
        },
    )
    result = Result(scenario="", run=0, warm=False, status=0, prompt_chars=prompt_chars(messages))

    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=args_timeout) as resp:
            result.status = resp.status
            result.t_headers = time.perf_counter() - t0
            first_sse = True
            for raw in resp:
                line = raw.decode("utf-8", "replace").strip()
                if not line or not line.startswith("data:"):
                    continue
                data = line[len("data:") :].strip()
                if data == "[DONE]":
                    result.t_done = time.perf_counter() - t0
                    break
                try:
                    chunk = json.loads(data)
                except json.JSONDecodeError:
                    continue
                if first_sse:
                    result.t_first_sse = time.perf_counter() - t0
                    first_sse = False
                result.chunks += 1
                choices = chunk.get("choices") or []
                delta = choices[0].get("delta", {}) if choices else {}
                if result.t_first_content == 0.0 and (
                    delta.get("content") or delta.get("reasoning_content")
                ):
                    result.t_first_content = time.perf_counter() - t0
                if result.t_first_text == 0.0 and delta.get("content"):
                    result.t_first_text = time.perf_counter() - t0
                if choices:
                    result.finish_reason = choices[0].get("finish_reason") or result.finish_reason
                usage = chunk.get("usage")
                if usage:
                    result.prompt_tokens = int(usage.get("prompt_tokens") or 0)
                    result.output_tokens = int(usage.get("completion_tokens") or 0)
                    result.reasoning_tokens = int(
                        ((usage.get("completion_tokens_details") or {}).get("reasoning_tokens"))
                        or 0
                    )
                    result.cached_tokens = int(
                        usage.get("prompt_cache_hit_tokens")
                        or (usage.get("prompt_tokens_details") or {}).get("cached_tokens")
                        or 0
                    )
            if result.t_done == 0.0:
                result.t_done = time.perf_counter() - t0
    except urllib.error.HTTPError as exc:
        result.status = exc.code
        result.error = exc.read().decode("utf-8", "replace")[:200]
        result.t_done = time.perf_counter() - t0
    except Exception as exc:  # noqa: BLE001 - benchmark should report, not crash
        result.status = -1
        result.error = f"{type(exc).__name__}: {exc}"
        result.t_done = time.perf_counter() - t0
    return result


def fmt_ms(seconds: float) -> str:
    return f"{seconds * 1000:8.0f} ms" if seconds else "      n/a"


def median(results: list[Result], name: str) -> float:
    """Median of one numeric field over the kept runs (``name`` is a field)."""

    values = sorted(getattr(result, name) for result in results)
    return values[len(values) // 2]


def print_row(result: Result) -> None:
    label = f"{result.scenario} run{result.run}{'warm' if result.warm else 'cold'}"
    if result.error:
        print(f"{label:34s} HTTP {result.status:>3}  ERROR {result.error[:80]}")
        return
    print(
        f"{label:34s} "
        f"chars {result.prompt_chars:>6d}  "
        f"hdr {fmt_ms(result.t_headers)}  "
        f"sse {fmt_ms(result.t_first_sse)}  "
        f"content {fmt_ms(result.t_first_content)}  "
        f"text {fmt_ms(result.t_first_text)}  "
        f"done {fmt_ms(result.t_done)}  "
        f"tok {result.prompt_tokens:>5d}->{result.output_tokens:<4d} "
        f"reason {result.reasoning_tokens:>3d}  "
        f"cached {result.cached_tokens:>5d}"
    )


args_timeout = 120


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url")
    parser.add_argument("--api-key")
    parser.add_argument("--model")
    parser.add_argument("--providers-file", default="~/.nini/providers.json")
    parser.add_argument("--scenarios", nargs="+", default=list(SCENARIOS))
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--max-tokens", type=int, default=300)
    parser.add_argument("--timeout", type=float, default=120.0)
    parser.add_argument(
        "--no-warmup", action="store_true", help="skip the pre-benchmark warmup request"
    )
    parser.add_argument(
        "--bust-cache",
        action="store_true",
        help="prepend a unique nonce to every request so each run is a true cold prefill",
    )
    args = parser.parse_args()
    global args_timeout
    args_timeout = args.timeout

    base_url, api_key, model = resolve_target(args)
    if not api_key:
        raise SystemExit("no api key found; pass --api-key or set NINI_API_KEY")

    print(f"gateway : {base_url}")
    print(f"model   : {model}")
    print(f"runs    : {args.runs} (run1=cold, subsequent runs reuse the same prefix)")
    print(f"max out : {args.max_tokens} tokens/request")
    print("-" * 120)

    if not args.no_warmup:
        stream_once(
            base_url,
            api_key,
            model,
            [{"role": "user", "content": "warmup"}],
            max_tokens=1,
        )

    collected: dict[str, list[Result]] = {}
    for scenario in args.scenarios:
        spec = SCENARIOS.get(scenario)
        if spec is None:
            raise SystemExit(f"unknown scenario {scenario!r}; choose from {sorted(SCENARIOS)}")
        messages = spec["messages"]
        for run in range(1, args.runs + 1):
            nonce = f"{scenario}-{run}-{time.time_ns()}" if args.bust_cache else None
            result = stream_once(base_url, api_key, model, messages, args.max_tokens, nonce=nonce)
            result.scenario = scenario
            result.run = run
            result.warm = run > 1 and not args.bust_cache
            print_row(result)
            collected.setdefault(scenario, []).append(result)
            time.sleep(0.4)
        print("-" * 120)

    if args.bust_cache:
        print("median summary (all runs, cache busted → true cold prefill)")
    else:
        print("median summary (warm runs only, run1 excluded)")
    columns = (
        f"{'scenario':26s} {'chars':>6s} {'hdr':>9s} {'sse':>9s} "
        f"{'content':>9s} {'text':>9s} {'done':>9s} {'prompt':>6s} {'cached':>6s}"
    )
    print(columns)
    for scenario in args.scenarios:
        results = [
            r for r in collected.get(scenario, []) if not r.error and (r.warm or args.bust_cache)
        ]
        if not results:
            continue
        print(
            f"{scenario:26s} {median(results, 'prompt_chars'):>6d} "
            f"{fmt_ms(median(results, 't_headers'))} "
            f"{fmt_ms(median(results, 't_first_sse'))} "
            f"{fmt_ms(median(results, 't_first_content'))} "
            f"{fmt_ms(median(results, 't_first_text'))} {fmt_ms(median(results, 't_done'))} "
            f"{median(results, 'prompt_tokens'):>6d} "
            f"{median(results, 'cached_tokens'):>6d}"
        )


if __name__ == "__main__":
    main()
