/**
 * Which build this binary is — stamped by scripts/ios-build-stamp.sh, never
 * hand-edited.
 *
 * Both install channels (scripts/ios-ota.sh, scripts/ios-device.sh) call that
 * script before they compile, and it rewrites the BUILD_INFO object below with
 * the same number it stamps into the product Info.plist (CFBundleVersion) and
 * apps/mobile/app.json (ios.buildNumber), plus the short git commit it read at
 * that moment (T1199/T1200).
 *
 * The committed values are the *sentinel* — 'dev' / 'unknown' — because a
 * committed number is stale by definition: it is what the next build must not
 * inherit (the 202612121512 / 68173d89 pair, commit 85256932). A bundle built
 * without the stamp script therefore says "unstamped / unknown" in About rather
 * than showing a real-looking number that belongs to an older build.
 *
 * No React Native imports on purpose: scripts/build-info.test.mjs imports this
 * module directly with node's type stripping.
 */

export interface BuildInfo {
  /** app.json expo.version — the 软著 V1.0 display version (1.0.0). */
  version: string;
  /** Product CFBundleVersion: 12-digit UTC stamp, monotonic. */
  build: string;
  /** Short git commit this bundle was built from ('<sha>' or '<sha>-dirty'). */
  commit: string;
}

/** Sentinel written by the repository, replaced by the stamp at build time. */
export const UNSTAMPED_BUILD = 'dev';
export const UNKNOWN_COMMIT = 'unknown';

/**
 * Machine-checkable identity embedded in the JS bundle. It is an ordinary
 * string literal, so it survives Metro/Hermes into the built artifact and
 * `scripts/ios-build-stamp.sh --verify <Nini.app>` can compare it with the
 * product Info.plist before upload (T1208).
 */
export const BUILD_STAMP_MARKER = 'nini-build:dev:unknown';

export const BUILD_INFO: BuildInfo = {
  version: '1.0.0',
  build: 'dev',
  commit: 'unknown',
};

/** About-row copy, with the sentinel rendered as words instead of a number. */
export interface AboutCopy {
  unstamped: string;
  unknown: string;
}

/**
 * The three strings the About row prints. A type alias (not an interface) so it
 * is assignable to i18n's `Record<string, string | number>` parameter bag.
 */
export type AboutFacts = {
  version: string;
  build: string;
  commit: string;
};

export function aboutFacts(info: BuildInfo, copy: AboutCopy): AboutFacts {
  return {
    version: info.version,
    build: info.build === UNSTAMPED_BUILD ? copy.unstamped : info.build,
    commit: info.commit === UNKNOWN_COMMIT ? copy.unknown : info.commit,
  };
}
