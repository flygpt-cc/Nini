#!/usr/bin/env node
/** Ed25519 signing / verification + SHA-256 content addressing. */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { contract, issueText } from './_fixtures.mjs';

test.after(() => rmSync(contract.__outDir, { recursive: true, force: true }));

const {
  generateSigningKeypair,
  keyIdForPublicKey,
  signPayload,
  signDocument,
  verifyPayload,
  verifyDocument,
  validateSignatureBlock,
  sha256Hex,
  sha256Base64,
  bytesToBase64,
  base64ToBytes,
} = contract;

test('keypair derives a 16-hex keyId from the public key', () => {
  const pair = generateSigningKeypair();
  assert.match(pair.keyId, /^[0-9a-f]{16}$/);
  assert.equal(keyIdForPublicKey(pair.publicKeyPem), pair.keyId);
  assert.match(pair.privateKeyPem, /BEGIN PRIVATE KEY/);
  assert.match(pair.publicKeyPem, /BEGIN PUBLIC KEY/);
  assert.notEqual(generateSigningKeypair().keyId, pair.keyId);
});

test('signature is deterministic and survives JSON key reordering', () => {
  const key = generateSigningKeypair();
  const a = { b: 1, a: [1, 2, 3], nested: { y: '中文', x: true } };
  const b = { nested: { x: true, y: '中文' }, a: [1, 2, 3], b: 1 };
  const sig1 = signPayload(a, key.privateKeyPem);
  const sig2 = signPayload(b, key.privateKeyPem);
  assert.equal(sig1.sig, sig2.sig);
  assert.equal(sig1.keyId, key.keyId);
  assert.equal(validateSignatureBlock(sig1).ok, true);
  const verified = verifyPayload(b, sig1, [{ publicKeyPem: key.publicKeyPem }]);
  assert.equal(verified.ok, true, issueText(verified));
});

test('tampered payload, wrong key, unknown key and tampered keyId are rejected', () => {
  const key = generateSigningKeypair();
  const other = generateSigningKeypair();
  const payload = { id: 'pack', version: '1.0.0' };
  const sig = signPayload(payload, key.privateKeyPem);

  const tampered = verifyPayload({ ...payload, version: '1.0.1' }, sig, [
    { publicKeyPem: key.publicKeyPem },
  ]);
  assert.equal(tampered.ok, false);
  assert.ok(tampered.issues.some((item) => item.code === 'bad_signature'));

  const wrongKey = verifyPayload(payload, sig, [{ publicKeyPem: other.publicKeyPem }]);
  assert.equal(wrongKey.ok, false);
  assert.ok(wrongKey.issues.some((item) => item.code === 'unknown_key'));

  const rotated = verifyPayload(payload, sig, [
    { keyId: other.keyId, publicKeyPem: other.publicKeyPem },
    { keyId: key.keyId, publicKeyPem: key.publicKeyPem },
  ]);
  assert.equal(rotated.ok, true, issueText(rotated));

  const badKeyId = verifyPayload(payload, { ...sig, keyId: '0'.repeat(16) }, [
    { keyId: '0'.repeat(16), publicKeyPem: key.publicKeyPem },
  ]);
  assert.equal(badKeyId.ok, false);
  assert.ok(badKeyId.issues.some((item) => item.code === 'key_id_mismatch'));

  const badShape = validateSignatureBlock({ ...sig, alg: 'rsa' });
  assert.equal(badShape.ok, false);
  const shortSig = validateSignatureBlock({ ...sig, sig: bytesToBase64(new Uint8Array(10)) });
  assert.equal(shortSig.ok, false);
});

test('signed document envelope verifies and reports prefix issues', () => {
  const key = generateSigningKeypair();
  const doc = signDocument({ hello: 'world' }, key.privateKeyPem);
  const checked = verifyDocument(doc, { [key.keyId]: key.publicKeyPem });
  assert.equal(checked.ok, true, issueText(checked));
  assert.deepEqual(checked.value.payload, { hello: 'world' });

  const tampered = verifyDocument({ ...doc, payload: { hello: 'mars' } }, { [key.keyId]: key.publicKeyPem });
  assert.equal(tampered.ok, false);
  assert.ok(tampered.issues.every((item) => item.path.startsWith('signature.')));
});

test('sha256 + base64 helpers are byte-exact incl. unicode', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex('中文🎮'), contract.sha256Hex('中文🎮'));
  assert.equal(sha256Base64('abc'), 'ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=');
  const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
  const round = base64ToBytes(bytesToBase64(bytes));
  assert.deepEqual([...round], [...bytes]);
  assert.equal(base64ToBytes('not base64!!'), null);
});
