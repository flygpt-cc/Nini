/** `nini-game` command implementations (pure logic + filesystem; injectable IO). */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { loadContract } from './contract.mjs';
import { buildCatalogEntry, buildSignedCatalog, verifySignedCatalog } from './catalog.mjs';
import { loadKeyFile, signingKeyFrom, trustedKeysFrom, writeKeyFile } from './keys.mjs';
import { signPackDirectory, validatePackDirectory } from './packdir.mjs';
import { createTosUploader, joinKey, loadTosConfig, publicBase, publicObjectUrl } from './tos.mjs';

const BOOLEAN_FLAGS = new Set(['dry-run', 'json', 'force', 'help', 'version', 'require-signature']);

export const HELP = `nini-game — NGE pack validate / sign / publish / catalog tool

Usage:
  nini-game keygen  [--out key.json] [--force]
  nini-game validate <pack-dir> [--key <keyfile>] [--platform pico] [--require-signature] [--json]
  nini-game sign <pack-dir|file.json> --key <keyfile>
  nini-game publish <pack-dir> --key <keyfile> [--dry-run] [--catalog-out file]
      [--catalog-in file] [--catalog-version N] [--ttl seconds] [--prefix games/]
      [--public-base https://nini.flygpt.cc] [--now ISO]
  nini-game catalog <catalog.json> --key <keyfile> [--platform pico] [--json] [--now ISO]

Environment:
  NINI_SHARE_TOS_CONFIG   JSON file {bucket, region, endpoint, ak, sk} (only for real upload)
  NINI_SHARE_PUBLIC_BASE  public base URL (default https://nini.flygpt.cc)
`;

export function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    if (eq >= 0) {
      options[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    if (BOOLEAN_FLAGS.has(body)) {
      options[body] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined) {
      options[body] = true;
      continue;
    }
    options[body] = next;
    i += 1;
  }
  return { positional, options };
}

function write(io, text) {
  io.stdout(`${text}\n`);
}

function writeErr(io, text) {
  io.stderr(`${text}\n`);
}

function issueLines(issues) {
  return issues
    .map((item) => `  - ${item.path}${item.code ? ` [${item.code}]` : ''}: ${item.message}`)
    .join('\n');
}

function optNumber(options, key, fallback) {
  const raw = options[key];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`--${key} must be a number`);
  return value;
}

function nowFrom(options) {
  if (options.now === undefined) return Date.now();
  const parsed = Date.parse(String(options.now));
  if (Number.isNaN(parsed)) throw new Error('--now must be an ISO timestamp');
  return parsed;
}

function requireKeyFile(options, name = 'key') {
  const file = options[name];
  if (!file || typeof file !== 'string') throw new Error(`missing --${name} <keyfile>`);
  return file;
}

async function cmdKeygen(positional, options, io) {
  const contract = loadContract();
  if (positional.length > 0) throw new Error('keygen takes no positional arguments');
  const out = options.out ?? 'key.json';
  if (existsSync(out) && !options.force) {
    throw new Error(`refusing to overwrite existing key file: ${out} (pass --force)`);
  }
  const keypair = contract.generateSigningKeypair();
  writeKeyFile(out, keypair);
  write(io, `generated demo signing key ${keypair.keyId} -> ${out}`);
  write(
    io,
    'NOTE: this is a local test/demo key file; keep production keys offline and out of the repo.',
  );
  return 0;
}

async function cmdValidate(positional, options, io) {
  const contract = loadContract();
  if (positional.length !== 1) throw new Error('validate needs exactly one <pack-dir>');
  const dir = positional[0];
  const trustedKeys = options.key ? trustedKeysFrom(options.key) : undefined;
  const result = validatePackDirectory({
    dir,
    contract,
    platform: typeof options.platform === 'string' ? options.platform : undefined,
    trustedKeys,
    requireSignature: Boolean(options['require-signature']),
  });
  if (options.json) {
    write(
      io,
      JSON.stringify(
        {
          ok: result.ok,
          dir,
          id: result.manifest?.id ?? null,
          version: result.manifest?.version ?? null,
          files: result.files.length,
          signatureVerified: Boolean(result.signatureVerified),
          issues: result.issues,
        },
        null,
        2,
      ),
    );
  } else if (result.ok) {
    write(
      io,
      `OK ${result.manifest.id}@${result.manifest.version} (${result.files.length} files, ` +
        `signature ${result.signatureVerified ? 'verified' : 'not present'})`,
    );
  } else {
    writeErr(io, `INVALID ${dir}\n${issueLines(result.issues)}`);
  }
  return result.ok ? 0 : 1;
}

