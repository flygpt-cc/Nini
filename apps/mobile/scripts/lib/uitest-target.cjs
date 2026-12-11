'use strict';

/**
 * Reproducible XCUITest target for the generated Expo iOS project.
 *
 * Why this file exists
 * --------------------
 * `apps/mobile/ios/` is a **prebuild artefact** (`expo prebuild --clean`
 * regenerates `Nini.xcodeproj/project.pbxproj` and the `Nini` scheme), and the
 * whole `ios/` directory is git-ignored. Hand-editing the pbxproj would be lost
 * on the next prebuild. Instead this module is the single source of truth for
 * the `NiniUITests` target and is applied from two entry points:
 *
 *   1. `plugins/withUITestTarget.js` — a config plugin listed in `app.json`, so
 *      a normal `expo prebuild` re-creates the target automatically;
 *   2. `scripts/add-uitest-target.mjs` — run against an existing `ios/` tree
 *      (`pnpm -C apps/mobile native:uitest`) when you do not want a full
 *      prebuild.
 *
 * Both paths call `applyToProject()` + `writeScheme()`, so re-running is safe:
 * an existing `NiniUITests` target is detected by name and never duplicated.
 *
 * What it creates
 * ---------------
 *   - `PBXNativeTarget "NiniUITests"` of type
 *     `com.apple.product-type.bundle.ui-testing`
 *     (bundle id `cc.flygpt.nini.uitests`, depends on the `Nini` app target);
 *   - a `NiniUITests` group + `NiniUITests/NiniUITests.swift` source reference;
 *   - Sources / Frameworks / Resources build phases and the target dependency;
 *   - Debug/Release build settings with `TEST_TARGET_NAME = Nini`;
 *   - `Nini.xcodeproj/xcshareddata/xcschemes/Nini.xcscheme` TestAction pointing
 *     at the new target (the stock Expo scheme references a `NiniTests` target
 *     that does not exist, which makes `xcodebuild test` fail).
 */

const fs = require('node:fs');
const path = require('node:path');

const APP_TARGET = 'Nini';
const TEST_TARGET = 'NiniUITests';
const TEST_BUNDLE_ID = 'cc.flygpt.nini.uitests';
const OBJ_VERSION = '54';
const SCHEME_RELATIVE = path.join('Nini.xcodeproj', 'xcshareddata', 'xcschemes', 'Nini.xcscheme');

function unquote(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/^"(.*)"$/, '$1');
}

function section(project, name) {
  const objects = project.hash.project.objects;
  if (!objects[name]) objects[name] = {};
  return objects[name];
}

/** Every real (non-comment) object in a pbxproj section. */
function objectsOf(project, name) {
  const sec = section(project, name);
  const out = [];
  for (const key of Object.keys(sec)) {
    if (key.endsWith('_comment')) continue;
    out.push({ uuid: key, object: sec[key] });
  }
  return out;
}

function findTarget(project, name) {
  return objectsOf(project, 'PBXNativeTarget').find(
    (entry) => unquote(entry.object.name) === name,
  );
}

function addObject(project, sectionName, uuid, comment, object) {
  const sec = section(project, sectionName);
  sec[uuid] = object;
  sec[`${uuid}_comment`] = comment;
  return uuid;
}

/**
 * Mutates a parsed `xcode` project in place. Returns metadata for the scheme.
 *
 * @param {object} project parsed by `xcode.project(path).parseSync()`
 * @param {{ iosDir: string, sourceFile?: string }} options
 */
