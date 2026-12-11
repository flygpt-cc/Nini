# 2026-12-11 — window-scoped capture / composer readback / answer line: real-pixel probes

These are **manual probes** taken against the live Doubao window at 21:58–22:06, *before* the
login session locked at 22:06:49. They are not a `drive.py` run; they are the pixel-level facts
each of the three fixes was built on, recorded so the numbers can be recomputed.

Window (from `nini-cu windows`): `app=豆包, title=豆包, bounds={x:0, y:33, w:1460, h:868}`.
Main display: Color LCD, 1470×956 logical, `scale=2` (2940×1912 px).

## 1. Scoped capture really is the window, and only the window

```
$ screencapture -x -R 0,33,1460,868 /tmp/db.png
$ python3 -c 'read PNG IHDR'
/tmp/db.png 2920x1736
```

1460×2 = 2920, 868×2 = 1736 → the crop is exactly the window at Retina density, not the display.
`drive.py` asserts this with `screenshot_px.matches_window` (tolerance ±8 px).

Why it mattered: `nini-cu screenshot` returns `{"display":0,"width":2940,"height":1912,"scale":2}`
— **display 0 only**. Any Doubao window on the 2560×1440 second display (observed earlier at
`x=2147`) was invisible to it, and the old driver happily OCR'd whatever app *was* on display 0.

## 2. The typed prompt can be read back out of the composer

Frame `/tmp/db6.png` was taken 1 s after `nini-cu click --x 613 --y 801` + `nini-cu type --text "只回复 ok"`.
Lines whose centre is in the bottom band (y ≥ 0.70), from `build/ocr … --json`:

| x | y | text |
| --- | --- | --- |
| 0.030 | 0.704 | `TikTok开发者赚钱方法` |
| 0.013 | 0.743 | `最近` |
| 0.013 | 0.777 | `口 主对话` |
| 0.013 | 0.814 | `@ 自我认知` |
| 0.016 | 0.851 | `口 testwow项目评价` |
| **0.016** | **0.887** | **`口 身份询问 只回复 ok`** ← the composer, merged with the sidebar label |
| 0.038 | 0.929 | `Jer17〉 ◎ 对话〉 …` |
| 0.039 | 0.971 | `标准套餐` |

Consequence for the implementation: "does the prompt appear anywhere in the bottom band" is **not**
a valid check — Vision merges the sidebar column with the composer into one line, and the sidebar
already contains a chat whose title is literally `只回复 ok`. `drive.py` therefore only accepts a
bottom-band line that is **new relative to the pre-typing frame** (`prompt_in_composer`).

## 3. The reply is a new line in the chat column; the obvious false positives sit elsewhere

Frame `/tmp/dbp3.png`, ~6 s after `nini-cu key --combo return`:

| x | y | text | what it is | must the matcher accept it? |
| --- | --- | --- | --- | --- |
| 0.863 | 0.110 | `只回复 ok` | echoed user turn | **no** (excluded: contains the prompt) |
| **0.269** | **0.222** | **`ok`** | the reply, chat column | **yes** |
| 0.030 | 0.704 | `TikTok开发者赚钱方法` | sidebar history row | **no** (token boundary: `TikTok` ≠ `ok`) |
| 0.030 | 0.780 | `ok` | sidebar chat **title** = the answer text | **no** (geometry: x < chat_left 0.20) |

Both guards are needed and both are exercised by `selftest.sh` semantics (boundary in tests 5/7,
geometry only when the frame is window-scoped, i.e. live).

## 4. Session lock, which is what blocks the live run

```
$ ioreg -n Root -d1 | grep CGSSessionScreenIsLocked
CGSSessionScreenIsLocked"=Yes          # since 22:06:49
$ nini-cu frontmost
{"app":"loginwindow","bundle_id":"com.apple.loginwindow","ok":true,"pid":408}
$ screencapture -x -R 0,33,1460,868 /tmp/x.png
could not create image from rect        # full-screen capture returns a blank frame; -R fails outright
```

`python3 drive.py --prompt "只回复 ok" --expect ok --timeout 90` on this state →
`exit 12`, `error.message = "screen is locked or not capturable"` (see `20261211-live-blocked.json`).
It does not fabricate a green.
