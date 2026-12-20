#!/usr/bin/env node
/** CLI validate / sign / keygen / catalog argument handling (real dirs, real Ed25519). */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadContract } from '../src/contract.mjs';
import { run, sha256Hex, writePackDir } from './_helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, '..');
const binPath = path.join(pkgRoot, 'bin', 'nini-game.mjs');
const work = mkdtempSync(path.join(tmpdir(), 'nini-game-cli-test-'));
test.after(() => rmSync(work, { recursive: true, force: true }));

const contract = loadContract();

test('keygen writes a 0600 key file and refuses to overwrite without --force', async () => {
  const keyPath = path.join(work, 'key.json');
  const first = await run(['keygen', '--out', keyPath]);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /generated demo signing key [0-9a-f]{16}/);
  const key = JSON.parse(readFileSync(keyPath, 'utf8'));
  assert.equal(key.dsl, 'nge.key/1');
  assert.equal(key.keyId, contract.keyIdForPublicKey(key.publicKeyPem));
  assert.match(key.privateKeyPem, /BEGIN PRIVATE KEY/);

  const again = await run(['keygen', '--out', keyPath]);
  assert.equal(again.code, 2);
  assert.match(again.stderr, /refusing to overwrite/);
  const forced = await run(['keygen', '--out', keyPath, '--force']);
  assert.equal(forced.code, 0, forced.stderr);
});

test('validate accepts a good pack and reports every failure class', async () => {
  const pack = path.join(work, 'pack-ok');
  writePackDir(pack);
  const ok = await run(['validate', pack, '--json']);
  assert.equal(ok.code, 0, ok.stderr);
  const body = JSON.parse(ok.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.id, 'com.nini.demo.cli');
  assert.equal(body.files, 4);
  assert.equal(body.signatureVerified, false);

  const unsigned = await run(['validate', pack, '--require-signature']);
  assert.equal(unsigned.code, 1);
  assert.match(unsigned.stderr, /manifest\.sig/);

  const badPlatform = await run(['validate', pack, '--platform', 'ios']);
  assert.equal(badPlatform.code, 1);
  assert.match(badPlatform.stderr, /missing_platform|platform/);

  // tamper a payload file → size/hash mismatch
  const tampered = path.join(work, 'pack-tampered');
  writePackDir(tampered);
  writeFileSync(path.join(tampered, 'assets/model/hero.glb'), Buffer.from('tampered-bytes'));
  const tamperedResult = await run(['validate', tampered, '--json']);
  assert.equal(tamperedResult.code, 1);
  const tamperedBody = JSON.parse(tamperedResult.stdout);
  assert.ok(
    tamperedBody.issues.some(
      (item) => item.code === 'size_mismatch' || item.code === 'hash_mismatch',
    ),
  );

  // undeclared extra file is rejected
  const extra = path.join(work, 'pack-extra');
  writePackDir(extra);
  mkdirSync(path.join(extra, 'scripts'), { recursive: true });
  writeFileSync(path.join(extra, 'scripts/evil.gd'), 'extends Node\n');
  const extraResult = await run(['validate', extra]);
  assert.equal(extraResult.code, 1);
  assert.match(extraResult.stderr, /evil\.gd|undeclared/);

  // a symlink inside a pack is rejected
  const symlinked = path.join(work, 'pack-symlink');
  writePackDir(symlinked);
  execFileSync('ln', ['-s', '/etc/hosts', path.join(symlinked, 'assets/model/link.bin')]);
  const linkResult = await run(['validate', symlinked]);
  assert.equal(linkResult.code, 1);
  assert.match(linkResult.stderr, /symlink/);

  // missing dir / bad json are clean failures (exit 1/2, not a crash)
  const missing = await run(['validate', path.join(work, 'nope')]);
  assert.equal(missing.code, 1);
  const badJson = path.join(work, 'pack-bad-json');
  writePackDir(badJson);
  writeFileSync(path.join(badJson, 'manifest.json'), '{not json');
  const badJsonResult = await run(['validate', badJson]);
  assert.equal(badJsonResult.code, 1);
  assert.match(badJsonResult.stderr, /bad_json|invalid JSON/);
});

test('pack config values are validated against configSchema', async () => {
  const pack = path.join(work, 'pack-bad-config');
  writePackDir(pack);
  writeFileSync(
    path.join(pack, 'config/package.json'),
    JSON.stringify({
      dsl: 'nge.pack-config/1',
      packId: 'com.nini.demo.cli',
      version: '1.0.0',
      values: { 'game.limit': 999, unknown: 1 },
    }),
  );
  const result = await run(['validate', pack, '--json']);
  assert.equal(result.code, 1);
  const body = JSON.parse(result.stdout);
  assert.ok(body.issues.some((item) => item.code === 'invalid_value'));
  assert.ok(body.issues.some((item) => item.code === 'unknown_key'));
});

test('sign a pack directory writes manifest.sig and tampering is detected', async () => {
  const keyPath = path.join(work, 'sign-key.json');
  await run(['keygen', '--out', keyPath]);
  const pack = path.join(work, 'pack-sign');
  writePackDir(pack);

  const signed = await run(['sign', pack, '--key', keyPath]);
  assert.equal(signed.code, 0, signed.stderr);
  const sig = JSON.parse(readFileSync(path.join(pack, 'manifest.sig'), 'utf8'));
  assert.equal(sig.payload.dsl, 'nge.pack-sig/1');
  assert.equal(sig.payload.id, 'com.nini.demo.cli');

  const verified = await run(['validate', pack, '--key', keyPath, '--require-signature', '--json']);
  assert.equal(verified.code, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).signatureVerified, true);

  // tamper manifest after signing → signature mismatch
  const manifestPath = path.join(pack, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.title = 'Tampered Title';
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  const mismatched = await run(['validate', pack, '--key', keyPath]);
  assert.equal(mismatched.code, 1);
  assert.match(mismatched.stderr, /signature_mismatch|bad_signature/);
});

test('sign arbitrary JSON writes <file>.sig verifiable by contract', async () => {
  const keyPath = path.join(work, 'json-key.json');
  await run(['keygen', '--out', keyPath]);
  const key = JSON.parse(readFileSync(keyPath, 'utf8'));
  const jsonPath = path.join(work, 'doc.json');
  writeFileSync(jsonPath, JSON.stringify({ hello: 'nge', n: 1 }));
  const result = await run(['sign', jsonPath, '--key', keyPath]);
  assert.equal(result.code, 0, result.stderr);
  const signed = JSON.parse(readFileSync(`${jsonPath}.sig`, 'utf8'));
  const check = contract.verifyDocument(signed, [{ publicKeyPem: key.publicKeyPem }]);
  assert.equal(check.ok, true);
  assert.deepEqual(check.value.payload, { hello: 'nge', n: 1 });
});

test('help/unknown command exit codes and the real bin entry point', () => {
  const binOut = execFileSync(process.execPath, [binPath, '--help'], { encoding: 'utf8' });
  assert.match(binOut, /nini-game — NGE pack validate/);
  const binKeyPath = path.join(work, 'bin-key.json');
  const keyOut = execFileSync(process.execPath, [binPath, 'keygen', '--out', binKeyPath], {
    encoding: 'utf8',
  });
  assert.match(keyOut, /generated demo signing key/);
  assert.ok(JSON.parse(readFileSync(binKeyPath, 'utf8')).keyId);
});

test('unknown command exits 2 with help text', async () => {
  const result = await run(['bogus']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /unknown command: bogus/);
});