function applyToProject(project, options) {
  const { iosDir } = options;
  const app = findTarget(project, APP_TARGET);
  if (!app) throw new Error(`[uitest] app target "${APP_TARGET}" not found in project`);

  const sourceFile =
    options.sourceFile ||
    path.join(path.resolve(__dirname, '..', '..'), 'uitests', 'NiniUITests.swift');
  const destDir = path.join(iosDir, TEST_TARGET);
  const destFile = path.join(destDir, 'NiniUITests.swift');
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(sourceFile, destFile);

  let existing = findTarget(project, TEST_TARGET);
  if (existing) {
    return { appTargetUuid: app.uuid, testTargetUuid: existing.uuid, created: false };
  }

  const root = project.hash.project.objects.PBXProject[project.hash.project.rootObject];
  const objects = project.hash.project.objects;
  const uuid = () => project.generateUuid();

  // ---- files ------------------------------------------------------------
  const groupUuid = uuid();
  const fileRefUuid = uuid();
  const buildFileUuid = uuid();
  const productRefUuid = uuid();

  addObject(project, 'PBXGroup', groupUuid, TEST_TARGET, {
    isa: 'PBXGroup',
    children: [{ value: fileRefUuid, comment: 'NiniUITests.swift' }],
    name: TEST_TARGET,
    path: TEST_TARGET,
    sourceTree: '"<group>"',
  });
  addObject(project, 'PBXFileReference', fileRefUuid, 'NiniUITests.swift', {
    isa: 'PBXFileReference',
    lastKnownFileType: 'sourcecode.swift',
    name: 'NiniUITests.swift',
    path: 'NiniUITests.swift',
    sourceTree: '"<group>"',
  });
  addObject(project, 'PBXBuildFile', buildFileUuid, 'NiniUITests.swift in Sources', {
    isa: 'PBXBuildFile',
    fileRef: fileRefUuid,
    fileRef_comment: 'NiniUITests.swift',
  });
  addObject(project, 'PBXFileReference', productRefUuid, `${TEST_TARGET}.xctest`, {
    isa: 'PBXFileReference',
    explicitFileType: 'wrapper.cfbundle',
    includeInIndex: 0,
    path: `${TEST_TARGET}.xctest`,
    sourceTree: 'BUILT_PRODUCTS_DIR',
  });

  const mainGroup = objects.PBXGroup[unquote(root.mainGroup)];
  mainGroup.children = mainGroup.children || [];
  mainGroup.children.push({ value: groupUuid, comment: TEST_TARGET });

  const productsGroup = objects.PBXGroup[unquote(root.productRefGroup)];
  productsGroup.children = productsGroup.children || [];
  productsGroup.children.push({ value: productRefUuid, comment: `${TEST_TARGET}.xctest` });

  // ---- build phases -----------------------------------------------------
  const sourcesUuid = uuid();
  const frameworksUuid = uuid();
  const resourcesUuid = uuid();
  addObject(project, 'PBXSourcesBuildPhase', sourcesUuid, 'Sources', {
    isa: 'PBXSourcesBuildPhase',
    buildActionMask: 2147483647,
    files: [{ value: buildFileUuid, comment: 'NiniUITests.swift in Sources' }],
    runOnlyForDeploymentPostprocessing: 0,
  });
  addObject(project, 'PBXFrameworksBuildPhase', frameworksUuid, 'Frameworks', {
    isa: 'PBXFrameworksBuildPhase',
    buildActionMask: 2147483647,
    files: [],
    runOnlyForDeploymentPostprocessing: 0,
  });
  addObject(project, 'PBXResourcesBuildPhase', resourcesUuid, 'Resources', {
    isa: 'PBXResourcesBuildPhase',
    buildActionMask: 2147483647,
    files: [],
    runOnlyForDeploymentPostprocessing: 0,
  });

  // ---- dependency on the app under test ---------------------------------
  const proxyUuid = uuid();
  const dependencyUuid = uuid();
  addObject(project, 'PBXContainerItemProxy', proxyUuid, 'PBXContainerItemProxy', {
    isa: 'PBXContainerItemProxy',
    containerPortal: project.hash.project.rootObject,
    containerPortal_comment: 'Project object',
    proxyType: 1,
    remoteGlobalIDString: app.uuid,
    remoteInfo: APP_TARGET,
  });
  addObject(project, 'PBXTargetDependency', dependencyUuid, 'PBXTargetDependency', {
    isa: 'PBXTargetDependency',
    target: app.uuid,
    target_comment: APP_TARGET,
    targetProxy: proxyUuid,
    targetProxy_comment: 'PBXContainerItemProxy',
  });

  // ---- build configurations --------------------------------------------
  const configListUuid = uuid();
  const debugUuid = uuid();
  const releaseUuid = uuid();

  const commonSettings = {
    CLANG_ENABLE_MODULES: 'YES',
    CODE_SIGN_STYLE: 'Automatic',
    CURRENT_PROJECT_VERSION: 1,
    GENERATE_INFOPLIST_FILE: 'YES',
    IPHONEOS_DEPLOYMENT_TARGET: '16.4',
    LD_RUNPATH_SEARCH_PATHS:
      '"$(inherited) @executable_path/Frameworks @loader_path/Frameworks @executable_path/../../Frameworks"',
    MARKETING_VERSION: '1.0',
    PRODUCT_BUNDLE_IDENTIFIER: `"${TEST_BUNDLE_ID}"`,
    PRODUCT_NAME: '"$(TARGET_NAME)"',
    SWIFT_EMIT_LOC_STRINGS: 'YES',
    SWIFT_VERSION: '5.0',
    TARGETED_DEVICE_FAMILY: '"1,2"',
    TEST_TARGET_NAME: APP_TARGET,
  };

  addObject(project, 'XCBuildConfiguration', debugUuid, 'Debug', {
    isa: 'XCBuildConfiguration',
    buildSettings: {
      ...commonSettings,
      SWIFT_ACTIVE_COMPILATION_CONDITIONS: '"$(inherited) DEBUG"',
      SWIFT_OPTIMIZATION_LEVEL: '"-Onone"',
    },
    name: 'Debug',
  });
  addObject(project, 'XCBuildConfiguration', releaseUuid, 'Release', {
    isa: 'XCBuildConfiguration',
    buildSettings: { ...commonSettings },
    name: 'Release',
  });
  addObject(
    project,
    'XCConfigurationList',
    configListUuid,
    `Build configuration list for PBXNativeTarget "${TEST_TARGET}"`,
    {
      isa: 'XCConfigurationList',
      buildConfigurations: [
        { value: debugUuid, comment: 'Debug' },
        { value: releaseUuid, comment: 'Release' },
      ],
      defaultConfigurationIsVisible: 0,
      defaultConfigurationName: 'Release',
    },
  );

  // ---- native target ----------------------------------------------------
  const targetUuid = uuid();
  addObject(project, 'PBXNativeTarget', targetUuid, TEST_TARGET, {
    isa: 'PBXNativeTarget',
    buildConfigurationList: configListUuid,
    buildConfigurationList_comment: `Build configuration list for PBXNativeTarget "${TEST_TARGET}"`,
    buildPhases: [
      { value: sourcesUuid, comment: 'Sources' },
      { value: frameworksUuid, comment: 'Frameworks' },
      { value: resourcesUuid, comment: 'Resources' },
    ],
    buildRules: [],
    dependencies: [{ value: dependencyUuid, comment: 'PBXTargetDependency' }],
    name: `"${TEST_TARGET}"`,
    productName: `"${TEST_TARGET}"`,
    productReference: productRefUuid,
    productReference_comment: `${TEST_TARGET}.xctest`,
    productType: '"com.apple.product-type.bundle.ui-testing"',
  });

  root.targets = root.targets || [];
  root.targets.push({ value: targetUuid, comment: TEST_TARGET });

  // Xcode records the tested app on the test target; xcodebuild uses
  // TEST_TARGET_NAME, but Xcode's IDE and some tooling read TestTargetID.
  project.hash.project.objects.PBXProject[project.hash.project.rootObject].attributes =
    project.hash.project.objects.PBXProject[project.hash.project.rootObject].attributes || {};
  const attributes = project.hash.project.objects.PBXProject[project.hash.project.rootObject]
    .attributes;
  attributes.TargetAttributes = attributes.TargetAttributes || {};
  attributes.TargetAttributes[targetUuid] = {
    CreatedOnToolsVersion: '16.0',
    TestTargetID: app.uuid,
  };

  return { appTargetUuid: app.uuid, testTargetUuid: targetUuid, created: true };
}

