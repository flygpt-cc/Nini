# Nini motion and entry marks

Status: design, 2026-12-03. Applies to the iOS/Android app, the TUI and the
desktop shell. The goal is a recognisable Nini entry, not decoration: every
animation must answer "what is happening" and must never make the product feel
slower.

## Principles

1. **One mark, three scales.** The mark is the rounded `n` tile from
   `docs/brand/`. Splash uses it large, loading uses it small, the header uses
   the wordmark. No second logo.
2. **Short and skippable.** Entry ≤ 600 ms, loading loop only while actually
   waiting, any key/tap skips. `NINI_SPLASH=0` / `?splash=0` disables it.
3. **No fake progress.** A determinate bar only when a real count exists
   (steps, files, bytes). Otherwise a pulse or an indeterminate sweep.
4. **Quiet palette.** Indigo `#5B5BF5` only for the mark's focus/selection
   accents, mint `#3DDC97` only for the connected dot. Ground stays black or
   paper; no gradients, no glow.
5. **Never block input.** The TUI accepts keys during the splash; the app's
   splash is an overlay on a live JS bundle; the composer is usable as soon as
   the skeleton resolves.

## Entry (cold start)

```
0 ms      mark tile appears, 92% → 100% scale, 0 → 1 opacity (160 ms)
120 ms    wordmark "nini" fades in under the mark (160 ms)
280 ms    one indigo scan line sweeps the wordmark once (180 ms)
460 ms    hold
600 ms    overlay dissolves (120 ms); the real UI is already mounted below
```

- The app uses the native splash (same mark on `#000000` / `#F4F4F0`) so the
  hand-off to the JS overlay has no flash.
- The TUI draws the mark in truecolor half-blocks (or a 5-line Unicode mark on
  16-colour terminals), then clears; it runs **while** the service probe and
  snapshot are in flight, so it hides latency instead of adding to it.
- Any key/tap during the entry skips to the UI immediately.
- Screenshot/test modes (`--screenshot`, `NINI_SPLASH=0`) render the UI without
  the overlay so evidence stays deterministic.

## Loading (session open, relay connect, first token)

```
mark 18×18, 1.2 s pulse (opacity 0.45 → 1 → 0.45)
label: 正在打开 <title>… / 正在连接 <relay>… / 等待模型…
sweep: one 1px indigo line under the label, 1.4 s, loops only while waiting
after 8 s: add "仍在等待…" (no spinner stall without explanation)
```

- Session switching in the TUI shows the small mark + `正在打开 <title>…` in the
  transcript area (not a blank pane); the sidebar highlight moves immediately.
- Reloading history pages shows `正在加载更早…` with the same sweep.
- When a real count is known (e.g. importing 685 sessions), use
  `已导入 120 / 685` and a determinate bar instead of the sweep.

## Running (turn)

Already specified in `docs/TUI.md` §1.6.1: braille spinner, 6-cell progress,
model/provider, `esc 中断`. The app mirrors it with the mark pulsing in the
status row; Web uses the status pill and a 1.2 s pulse on the model chip.

## Reduced motion

`prefers-reduced-motion` (web/app) and `NINI_REDUCED_MOTION=1` (CLI) replace
scale/sweep with a single opacity fade (120 ms) and freeze the pulse at 70%.
Nothing loops.

## Assets

| Use | Source |
| --- | --- |
| iOS icon 1024 | `docs/brand/icon-1024.png` (square, no alpha) |
| Android adaptive | foreground `mark-foreground`, background `#000000` (dark) / `#F4F4F0` (light) |
| Splash | `lockup-dark-1200.png` on dark, `lockup-light-1200.png` on light |
| TUI mark | generated half-block map from `icon-1024.png`; fallback 5-line Unicode |
| Wordmark | lowercase `nini` from the lockup, never re-typeset by hand |