async function cmdSign(positional, options, io) {
  const contract = loadContract();
  if (positional.length !== 1) throw new Error('sign needs exactly one <pack-dir|file.json>');
  const target = positional[0];
  const privateKeyPem = signingKeyFrom(requireKeyFile(options)).privateKeyPem;
  if (existsSync(target) && !target.endsWith('.json')) {
    const { manifest, document } = signPackDirectory(contract, target, privateKeyPem);
    write(
      io,
      `signed ${manifest.id}@${manifest.version} keyId=${document.signature.keyId} -> ${path.join(target, 'manifest.sig')}`,
    );
    return 0;
  }
  if (!target.endsWith('.json')) throw new Error(`not found: ${target}`);
  if (!existsSync(target)) throw new Error(`not found: ${target}`);
  let payload;
  try {
    payload = JSON.parse(readFileSync(target, 'utf8'));
  } catch (error) {
    throw new Error(`cannot parse ${target}: ${error.message}`, { cause: error });
  }
  const document = contract.signDocument(payload, privateKeyPem);
  const out = `${target}.sig`;
  writeFileSync(out, `${JSON.stringify(document, null, 2)}\n`);
  write(io, `signed ${target} keyId=${document.signature.keyId} -> ${out}`);
  return 0;
}

async function cmdPublish(positional, options, io) {
  const contract = loadContract();
  if (positional.length !== 1) throw new Error('publish needs exactly one <pack-dir>');
  const dir = positional[0];
  const keyFile = requireKeyFile(options);
  const keyRing = loadKeyFile(keyFile);
  const signingKey = keyRing.keys.find((key) => typeof key.privateKeyPem === 'string');
  if (!signingKey) throw new Error(`key file ${keyFile} has no private key`);
  const trustedKeys = trustedKeysFrom(keyFile);
  const prefix = typeof options.prefix === 'string' ? options.prefix : 'games/';
  const base = typeof options['public-base'] === 'string' ? options['public-base'] : publicBase();
  const nowMs = nowFrom(options);

  // Sign the pack if it has no signature yet (sign before validate, then require it).
  if (!existsSync(path.join(dir, 'manifest.sig'))) {
    signPackDirectory(contract, dir, signingKey.privateKeyPem);
  }
  const validation = validatePackDirectory({
    dir,
    contract,
    trustedKeys,
    requireSignature: true,
  });
  if (!validation.ok || !validation.manifest) {
    writeErr(io, `INVALID ${dir}\n${issueLines(validation.issues)}`);
    return 1;
  }
  const manifest = validation.manifest;
  const packHash = contract.packHash(manifest);

  // Read an existing catalog (if any) and verify its signature before merging.
  let existingPayload;
  if (typeof options['catalog-in'] === 'string') {
    const catalogIn = options['catalog-in'];
    if (!existsSync(catalogIn)) throw new Error(`--catalog-in not found: ${catalogIn}`);
    let existing;
    try {
      existing = JSON.parse(readFileSync(catalogIn, 'utf8'));
    } catch (error) {
      throw new Error(`cannot parse --catalog-in: ${error.message}`, { cause: error });
    }
    const verified = verifySignedCatalog(contract, existing, trustedKeys);
    if (!verified.ok) {
      writeErr(io, `existing catalog signature invalid:\n${issueLines(verified.issues)}`);
      return 1;
    }
    existingPayload = verified.value.payload;
  }

  const entry = buildCatalogEntry({
    contract,
    manifest,
    packHash,
    publicBase: base,
    prefix,
    keyId: signingKey.keyId ?? contract.keyIdForPublicKey(signingKey.publicKeyPem),
  });
  const signedCatalog = buildSignedCatalog({
    contract,
    existing: existingPayload,
    entry,
    privateKeyPem: signingKey.privateKeyPem,
    nowMs,
    ttlSeconds: optNumber(options, 'ttl', undefined),
    version: optNumber(options, 'catalog-version', undefined),
  });
  const verify = verifySignedCatalog(contract, signedCatalog, trustedKeys, { nowMs });
  if (!verify.ok) {
    writeErr(io, `built catalog failed validation:\n${issueLines(verify.issues)}`);
    return 1;
  }

  const packKeyPrefix = joinKey(prefix, manifest.id, manifest.version, packHash);
  const catalogKey = joinKey(prefix, 'catalog.json');
  const catalogUrl = publicObjectUrl(base, catalogKey);

  if (options['dry-run']) {
    const outFile =
      typeof options['catalog-out'] === 'string' ? options['catalog-out'] : 'catalog.json';
    writeFileSync(outFile, `${JSON.stringify(signedCatalog, null, 2)}\n`);
    if (options.json) {
      write(
        io,
        JSON.stringify(
          {
            dryRun: true,
            id: manifest.id,
            version: manifest.version,
            packHash,
            catalogOut: path.resolve(outFile),
            catalogUrl,
            keyId: signedCatalog.signature.keyId,
            entry,
          },
          null,
          2,
        ),
      );
    } else {
      write(
        io,
        `dry-run OK ${manifest.id}@${manifest.version} hash=${packHash.slice(0, 12)}… ` +
          `packKey=${packKeyPrefix}/ catalog=${catalogUrl} -> ${outFile}`,
      );
    }
    return 0;
  }

  const tosConfig = loadTosConfig();
  const uploader = createTosUploader({ config: tosConfig, now: () => new Date(nowMs) });
  const uploaded = [];
  const uploadFile = async (relPath, bytes, contentType) => {
    const key = relPath ? joinKey(packKeyPrefix, relPath) : packKeyPrefix;
    await uploader.putObject(key, bytes, contentType);
    uploaded.push(key);
  };
  await uploadFile(
    'manifest.json',
    readFileSync(path.join(dir, 'manifest.json')),
    'application/json',
  );
  await uploadFile(
    'manifest.sig',
    readFileSync(path.join(dir, 'manifest.sig')),
    'application/json',
  );
  const contentTypeFor = (filePath) => {
    if (filePath.endsWith('.json')) return 'application/json';
    if (filePath.endsWith('.glb')) return 'model/gltf-binary';
    if (filePath.endsWith('.ktx2')) return 'image/ktx2';
    if (filePath.endsWith('.png')) return 'image/png';
    if (filePath.endsWith('.ogg')) return 'audio/ogg';
    return 'application/octet-stream';
  };
  for (const file of validation.files) {
    await uploadFile(file.path, file.bytes, contentTypeFor(file.path));
  }
  const catalogText = `${JSON.stringify(signedCatalog, null, 2)}\n`;
  await uploader.putObject(catalogKey, catalogText, 'application/json');

  const summary = {
    dryRun: false,
    id: manifest.id,
    version: manifest.version,
    packHash,
    catalogUrl,
    uploaded,
  };
  if (options.json) write(io, JSON.stringify(summary, null, 2));
  else
    write(
      io,
      `published ${manifest.id}@${manifest.version} (${uploaded.length} objects) -> ${catalogUrl}`,
    );
  return 0;
}

