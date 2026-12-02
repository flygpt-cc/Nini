# In-app Demo Mode (App Review, Guideline 2.1)

> Scope: `apps/mobile` (Expo / React Native client). This document is the reviewer
> handout **and** the technical record of how the demo works, what it proves and
> what it deliberately does not do.

## 1. Why this exists

The app is a remote control for a daemon that runs on the reviewer's own machine.
There is no account, no hosted backend and no seeded cloud workspace, so a
reviewer cannot "just sign in" (Guideline 2.1: app must be usable without external
instructions or a private service).

Since v1.0.0 the app ships a **scripted demo** that runs entirely on the device:
no network, no service, no model provider. A reviewer can reach every core screen
(sessions, chat, tool calls, approval, file browser) in three taps.

## 2. Reviewer steps (copy-paste, ≤3 steps)

```
Nini needs no account. A scripted demo is built into the app and runs fully offline.

1. Open Nini. On the "Connect" screen, tap "Try the demo" (bottom card, "NO SERVICE").
2. Tap the session "demo: add retry to upload".
3. When the approval bar appears, tap "允许" (Allow) — or "拒绝" (Deny).

What you will see: the user prompt, a reply that streams in, a `write` tool card
that goes from pending to completed with output, your approval recorded in the
conversation, and — a few seconds later — a second permission that the daemon
denies on its own after its approval window ("系统超时，已自动拒绝该操作", i.e.
"timed out, auto-denied by the system").

To see the file browser: tap "‹ 会话" (back) → "文件" (Files) → "README.md", or
open "src" → "upload.ts" to read the file the agent wrote.

The demo is clearly labelled "DEMO · Demo · no service" at the top; "Exit demo"
returns to the connect screen. It performs no network requests.
```

Chinese version of the same three steps (the UI is bilingual: labels are Chinese):

```
1. 打开 Nini，在连接页点最下方的「Try the demo（NO SERVICE）」。
2. 点会话「demo: add retry to upload」。
3. 底部出现审批条时点「允许」（或「拒绝」）。
文件预览：返回「‹ 会话」→「文件」→「README.md」或「src」→「upload.ts」。
```

## 3. Screenshots (real app, iPhone 18 Pro Max simulator, 1320×2868)

| Step                                                            | Image                                    |
| --------------------------------------------------------------- | ---------------------------------------- |
| Sessions after entering the demo (banner = "Demo · no service") | `assets/demo-mode/01-sessions.png`       |
| Streamed reply + pending `write` tool card                      | `assets/demo-mode/02-chat-streaming.png` |
| Approval bar (Allow / Deny)                                     | `assets/demo-mode/03-approval.png`       |
| Tool completed + output after Allow                             | `assets/demo-mode/04-tool-completed.png` |
| Service-side timeout denial (contract §21)                      | `assets/demo-mode/05-system-timeout.png` |
| File browser (fake workspace)                                   | `assets/demo-mode/06-files.png`          |
| File preview (README.md)                                        | `assets/demo-mode/07-file-preview.png`   |
| Preview of `src/upload.ts` written by the demo turn             | `assets/demo-mode/08-upload-preview.png` |

These are simulator captures of the Expo dev client, so the blue Expo "gear"
bubble is visible; it is a development-only control and is not part of a release
build.

## 4. What the demo contains

| Demo element                                                                                       | Source                                        |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| One session `demo: add retry to upload`, model `nini-echo` (example name, not a third-party model) | `src/demo/timeline.ts`                        |
| User message: "Add a retry to the upload function"                                                 | `demoPreambleSteps()`                         |
| Assistant reply streamed as `part.delta` chunks                                                    | `demoPreambleSteps()`                         |
| `write` tool card: `pending` → `running` → `completed` with output + duration                      | `demoPreambleSteps()` / `demoDecisionSteps()` |
| Permission request resolved by the reviewer (`by: "mobile"`), allow **and** deny paths             | `demoDecisionSteps()`                         |
| Service-side timeout denial `{by:"system", reason:"timeout"}` (contract v1.3 §21)                  | `demoTimeoutSteps()`                          |
| Fake file tree + README/upload.ts content                                                          | `demoFileTree()` / `demoFileContent()`        |
| Anything the reviewer types in the composer gets a canned, clearly labelled reply                  | `DemoTransport.prompt()`                      |

The demo deliberately uses the real component tree (SessionsScreen, ChatScreen,
PermissionBar, ToolCard, FilesScreen) and the real event reducer. The only new
seam is a `Transport` implementation:

```
StoreProvider.connect({ mode: 'demo' })
  └─ NiniClient.fromTransport(new DemoTransport(), 'mobile')
       └─ DemoTransport implements Transport (kind: 'mock')
            ├─ request()  → local JSON for sessions / snapshot / prompt / permissions / files
            └─ events()   → timed EventEnvelope stream (hello, message.*, part.*, tool.*,
                            permission.requested/resolved, session.updated)
```

