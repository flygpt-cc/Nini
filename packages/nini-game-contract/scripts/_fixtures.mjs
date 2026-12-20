import { loadContract } from './_build.mjs';

export const contract = loadContract();

export function hex(ch, n = 64) {
  return ch.repeat(n).slice(0, n);
}

export function makeManifest(mutate) {
  const manifest = {
    dsl: 'nge.pack/1',
    id: 'com.nini.demo.blocks',
    version: '1.0.0',
    title: 'Blocks Demo',
    entry: 'scenes/main.json',
    engineVersion: '1.0.0',
    files: [
      { path: 'scenes/main.json', size: 120, sha256: hex('a'), kind: 'scene', platform: 'all' },
      {
        path: 'assets/model/hero.glb',
        size: 4096,
        sha256: hex('b'),
        kind: 'model',
        platform: 'all',
        triangles: 1200,
      },
      {
        path: 'assets/tex/hero.ktx2',
        size: 2048,
        sha256: hex('c'),
        kind: 'texture',
        platform: 'all',
        width: 1024,
        height: 1024,
      },
      { path: 'config/package.json', size: 64, sha256: hex('d'), kind: 'config', platform: 'all' },
      {
        path: 'assets/pico/hero.glb',
        size: 1024,
        sha256: hex('e'),
        kind: 'model',
        platform: 'pico',
        triangles: 400,
      },
    ],
    platforms: {
      pico: {
        quality: 'low',
        files: [
          'scenes/main.json',
          'assets/pico/hero.glb',
          'assets/tex/hero.ktx2',
          'config/package.json',
        ],
        shadow: false,
        maxTextureDimension: 1024,
        maxPostFx: 2,
        targetRefreshRate: 120,
      },
      web: {
        quality: 'medium',
        files: [
          'scenes/main.json',
          'assets/model/hero.glb',
          'assets/tex/hero.ktx2',
          'config/package.json',
        ],
        shadow: true,
        targetRefreshRate: 90,
      },
    },
    configSchema: {
      'game.limit': { type: 'int', min: 1, max: 100, default: 10 },
      theme: { type: 'enum', enum: ['day', 'night'], default: 'day' },
    },
    configDefaults: { 'game.limit': 12 },
  };
  if (mutate) mutate(manifest);
  return manifest;
}

export function hasIssueAt(result, path, code) {
  return result.issues.some(
    (item) =>
      item.path === path &&
      (code === undefined || item.code === code),
  );
}

export function issueText(result) {
  return result.issues.map((item) => `${item.path}${item.code ? `[${item.code}]` : ''}: ${item.message}`).join(' | ');
}
