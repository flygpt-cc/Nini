# Composer: one design across TUI, web and app

Status: design, 2026-12-03; layout numbers frozen 2026-12-04, Web column
re-synced with the shipped card 2026-12-07, narrow input row re-synced
2026-12-12. The input is the
product's front door: it must be the most obvious place on screen without
becoming a heavy card. All three clients share the same anatomy, states and
motion; only the chrome adapts to the medium.

**This file is the single source of truth for the composer's box.** The numbers
below are the contract: Web (`apps/web/src/index.css`), App (React Native) and
the TUI must implement them verbatim — one change here, every client follows.
Where a client cannot match a pixel value (terminal cells, pt vs px) the note
column says what stands in for it.

## Layout & spacing (canonical)

The card is **one floating card** on all three clients: inset from the window
on **every** side — 2 columns of page on each side, 1 row of page above and
below in terminal cells (16px / max(12, safe + 8) in px on Web/App). It never
touches a window edge, never sits flush with the bottom, and never hugs the
transcript. The breathing room is part of the design, not leftover space.

| Part | TUI | Web (incl. desktop shell) | App |
| --- | --- | --- | --- |
| Card max width | unbounded (terminal width) | 940px | 940pt |
| Margin, inline | **2 columns of page each side** (`1 2 … 2`) | **16px**, `<768px` → **12px** | 16pt, compact width → 12pt |
| Margin, top | **1 row of page above** (`1 2 1 2`) | **12px** under the queue strip | 12pt |
| Margin, bottom | **1 row of page below** (`1 2 1 2`) | **max(16px, env(safe-area-inset-bottom) + 8px)**; `<768px` → **max(12px, env(safe-area-inset-bottom) + 8px)** | **max(12pt, safeAreaBottom + 8pt)** |
| Gap to transcript | 1 blank line | **12px** (`chat-scroll` bottom padding) | 12pt |
| Card radius / border | **round border**, 1 cell, all four sides | **22px** / 1px `--border` on **all four sides** | 22pt / 1px on all four sides |
| Card padding | **1 column** inside the border (`0 1`) | **14px 14px 10px** (top / inline / bottom: `--dock-pad` / `--dock-pad-bottom`) | 14pt / 14pt / 10pt |
| Label / hint row | **none** — no in-card label; the hint line (`tokens … · enter 发送 …`) sits **below** the card, and `esc 中断` rides the turn row while a run is live | **none resident** (removed 2026-12-07); only `esc 中断` next to Stop while running | **none** — no label row at all; the only hint is the context-row tail while a turn runs with a draft |
| Send button | `↵` 2-cell badge | **32×32 circle** (`border-radius: 50%`, drawn by `::after`), one slot for send/stop; the **visual is 32 at every width** — on phones (≤900px) the 44px touch target is the *button box* (44×44, `margin: 0 -6px` keeps the 32 slot, so neither the row nor anything above it moves), and **since T835 the same is true at ≥901px** (44×44 box, `margin: -6px`, desktop keeps the 32 circle) — never a bigger circle | **32×32 drawn + 44 hit area** (`hitSlop` 6) |
| Image button | none (`@` in the draft) | **32px high** ghost (`--dock-radius-inner` = 14px) capsule **right of the send** at ≥901px inside a **44×44 box** (`margin: -6px 0` keeps the 32 slot; the capsule is drawn by `::after`, T835); at ≤900px it is **left of the input**, 44×44 box with the 28px `+` glyph inside (`margin: 0 -8px` keeps the 28 slot) | **28 drawn** (`COMPOSER_ATTACH_HEIGHT`) **left of the input** + **44 hit area** (`hitSlop` 8) |
| Attachment chip | — | height **56px**, radius **8px**, gap **8px** | 56pt, radius 8, gap 8 |
| Queue strip | 1 line above the card | same width + same inline gutter as the card, **8px** above it | same |
| Context row (项目 · agent · 模型) | **top status bar** (`project · workspace`, model on the right); no row above the card | **inside the card**: 10px under the input, above a 1px `--dock-divider`, no pill / no fill at rest | inside the card |
| Surface & elevation | **floating plate** `$nini-overlay` (a step above the page; `$nini-ink` sinks), round edge, no shadow | `--bg-raised-2` + 2–3% top sheen; **two-layer** `--dock-shadow` (contact + ambient); dark adds a 1px inset top highlight | one plain surface, 1px border, glow while running |
| Focus | one box, brand on all four sides | 1px indigo border **+ a 2px indigo ring outside** the card (`--indigo-dim`); the card shadow is kept | one box, indigo on all four sides |