There is **no `if (demo)` in the screens**. The single UI branch is the banner in
`App.tsx` (so the reviewer can see the state and exit) plus the "Try the demo"
entry on the connect screen. The transport label in the connection bar reads
`demo · no service`.

Demo config is never persisted (`loadConnection` rejects `mode: 'demo'`), so a
restart always opens the normal connect screen instead of silently trapping the
user in the demo.

## 5. No-network proof

`apps/mobile/scripts/demo-mode.test.mjs`:

1. compiles the real `packages/nini-sdk-ts/src/*` plus `src/demo/*` (the code the
   app ships) and drives it through `NiniClient` — not the transport directly;
2. replaces `globalThis.fetch` and `globalThis.WebSocket` with throwing counters
   and asserts both stay at `0` for the whole allow path and the deny path;
3. greps the demo sources for `fetch(`, `new WebSocket`, `XMLHttpRequest`;
4. walks the timeline with a fake clock and asserts the four event classes
   (streamed text, tool pending→completed with output, reviewer decision,
   system-timeout denial) plus the fake file tree and file content;
5. pins the app config fields below.

Run:

```bash
node apps/mobile/scripts/demo-mode.test.mjs
pnpm -C apps/mobile exec tsc --noEmit
pnpm -C apps/mobile exec expo export --platform ios --output-dir /tmp/nini-ios-demo
```

## 6. App configuration relevant to review

| Field                                          | Value                                                                          | Note                                                                                                                                                                                                                  |
| ---------------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expo.version`                                 | `1.0.0`                                                                        | Matches the software-copyright (软著) V1.0 filing                                                                                                                                                                     |
| `ios.bundleIdentifier`                         | `cc.flygpt.nini`                                                               | Reverse-DNS of the owned domain `nini.flygpt.cc`                                                                                                                                                                      |
| `ios.buildNumber`                              | `1`                                                                            |                                                                                                                                                                                                                       |
| `android.package`                              | `cc.flygpt.nini`                                                               | Same id as iOS, fixed before 备案                                                                                                                                                                                     |
| `ios.infoPlist.NSLocalNetworkUsageDescription` | English + Chinese sentence                                                     | Explains access to the Nini service on the user's LAN                                                                                                                                                                 |
| `ios.infoPlist.ITSAppUsesNonExemptEncryption`  | `false`                                                                        | Standard crypto (X25519 / HKDF-SHA256 / AES-256-GCM) used only for authentication and transport confidentiality; no proprietary algorithms                                                                            |
| `ios.infoPlist.NSBonjourServices`              | **absent**                                                                     | The app does not browse Bonjour/mDNS; declarations are only added when a service type is actually browsed                                                                                                             |
| Android network security config                | `plugins/withNetworkSecurityConfig.js` → `res/xml/network_security_config.xml` | `base-config cleartextTrafficPermitted="false"`; cleartext allowed only for `localhost`, `127.0.0.1`, `::1`, `10.0.2.2`, `*.local`. **Not** globally enabled (`android:usesCleartextTraffic` is deliberately not set) |
| Notification permission                        | none declared                                                                  | `expo-notifications` is not a dependency; `POST_NOTIFICATIONS` must only be added when the app actually posts notifications                                                                                           |
| App display name                               | `Nini`                                                                         |                                                                                                                                                                                                                       |

### Android cleartext caveat (honest limitation)

Android's `<network-security-config>` `<domain>` entries match hostnames/IP
literals, **not CIDR ranges**. The private ranges the product targets
(`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) therefore cannot be declared as
ranges. Consequences:

- loopback, the Android emulator host alias (`10.0.2.2`) and mDNS names
  (`*.local`) work over cleartext out of the box;
- a user connecting to a literal LAN IP must use HTTPS, a `.local` hostname, a
  VPN, or add their own `<domain>` entry (documented in
  `apps/mobile/plugins/withNetworkSecurityConfig.js` and `apps/mobile/README.md`);
- the app's own URL validation (`src/api/network-policy.ts`) recognizes loopback,
  RFC1918 and `.local` hosts and rejects cleartext to public hosts with an
  explicit message, so iOS and Android behave the same way.

No production TLS endpoint is required for review: the demo needs no network at
all.

## 7. Known unrelated issue observed while capturing screenshots

Expo Go (dev client only) logs `Text strings must be rendered within a <Text>`
on mount. It reproduces with the demo UI entirely removed, so it predates this
change and does not affect release builds or the demo flow. It is not suppressed
here — it is left visible for a separate fix.

## 8. Exit criteria for this feature

- [x] Reviewer path works offline, in ≤3 taps, on a clean install
- [x] Demo is labelled and exitable
- [x] No `if (demo)` branching in screens; one `Transport` implementation
- [x] Zero `fetch` / `WebSocket` calls (asserted by test)
- [x] No third-party model names in demo data
- [x] App config carries bundle ids, local-network purpose, encryption answer
