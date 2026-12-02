/**
 * Expo config plugin: install an Android network security config that keeps
 * cleartext HTTP confined to loopback / the emulator host alias / `.local`.
 *
 * Why a plugin instead of `android.usesCleartextTraffic: true`:
 *   - that flag is all-or-nothing (every host on the internet would be allowed);
 *   - `expo-build-properties` would add a dependency, and this repo's lockfile is
 *     frozen (no `pnpm add`).
 *
 * Generated AndroidManifest gets `android:networkSecurityConfig="@xml/network_security_config"`
 * and the XML is written to `app/src/main/res/xml/`.
 *
 * IMPORTANT: Android's `<domain>` entries match hostnames, not CIDR ranges. The
 * private LAN ranges the product targets (10/8, 172.16/12, 192.168/16) cannot be
 * declared as ranges; a user connecting to a literal LAN IP must either use
 * HTTPS, a `.local` hostname, a VPN, or add their own `<domain>` entry. This is
 * documented in `docs/store/demo-mode.md` and `apps/mobile/README.md`.
 */

const fs = require('node:fs');
const path = require('node:path');

const { withAndroidManifest, withDangerousMod, AndroidConfig } = require('expo/config-plugins');

const NETWORK_SECURITY_CONFIG_NAME = 'network_security_config.xml';

const NETWORK_SECURITY_CONFIG_XML = `<?xml version="1.0" encoding="utf-8"?>
<!--
  Nini: cleartext HTTP is only used to reach the Nini service on the user's own
  machine. Public hosts must use HTTPS. Keep in sync with
  apps/mobile/src/api/network-policy.ts.
-->
<network-security-config>
  <base-config cleartextTrafficPermitted="false" />
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">localhost</domain>
    <domain includeSubdomains="false">127.0.0.1</domain>
    <domain includeSubdomains="false">::1</domain>
    <domain includeSubdomains="false">10.0.2.2</domain>
    <!-- mDNS names such as macbook.local on the same LAN -->
    <domain includeSubdomains="true">local</domain>
  </domain-config>
</network-security-config>
`;

function withNetworkSecurityConfig(config) {
  config = withAndroidManifest(config, (cfg) => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(cfg.modResults);
    application.$['android:networkSecurityConfig'] = '@xml/network_security_config';
    // Avoid the all-or-nothing flag; the XML is the single source of truth.
    delete application.$['android:usesCleartextTraffic'];
    return cfg;
  });

  config = withDangerousMod(config, [
    'android',
    async (cfg) => {
      const resXmlDir = path.join(
        cfg.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'res',
        'xml',
      );
      fs.mkdirSync(resXmlDir, { recursive: true });
      fs.writeFileSync(
        path.join(resXmlDir, NETWORK_SECURITY_CONFIG_NAME),
        NETWORK_SECURITY_CONFIG_XML,
        'utf8',
      );
      return cfg;
    },
  ]);

  return config;
}

module.exports = withNetworkSecurityConfig;
module.exports.NETWORK_SECURITY_CONFIG_XML = NETWORK_SECURITY_CONFIG_XML;
