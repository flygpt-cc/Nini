/**
 * Expo config plugin: create the `NiniUITests` XCUITest target after prebuild.
 *
 * `apps/mobile/ios/` is generated (`expo prebuild --clean`) and git-ignored, so
 * the XCUITest target must be re-applied on every prebuild instead of being
 * hand-edited into the pbxproj. This plugin runs inside the normal
 * `withXcodeProject` mod, so:
 *
 *   npx expo prebuild --platform ios --clean
 *
 * re-creates the target, the `NiniUITests/NiniUITests.swift` source reference
 * and the shared `Nini` scheme's TestAction automatically. CocoaPods'
 * `pod install` (run by prebuild) then keeps them intact.
 *
 * For an already-generated `ios/` tree run:
 *   pnpm -C apps/mobile native:uitest
 *
 * Implementation lives in `scripts/lib/uitest-target.cjs` so the plugin and the
 * CLI script cannot drift.
 */
const path = require('node:path');

const { withXcodeProject } = require('@expo/config-plugins');

module.exports = function withUITestTarget(config) {
  return withXcodeProject(config, (cfg) => {
    const { applyToProject, writeScheme } = require('../scripts/lib/uitest-target.cjs');
    const projectRoot = cfg.modRequest.projectRoot;
    const iosDir = path.join(projectRoot, 'ios');

    const result = applyToProject(cfg.modResults, {
      iosDir,
      sourceFile: path.join(projectRoot, 'uitests', 'NiniUITests.swift'),
    });

    // The scheme is a plain file, not part of the pbxproj mod; write it here so
    // it lands in the same prebuild pass.
    writeScheme(iosDir, result);

    return cfg;
  });
};
