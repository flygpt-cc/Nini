# nini-protocol

The Nini wire protocol, as pydantic models — the single source of truth for every
message that crosses the daemon/client/relay boundary (contract v1).

```bash
pip install nini-protocol
```

```python
from nini_protocol import ...   # request/response and stream envelope models
```

Everything else in the stack depends on this package and nothing here depends on
the rest, which is what keeps the protocol fenced off from implementation churn.
A breaking change means a new contract version, not an edit in place.

## Editing a model? Regenerate `schema/` in the same commit

`schema/*.json` is **generated** from `nini_protocol/models.py` (see
[`CONTRIBUTING.md` §5][contrib] — step 2 is this step). Any commit that changes a
model — a field, a default, even a docstring, since the docstring *is* the schema
`description` — must re-run the exporter and commit the result:

```bash
uv run python packages/nini-protocol/scripts/export_schema.py
```

Two things that surprise people (T1109 → T1127 got both wrong):

* **One model edit usually moves more than one file.** A model that is embedded in
  an envelope carries its `$defs` into that envelope's schema, so
  `PermissionRequest.author` changed `permission_request.json` *and*
  `permission_requested_data.json`. Run the exporter; do not hand-edit one file.
* **Both `--check` and the sync test report every stale file (T1133).**
  `tests/test_models.py::test_committed_schema_files_are_in_sync` and
  `export_schema.py --check` share `stale_schema_files()`, so a two-file change
  names both files at once instead of hiding the second until the first is fixed.

[contrib]: ../../CONTRIBUTING.md

Docs: <https://github.com/flygpt-cc/Nini> · License: MIT
