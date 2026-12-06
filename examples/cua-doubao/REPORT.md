# Spike: driving the Doubao desktop client with screenshots + OCR

**Branch** `spike/cua-doubao` · **base** `24ac8af` · **date** 2026-12-06
**Question** is a `transport: "cua"` (computer-use) path to Doubao worth productizing?
**Answer** **No — not as a transport. At best a low-frequency, human-supervised fallback.** And on
this machine the live spike could not even start: two TCC grants are missing and the screen is
locked. Details and evidence below; the parts that *could* be measured are all measured.

---

## 0. What was attempted

Target: `/Applications/Doubao.app` (Chromium 147), no ACP, no CLI, no externally reachable MCP.

Loop: `open -a Doubao` → find window via `nini-cu windows` → new chat → `nini-cu type "只回复 ok"`
+ Return → screenshot every 1 s → Vision OCR → stop when two consecutive OCR reads are identical
(timeout 60 s).

Tooling built (all self-contained, no third-party deps):

| file | what |
| --- | --- |
| `ocr.swift` | Vision `VNRecognizeTextRequest` (`.accurate`, `zh-Hans`+`en-US`, revision 3), merges fragments on one visual row, emits top→bottom lines; plain text or `--json` with normalized boxes |
| `build.sh` | `swiftc -O` → `build/ocr` |
| `drive.py` | the driver: preflight → activate → frontmost → baseline → new chat → type/send → poll-until-stable, per-phase timings, JSON report, typed exit codes |
| `fixture.swift` | renders a deterministic chat-like PNG (variants `a`/`b`/`c`) so the OCR + poll logic can be tested without a desktop |
| `fake_screen.py` | test-only frame source that plays a fixed PNG sequence (models a reply that pauses mid-stream) |
| `selftest.sh` | 11 assertions over everything that does not need TCC |

### The live run

```
$ python3 drive.py --prompt "只回复 ok" --timeout 60
{ "ok": false, "wall_ms": 53, "polls": 0,
  "error": { "code": 10,
    "message": "Screen Recording permission missing (cannot screenshot / read window titles)" },
  "facts": { "prompt": "只回复 ok", "timeout_s": 60.0, "interval_s": 1.0 } }
exit 10
```

```
$ nini-cu permissions
{"accessibility":false,"bundle_id":"","ok":true,"pid":60765,"screen_recording":false}
```

Per the spike rules the run stopped at preflight. **Zero live frames were taken.** Stopping was
correct — but it also means *every* number below is either measured offline or explicitly labelled
an estimate.

---

## 1. Blockers (in the order they bite)

| # | blocker | evidence |
| --- | --- | --- |
| B1 | **Screen Recording = false** | `permissions` JSON above; `nini-cu windows` → `permission_denied`; `nini-cu screenshot --out` → same |
| B2 | **Accessibility = false** | `nini-cu move/click/drag/type/key/scroll` all → `permission_denied: Accessibility permission is required for input injection` |
| B3 | **Screen is locked** | `ioreg -n Root -d1` → `CGSSessionScreenIsLocked"=Yes`; `nini-cu frontmost` → `loginwindow` (pid 416); `screencapture -x` → `could not create image from display` |

B3 matters even after B1/B2 are fixed: a locked session gives a lock-screen frame and swallows
injected input. `drive.py` checks it separately (exit 12) instead of blaming OCR for the empty
result.

**Why the grants are missing — and why this is itself a finding.** The helper is ad-hoc/linker
signed with no bundle:

```
Identifier=nini-cu.tmp
Format=Mach-O thin (arm64)   flags=0x20002(adhoc,linker-signed)
Info.plist=not bound   TeamIdentifier=not set
```

TCC keys grants to a code identity. With no bundle id (`"bundle_id": ""` in `permissions`) and an
ad-hoc signature, the grant is attributed to whatever process is *responsible* (the terminal/agent
that spawned it) and can be silently invalidated when the binary is rebuilt. So "grant it once and
it works" is not a safe assumption for this helper — it is a per-machine, per-build operational
chore. That alone disqualifies CUA as a default transport.

To unblock (needs a human, in System Settings — I did not and cannot do this):

1. System Settings → Privacy & Security → **Screen & System Audio Recording** → add the terminal/agent host running `nini-cu`.
2. Same panel → **Accessibility** → same host.
3. **Unlock the screen** (not just wake it) before any CUA run.