function buildableReference(identifier, name, buildableName) {
  return [
    '            <BuildableReference',
    `               BuildableIdentifier = "primary"`,
    `               BlueprintIdentifier = "${identifier}"`,
    `               BuildableName = "${buildableName}"`,
    `               BlueprintName = "${name}"`,
    `               ReferencedContainer = "container:Nini.xcodeproj">`,
    '            </BuildableReference>',
  ].join('\n');
}

/** Rewrites the shared `Nini` scheme so `xcodebuild test -scheme Nini` runs the UITests. */
function writeScheme(iosDir, { appTargetUuid, testTargetUuid }) {
  const schemePath = path.join(iosDir, SCHEME_RELATIVE);
  const app = buildableReference(appTargetUuid, APP_TARGET, 'Nini.app');
  const tests = buildableReference(testTargetUuid, TEST_TARGET, `${TEST_TARGET}.xctest`);

  const scheme = `<?xml version="1.0" encoding="UTF-8"?>
<Scheme
   LastUpgradeVersion = "1130"
   version = "1.3">
   <BuildAction
      parallelizeBuildables = "YES"
      buildImplicitDependencies = "YES">
      <BuildActionEntries>
         <BuildActionEntry
            buildForTesting = "YES"
            buildForRunning = "YES"
            buildForProfiling = "YES"
            buildForArchiving = "YES"
            buildForAnalyzing = "YES">
${app}
         </BuildActionEntry>
         <BuildActionEntry
            buildForTesting = "YES"
            buildForRunning = "NO"
            buildForProfiling = "NO"
            buildForArchiving = "NO"
            buildForAnalyzing = "NO">
${tests}
         </BuildActionEntry>
      </BuildActionEntries>
   </BuildAction>
   <TestAction
      buildConfiguration = "Debug"
      selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB"
      selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB"
      shouldUseLaunchSchemeArgsEnv = "YES">
      <Testables>
         <TestableReference
            skipped = "NO">
${tests}
         </TestableReference>
      </Testables>
      <MacroExpansion>
${app}
      </MacroExpansion>
   </TestAction>
   <LaunchAction
      buildConfiguration = "Debug"
      selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB"
      selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB"
      launchStyle = "0"
      useCustomWorkingDirectory = "NO"
      ignoresPersistentStateOnLaunch = "NO"
      debugDocumentVersioning = "YES"
      debugServiceExtension = "internal"
      allowLocationSimulation = "YES">
      <BuildableProductRunnable
         runnableDebuggingMode = "0">
${app}
      </BuildableProductRunnable>
   </LaunchAction>
   <ProfileAction
      buildConfiguration = "Release"
      shouldUseLaunchSchemeArgsEnv = "YES"
      savedToolIdentifier = ""
      useCustomWorkingDirectory = "NO"
      debugDocumentVersioning = "YES">
      <BuildableProductRunnable
         runnableDebuggingMode = "0">
${app}
      </BuildableProductRunnable>
   </ProfileAction>
   <AnalyzeAction
      buildConfiguration = "Debug">
   </AnalyzeAction>
   <ArchiveAction
      buildConfiguration = "Release"
      revealArchiveInOrganizer = "YES">
   </ArchiveAction>
</Scheme>
`;

  fs.mkdirSync(path.dirname(schemePath), { recursive: true });
  fs.writeFileSync(schemePath, scheme);
  return schemePath;
}

module.exports = {
  APP_TARGET,
  TEST_TARGET,
  applyToProject,
  writeScheme,
  findTarget,
};
