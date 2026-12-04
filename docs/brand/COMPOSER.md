# Composer: one design across TUI, web and app

Status: design, 2026-12-03; layout numbers frozen 2026-12-04. The input is the
product's front door: it must be the most obvious place on screen without
becoming a heavy card. All three clients share the same anatomy, states and
motion; only the chrome adapts to the medium.

**This file is the single source of truth for the composer's box.** The numbers
below are the contract: Web (`apps/web/src/index.css`), App (React Native) and
the TUI must implement them verbatim — one change here, every client follows.
Where a client cannot match a pixel value (terminal cells, pt vs px) the note
column says what stands in for it.

## Layout & spacing (canonical)

The card is inset from the window on **every** side. It never touches a window
edge, never sits flush with the bottom, and never hugs the transcript. The
breathing room is part of the design, not leftover space.

| Part | TUI | Web (incl. desktop shell) | App |
| --- | --- | --- | --- |
| Card max width | unbounded (terminal width) | 940px | 940pt |
| Margin, inline | 0 | **16px**, `<768px` → **12px** | 16pt, compact width → 12pt |
| Margin, bottom | 0 | **max(16px, env(safe-area-inset-bottom) + 8px)**; `<768px` → **max(12px, env(safe-area-inset-bottom) + 8px)** | **max(12pt, safeAreaBottom + 8pt)** |
| Gap to transcript | 1 blank line | **12px** (`chat-scroll` bottom padding) | 12pt |
| Card radius / border | 0 / 1px hairline | **10px** / 1px `--border` | 10pt / hairline |
| Card padding | 0 | **8px 12px** (block / inline) | 8pt / 12pt |
| Label row (`输入` / `输入中` / hints) | 9pt, dim | **11px**, muted, key hints right-aligned | 11pt, muted |
| Send button | `↵` 2-cell badge | **36×36**, radius **8px**; `<768px` → 44×44 | 44×44 |
| Image button | none (`@` in the draft) | **32px** high ghost, right-aligned with send; `<768px` → 44×44 | 44×44 |
| Attachment chip | — | height **56px**, radius **8px**, gap **8px** | 56pt, radius 8, gap 8 |
| Queue strip | 1 line above the card | same width + same inline gutter as the card, **8px** above it | same |

How the inline margin is produced on Web (the formula, so nothing drifts):

```css
.composer,
.queue-bar {
  width: calc(100% - 32px); /* 2 × 16px gutter */
  max-width: 940px;
  margin: 0 auto …;          /* auto inline → centred once 940px binds */
}
@media (max-width: 767px) {
  .composer,
  .queue-bar { width: calc(100% - 24px); } /* 2 × 12px gutter */
}
```

So the effective gutter is `max(16px, (column − 940px) / 2)` on wide windows
(the card is centred, the gutter only grows), and exactly `16px` from 768px up
to a 972px column, `12px` below 768px. Narrower than 940px the card is simply
`column − 2 × gutter` wide.

Two guards keep this honest: `apps/web/scripts/composer-margin.test.mjs` fails
if the CSS and this table disagree (and, with `--e2e`, if the DOM at 1280 /
1100 / 768 / 390 disagrees), and every client is expected to point its own
snapshot/screenshot check at the same table.

Deviations from the 2026-12-04 draft, kept deliberately (both are regression-
pinned in `apps/web/scripts/e2e-composer.mjs` and in the accessibility gate):

- Send is **36×36** on Web desktop, not 32×32 — the desktop minimum pointer
  target is 36px (see Accessibility) and the exported e2e pins it.
- Image button is **32px** high (draft said 28px) so it shares the send
  button's baseline; it is still a ghost button, not a filled one.

### Why the gutter is not only cosmetic

- The page background has to be visible under the rounded corners; flush left
  reads as "the card is clipped", which is what the 2026-12-04 review flagged.
- `--composer-h` (published by `Composer`) is **height + bottom margin**, so
  sheets, toasts and the drawer dock above the card stay honest when the
  margin changes (safe area included).
- The queue strip uses the *same* inline gutter as the card: a full-bleed strip
  next to an inset card reads as two unrelated pieces of UI.

## Feature parity (all three clients, no exceptions)

Every client must ship all nine. Missing one = the composer is not done, and
the shared design does not apply to it yet.

- [ ] **Text input** — multiline, IME-safe, placeholder per Copy.
- [ ] **Send / stop toggle** — one slot: `↵` while sending is possible, `■`
      while a turn runs; never two filled buttons.
- [ ] **Image upload** — picker + paste + drop (web/desktop), photo library /
      camera (app), `@` path insertion (TUI does not upload images).
- [ ] **Attachment preview & delete** — thumbnail + name + size + `×`; upload
      state (`uploading` / `ready` / `error` + retry).
- [ ] **Queue insert & delete** — while a turn runs a send queues (202), the
      strip lists rows with promote / remove.
- [ ] **Key hints** — real bindings only (`Enter 发送 · Shift+Enter 换行`;
      `Esc 中断` while running); right-aligned in the label row.
- [ ] **Error surface** — readable copy for upload failure, queue full,
      session busy, offline; never a bare HTTP code.
- [ ] **Read-only / disabled state** — no session, offline, or a subagent
      (child) session: input disabled, label says `离线`, send disabled.
- [ ] **Overflow & growth** — long text scrolls inside the field; the field
      grows from 1 to 8 lines and then scrolls (never pushes the transcript
      off-screen). Web keeps a 44px min-height floor (≈2 lines) so a one-line
      draft is still a comfortable target.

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
| Label | `输入` 9pt, letter-spacing .08em | `输入` 11px uppercase | `输入` 11px uppercase |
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
- Touch targets: **send and attach are ≥ 44 pt on phones**; on web the send
  slot is 36 px and the attach button 32 px (both ≥ 28 px pointer targets, see
  § Layout).
- The send button has `aria-label` (`发送` / `停止`), and the composer is a
  labelled region.

## Don'ts

- No model picker inside the composer (it lives in the top bar).
- No character counter, no token meter, no emoji picker.
- No four-sided card, shadow stack or gradient.
- No fake progress; the rail pulse only means "a turn is running".
