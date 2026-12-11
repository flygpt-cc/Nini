# Transcript-search evaluation set (T674, expanded T679)

A re-runnable ranking evaluation for `GET /api/search`, used to decide whether a
change to the **ordering** (bm25 weights, title weighting, recency tie-break) is
worth making. It only *measures*: nothing here touches production SQL or
defaults.

## Files

| file | what it is |
| --- | --- |
| `build_queries.py` | derives the labels (and the auto-sampled queries) and writes `queries.json`; `--check` re-derives the whole set and fails on drift |
| `queries.json` | the frozen eval set: **180** real queries, two mechanical labels each |
| `rejected.json` | queries that were considered and dropped, with the reason |
| `eval_search_rank.py` | runs the three orderings against the set and prints Recall@5 / Hit@5 / MRR / latency / bootstrap CI / required-n |

## Labels (read this before trusting a number)

Both labels are recomputed from the database, never typed by hand:

- `expected_session_ids` — **coverage**: every session whose indexed text
  (`parts.type='text'`) contains the literal. Wide but unrankable: any MATCH row
  qualifies, so Hit@5/MRR are 1.0 by construction and only Recall@5 (breadth)
  and zero-hit mean anything.
- `expected_focus_session_ids` — **focus**: of those, the sessions where the
  literal appears in a **user** message. This is the view that can rank, and the
  one the configs are compared on.

`LIKE` is built with `ESCAPE '\'`: an earlier draft asked for `search_messages`
and got a false hit because `_` is a LIKE wildcard (`search messages`).

## Where the 180 queries come from (two sources, both reproducible)

- **curated** (`source: "curated"`) — 48 hand-read queries, kept because a human
  argued each is realistic. Ids `q01`–`q48` are the original T674 set.
- **auto** (`source: "auto:..."`) — 132 queries sampled from the corpus with a
  fixed seed (`DISCOVERY_SEED = 20261211`) and explicit rules. Every auto query
  is a *delimited* run of CJK characters found in a **user** message (so it
  carries a focus label by construction) or an ASCII identifier token from a
  user message. Bounded n-gram sizes (2 chars for `short`; 4–6 for `phrase`) and
  a Chinese function-character stop set keep them word-like rather than
  mid-word fragments. Rules live in `discover()` / `_identifier_ok()`.

The target is 60 queries per kind (`identifier` / `phrase` / `short`). `short`
is deliberately all 2-char: that is the LIKE path (`SEARCH_MIN_CHARS = 3`) and
the measured weak spot, so it needs the most samples to tell an improvement from
noise.

Selection gate: **session document frequency in `[1, 30]`**. Below that a top-5
page cannot discriminate; above it the query is a common word and breadth says
nothing. Auto candidates are pre-filtered on occurrence count, then confirmed by
the authoritative `LIKE` label; anything that fails lands in `rejected.json`
with its reason. Because `--check` re-runs discovery *and* the sampler, adding
corpus content (or editing the sampler) shows up as drift, not as a silent set
change.

## Run it

```sh
# 1. a copy — never the live daemon database (it holds a write lock, and this
#    eval must not contend with it). `.backup` gives a consistent snapshot.
sqlite3 "file:$HOME/.nini/workspaces/default/nini.db?mode=ro" '.backup /tmp/nini-copy.db'

# 2. the numbers
python3 scripts/eval/search/eval_search_rank.py --db /tmp/nini-copy.db --json /tmp/search-eval.json

# 3. (optional) re-derive the labels + auto queries against this database
python3 scripts/eval/search/build_queries.py --db /tmp/nini-copy.db --check

# 4. (no db needed) prove HEAD and worktree yield the same baseline SQL
python3 scripts/eval/search/eval_search_rank.py --check-sources
```

Requirements: Python 3.9+ with a `sqlite3` that has **FTS5 + the trigram
tokenizer** (3.34+). Note that on macOS the system `/usr/bin/sqlite3` binary may
be built *without* FTS5 even when Python's module has it — run the eval with
`python3`, not the CLI. The script reads the baseline SQL from
`git show HEAD:packages/nini-core/nini_core/store.py` (the released code, which
is what a daemon runs); pass `--store-source worktree` to measure an
uncommitted change instead.

The baseline statements are **computed from the source, not retyped**. Since
T672 (`c239ce48`) one of them is a call — `SEARCH_MESSAGES_LIKE_SQL =
search_like_sql(False)` — so the loader evaluates the minimal dependency slice
of the module (the template, `_search_type_sql`, `search_like_sql`) for a
non-literal value, and `ast.literal_eval` for a literal one. The whole store
module is never imported (it needs `aiosqlite`, and `from datetime import UTC`
does not exist on a 3.9 interpreter). `--check-sources` prints a fingerprint per
constant for both sources and exits non-zero if the working tree drifts from
HEAD; the eval baseline always stays on HEAD unless you ask for `worktree`.

Both scripts open the connection `PRAGMA query_only = 1` and **refuse the live
workspace database** unless `--allow-live` is passed.

## Configurations

| cfg | ordering | caveat |
| --- | --- | --- |
| `A` | production `SEARCH_MESSAGES_SQL`, verbatim from the store module | baseline |
| `B` | sessions whose **title** contains the query first, bm25 inside the tier | FTS5 `bm25()` weights one column and the index has only `body`, so real weighted bm25 needs a schema change; this is the no-migration approximation |
| `C` | bm25 first, ties broken by session `updated_at DESC` (both the FTS and the LIKE page) | on the LIKE page this is a new sort with no existing keyset cursor |
| `A_join` | `A`'s ordering plus the `sessions` join B/C need | latency control, not a candidate |

Every difference vs `A` is printed with a paired bootstrap 95% CI over queries.
A CI that straddles zero is reported as "样本量不足以区分", never as a win. The
"判别力" block turns the measured per-query variance into the sample size needed
to resolve a 2pp / 3pp effect, so a "still cannot tell" verdict states what it
would take instead of hedging.
