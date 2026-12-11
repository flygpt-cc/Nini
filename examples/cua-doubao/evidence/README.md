# evidence/

Text only — no screenshots are committed (the frames contain other apps and private chat text).

| file | what |
| --- | --- |
| `20261211-live-blocked.json` | the real output of `python3 drive.py --prompt "只回复 ok" --expect ok --timeout 90` while the login session was locked: `exit 12`, `"screen is locked or not capturable"`, `ok=false`. This is the *only* live JSON this repo has so far. |
| `20261211-prelock-window-probes.md` | the real-pixel probes taken before the lock (window crop dimensions, composer readback line, reply line vs. the two obvious false positives), with the exact numbers that can be recomputed |

`sh live-wait.sh` is the waiter used for the blocked attempt: it polls `CGSSessionScreenIsLocked`
every 10 s for 25 min and, the moment the session is unlocked, runs the command above **once**
(no retry — a red run is information, not something to retry into green).

## To produce the green live run (needs an unlocked, logged-in session)

```bash
cd examples/cua-doubao
sh selftest.sh                                  # must print 19 passed / 0 failed, exit 0
python3 drive.py --prompt "只回复 ok" --expect ok --timeout 90 \
  --json-out evidence/20261211-live.json
echo $?                                          # expect 0
```

Accept only if `20261211-live.json` shows **all** of:

* `ok: true` and exit `0`;
* `input_evidence.prompt_seen: true` plus `input_evidence.composer_line` containing `只回复 ok`
  (proof the text entered the composer);
* `reply_evidence.matched_text` containing `ok`, `reply_evidence.bbox.x >= 0.20`
  (proof it is a chat-column line, not the sidebar);
* `window_scoped: true` and `screenshot_px.matches_window: true`
  (proof the frame is the window: 2920×1736 px for a 1460×868 window at scale 2).

Leave the Doubao window visible on the main display afterwards (do not minimise, do not quit);
`drive.py` brings it back to `{0,28,1460,868}` only if it drifted outside the main display.
