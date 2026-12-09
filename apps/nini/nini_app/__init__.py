"""Distribution marker for the `nini` app.

The user-facing install is a single distribution (`nini`) that pulls in both the
CLI (`nini-cli`) and the local daemon (`nini-service`). This module exists only
so the wheel has a package; there is no runtime code here.
"""

__version__ = "0.4.23"
