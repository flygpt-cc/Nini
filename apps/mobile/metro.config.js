// Expo + pnpm workspace Metro config.
const path = require('node:path');

const { getDefaultConfig } = require('expo/metro-config');

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, '../..');
const sdkSrc = path.resolve(workspaceRoot, 'packages/nini-sdk-ts/src');
const clientDataSrc = path.resolve(workspaceRoot, 'packages/nini-client-data/src');
const gameRuntimeSrc = path.resolve(workspaceRoot, 'packages/nini-game-runtime/src');
const creativeSrc = path.resolve(workspaceRoot, 'packages/nini-creative/src');
const classicGamesSrc = path.resolve(workspaceRoot, 'packages/nini-classic-games/src');
const config = getDefaultConfig(projectRoot);

config.watchFolders = [workspaceRoot];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];

/**
 * The SDK, client-data and the game runtime are consumed from source (the
 * lockfile is frozen, so the workspace packages are not linked as dependencies).
 * Metro needs a nudge for each entry:
 *  - `@nini/sdk-ts` -> packages/nini-sdk-ts/src/index.ts;
 *  - `@nini/client-data` -> packages/nini-client-data/src/index.ts (composition,
 *    domain, application);
 *  - `@nini/client-data/sqlite-core` -> the **driver-free** SQLite entry. The
 *    `/sqlite` entry imports `node:sqlite`, which Metro cannot resolve;
 *  - `@nini/creative` -> the creation runtime (work directory + one chapter per
 *    turn + media orchestration);
 *  - `@nini/classic-games` -> the classic-100 kernel + catalog + storage + host
 *    logic shared with the web shell (C100-011);
 *  - `@nini/game-runtime` -> the `nini.game/1` engine;
 *  - `@nini/game-runtime/packs` -> the eight built-in game packs (data only),
 *    shared with the web client so both read the same ids and copy;
 *  - the SDK's Node-ESM style `./x.js` specifiers -> `./x.ts` (client-data uses
 *    extensionless imports, so it needs nothing extra).
 */
const defaultResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === '@nini/sdk-ts') {
    return { type: 'sourceFile', filePath: path.join(sdkSrc, 'index.ts') };
  }
  if (moduleName === '@nini/client-data') {
    return { type: 'sourceFile', filePath: path.join(clientDataSrc, 'index.ts') };
  }
  if (moduleName === '@nini/client-data/sqlite-core') {
    return {
      type: 'sourceFile',
      filePath: path.join(clientDataSrc, 'entries', 'sqlite-core.ts'),
    };
  }
  if (moduleName === '@nini/creative') {
    return { type: 'sourceFile', filePath: path.join(creativeSrc, 'index.ts') };
  }
  if (moduleName === '@nini/classic-games') {
    return { type: 'sourceFile', filePath: path.join(classicGamesSrc, 'index.ts') };
  }
  if (moduleName === '@nini/game-runtime') {
    return { type: 'sourceFile', filePath: path.join(gameRuntimeSrc, 'index.ts') };
  }
  if (moduleName === '@nini/game-runtime/packs') {
    return { type: 'sourceFile', filePath: path.join(gameRuntimeSrc, 'packs', 'index.ts') };
  }
  if (
    context.originModulePath &&
    context.originModulePath.startsWith(sdkSrc) &&
    /^\.{1,2}\/.*\.js$/.test(moduleName)
  ) {
    return context.resolveRequest(context, moduleName.replace(/\.js$/, '.ts'), platform);
  }
  if (defaultResolveRequest) {
    return defaultResolveRequest(context, moduleName, platform);
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
