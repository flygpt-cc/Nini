# Nini Privacy Policy

**Effective date:** 2026-12-02
**Last updated:** 2026-12-02
**Controller:** TODO(legal entity), TODO(address), contact `privacy@nini.example.com`

> This policy applies to the Nini apps for iOS, iPadOS, Android and macOS, the Nini web console, the `nini` command-line tool, the `nini-service` daemon and the `nini-relay` relay software (together, “Nini”). It does not apply to third-party services you choose to connect.

---

## 1. Summary

- Nini is **local-first**. Sessions, messages, file contents and logs are stored on the machine that runs the daemon, under `~/.nini`.
- There is **no Nini account** and no sign-up.
- The apps contain **no analytics, advertising or crash-reporting SDKs**.
- In relay mode, the relay forwards **end-to-end encrypted** frames. It cannot read prompts, tool output or file contents.
- If you configure a model endpoint, the daemon sends conversation content to **that endpoint**, which you choose. We are not that endpoint.
- If you run your own relay, we never see your traffic. If you use a relay we operate, we see **connection metadata** (such as IP address, machine identifier and timestamps), but not content.

---

## 2. Scope and roles

Nini has two parts:

1. **Client apps** (iOS, iPadOS, Android, macOS, web) — thin clients that display and control a session.
2. **Your daemon** (`nini-service`) — the only component that stores business state. It runs on a computer you control.

In the default configuration, **we do not operate a backend for the apps**. You (or your organisation) are the controller of the content processed by your daemon. We act as the publisher of the software.

If you use a relay operated by us, we act as a **relay operator** for connection metadata only. See §6.

---

## 3. Data flow

```
┌────────────────────┐        direct: HTTP/WS on LAN or VPN         ┌────────────────────┐
│  Client app        │ ───────────────────────────────────────────▶ │  Your daemon       │
│  (iOS/Android/Mac/ │                                              │  nini-service      │
│   web)             │        relay: TLS + E2E (AES-256-GCM)        │  ~/.nini           │
│                    │ ──────────────┐                              │  sessions, files,  │
└────────────────────┘               ▼                              │  logs, token       │
                          ┌────────────────────┐                    └─────────┬──────────┘
                          │  Relay             │                              │
                          │  sees ciphertext,  │                              │ optional
                          │  routing metadata  │                              ▼
                          └────────────────────┘                    ┌────────────────────┐
                                                                    │ Model endpoint     │
                                                                    │ you configure      │
                                                                    └────────────────────┘
```

- **Direct mode:** the app connects to your daemon on your LAN/VPN. Traffic does not pass through us.
- **Relay mode:** the app and daemon exchange frames through a relay. Payloads are sealed with X25519 + HKDF-SHA256 + AES-256-GCM; the relay sees routing metadata and ciphertext.
- **Model calls:** the daemon calls the OpenAI-compatible endpoint you configure. If you configure none, it uses a built-in offline echo runtime and makes no model request.

---

## 4. Data we process, and where it lives

The identifiers below (DS1–DS20) match the Google Play Data safety table and the Apple privacy label.

| ID | Data | Where it lives | Who can read it | Retention |
| --- | --- | --- | --- | --- |
| DS1 | Name | Not collected | — | — |
| DS2 | Email address | Not collected (support email only if you write to us) | Support staff | Until ticket closed + 24 months |
| DS3 | User IDs | No account. A random `machine_id` is generated locally | You; relay operator (routing) | Until you delete `~/.nini` |
| DS4 | Address / phone | Not collected | — | — |
| DS5 | Financial info | Not collected; no purchases | — | — |
| DS6 | Health data | Not collected | — | — |
| DS7 | Messages / prompts / replies | `~/.nini/nini.db` on your machine | You; your model endpoint (if configured) | Until you delete |
| DS8 | Photos / videos | Not accessed | — | — |
| DS9 | Audio | Not accessed | — | — |
| DS10 | Files and documents | Your workspace, on your machine | You; your model endpoint if a tool sends content | Until you delete |
| DS11 | Calendar | Not accessed | — | — |
| DS12 | Contacts | Not accessed | — | — |
| DS13 | App activity / sessions / events | `~/.nini/nini.db`; local logs in `~/.nini/logs` | You | Until you delete |
| DS14 | Other user-generated content | Same as DS7 | You | Until you delete |
| DS15 | In-app search history | Not collected | — | — |
| DS16 | Web browsing | Not collected (no built-in browser) | — | — |
| DS17 | Crash logs | Not collected; no crash SDK | — | — |
| DS18 | Diagnostics | Local logs only | You | Until you delete |
| DS19 | Device or other IDs | `machine_id` in `~/.nini/machine.json`; relay may log it | You; relay operator | Local: until deleted. Relay: see §7 |
| DS20 | Location | Not requested. IP address is visible to a relay as normal network metadata | Relay operator | See §7 |

Client-side storage:

- **iOS/Android:** connection settings (mode, host URL, token or relay URL, pairing code, reconnect token) in app-private `AsyncStorage` under `nini.connection.v1`.
- **Web:** the same settings in browser `localStorage` under `nini.web.connection`.
- **macOS:** `~/.nini` for service state; `~/Library/Application Support/app.nini.desktop` for desktop settings.

---

## 5. What we do not collect

We do not collect or receive:

- your prompts, agent replies, tool output, file contents or diffs;
- your name, email, phone number or postal address (unless you email support);
- your contacts, photos, calendar, microphone or camera;
- your precise location;
- advertising identifiers;
- crash reports or usage analytics.

