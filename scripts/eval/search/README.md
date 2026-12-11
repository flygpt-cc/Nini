# Transcript-search evaluation set (T674)

A re-runnable ranking evaluation for `GET /api/search`, used to decide whether a
change to the **ordering** (bm25 weights, title weighting, recency tie-break) is
worth making. It only *measures*: nothing here touches production SQL or
defaults.

## Files

| file | what it is |
| --- | --- |
| `build_queries.py` | derives the labels and writes `queries.json`; `--check` re-derives them and fails on drift |
| `queries.json` | the frozen eval set: 48 real queries, two mechanical labels each |
| `rejected.json` | queries that were considered and dropped, with the reason |
| `eval_search_rank.py` | runs the three orderings against the set and prints Recall@5 / Hit@5 / MRR / latency |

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

## Run it

```sh
# 1. a copy — never the live daemon database (it holds a write lock, and this
#    eval must not contend with it). `.backup` gives a consistent snapshot.
sqlite3 "file:$HOME/.nini/workspaces/default/nini.db?mode=ro" '.backup /tmp/nini-copy.db'

# 2. the numbers
python3 scripts/eval/search/eval_search_rank.py --db /tmp/nini-copy.db --json /tmp/search-eval.json

# 3. (optional) re-derive the labels against this database
python3 scripts/eval/search/build_queries.py --db /tmp/nini-copy.db --check
```

Requirements: Python 3.9+ with a `sqlite3` that has **FTS5 + the trigram
tokenizer** (3.34+). Note that on macOS the system `/usr/bin/sqlite3` binary may
be built *without* FTS5 even when Python's module has it — run the eval with
`python3`, not the CLI. The script reads the baseline SQL from
`git show HEAD:packages/nini-core/nini_core/store.py` (the released code, which
is what a daemon runs); pass `--store-source worktree` to measure an
uncommitted change instead.

The connection is opened `PRAGMA query_only = 1`, and the script refuses the live
workspace database unless `--allow-live` is passed.

## Configurations

| cfg | ordering | caveat |
| --- | --- | --- |
| `A` | production `SEARCH_MESSAGES_SQL`, verbatim from the store module | baseline |
| `B` | sessions whose **title** contains the query first, bm25 inside the tier | FTS5 `bm25()` weights one column and the index has only `body`, so real weighted bm25 needs a schema change; this is the no-migration approximation |
| `C` | bm25 first, ties broken by session `updated_at DESC` (both the FTS and the LIKE page) | on the LIKE page this is a new sort with no existing keyset cursor |
| `A_join` | `A`'s ordering plus the `sessions` join B/C need | latency control, not a candidate |

Every difference vs `A` is printed with a paired bootstrap 95% CI over queries.
A CI that straddles zero is reported as "样本量不足以区分", never as a win.