> **已知漂移（2026-12-12）：** App 的卡片左右留白**实际是 14pt**
> （`apps/mobile/src/composer/card-layout.ts` 的 `COMPOSER_GUTTER_NARROW = 14`），
> 上表 `Margin, inline` 一列写的 12pt 是设计意图、不是实现；Web 实现是 **12px**
> （`.composer { width: calc(100% - 24px) }`，≤767px）。等 App owner 定数 ——
> 这里只标注差异，不改数值。

Same shape on every client: a **floating card**, 2 columns of page on each side
and 1 row above/below in terminal cells (16px gutter in px). The TUI renders it
as a `round` border on the lifted `$nini-overlay` plate; Web/desktop use a 1px
indigo-capable border + two-layer shadow; the App uses a 1px border + the
running glow. Never a bottom rule glued to the page.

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

Deviations from the 2026-12-04 draft, kept deliberately (all are regression-
pinned in `apps/web/scripts/composer-state.test.mjs`,
`apps/web/scripts/composer-margin.test.mjs`, `apps/web/scripts/context-bar.test.mjs`
and in the accessibility gate):

- Send is a **32×32 circle** on Web desktop, not the draft's 36×36 square: the
  circle reads as one target with the 44px input floor it sits on and still
  clears the 28px pointer minimum. **No breakpoint enlarges the drawing**: the
  visual stays **32** and the *touch target* is the **button box** (44×44) — the
  32 circle is drawn by `::after`, and negative margins (`0 -6px` at narrow,
  `-6px` on desktop) give the extra 12px back so nothing around it moves. That
  is the CSS equivalent of the App's `hitSlop` 6, and it is the box a
  touch-target audit measures. Since **T835** the desktop (≥901px) box is 44×44
  as well: a touch laptop or a tablet in landscape used to land on a 32×32
  target.
- Image button is **32px** high on a **wide** window (draft said 28px) so it
  shares the send button's baseline; its box there is **44×44** too (T835 —
  `margin: -6px 0` keeps the 32px slot, the 14px-radius capsule is drawn by
  `::after`). At narrow (≤900px) it is **44×44** (`margin: 0 -8px` keeps the
  28px slot) with only the `+` glyph inside, matching the App. It is still a
  ghost button, not a filled one.
- The card is **four-sided 1px** with a 22px radius (draft: 10px radius + a
  top/bottom hairline only). The context row moved *inside* the card, so the
  separator between input and context is a 1px `--dock-divider`, not a card
  edge.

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
      `Esc 中断` while running). No client paints a label row: on App the only
      standing hint is the context-row tail while a turn runs with a draft
      (`⏎ 插话 · 长按 排队`), on Web that same tail reads
      `⏎ 插话 · ⌘/Ctrl+Enter 排队`, and `esc 中断` sits next to Stop. The TUI
      keeps one dim hint line **below** the card
      (`enter 发送 · 插队 · 换行 · 命令`) plus `esc 中断` on the turn row —
      never right-aligned in a label row.
- [ ] **Error surface** — readable copy for upload failure, queue full,
      session busy, offline; never a bare HTTP code.
- [ ] **Read-only / disabled state** — no session, offline, or a subagent
      (child) session: input disabled, send disabled. No client has a label row,
      so offline is carried by the placeholder — `status.offlineComposer`
      (`连接已断开，恢复后再发送`) on Web, `mobile.chat.inputOffline`
      (`连接就绪后可发送`) on App — on top of the dimmed border. The TUI dims the
      border and the badge, and only swaps its placeholder for a read-only
      session (`只读 · 子代理会话不能输入`, with the `只读（子代理）` banner above
      the transcript). No client paints a `离线` label.
- [ ] **Overflow & growth** — long text scrolls inside the field; the field
      grows from 1 to 8 lines and then scrolls (never pushes the transcript
      off-screen). Web keeps a 44px min-height floor (≈2 lines) so a one-line
      draft is still a comfortable target.

## Anatomy