We do not sell personal data. We do not use personal data for advertising. We do not build user profiles.

---

## 6. Relay and connection metadata

A relay is a stateless forwarder. It assigns a channel, forwards opaque frames and enforces limits. It does not parse payloads.

A relay can observe:

- your IP address and connection timestamps;
- the `machine_id` presented by the daemon;
- channel identifiers and frame sizes (not contents);
- a **hash** of the pairing code, never the code itself.

Pairing codes are stored only as `sha256(code)` and expire (default 300 seconds, maximum 3,600 seconds). Reconnect tokens are stored only as `sha256(token)` and expire after 7 days by default.

**Self-hosted relay:** you operate it; we see nothing.

**Relay operated by us:** we process the metadata above to route traffic, prevent abuse and keep the service running. We do not have the keys to decrypt payloads. Our relay logs are retained for `TODO(retention, e.g. 30 days)` and then deleted.

---

## 7. Retention

| Data | Retention |
| --- | --- |
| Local sessions, messages, files, logs | Until you delete them (no automatic expiry) |
| Pairing codes (relay) | 300 s default, 3,600 s maximum |
| Reconnect tokens (relay) | 7 days default |
| Relay connection logs (only if we operate the relay) | `TODO(30 days)` |
| Support emails | Until the request is closed, then up to 24 months |
| Website server logs (if any) | `TODO(30 days)` |

Deleting the app does **not** delete `~/.nini` on your computer. See §9.

---

## 8. Security

We use the following measures, and we describe them precisely rather than with marketing labels:

- **Transport:** TLS for relay connections (`wss://`). Direct LAN connections may use plain HTTP unless you put the daemon behind TLS or use a VPN; we recommend TLS or a trusted network.
- **End-to-end encryption (relay mode):** X25519 key agreement, HKDF-SHA256 key derivation, AES-256-GCM authenticated encryption with the channel id as associated data. A relay that tampers with or replays a frame causes the channel to fail closed.
- **Local token:** a 32-byte random token stored in `~/.nini/token` with mode `0600`. The daemon binds to `127.0.0.1` by default.
- **Workspace sandbox:** file API paths are resolved (including symlinks) and must remain inside the workspace; otherwise the request is rejected with 403.
- **Approval gate:** `read`, `grep`, `glob` and `task` run automatically; `write`, `edit` and `bash` require an explicit approval from a connected client. `task` only delegates to a sub-agent, which is gated by the same policy for its own `write`/`edit`/`bash`.
- **No fallback to plaintext:** if the end-to-end handshake fails, the relay channel is dropped.

No system is perfectly secure. You are responsible for protecting your device, your token and your workspace permissions.

---

## 9. Your choices and rights

- **Delete local data:** quit the apps, then delete `~/.nini` on the daemon machine and uninstall the app. On macOS also remove `~/Library/Application Support/app.nini.desktop`. On iOS/Android, clearing app data removes the stored connection settings.
- **Rotate the token:** run `nini token rotate` on the daemon machine.
- **Revoke a relay credential:** remove the client token on the relay (or restart the relay) and re-pair.
- **Stop using a model provider:** unset `NINI_BASE_URL`, `NINI_API_KEY` and `NINI_MODEL`; the daemon falls back to the offline echo runtime.
- **Contact us:** write to `privacy@nini.example.com` for access, correction, deletion or objection requests relating to data we actually hold (for example, support emails or relay logs).

Because most data never reaches us, we often cannot retrieve or delete it for you; you already control it on your machine.

Nothing in this policy limits rights granted to you by mandatory law in your jurisdiction.

---

## 10. Sharing

We do not share personal data with advertisers, data brokers or analytics providers.

We may share data only:

- with **your model provider**, when you configure one (you choose it and its terms apply);
- with a **relay operator**, when you use relay mode (you or we, as described in §6);
- with **Apple or Google**, as part of app distribution and crash-free diagnostics they provide at platform level (governed by their policies);
- with **service providers** that host our website or email, under instructions and only as needed;
- when **required by law**, or to protect rights and safety.

---

## 11. International transfers

Your daemon and clients may be in different countries. If you use a relay we operate, connection metadata may be processed in the region where that relay runs (`TODO(region)`). We rely on appropriate safeguards where required by applicable law. Self-hosting avoids this transfer entirely.

---

## 12. Children

Nini is a developer tool and is not directed to children under 13 (or under 16 where local law sets a higher age). We do not knowingly collect data from children. If you believe a child has provided data to us, contact `privacy@nini.example.com` and we will delete it.

---

## 13. Changes

We may update this policy. We will change the “Last updated” date and, for material changes, notify you in the app's release notes or on `https://nini.example.com/privacy`. Continued use after the effective date means you accept the updated policy.

---

## 14. Contact

- Privacy: `privacy@nini.example.com`
- Security: `security@nini.example.com`
- Support: `support@nini.example.com`
- Postal: TODO(legal entity), TODO(address)

---

## 15. Platform addendum

- **Apple App Store:** Apple processes download, purchase and crash data under Apple's privacy policy. Nini does not receive your Apple ID, payment details or precise device identifiers from Apple.
- **Google Play:** Google processes install, purchase and diagnostic data under Google's privacy policy. Nini does not receive your Google account or payment details.
- **No in-app purchases or subscriptions:** there is nothing to bill, and we do not receive payment data.
