# nini-relay

A stateless public relay for NAT traversal. Two endpoints that cannot reach each
other pair up through it, and the relay only ever forwards ciphertext — it holds
no session state and needs only Redis for connection affinity.

```bash
pip install nini-relay
nini-relay --port 8787            # see the repo docs for the Redis/URL setup
```

- Self-host it if you do not want to use `relay.flygpt.cc`.
- Payloads are end-to-end encrypted by the daemon and clients; the relay routes
  frames and nothing else.
- One process + one Redis is enough for a small team; scale out by adding nodes
  behind a TCP load balancer.

Deployment notes (Docker image, nginx front, health checks) live in the repository.

Docs: <https://github.com/flygpt-cc/Nini> · License: MIT