---

## 2. Measured costs (offline, real numbers)

Hardware: macOS 26.6.2, arm64, 2 displays (built-in 1470×956 main + external 2560×1440 @120 Hz).

### 2.1 OCR per frame — the dominant cost

| input | wall time (3 runs) |
| --- | --- |
| 900×700 rendered fixture | 0.21 / 0.21 / 0.28 s |
| 1360×813 real UI screenshot (`docs/evidence/n73/session-busy-409.png`) | 0.34 / 0.31 / 0.31 s |
| 2560×1440 (same shot upscaled to full display size) | 0.34 / 0.33 / 0.33 s |

Vision's cost is roughly flat in resolution here, **≈0.33 s per frame** at realistic window sizes.
That sets the floor for the whole design: you cannot poll faster than ~3 fps per OCR process, and
each poll spawns a new process (image decode + model load are not amortized).

### 2.2 Helper call overhead (`nini-cu`)

| call | wall time |
| --- | --- |
| `permissions` (TCC query) | 0.15 s |
| `frontmost` | 0.01 s |
| `windows` (fail-fast, denied) | 0.02 s |
| `position` | 0.03 s |
| screenshot, offline stand-in (`cp`) | 0.022–0.027 s |

`nini-cu` spawns a fresh process per action, so every click/keystroke carries ~0.01–0.15 s plus
process start. A "type text + Return" turn is ≥2 processes.

### 2.3 Poll loop behaviour (measured through the offline seam)

At `--interval 0.4`: 4 polls in 2.27 s → **≈0.57 s per cycle** (0.4 s sleep + 0.21–0.23 s OCR).

Extrapolating to the production setting `--interval 1.0`:

```
cycle      ≈ 1.0 s (sleep) + 0.33 s (OCR) + shot (0.1–0.3 s est.)  ≈ 1.4–1.6 s
baseline   ≈ 0.22–0.27 s  (1 screenshot + 1 OCR)   [measured offline]
10 s reply ≈ 7–8 polls ≈ 11–13 s wall clock
60 s timer = 43 frames ≈ 14 s of pure OCR CPU, 43 full-screen PNGs written to disk
```

### 2.4 Time budget breakdown — what is measured vs. unknown

| segment | status | value |
| --- | --- | --- |
| preflight | **measured** | 0.15 s TCC query + 0.02 s windows (denied) → 53 ms total observed |
| app launch (`open -a Doubao`) | **unknown** | Chromium 147 cold start, est. 3–10 s; `open` returns before the window exists, so window-discovery polling is mandatory (15 s budget in `drive.py`) |
| window discovery | **unknown** | `windows` returns in 0.02 s when it works; polling at 0.5 s |
| new chat (shortcut) | **unknown** | one `key` process ≈ 0.05–0.2 s, *if* the combo grammar is right (unverified, see F7) |
| composer focus + type | **unknown** | 1 click + `type` + `key` ≈ 0.3–1 s; Chinese text through an IME is the risk (F6) |
| per-poll OCR | **measured** | 0.33 s |
| total for "只回复 ok" | **estimate** | 4–12 s launch + 0.3 s baseline + 1.5–3 s input + 2 polls (3 s) ≈ **9–18 s**, dominated by launch |

---

## 3. Failure modes

Severity: **S1** = silently wrong answer (worst), **S2** = loud failure, **S3** = friction.

| # | mode | sev | evidence |
| --- | --- | --- | --- |
| F1 | TCC grant missing / silently revoked after helper rebuild | S2 | exit 10/11 with a precise message; §1 signing analysis |
| F2 | Screen locked → lock-screen frames, input swallowed | S2 | `CGSSessionScreenIsLocked=Yes`, `screencapture` fails; `drive.py` exit 12 |
| F3 | **Completion false positive**: a pause mid-stream yields two identical frames → declared done | **S1** | reproduced deterministically, §3.1 |
| F4 | OCR misreads Chinese UI text → exact-string assertions break | S2 | measured §3.2 |
| F5 | Multi-display coordinate ambiguity (2 displays, undocumented origin/scale, one at 120 Hz) | S2 | `system_profiler`: Color LCD 1470×956 main + Q32G2WG4+ 2560×1440 |
| F6 | Chinese input via synthetic events + IME may drop or mangle characters | S1 | unmeasurable here; `type` semantics unknown |
| F7 | `nini-cu` argument grammar unknown (`--help` rejected; permission check fires before arg validation), so `key cmd+n` / `type --text` are guessed and probed at runtime | S3 | `unknown command '--help'`; `move --help` → permission_denied |
| F8 | Focus stolen between the `frontmost` check and the click (notification, app switch) | S1 | race window is inherent; no AX to verify the target after the fact |
| F9 | Blind click on a stale coordinate hits a destructive control ("停止生成", "删除对话") | S1 | why `--allow-click-fallback` is opt-in and off by default |
| F10 | No idempotency: a retry re-sends the prompt into the same conversation | S2 | by construction |

