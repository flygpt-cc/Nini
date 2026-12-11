"""Nini relay package — stateless NAT-traversal relay for nini-service."""

__version__ = "0.5.0"

from nini_relay.app import create_app  # noqa: E402  (needs __version__ above)

__all__ = ["__version__", "create_app"]
