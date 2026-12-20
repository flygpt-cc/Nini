#!/usr/bin/env node
/** publish dry-run / signed catalog / real TOS-SigV4 upload against a local Moto-style mock. */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadContract } from '../src/contract.mjs';
import { run, sha256Hex, writePackDir } from './_helpers.mjs';

const contract = loadContract();
const work = mkdtempSync(path.join(tmpdir(), 'nini-game-cli-publish-'));
test.after(() => rmSync(work, { recursive: true, force: true }));

async function setupKey(name = 'key.json') {
  const keyPath = path.join(work, name);
  const result = await run(['keygen', '--out', keyPath, '--force']);
  assert.equal(result.code, 0, result.stderr);
  const key = JSON.parse(readFileSync(keyPath, 'utf8'));
  return { keyPath, key };
}

function startMock() {
  const requests = [];
  let nextFailure = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
        sha256: createHash('sha256').update(body).digest('hex'),
      });
      if (nextFailure) {
        const failure = nextFailure;
        nextFailure = null;
        res.statusCode = failure.status;
        res.end(failure.body);
        return;
      }
      res.statusCode = 200;
      res.end('');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        requests,
        failNext(status, body) {
          nextFailure = { status, body };
        },
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

test('publish --dry-run writes a signed catalog verifiable by the contract, without TOS config', async () => {
  const { keyPath, key } = await setupKey();
  const packDir = path.join(work, 'pack-a');
  const { manifest } = writePackDir(packDir);
  const catalogOut = path.join(work, 'catalog-a.json');

  const result = await run(
    [
      'publish',
      packDir,
      '--key',
      keyPath,
      '--dry-run',
      '--catalog-out',
      catalogOut,
      '--public-base',
      'https://nini.flygpt.cc',
      '--now',
      '2026-12-20T00:00:00Z',
      '--json',
    ],
    { NINI_SHARE_TOS_CONFIG: undefined },
  );
  assert.equal(result.code, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.dryRun, true);
  assert.equal(summary.id, manifest.id);
  assert.equal(summary.catalogUrl, 'https://nini.flygpt.cc/games/catalog.json');
  assert.equal(summary.entry.packHash, contract.packHash(manifest));
  assert.equal(
    summary.entry.url,
    `https://nini.flygpt.cc/games/com.nini.demo.cli/1.0.0/${contract.packHash(manifest)}/manifest.json`,
  );
  assert.deepEqual(summary.entry.platforms.sort(), ['pico', 'web']);
  assert.equal(summary.entry.kind, 'visual');

  const signed = JSON.parse(readFileSync(catalogOut, 'utf8'));
  const verified = contract.verifyCatalogDocument(
    signed,
    [{ keyId: key.keyId, publicKeyPem: key.publicKeyPem }],
    { now: Date.parse('2026-12-20T00:00:00Z') },
  );
  assert.equal(verified.ok, true, JSON.stringify(verified.issues));
  assert.equal(verified.value.payload.version, 1);
  assert.equal(verified.value.payload.packs.length, 1);
  assert.equal(verified.value.payload.packs[0].id, 'com.nini.demo.cli');

  // catalog command verifies + filters
  const listed = await run([
    'catalog',
    catalogOut,
    '--key',
    keyPath,
    '--platform',
    'pico',
    '--now',
    '2026-12-20T00:00:00Z',
    '--json',
  ]);
  assert.equal(listed.code, 0, listed.stderr);
  const listedBody = JSON.parse(listed.stdout);
  assert.equal(listedBody.ok, true);
  assert.equal(listedBody.keyId, key.keyId);
  assert.equal(listedBody.packs.length, 1);
  const noPlatform = await run([
    'catalog',
    catalogOut,
    '--key',
    keyPath,
    '--platform',
    'ios',
    '--now',
    '2026-12-20T00:00:00Z',
    '--json',
  ]);
  assert.equal(JSON.parse(noPlatform.stdout).packs.length, 0);

  // expired catalog rejected with --now in the future
  const expired = await run([
    'catalog',
    catalogOut,
    '--key',
    keyPath,
    '--now',
    '2026-12-22T00:00:00Z',
  ]);
  assert.equal(expired.code, 1);
  assert.match(expired.stderr, /expired/);

  // tampered catalog rejected
  const tamperedFile = path.join(work, 'catalog-tampered.json');
  const tampered = JSON.parse(JSON.stringify(signed));
  tampered.payload.packs[0].version = '9.9.9';
  writeFileSync(tamperedFile, JSON.stringify(tampered));
  const tamperedResult = await run([
    'catalog',
    tamperedFile,
    '--key',
    keyPath,
    '--now',
    '2026-12-20T00:00:00Z',
  ]);
  assert.equal(tamperedResult.code, 1);
});

