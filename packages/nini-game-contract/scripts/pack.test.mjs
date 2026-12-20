#!/usr/bin/env node
/**
 * `.ngepack` manifest / file validation — the safety boundary of NGE remote
 * packs (design §6.1). Every block below has a positive case and the negative
 * case that would let a script / traversal / zip bomb slip through.
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { contract, hasIssueAt, hex, issueText, makeManifest } from './_fixtures.mjs';

test.after(() => rmSync(contract.__outDir, { recursive: true, force: true }));

const { validatePack, validatePackFiles, filesWithHashes, normalizePackPath, packHash, contentAddress, sha256Hex } = contract;

function accept(manifest, options) {
  const result = validatePack(manifest, options);
  assert.equal(result.ok, true, `expected acceptance, got: ${issueText(result)}`);
  return result.value;
}

function reject(manifest, path, code, options) {
  const result = validatePack(manifest, options);
  assert.equal(result.ok, false, 'expected rejection');
  assert.ok(result.issues.length > 0);
  if (path) assert.ok(hasIssueAt(result, path, code), `expected issue at ${path}${code ? `[${code}]` : ''}, got: ${issueText(result)}`);
  return result;
}

test('accepts a valid manifest for both platforms and computes a stable hash', () => {
  const manifest = accept(makeManifest());
  assert.equal(manifest.platforms.pico.quality, 'low');
  assert.equal(manifest.platforms.web.quality, 'medium');
  const h1 = packHash(manifest);
  const h2 = packHash(accept(makeManifest()));
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.equal(h1, h2);
  assert.equal(contentAddress(h1), `sha256:${h1}`);
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('rejects missing / wrong top-level fields', () => {
  for (const field of ['dsl', 'id', 'version', 'title', 'entry', 'engineVersion', 'files', 'platforms']) {
    reject(
      makeManifest((m) => {
        delete m[field];
      }),
      field,
    );
  }
  reject(makeManifest((m) => (m.dsl = 'nge.pack/2')), 'dsl', 'bad_dsl');
  reject(makeManifest((m) => (m.id = 'Bad Id!')), 'id', 'bad_id');
  reject(makeManifest((m) => (m.version = '1.0')), 'version', 'bad_version');
  reject(makeManifest((m) => (m.engineVersion = 'v1')), 'engineVersion');
  reject(makeManifest((m) => (m.entry = 'scenes/missing.json')), 'entry', 'missing_entry');
});

test('rejects path traversal / absolute / dot segments / weird separators', () => {
  for (const bad of [
    '../escape.json',
    '/etc/passwd',
    'a/../../b.json',
    'a//b.json',
    './a.json',
    'a/./b.json',
    'a\\b.json',
    '.hidden.json',
    'scenes/main.json\u0000',
  ]) {
    assert.equal(normalizePackPath(bad), null, `expected ${JSON.stringify(bad)} to be rejected`);
    reject(
      makeManifest((m) => {
        m.files[0].path = bad;
        m.entry = bad;
      }),
      'files[0].path',
      'bad_path',
    );
  }
  assert.equal(normalizePackPath('scenes/main.json'), 'scenes/main.json');
});

test('rejects forbidden executable / shader / native extensions regardless of kind', () => {
  for (const bad of ['scripts/main.gd', 'shaders/x.gdshader', 'lib/x.wasm', 'lib/x.so', 'web/a.js', 'bin/run.sh']) {
    const result = reject(
      makeManifest((m) => {
        m.files[0].path = bad;
        m.files[0].kind = 'data';
        m.entry = bad;
      }),
    );
    assert.ok(
      result.issues.some((item) => item.code === 'forbidden_extension'),
      `expected forbidden_extension for ${bad}, got: ${issueText(result)}`,
    );
  }
});

test('rejects kind/extension mismatch', () => {
  reject(makeManifest((m) => (m.files[0].kind = 'model')), 'files[0].path', 'kind_extension_mismatch');
  reject(makeManifest((m) => (m.files[1].kind = 'texture')), 'files[1].path', 'kind_extension_mismatch');
});

test('rejects zip-bomb compression ratios', () => {
  reject(
    makeManifest((m) => {
      m.files[0].compressedSize = 1; // 120 / 1 > 50
    }),
    'files[0].compressedSize',
    'zip_bomb',
  );
  accept(
    makeManifest((m) => {
      m.files[1].compressedSize = 200; // 4096 / 200 ≈ 20.5 <= 50
    }),
  );
});

test('rejects oversized textures, too many triangles, and duplicate paths', () => {
  reject(
    makeManifest((m) => {
      m.files[2].width = 8192;
    }),
    'files[2].width',
    'texture_too_large',
  );
  reject(
    makeManifest((m) => {
      m.files[1].triangles = 300_000;
    }),
    'files[1].triangles',
    'too_many_triangles',
  );
  reject(
    makeManifest((m) => {
      m.files.push({ ...m.files[0] });
    }),
    'files[5].path',
    'duplicate_path',
  );
});

test('validates platform variants: unknown platform, unknown file, platform mismatch, entry, size', () => {
  reject(
    makeManifest((m) => {
      m.platforms.bogus = { quality: 'low', files: ['scenes/main.json'] };
    }),
    'platforms.bogus',
    'bad_platform',
  );
  reject(
    makeManifest((m) => {
      m.platforms.pico.files.push('assets/nope.glb');
    }),
    'platforms.pico.files[4]',
    'unknown_file',
  );
  reject(
    makeManifest((m) => {
      m.platforms.web.files.push('assets/pico/hero.glb');
    }),
    'platforms.web.files[4]',
    'platform_mismatch',
  );
  reject(
    makeManifest((m) => {
      m.platforms.web.entry = 'assets/model/hero.glb';
    }),
    'platforms.web.entry',
  );
  reject(
    makeManifest((m) => {
      m.platforms.pico.files = ['assets/pico/hero.glb'];
    }),
    'platforms.pico.entry',
  );
  reject(makeManifest(), 'platforms', 'missing_platform', { platform: 'ios' });
  accept(makeManifest(), { platform: 'pico' });
});

test('rejects a platform variant over its byte limit', () => {
  const big = 128 * 1024 * 1024;
  reject(
    makeManifest((m) => {
      m.files.push(
        { path: 'assets/big-a.bin', size: big, sha256: hex('f'), kind: 'data', platform: 'web' },
        { path: 'assets/big-b.bin', size: big, sha256: hex('1'), kind: 'data', platform: 'web' },
      );
      m.platforms.web.files.push('assets/big-a.bin', 'assets/big-b.bin');
    }),
    'platforms.web.files',
    'too_large',
  );
});

test('validates configSchema / configDefaults', () => {
  reject(
    makeManifest((m) => {
      m.configDefaults = { nope: 1 };
    }),
    'configDefaults.nope',
    'unknown_key',
  );
  reject(
    makeManifest((m) => {
      m.configSchema['game.limit'].min = 200;
      m.configSchema['game.limit'].max = 100;
    }),
    'configSchema.game.limit',
  );
  reject(
    makeManifest((m) => {
      m.configSchema.theme.enum = [];
    }),
    'configSchema.theme.enum',
  );
});

test('validatePackFiles matches actual bytes against declared list', () => {
  const manifest = accept(makeManifest());
  const contents = manifest.files.map((file, index) => {
    const bytes = new Uint8Array(file.size).fill(index + 1);
    return { path: file.path, bytes };
  });
  // Recompute declared hashes to match actual bytes for the positive case.
  for (const [index, file] of manifest.files.entries()) {
    file.sha256 = sha256Hex(contents[index].bytes);
  }
  const actual = filesWithHashes(contents);
  const ok = validatePackFiles(manifest, actual);
  assert.equal(ok.ok, true, issueText(ok));

  const missing = validatePackFiles(manifest, actual.slice(1));
  assert.equal(missing.ok, false);
  assert.ok(missing.issues.some((item) => item.code === 'missing_file'));

  const extra = validatePackFiles(manifest, [
    ...actual,
    { path: 'scripts/evil.gd', size: 1, sha256: hex('a') },
  ]);
  assert.equal(extra.ok, false);
  assert.ok(
    extra.issues.some((item) => item.code === 'forbidden_extension') ||
      extra.issues.some((item) => item.code === 'undeclared_file'),
    issueText(extra),
  );

  const sizeBad = validatePackFiles(
    manifest,
    actual.map((item, i) => (i === 0 ? { ...item, size: item.size + 1 } : item)),
  );
  assert.equal(sizeBad.ok, false);
  assert.ok(sizeBad.issues.some((item) => item.code === 'size_mismatch'));

  const hashBad = validatePackFiles(
    manifest,
    actual.map((item, i) => (i === 0 ? { ...item, sha256: hex('0') } : item)),
  );
  assert.equal(hashBad.ok, false);
  assert.ok(hashBad.issues.some((item) => item.code === 'hash_mismatch'));
});
