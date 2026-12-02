/**
 * Cleartext (`http://`) URL policy, shared by the connect form and tests.
 *
 * Dependency-free on purpose: `apps/mobile/scripts/demo-mode.test.mjs` imports
 * this file directly through node's type stripping.
 *
 * Android's generated `network_security_config.xml` permits cleartext only for
 * loopback, the emulator host alias and `.local` names (host entries — the
 * platform format has no CIDR support). This helper mirrors that rule and also
 * recognizes private IPv4 ranges so the UI can explain the policy before the
 * platform rejects a request.
 */

/** True for loopback, the Android emulator host alias, `.local` and RFC1918 IPv4. */
export function isAllowedCleartextHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1' || host === '10.0.2.2') return true;
  if (host.endsWith('.local')) return true;
  if (/^127\.\d+\.\d+\.\d+$/.test(host)) return true;
  if (/^10\.\d+\.\d+\.\d+$/.test(host)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(host)) return true;
  const match = /^172\.(\d+)\.\d+\.\d+$/.exec(host);
  if (match) {
    const second = Number(match[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

/** `null` when the URL is acceptable, otherwise the message to show the user. */
export function serviceUrlProblem(raw: string): string | null {
  const value = raw.trim();
  const match = /^(https?):\/\/([^/:?#\s]+)/i.exec(value);
  if (!match) {
    return '地址需以 http:// 或 https:// 开头，例如 http://127.0.0.1:4096';
  }
  if (match[1].toLowerCase() === 'https') return null;
  return isAllowedCleartextHost(match[2])
    ? null
    : '明文 http:// 只允许本机或私有网段（10/172.16–31/192.168、*.local）；公网请用 https://';
}
