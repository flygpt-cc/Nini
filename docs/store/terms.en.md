# Nini Terms of Service

**Effective date:** 2026-12-02
**Last updated:** 2026-12-02
**Provider:** TODO(legal entity), TODO(address), contact `support@nini.example.com`

> **Internal note (remove before publishing):** the repository currently has **no `LICENSE` file** (README says “TBD”). §3 is written so that the repository's `LICENSE` file is authoritative. Add an MIT `LICENSE` before publishing these terms; otherwise the open-source grant in §3 has no legal basis.

---

## 1. Acceptance

By downloading, installing or using Nini (the apps, the web console, the CLI, the daemon and the relay software), you agree to these Terms. If you do not agree, do not use Nini.

If you use Nini on behalf of an organisation, you confirm that you have authority to bind that organisation.

---

## 2. What Nini is

Nini is **software you run**:

- **Client apps** display and control sessions.
- **The daemon** (`nini-service`) runs on a computer you control and stores all business state locally.
- **The relay** (`nini-relay`) is optional forwarding software. You may self-host it, or use a relay operated by us if one is offered.

**No hosted coding service is included.** We do not provide model inference, cloud storage, team workspaces or cloud sync. Any model endpoint you configure is a third-party service between you and its provider.

A managed cloud service may be offered in the future. It will be governed by **separate terms** and a separate privacy notice; nothing in these Terms creates a right to such a service.

---

## 3. Licence

### 3.1 Source code

The Nini source code is made available under the **MIT License**. The `LICENSE` file in the repository is authoritative. If no `LICENSE` file is present, no licence is granted by implication and you may not redistribute the code.

### 3.2 App binaries

Subject to these Terms, we grant you a personal, non-exclusive, non-transferable, revocable licence to install and use the compiled apps on devices you control, for lawful purposes.

### 3.3 Trademarks and brand

“Nini”, the Nini logo and related marks are `TODO(主体)`'s trademarks. These Terms do not grant trademark rights. You may not use the marks in a way that suggests endorsement, or rename a fork in a confusingly similar way.

### 3.4 Feedback

If you send feedback, you grant us a non-exclusive, worldwide, royalty-free licence to use it to improve Nini. We will not publish your feedback with attribution without your permission.

---

## 4. Your responsibilities

You are responsible for:

- **Your machine and workspace.** Nini can read and write files and run shell commands within the workspace you configure. Back up your data. Review approvals before granting them.
- **Your token and pairing code.** Anyone with the token or a valid pairing code can reach your daemon while it is valid. Keep `~/.nini/token` private, rotate it if exposed, and do not share pairing codes publicly.
- **Network exposure.** The daemon binds to `127.0.0.1` by default. If you bind it to `0.0.0.0` or expose it through a relay, you are responsible for access control.
- **Third-party terms.** Your model provider, relay operator, cloud host and app store have their own terms. Comply with them.
- **Compliance.** You must have the right to process the code and data you point Nini at, and must comply with applicable law (including export control and sanctions law).

---

## 5. Acceptable use

You may not use Nini to:

- access systems or data without authorisation;
- distribute malware, or run Nini as part of a botnet or attack infrastructure;
- infringe intellectual property, privacy or other rights;
- violate export control, sanctions or other applicable law;
- provide a managed service to third parties using our trademarks or relay without permission.

We may suspend or terminate access to any relay we operate if we reasonably believe you are abusing it.

---

## 6. Third-party services

Nini can connect to services we do not control, including:

- **model endpoints** you configure (for example, an OpenAI-compatible API);
- **relays** you or a third party operate;
- **app stores** (Apple, Google) and hosting providers.

We are not responsible for those services, their availability, their output or their handling of your data. Their terms and privacy policies apply.

---

## 7. Availability and changes

We may change, suspend or discontinue any part of Nini, including a relay we operate, at any time. We will make reasonable efforts to give notice of material changes to a relay we operate. Self-hosted components remain available under their licence.

We do not guarantee that any particular model, protocol version or client will remain compatible forever. We aim to keep the protocol backward compatible and document breaking changes.

---

## 8. No warranty

Nini is provided **“as is” and “as available”**, without warranties of any kind, express or implied, including merchantability, fitness for a particular purpose, title and non-infringement.

We do not warrant that Nini will be uninterrupted, error-free or secure, or that agent output will be accurate, complete or suitable for any purpose. **Agent output can be wrong. Review it before relying on it.**

---

## 9. Limitation of liability

To the maximum extent permitted by law:

- We are not liable for indirect, incidental, special, consequential or punitive damages, or for lost profits, revenue, data, goodwill or business opportunity.
- Our total aggregate liability for all claims relating to Nini is limited to the greater of (a) the amount you paid us for Nini in the 12 months before the claim, or (b) `TODO(currency amount, e.g. USD 50)`.
- Nothing in these Terms limits liability that cannot be limited by law (for example, for wilful misconduct or death/personal injury caused by negligence, where such limitation is prohibited).

Because you may not have paid us anything for Nini, the amount in (a) may be zero.

---

## 10. Indemnity

You will indemnify and hold harmless `TODO(主体)` from claims arising out of your use of Nini in breach of these Terms or applicable law, including claims relating to content you process or commands you approve.

---

## 11. Termination

- **By you:** stop using Nini and delete the software and local data.
- **By us:** we may suspend or terminate your access to a relay we operate if you breach these Terms or create risk for other users. Self-hosted software is not affected.
- **Effect:** sections that by their nature should survive (including §3.3, §8, §9, §10 and §13) survive termination.

Deleting the app does not delete `~/.nini` on your machine; see the Privacy Policy §9.

---

## 12. Changes to these Terms

We may update these Terms. We will change the “Last updated” date and, for material changes, notify you through release notes or `https://nini.example.com/terms`. Continued use after the effective date means you accept the updated Terms.

---

## 13. Governing law and disputes

These Terms are governed by the laws of `TODO(适用法律/司法辖区)`, without regard to conflict-of-law rules. Disputes will be resolved in the courts of `TODO(管辖法院)`, unless mandatory local law gives you a different forum.

Nothing here prevents you from exercising mandatory consumer rights in your country of residence.

---

## 14. Contact

`TODO(主体)`
`TODO(address)`
`support@nini.example.com`

---

## 15. Open-source components

Nini includes third-party open-source software (for example, Python packages, Rust crates and JavaScript libraries). Their licences apply to those components. A machine-readable inventory can be generated from the lockfiles (`uv.lock`, `pnpm-lock.yaml`, `Cargo.lock`) and must be included with binary distributions where required by the relevant licence.
