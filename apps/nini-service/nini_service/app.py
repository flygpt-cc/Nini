"""FastAPI application for the nini-service daemon."""

from fastapi import FastAPI
from nini_protocol import PROTOCOL_VERSION

from nini_service import __version__


def create_app() -> FastAPI:
    app = FastAPI(title="nini-service", version=__version__)
    app.state.protocol_version = PROTOCOL_VERSION

    @app.get("/health")
    def health() -> dict[str, object]:
        return {"ok": True, "name": "nini-service", "version": __version__}

    return app


app = create_app()
