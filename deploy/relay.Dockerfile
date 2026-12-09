# syntax=docker/dockerfile:1
#
# nini-relay image. Build from the repository root so the package source is in
# the context:
#
#   docker build -f deploy/relay.Dockerfile -t nini-relay:0.1.0 .
#
# The relay never reads a payload and needs no workspace. It is stateless in
# memory mode; with `NINI_RELAY_BACKEND=file` it keeps only the registry
# (machine keys, pairing-code hashes, reconnect tokens) in one SQLite file, so
# mount a volume at /data to survive a container recreation.

FROM python:3.12-slim AS runtime

# Optional package index override for hosts that cannot reach pypi.org:
#   docker build --build-arg PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple ...
# Empty (the default) means "use pypi.org", i.e. no behaviour change for CI.
ARG PIP_INDEX_URL=""

ARG NINI_VERSION="0.0.0-dev"
LABEL org.opencontainers.image.title="nini-relay" \
      org.opencontainers.image.description="Stateless relay for Nini remote control" \
      org.opencontainers.image.version="${NINI_VERSION}" \
      org.opencontainers.image.licenses="MIT"

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /srv

# Only the relay package is installed (fastapi + uvicorn + websockets), not the
# daemon or the agent engine.
COPY apps/nini-relay/pyproject.toml ./nini-relay/pyproject.toml
COPY apps/nini-relay/README.pypi.md ./nini-relay/README.pypi.md
COPY apps/nini-relay/nini_relay ./nini-relay/nini_relay
RUN if [ -n "$PIP_INDEX_URL" ]; then \
        pip install --index-url "$PIP_INDEX_URL" ./nini-relay; \
    else \
        pip install ./nini-relay; \
    fi && rm -rf ./nini-relay

# Run unprivileged; the container filesystem is expected to be read-only.
RUN useradd --system --uid 10001 --user-group --no-create-home --shell /usr/sbin/nologin nini

# The file registry writes here. Creating it in the image means a fresh named
# volume inherits uid 10001, so the container can write /data while the rest of
# the filesystem stays read-only.
RUN mkdir -p /data && chown nini:nini /data

USER nini

ENV NINI_RELAY_HOST=0.0.0.0 \
    NINI_RELAY_PORT=4097 \
    NINI_RELAY_LOG_LEVEL=INFO

EXPOSE 4097

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD ["python", "-c", "import json,urllib.request;print(json.load(urllib.request.urlopen('http://127.0.0.1:4097/health'))['ok'])"]

ENTRYPOINT ["python", "-m", "nini_relay"]
CMD ["--host", "0.0.0.0", "--port", "4097"]
