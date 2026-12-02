// Expo + pnpm workspace Metro config.
const path = require('node:path');

const { getDefaultConfig } = require('expo/metro-config');

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, '../..');
const sdkSrc = path.resolve(workspaceRoot, 'packages/nini-sdk-ts/src');
const config = getDefaultConfig(projectRoot);

config.watchFolders = [workspaceRoot];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];

/**
 * The SDK is consumed from source (the lockfile is frozen, so the workspace
 * package is not linked as a dependency). Metro needs two nudges:
 *  - `@nini/sdk-ts` -> packages/nini-sdk-ts/src/index.ts;
 *  - the SDK's Node-ESM style `./x.js` specifiers -> `./x.ts`.
 */
const defaultResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === '@nini/sdk-ts') {
    return { type: 'sourceFile', filePath: path.join(sdkSrc, 'index.ts') };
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
