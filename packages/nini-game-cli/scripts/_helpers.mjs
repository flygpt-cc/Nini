/** Helpers for the CLI tests: build a real pack directory on disk + capture IO. */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { main } from '../src/cli.mjs';

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function writePackDir(root, options = {}) {
  const id = options.id ?? 'com.nini.demo.cli';
  const version = options.version ?? '1.0.0';
  const title = options.title ?? 'CLI Demo Pack';
  const contents = {
    'scenes/main.json': JSON.stringify({
      dsl: 'nge.scene/1',
      name: 'main',
      entities: [{ id: 'box', mesh: 'assets/model/hero.glb' }],
    }),
    'config/package.json': JSON.stringify({
      dsl: 'nge.pack-config/1',
      packId: id,
      version,
      values: { 'game.limit': 12, theme: 'night' },
    }),
    'assets/model/hero.glb': Buffer.from('glTF-demo-bytes'),
    'assets/tex/hero.ktx2': Buffer.from('ktx2-demo-bytes'),
  };
  const kinds = {
    'scenes/main.json': { kind: 'scene', platform: 'all' },
    'config/package.json': { kind: 'config', platform: 'all' },
    'assets/model/hero.glb': { kind: 'model', platform: 'all', triangles: 1200 },
    'assets/tex/hero.ktx2': { kind: 'texture', platform: 'all', width: 512, height: 512 },
  };
  const files = [];
  for (const [rel, content] of Object.entries(contents)) {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const out = path.join(root, rel);
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, bytes);
    files.push({
      path: rel,
      size: bytes.length,
      sha256: sha256Hex(bytes),
      ...kinds[rel],
    });
  }
  const manifest = {
    dsl: 'nge.pack/1',
    id,
    version,
    title,
    entry: 'scenes/main.json',
    engineVersion: '1.0.0',
    files,
    platforms: {
      pico: {
        quality: 'low',
        files: files.map((file) => file.path),
        shadow: false,
        maxTextureDimension: 512,
        maxPostFx: 2,
        targetRefreshRate: 120,
      },
      web: {
        quality: 'medium',
        files: files.map((file) => file.path),
        shadow: true,
        targetRefreshRate: 90,
      },
    },
    configSchema: {
      'game.limit': { type: 'int', min: 1, max: 100, default: 10 },
      theme: { type: 'enum', enum: ['day', 'night'], default: 'day' },
    },
    configDefaults: { 'game.limit': 10 },
  };
  if (options.mutateManifest) options.mutateManifest(manifest);
  writeFileSync(path.join(root, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { manifest, files, contents };
}

export function captureIo() {
  const out = [];
  const err = [];
  const io = {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
  };
  return {
    io,
    out: () => out.join(''),
    err: () => err.join(''),
  };
}

export async function run(argv, env) {
  const capture = captureIo();
  const saved = {};
  const keys = env ? Object.keys(env) : [];
  for (const key of keys) {
    saved[key] = process.env[key];
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  try {
    const code = await main(argv, capture.io);
    return { code, stdout: capture.out(), stderr: capture.err() };
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}
