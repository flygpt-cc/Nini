"""Nini CLI package."""

from __future__ import annotations

import os

# iTerm2 submits an IME candidate with a kitty-keyboard CSI-u sequence (for
# example ``ESC[13;;100:102:115:102u`` when the candidate is "dfs").  Textual
# 8.2.8 enables the kitty protocol on startup and does not parse that
# associated-text form, so the raw sequence lands in the TextArea as literal
# ``^[[13;;…u``.  Disable the protocol at the earliest import point: Textual
# reads this flag once, in ``textual.constants``, when it is first imported.
# ``setdefault`` keeps a user's explicit ``TEXTUAL_DISABLE_KITTY_KEY=0``.
os.environ.setdefault("TEXTUAL_DISABLE_KITTY_KEY", "1")

__version__ = "0.4.10"