async function cmdCatalog(positional, options, io) {
  const contract = loadContract();
  if (positional.length !== 1) throw new Error('catalog needs exactly one <catalog.json>');
  const file = positional[0];
  if (!existsSync(file)) throw new Error(`catalog file not found: ${file}`);
  let document;
  try {
    document = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`cannot parse catalog: ${error.message}`, { cause: error });
  }
  const trustedKeys = trustedKeysFrom(requireKeyFile(options));
  const verified = verifySignedCatalog(contract, document, trustedKeys, {
    nowMs: nowFrom(options),
  });
  if (!verified.ok) {
    writeErr(io, `INVALID catalog ${file}\n${issueLines(verified.issues)}`);
    return 1;
  }
  const payload = verified.value.payload;
  const platform = typeof options.platform === 'string' ? options.platform : undefined;
  const packs = platform
    ? payload.packs.filter((entry) => entry.platforms.includes(platform))
    : payload.packs;
  if (options.json) {
    write(
      io,
      JSON.stringify(
        {
          ok: true,
          version: payload.version,
          generatedAt: payload.generatedAt,
          keyId: document.signature.keyId,
          packs,
        },
        null,
        2,
      ),
    );
  } else {
    write(
      io,
      `OK catalog v${payload.version} (${packs.length}/${payload.packs.length} packs, keyId=${document.signature.keyId})`,
    );
    for (const entry of packs) {
      write(
        io,
        `  ${entry.id}@${entry.version} [${entry.platforms.join(',')}] ${entry.sizeBytes}B ${entry.url}`,
      );
    }
  }
  return 0;
}

export async function main(
  argv,
  io = { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s) },
) {
  const { positional, options } = parseArgs(argv);
  const command = positional.shift();
  if (!command || command === 'help' || options.help) {
    io.stdout(HELP);
    return 0;
  }
  if (command === '--version' || options.version) {
    io.stdout('nini-game 0.1.0\n');
    return 0;
  }
  try {
    switch (command) {
      case 'keygen':
        return await cmdKeygen(positional, options, io);
      case 'validate':
        return await cmdValidate(positional, options, io);
      case 'sign':
        return await cmdSign(positional, options, io);
      case 'publish':
        return await cmdPublish(positional, options, io);
      case 'catalog':
        return await cmdCatalog(positional, options, io);
      default:
        writeErr(io, `unknown command: ${command}\n\n${HELP}`);
        return 2;
    }
  } catch (error) {
    writeErr(io, `error: ${error?.message ?? String(error)}`);
    return 2;
  }
}