Two guards *do* work, measured:

* nothing changed on screen ⇒ `exit 16`, message "frame stabilised but is identical to the pre-send baseline" — it refuses to call an unchanged screen a success;
* never-stable source ⇒ `exit 16`, "text never stabilised within 2.0s (4 polls)".

### 3.1 F3 is the disqualifier — reproduced, not theorised

`selftest.sh` test 6 plays: baseline → partial reply → **partial reply again** → finished reply.
The loop stops on frames 2–3 and reports **success** while the answer is still streaming.

```
$ ./selftest.sh
== 6. KNOWN FLAW: mid-stream pause is mistaken for completion ==
  PASS  exit code (declares success) (0)
  PASS  false positive reproduced: stopped while reply was still streaming
```

Frame 4 contained `已完成（用时 3 秒）` + the full answer body; the driver never looked at it.
2/2 identical frames is not evidence of completion — it is evidence of a 1-second quiet window.
Fixing this needs a real completion signal (the "停止生成"/stop button vanishing, a cursor
disappearing, a stable token count over N seconds), i.e. **more OCR region logic and more brittle
heuristics**, not less. Any such fix is a pile of per-client, per-locale, per-theme special cases.

### 3.2 F4 — OCR accuracy on a real Chinese UI screenshot

```
$ ./build/ocr docs/evidence/n73/session-busy-409.png
n Nini /tmp/nini-busy • deepseek-flash• • 已连接 seq0 文件 终端 断开
Busy session 文件 终端 ×
...
• 空肉•deepseek-oversea/deepseek-flash•/tmp/nini-busy      <- 空闲 misread as 空肉
• Busy session 文件？                                       <- ⌄ misread as ？
...
Enter 发送 • Shift+Enter 换行•/命令•@ 文件 发送
```

Reading order and layout are right; ~2–3 tokens wrong out of ~80 (≈3 %). Good enough to *read* a
reply, **not** good enough for exact-match assertions, button labels, or "is this the right
conversation". Every check must be fuzzy, which is exactly the kind of check that produces F3.

On the synthetic fixture (renderer-quality text) OCR was **exact** — 6/6 lines, correct order,
deterministic across runs. So the 3 % error is *real UI* error, not a bug in the tool.

---

## 4. Alternatives found while spiking (cheaper than pixels)

* **Doubao already runs `McpService.xpc`** (`/Applications/Doubao.app/Contents/Helpers/.../XPCServices/McpService.xpc`) — but with **no listening socket** (`lsof` on the service and the main app shows nothing). So it is an MCP *host* (Doubao consuming other servers), **not** a server we can drive. Confirms the "no external MCP" premise, but worth 5 minutes before any future pixel work.
* **`doubaoapp://` URL scheme** is registered (`CFBundleURLTypes` → `com.bot.pc.doubao.direct-launch`). A deep link may open a conversation / prefill a prompt without any clicking or OCR. **Try this first** next time.
* **Chromium accessibility tree**: a renderer is running with `--utility-sub-type=accessibility_helper.mojom.AccessibilityHelperService`. Launching the client with `--force-renderer-accessibility` typically materializes a full AX tree, readable with Accessibility permission alone (no OCR, no coordinates, no pixel guessing). That would collapse F3/F4/F5/F8/F9 at once. Needs the same one-time TCC grant as CUA but removes the whole brittle layer.

---

## 5. Conclusion

**Do not productize `transport: "cua"`.** Not because OCR is slow (0.33 s/frame is fine) but
because of what the approach *cannot* establish:

