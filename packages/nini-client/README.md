# nini-client

Async Python client SDK for a Nini daemon: REST calls, the event WebSocket, and
reconnect-from-`seq` handled for you.

```bash
pip install nini-client
```

```python
from nini_client import NiniClient

async with NiniClient("http://127.0.0.1:4096", token=token) as client:
    async for event in client.events(session_id=session, since=0):
        print(event.seq, event.type)
```

Speaks `nini-protocol` v1, so anything built on it stays compatible with every
released daemon. The official CLI, web console and mobile apps are clients of the
same surface.

Docs: <https://github.com/flygpt-cc/Nini> · License: MIT