```
┌─ 1px border, all four sides, 22px radius ──────────────────────────┐
│   ›  问点什么…                                               [↵]   │
│  ──────────────────────────────────────────────────────────────── │
│  项目 · agent · 模型                                          esc  │
└─ one border: edge / brand / faint (+ 2px ring outside, web) ───────┘
   ↑ the whole frame is the state signal: no left rail since 2026-12-08
```

**This sketch is the wide form (Web ≥901px / TUI).** Narrow (≤900px) is a
different input row and must not be copied from the drawing above: no `›`
prompt on the left, the `＋` sits **left of the input** (28px visual + 44px hit
area), and send stays a **32px circle with a 44px hit area** — see
`apps/web/src/index.css` `@media (max-width: 900px)` and
`apps/mobile/src/screens/ChatScreen.tsx`. The **touch numbers are the same on
both sides of the breakpoint** since T835 (44×44 box, 32 draw); what the
breakpoint changes is *where* `＋` sits, not how big it is.

No client paints an in-card label row: Web/App dropped it on 2026-12-07, and the
TUI never had one (its `输入` is only the status-bar focus name, not card
chrome). The context row lives *inside* the card on Web/App, under a 1px
`--dock-divider`; on the TUI the same facts stay on the status bar. Hints never
add a second border either — the TUI's dim hint line sits **below** the card and
`esc 中断` rides the turn row, so the card's closed 1px border stays the whole
frame.

The `/ 命令 · @ 上下文 · ! 终端` cheat sheet moved out of the placeholder and
into the two trigger menus (`/` and `@`), so the empty state is one short line.

| Part | TUI | Web | App |
| --- | --- | --- | --- |
| Surface | `$nini-overlay` (`#12121A` / `#FFFFFF`), `round` border, floating | `--bg-raised-2` + sheen, **22px** radius, 1px `--border` closed on four sides, two-layer shadow | `surface`, 22pt radius, 1px border |
| Top rule | the same `round` border on all four sides (no separate top rule) | four-side 1px `--border` (no separate top rule) | the same 1px border on all four sides |
| **Border** (all four sides) | 1 cell `edge` → `brand` → `faint` | 1px `--border` → indigo → dimmed | 1px `border` → `palette.indigo` → dimmed (`palette.faint`) |
| Label | **—** (none in the card; `输入` is only the status-bar focus name `▸ 输入`) | **—** (row removed; `esc 中断` only while running) | **—** (none; `输入消息` is the input's `accessibilityLabel`, never painted) |
| Hint | **below** the card: one dim line `tokens … · enter 发送 · 插队 · 换行 · 命令`; `esc 中断` on the turn row while running | **—** resident; `esc 中断` next to Stop while running | **none** resident, on phone **and** tablet; `⏎ 插话 · 长按 排队` only at the context-row tail while a turn runs with a draft |
| Send | `↵` 2-cell badge | **32×32 circle**; the visual is **32 at every width** — the touch target is the button box (44×44; the circle itself is drawn by `::after`), on phones **and** on ≥901px (T835) | **32×32 drawn** (`COMPOSER_SEND_SIZE`) + **44 hit area** (`hitSlop` 6) |
| Attach | `@` in the text (no button) | **32px** ghost (14px radius) **right of the send** at ≥901px, inside a 44×44 box (`::after` draws the capsule); at ≤900px it is **left of the input**: 44×44 box, 28px `+` glyph inside | `+` **left of the input**: 28 drawn (`COMPOSER_ATTACH_HEIGHT`) + 44 hit (`hitSlop` 8) |
| Context row | **top status bar** (`project · workspace`, model on the right) | inside the card, 10px under the input | inside the card |

**Transcript roles are three, and only the user one is a surface:** a *user
message* is a filled bubble (right-aligned, `--bg-raised-2` in dark / pure
white `--bg-raised` in light, 1px `--line-strong`, 12px radius, ≤78%), an
*assistant message* is bare text (left-aligned, no fill, no border), and the
*context row* (项目 · agent · 模型) is type inside the composer card — never a
pill or a second box. The card itself is the only other surface on screen.

Where a hint still exists it is **outside** the card, never a second border: the
TUI paints its dim hint line below the card and `esc 中断` on the turn row;
Web/App put `esc 中断` next to Stop and the steer hint at the context row's
tail. On every client the closed 1px border + the in-card context divider is the
whole frame — the border itself is the state signal; never a second border,
never a four-sided *inner* outline, and no left rail (removed 2026-12-08).

## States

| State | Border (all four sides) | Send badge | Copy / hint (no client paints a label row) |
| --- | --- | --- | --- |
| Idle, empty | edge line | dim outline | placeholder only (`问点什么…`) |
| Focused, empty | **indigo** (+ 2px outside ring on Web) | dim outline | the same placeholder |
| Has text | indigo | **filled brand, ink glyph** | — (no copy; the badge carries the state) |
| Running | indigo + 2.4s glow breath | **filled warn/err, `■`** | `esc 中断` — right end of the TUI turn row, next to Stop on Web/App |
| Disabled / offline | dimmed edge (faint) | faint and unsendable; the glyph stays `↵` on the TUI | **no `离线` label**: the dimmed border is the signal. Web/App move the reason into the placeholder (`连接已断开，恢复后再发送` / `连接就绪后可发送`); a read-only child session on the TUI swaps the placeholder to `只读 · 子代理会话不能输入` and raises the `只读（子代理）` banner |

Weight ladder: idle is quiet, focus lights the whole border, text lights the
send badge, running turns send into stop and the border breathes. No state uses
more than one accent.

## Motion

- The border colour cross-fades in **160 ms** when the state changes (web/app:
  colour transition; TUI: one repaint — a terminal has no transition, so its
  three states are told apart by colour alone).
- Send badge fades in 80 ms when text becomes non-empty.
- Running: a **2.4 s breath** on the border — iOS rides it on `shadowOpacity`
  0.10 ↔ 0.24, Android breathes the border's own alpha (elevation cannot animate
  without a relayout); **no sweeping gradient**. The TUI's box simply stays
  indigo (no animation).