test('publish merges into an existing signed catalog and bumps its version', async () => {
  const { keyPath } = await setupKey();
  const packA = path.join(work, 'pack-merge-a');
  writePackDir(packA, { id: 'com.nini.demo.a', title: 'Pack A' });
  const packB = path.join(work, 'pack-merge-b');
  writePackDir(packB, { id: 'com.nini.demo.b', title: 'Pack B' });
  const catalog1 = path.join(work, 'catalog-merge-1.json');
  const catalog2 = path.join(work, 'catalog-merge-2.json');

  const first = await run(
    [
      'publish',
      packA,
      '--key',
      keyPath,
      '--dry-run',
      '--catalog-out',
      catalog1,
      '--now',
      '2026-12-20T00:00:00Z',
    ],
    { NINI_SHARE_TOS_CONFIG: undefined },
  );
  assert.equal(first.code, 0, first.stderr);
  const second = await run(
    [
      'publish',
      packB,
      '--key',
      keyPath,
      '--dry-run',
      '--catalog-in',
      catalog1,
      '--catalog-out',
      catalog2,
      '--now',
      '2026-12-20T01:00:00Z',
    ],
    { NINI_SHARE_TOS_CONFIG: undefined },
  );
  assert.equal(second.code, 0, second.stderr);
  const signed = JSON.parse(readFileSync(catalog2, 'utf8'));
  assert.equal(signed.payload.version, 2);
  assert.deepEqual(
    signed.payload.packs.map((item) => item.id),
    ['com.nini.demo.a', 'com.nini.demo.b'],
  );
});

test('fail-closed publish rejects unsigned/invalid packs before any network', async () => {
  const { keyPath } = await setupKey();
  const pack = path.join(work, 'pack-invalid');
  writePackDir(pack);
  writeFileSync(path.join(pack, 'assets/model/hero.glb'), Buffer.from('changed'));
  const result = await run(
    ['publish', pack, '--key', keyPath, '--dry-run', '--catalog-out', path.join(work, 'nope.json')],
    { NINI_SHARE_TOS_CONFIG: undefined },
  );
  assert.equal(result.code, 1);
  assert.equal(result.stderr.includes('INVALID'), true);

  const missingKey = await run(['publish', pack, '--dry-run'], {});
  assert.equal(missingKey.code, 2);
  assert.match(missingKey.stderr, /--key/);
});

