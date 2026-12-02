"""Relay application. It stays stateless: only forwards frames between peers."""

from fastapi import FastAPI

from nini_relay import __version__


def create_app() -> FastAPI:
    app = FastAPI(title="nini-relay", version=__version__)

    @app.get("/health")
    def health() -> dict[str, object]:
        return {"ok": True, "name": "nini-relay", "version": __version__}

    return app


app = create_app()
