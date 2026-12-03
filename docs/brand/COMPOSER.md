# Composer: one design across TUI, web and app

Status: design, 2026-12-03. The input is the product's front door: it must be
the most obvious place on screen without becoming a heavy card. All three
clients share the same anatomy, states and motion; only the chrome adapts to
the medium.

## Anatomy

```
┌─ 1px hairline (edge) ──────────────────────────────────────────────┐
│▍ 输入                                        Enter 发送 · / 命令   │
│▍  ›  问点什么…（ / 命令 · @ 上下文 · ! 终端 ）              [↵]   │
└─ 1px brand line while focused ─────────────────────────────────────┘
   ↑ left rail: 1 column (TUI) / 2px (web, app)
```

| Part | TUI | Web | App |
| --- | --- | --- | --- |
| Surface | `#0D0D0D` / `#FBFBF8`, no radius | `--bg-raised-2`, 10px radius | `surface`, 14px radius |
| Top rule | 1px `#262626` / `#E4E4DC` | 1px `--border` | hairline |
| Left rail | 1 column, full input height | 2px, 10px radius | 3px, rounded |
| Label | `输入` 9pt, letter-spacing .08em | `输入` 10px uppercase | `输入` 10px uppercase |
| Hint | `enter 发送` dim | `Enter 发送 · Shift+Enter 换行` | none on phone; `⏎` on iPad |
| Send | `↵` 2-cell badge | 36px square button | 44×44 button |
| Attach | `@` in the text (no button) | paperclip 32px | `+` 40px |

The label and hint are **outside** the editable line: they frame the composer
without adding a second border. The hairline + rail + brand bottom is the whole
frame; never four closed borders.

## States

| State | Rail | Bottom line | Send badge | Label |
| --- | --- | --- | --- | --- |
| Idle, empty | `#262626` / `#E4E4DC` | edge | dim outline | dim |
| Focused, empty | **brand**, 100% | **brand** | dim outline | brand `输入` |
| Has text | brand | brand | **filled brand, ink glyph** | brand |
| Running | brand (pulsing 1.2s) | brand | **filled warn/err, `■`** | `esc 中断` |
| Disabled / offline | faint | edge | disabled | `离线` |

Weight ladder: idle is quiet, focus lights the rail, text lights the send
badge, running turns send into stop. No state uses more than one accent.

## Motion

- Rail grows from 0 → full height in **120 ms** on focus (web: `transform:
  scaleY`, app: `Animated`, TUI: one repaint; no loop).
- Send badge fades in 80 ms when text becomes non-empty.
- Running: a slow 1.2 s pulse on the rail only; **no sweeping gradient**, no
  glow.
- `prefers-reduced-motion` / `NINI_REDUCED_MOTION=1`: skip growth, pulse frozen
  at 70 %.

## Copy

- Placeholder: `问点什么…（ / 命令 · @ 上下文 · ! 终端 ）`; English:
  `Ask anything… ( / commands · @ context · ! shell )`.
- Empty-send is disabled; an image-only turn is allowed (web/app).
- Hints mirror the real keys per client; never show a key the client does not
  bind.

## Accessibility

- Focus ring is the rail + bottom line, not colour alone: the label also
  changes from `输入` to `输入中`.
- Contrast: placeholder ≥ 4.5:1 on the surface; label ≥ 4.5:1; brand on ink
  ≥ 4.5:1 (use `indigoText` for text).
- Touch targets: send/attach ≥ 44 pt on phones, ≥ 36 px on web.
- The send button has `aria-label` (`发送` / `停止`), and the composer is a
  labelled region.

## Don'ts

- No model picker inside the composer (it lives in the top bar).
- No character counter, no token meter, no emoji picker.
- No four-sided card, shadow stack or gradient.
- No fake progress; the rail pulse only means "a turn is running".
