# syntax=docker/dockerfile:1
#
# nini-relay image. Build from the repository root so the package source is in
# the context:
#
#   docker build -f deploy/relay.Dockerfile -t nini-relay:0.1.0 .
#
# The relay holds no state, needs no volume and never reads a payload, so the
# image is deliberately tiny: no workspace mount, no sqlite, no user data.

FROM python:3.12-slim AS runtime

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /srv

# Only the relay package is installed (fastapi + uvicorn + websockets), not the
# daemon or the agent engine.
COPY apps/nini-relay/pyproject.toml ./nini-relay/pyproject.toml
COPY apps/nini-relay/nini_relay ./nini-relay/nini_relay
RUN pip install ./nini-relay && rm -rf ./nini-relay

# Run unprivileged; the container filesystem is expected to be read-only.
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin nini

USER nini

ENV NINI_RELAY_HOST=0.0.0.0 \
    NINI_RELAY_PORT=4097 \
    NINI_RELAY_LOG_LEVEL=INFO

EXPOSE 4097

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD ["python", "-c", "import json,urllib.request;print(json.load(urllib.request.urlopen('http://127.0.0.1:4097/health'))['ok'])"]

ENTRYPOINT ["python", "-m", "nini_relay"]
CMD ["--host", "0.0.0.0", "--port", "4097"]
