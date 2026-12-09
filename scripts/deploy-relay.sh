#!/usr/bin/env bash
# deploy-relay.sh — build and (re)start the relay on the public VPS from a checkout.
#
#   HOST=120.27.195.16 ./scripts/deploy-relay.sh
#   HOST=… DEPLOY_USER=deploy SSH_KEY_FILE=~/.ssh/id_ed25519 PORT=22 ./scripts/deploy-relay.sh
#
# Why this exists: `release.yml` already builds and pushes the relay image to
# GHCR, but nothing deployed it. Rebuilding on the host is deliberate — the VPS
# is amd64 and does not need registry credentials, so a release cannot fail just
# because a GHCR package is private (it is) or the mirror is down.
#
# What it does, in order:
#   1. `git archive` the committed tree to $REMOTE_DIR (the build context;
#      artefacts, node_modules and host drift never travel)
#   2. make sure the compose file selects the on-disk registry
#      (NINI_RELAY_BACKEND=file + /data volume) — idempotent
#   3. `docker compose build relay` + `up -d --force-recreate relay`
#   4. poll /health and fail unless it reports ok + FileRegistry
#
# Environment:
#   HOST            required, the VPS address
#   DEPLOY_USER     ssh user (default: root)
#   PORT            ssh port (default: 22)
#   SSH_KEY_FILE    private key to use (default: the agent's key)
#   REF             git ref to deploy (default: HEAD)
#   REMOTE_DIR      build context on the host (default: /opt/nini/repo)
#   COMPOSE_DIR     directory holding docker-compose.yml (default: /opt/nini)
#   HEALTH_URL      relay health URL as seen from the host
#                   (default: http://127.0.0.1:4097/health)

set -euo pipefail

HOST="${HOST:?set HOST to the VPS address}"
DEPLOY_USER="${DEPLOY_USER:-root}"
PORT="${PORT:-22}"
SSH_KEY_FILE="${SSH_KEY_FILE:-}"
REMOTE_DIR="${REMOTE_DIR:-/opt/nini/repo}"
COMPOSE_DIR="${COMPOSE_DIR:-/opt/nini}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:4097/health}"

ssh_opts=(-o StrictHostKeyChecking=no -o BatchMode=yes -p "$PORT")
if [[ -n "$SSH_KEY_FILE" ]]; then
  ssh_opts+=(-i "$SSH_KEY_FILE")
fi

case "$REMOTE_DIR" in
  /?*) ;;
  *) echo "REMOTE_DIR must be an absolute path below /" >&2; exit 1 ;;
esac
REF="${REF:-HEAD}"

# `git archive` ships exactly the committed tree: no build artefacts, no
# node_modules, nothing that drifted on the host. The earlier rsync version
# copied ~1 GB of iOS build output and took minutes over the link.
printf '== sync %s to %s@%s:%s\n' \
  "$(git rev-parse --short "$REF")" "$DEPLOY_USER" "$HOST" "$REMOTE_DIR"
ssh "${ssh_opts[@]}" "$DEPLOY_USER@$HOST" \
  "rm -rf '$REMOTE_DIR' && mkdir -p '$REMOTE_DIR'"
git archive --format=tar "$REF" \
  | ssh "${ssh_opts[@]}" "$DEPLOY_USER@$HOST" "tar -x -C '$REMOTE_DIR'"

printf '== configure + rebuild + restart\n'
ssh "${ssh_opts[@]}" "$DEPLOY_USER@$HOST" \
  "COMPOSE_DIR='$COMPOSE_DIR' HEALTH_URL='$HEALTH_URL' bash -s" <<'REMOTE'
set -euo pipefail
cd "$COMPOSE_DIR"

python3 - <<'PY'
"""Select the on-disk registry, once. Idempotent by design."""
import pathlib
import sys

path = pathlib.Path("docker-compose.yml")
text = path.read_text()
if "NINI_RELAY_BACKEND" in text:
    print("registry backend already configured")
    sys.exit(0)

anchor = '      NINI_RELAY_CLIENT_TOKEN_TTL: "3155760000"'
if anchor not in text:
    sys.exit("unexpected compose layout: cannot insert the file registry")

text = text.replace(
    anchor,
    anchor
    + '\n      # Keep machines, pairing codes and reconnect tokens on disk, so a\n'
    + '      # recreated container does not unpair every client.\n'
    + '      NINI_RELAY_BACKEND: "file"\n'
    + '      NINI_RELAY_REGISTRY_PATH: "/data/registry.db"',
    1,
)
if "relay_data:/data" not in text:
    text = text.replace(
        "    read_only: true\n",
        "    volumes:\n      - relay_data:/data\n    read_only: true\n",
        1,
    )
if "\n  relay_data:\n" not in text:
    text = text.replace(
        "\nvolumes:\n  caddy_data:\n",
        "\nvolumes:\n  relay_data:\n  caddy_data:\n",
        1,
    )
path.write_text(text)
print("compose patched for the file registry")
PY

docker compose config --quiet
docker compose build relay
docker compose up -d --no-build --force-recreate relay

body=""
for _ in $(seq 1 20); do
  body="$(curl -fsS "$HEALTH_URL" || true)"
  [[ -n "$body" ]] && break
  sleep 2
done
[[ -n "$body" ]] || { echo "relay never answered $HEALTH_URL" >&2; exit 1; }
printf '%s\n' "$body"

python3 - "$body" <<'PY'
import json
import sys

data = json.loads(sys.argv[1])
assert data.get("ok") is True, data
backend = str(data.get("backend", ""))
assert "FileRegistry" in backend, f"relay is not on the file registry: {backend}"
print("backend:", backend)
PY
REMOTE

printf '== done\n'