- `prefers-reduced-motion` / `NINI_REDUCED_MOTION=1`: the border snaps to its
  colour and the breath is parked static — no frames at all.

## Copy

- Placeholder: `问点什么…`; English: `Ask anything…`. The `/ 命令 · @ 上下文 ·
  ! 终端` cheat sheet is not in the placeholder — it belongs to the `/` and `@`
  menus (Web/App) and to the TUI hint line.
- Empty-send is disabled; an image-only turn is allowed (web/app).
- Hints mirror the real keys per client; never show a key the client does not
  bind.

## Accessibility

- Focus ring is the whole indigo border *plus* a 2px indigo ring outside the
  card on Web (so focus reads as active, not just coloured). No client paints an
  in-card label, so there is no `输入 → 输入中` swap: the TUI names the focused
  pane only in its status bar (`▸ 输入`), and `输入中` exists nowhere in the
  product copy.
- Contrast: placeholder ≥ 4.5:1 on the surface; any remaining hint text (TUI's
  dim hint line, the context-row tail) ≥ 4.5:1; brand on ink
  ≥ 4.5:1 (use `indigoText` for text).
- Touch targets: **send and attach are ≥ 44 px on every width** (the drawn box may
  be smaller — the 44 is the *element box*, which is what a hit test and a touch
  audit both see). On web the send slot is a **32px circle** and the attach
  button is a **32px** high capsule on a wide window, **28px** on a narrow one —
  the box is **44×44** in all of those cases (T835 closed the desktop gap: a
  touch laptop no longer lands on a 32px target).
- The copy button on messages / code blocks is a **38×19** pill inside a
  **44×44** box: the visible chip never grows to hit the minimum.
  Single-line code-block exception (T890 option A, a11y record): at ≥1024 a
  one-line `.md pre` is **42.92px** tall (padding 10+10, border 1+1, line
  22.92), so its clamped copy hit area is **44×42.92**. The 1.08px shortfall is
  the code block's own height — **not** an overflowing target (the box stays
  inside the block). `e2e-touch-targets.mjs` pins the explicit threshold
  `CODE_COPY_MIN_HEIGHT = 42.9` instead of hiding it behind `<= block`.
- The send button has `aria-label` (`发送` / `停止`), and the composer is a
  labelled region.

## Don'ts

- No model picker inside the composer (it lives in the top bar).
- No character counter, no token meter, no emoji picker.
- No gradient; the four-sided border is the one frame, never a second card.
- No fake progress; the border breath only means "a turn is running".
