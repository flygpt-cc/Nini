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

Docs: <https://github.com/xusai2014/Nini> · License: MIT