1. **No completion signal.** F3 is reproduced and, in a chat UI, mid-stream pauses are the normal case, not the edge case. A silent wrong "done" is the worst possible failure for an agent transport — worse than a loud timeout. The workarounds are per-client heuristics that rot on every Doubao release.
2. **No target identity.** Without an AX tree you cannot prove you typed into *this* conversation in *this* window on *this* display. F5 + F8 + F9 compose into "message delivered to the wrong thread", which is a data-leak class of bug, not a flaky-test class.
3. **TCC fragility.** An ad-hoc-signed helper with `Info.plist=not bound` gets its grants attributed to the parent process and can lose them on rebuild. Every user needs a manual System Settings ritual plus an unlocked screen; CI is impossible.
4. **Cost per turn is dominated by the wrong thing.** ~9–18 s per question of which ~14 s/60 s is OCR CPU plus dozens of full-screen PNGs on disk — while a real protocol takes ~0.2 s.

**If it is kept at all**, scope it to: *low-frequency, human-initiated, human-supervised* fallback —
one question at a time, `--interval 1.0`, hard timeout, `--allow-click-fallback` never enabled,
and the reply **always** shown to the user as "read by OCR, may be incomplete" rather than trusted.
Prerequisites before even that: a real completion signal (assert the stop button is gone), a
per-display coordinate map, a focus re-check immediately before *each* input, and deleting frames
after the run.

Recommended order for the next attempt: `doubaoapp://` deep link → AX tree via
`--force-renderer-accessibility` → only then pixels.

---

## 6. Safety & terms risk

**Privacy / data flow**
* A full-screen capture grabs **everything** on the display — other apps, notifications, private chat content — not just Doubao. Productizing this means every frame must be cropped to the window rect and deleted; the current code keeps `frame-NNN.png` for the whole run (43 files at a 60 s timeout). That is a privacy regression waiting to happen on a shared machine.
* The prompt is typed into **ByteDance's** product and answered by **their** model, while `nini` also sends context to its own provider. A CUA transport creates an undisclosed second data path with a different retention policy. It must be surfaced in the UI, not buried.
* OCR text is written into our transcript/logs — including whatever else happened to be on screen.

**Terms of service**
* Driving the GUI with synthetic input is automated use of a consumer client. ByteDance's terms restrict automation/robots and scripted access; there is no sanctioned automation API. Using it as a *transport* converts an unsupported workaround into a product feature — that is our exposure, not the user's.
* Volume is what gets accounts flagged: thousands of OCR-polled turns look like a bot; a human asking a question a day does not. Another reason to cap it at "low-frequency fallback" or not at all.
* Blind clicking in a personal chat client can irreversibly do things a protocol never could — delete conversations, send to the wrong recipient, trigger paid features (F9). No undo, no dry-run.

**Operational**
* Any CUA run needs the screen unlocked and foregrounded, i.e. it **takes over the user's machine** for its duration. That is a UX contract most users will not accept silently.

---

## 7. Reproducing

```bash
cd examples/cua-doubao
./build.sh                 # -> build/ocr
./selftest.sh              # 11 assertions, no TCC needed; exits 0

# live (needs Screen Recording + Accessibility + unlocked screen)
python3 drive.py --prompt "只回复 ok" --timeout 60

# offline logic test, no desktop at all
python3 drive.py --prompt x --interval 0.4 --timeout 10 \
  --screenshot-source "python3 $PWD/fake_screen.py --counter /tmp/c.txt \
    --steps /tmp/fx-a.png,/tmp/fx-b.png --out {out}"
```

Exit codes: `0` ok · `2` usage/env · `10` no Screen Recording · `11` no Accessibility ·
`12` screen locked · `13` OCR helper missing · `14` window not found · `15` input injection failed ·
`16` not stabilised / no change · `17` not frontmost.

`selftest.sh` output on this machine:

```
== build ==
  ok: build/ocr + build/fixture
== 1. OCR reads lines in top-to-bottom order ==      PASS  6 lines, exact match, ordered
== 2. OCR distinguishes a changed reply ==           PASS  variant a != variant b
== 3. OCR is deterministic ==                        PASS  identical output across runs
== 4. unchanged screen must NOT be success ==        PASS  exit code (16) / names the real reason
== 5. a real change is detected and stabilises ==    PASS  exit code (0) / changed_vs_baseline=true
== 6. KNOWN FLAW: mid-stream pause ==                PASS  false positive reproduced
== 7. never-stable source hits the timeout branch == PASS  exit code (16) / explicit message
== summary: 11 passed, 0 failed ==
```