test('publish uploads pack objects + catalog with SigV4 to a Moto-style local endpoint', async () => {
  const { keyPath, key } = await setupKey();
  const packDir = path.join(work, 'pack-upload');
  const { manifest, files } = writePackDir(packDir);
  const mock = await startMock();
  try {
    const tosConfigPath = path.join(work, 'tos-config.json');
    writeFileSync(
      tosConfigPath,
      JSON.stringify({
        bucket: 'test-bucket',
        region: 'cn-beijing',
        endpoint: `http://127.0.0.1:${mock.port}`,
        ak: 'TESTAKDEMO',
        sk: 'TESTSKDEMO',
      }),
    );
    const result = await run(
      [
        'publish',
        packDir,
        '--key',
        keyPath,
        '--public-base',
        'https://nini.flygpt.cc',
        '--now',
        '2026-12-20T00:00:00Z',
        '--json',
      ],
      { NINI_SHARE_TOS_CONFIG: tosConfigPath },
    );
    assert.equal(result.code, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    const hash = contract.packHash(manifest);
    assert.equal(summary.dryRun, false);
    assert.equal(summary.packHash, hash);
    assert.equal(summary.catalogUrl, 'https://nini.flygpt.cc/games/catalog.json');

    const expectedCount = 2 + files.length + 1; // manifest + sig + payload files + catalog
    assert.equal(mock.requests.length, expectedCount);
    assert.equal(summary.uploaded.length, expectedCount - 1);

    for (const request of mock.requests) {
      assert.equal(request.method, 'PUT');
      assert.match(request.url, /^\/test-bucket\/games\//);
      assert.equal(request.headers['x-amz-acl'], 'public-read');
      assert.equal(request.headers['x-amz-content-sha256'], request.sha256);
      assert.match(request.headers['x-amz-date'], /^\d{8}T\d{6}Z$/);
      assert.match(
        request.headers.authorization,
        /^AWS4-HMAC-SHA256 Credential=TESTAKDEMO\/\d{8}\/cn-beijing\/s3\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/,
      );
      assert.ok(request.headers.authorization.includes('signedheaders=host') === false);
      assert.ok(
        request.headers.authorization.includes(
          'SignedHeaders=content-type;host;x-amz-acl;x-amz-content-sha256;x-amz-date',
        ),
      );
    }

    const urls = mock.requests.map((request) => request.url);
    const prefix = `/test-bucket/games/${manifest.id}/${manifest.version}/${hash}`;
    assert.ok(urls.includes(`${prefix}/manifest.json`));
    assert.ok(urls.includes(`${prefix}/manifest.sig`));
    for (const file of files) {
      assert.ok(urls.includes(`${prefix}/${file.path}`), `missing upload for ${file.path}`);
    }
    assert.equal(urls[urls.length - 1], '/test-bucket/games/catalog.json');

    const catalogReq = mock.requests[mock.requests.length - 1];
    assert.equal(catalogReq.headers['content-type'], 'application/json');
    const catalogDoc = JSON.parse(catalogReq.body.toString('utf8'));
    const verified = contract.verifyCatalogDocument(
      catalogDoc,
      [{ keyId: key.keyId, publicKeyPem: key.publicKeyPem }],
      { now: Date.parse('2026-12-20T00:00:00Z') },
    );
    assert.equal(verified.ok, true, JSON.stringify(verified.issues));
    assert.equal(verified.value.payload.packs[0].packHash, hash);
    assert.equal(
      verified.value.payload.packs[0].sizeBytes,
      files.reduce((s, f) => s + f.size, 0),
    );
    const manifestReq = mock.requests.find((request) => request.url.endsWith('/manifest.json'));
    assert.equal(manifestReq.sha256, sha256Hex(readFileSync(path.join(packDir, 'manifest.json'))));
  } finally {
    await mock.close();
  }
});

test('non-dry-run publish fails cleanly without TOS config and scrubs secrets on upload errors', async () => {
  const { keyPath } = await setupKey();
  const packDir = path.join(work, 'pack-no-tos');
  writePackDir(packDir);
  const noTos = await run(['publish', packDir, '--key', keyPath], {
    NINI_SHARE_TOS_CONFIG: undefined,
  });
  assert.equal(noTos.code, 2);
  assert.match(noTos.stderr, /TOS 未配置/);

  const mock = await startMock();
  try {
    const tosConfigPath = path.join(work, 'tos-fail.json');
    writeFileSync(
      tosConfigPath,
      JSON.stringify({
        bucket: 'b',
        region: 'r',
        endpoint: `http://127.0.0.1:${mock.port}`,
        ak: 'SECRET-AK-123',
        sk: 'SECRET-SK-456',
      }),
    );
    mock.failNext(403, 'denied for SECRET-AK-123 / SECRET-SK-456');
    const failed = await run(['publish', packDir, '--key', keyPath], {
      NINI_SHARE_TOS_CONFIG: tosConfigPath,
    });
    assert.equal(failed.code, 2);
    assert.match(failed.stderr, /TOS PUT/);
    assert.equal(failed.stderr.includes('SECRET-AK-123'), false);
    assert.equal(failed.stderr.includes('SECRET-SK-456'), false);
  } finally {
    await mock.close();
  }
});
