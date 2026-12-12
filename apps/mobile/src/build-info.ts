/**
 * Which build this binary is — written by scripts/ios-ota.sh, never hand-edited.
 *
 * The OTA script rewrites the BUILD_INFO object below before every Release
 * build, with the same build number it stamps into the product Info.plist
 * (CFBundleVersion) and apps/mobile/app.json (ios.buildNumber), plus the short
 * git commit. The committed values are the dev defaults: a bundle made by
 * scripts/ios-ota.sh always carries its real number here (T757).
 *
 * No React Native imports on purpose: scripts/build-info.test.mjs imports this
 * module directly with node's type stripping.
 */

export interface BuildInfo {
  /** app.json expo.version — the 软著 V1.0 display version (1.0.0). */
  version: string;
  /** Product CFBundleVersion: 12-digit UTC stamp, monotonic. */
  build: string;
  /** Short git commit this bundle was built from. */
  commit: string;
}

export const BUILD_INFO: BuildInfo = {
  version: '1.0.0',
  build: '202612121512',
  commit: '68173d89',
};
