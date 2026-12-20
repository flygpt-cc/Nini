/**
 * Pack-directory reading + validation + `manifest.sig` sidecar signing.
 *
 * A pack directory is the on-disk `.ngepack` shape:
 *   manifest.json      `nge.pack/1` manifest
 *   manifest.sig       signed envelope `{ payload: { packHash, id, version }, signature }`
 *   ...declared files  (scenes/config/ui/assets)
 *
 * Every file in the directory except `manifest.json` / `manifest.sig` must be
 * declared; symlinks are refused (a symlink can point outside the pack).
 */

import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const SIG_DSL = 'nge.pack-sig/1';
const PKG_CONFIG_DSL = 'nge.pack-config/1';

function walkPackDir(root, dir = root, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      out.push({ path: path.relative(root, full).split(path.sep).join('/'), symlink: true });
      continue;
    }
    if (stat.isDirectory()) {
      walkPackDir(root, full, out);
      continue;
    }
    if (!stat.isFile()) continue;
    const relative = path.relative(root, full).split(path.sep).join('/');
    if (relative === 'manifest.json' || relative === 'manifest.sig') continue;
    out.push({ path: relative, bytes: new Uint8Array(readFileSync(full)), size: stat.size });
  }
  return out;
}

export function readPackDirectory(root) {
  if (!existsSync(root)) {
    return {
      files: [],
      issues: [{ path: 'pack', code: 'not_found', message: `pack directory not found: ${root}` }],
    };
  }
  const stat = lstatSync(root);
  if (!stat.isDirectory()) {
    return {
      files: [],
      issues: [{ path: 'pack', code: 'not_directory', message: `not a directory: ${root}` }],
    };
  }
  const issues = [];
  const files = walkPackDir(root);
  const clean = [];
  for (const file of files) {
    if (file.symlink) {
      issues.push({
        path: file.path,
        code: 'symlink',
        message: 'symlinks are not allowed in a pack directory',
      });
      continue;
    }
    clean.push(file);
  }
  return { files: clean, issues };
}

export function manifestSignaturePayload(contract, manifest) {
  return {
    dsl: SIG_DSL,
    id: manifest.id,
    version: manifest.version,
    packHash: contract.packHash(manifest),
  };
}

export function verifyPackSignature(contract, manifest, sigDocument, trustedKeys) {
  const checked = contract.verifyDocument(sigDocument, trustedKeys);
  if (!checked.ok) return { ok: false, issues: checked.issues };
  const payload = checked.value.payload;
  if (!payload || typeof payload !== 'object' || payload.dsl !== SIG_DSL) {
    return {
      ok: false,
      issues: [
        {
          path: 'manifest.sig',
          code: 'bad_payload',
          message: `signature payload dsl must be ${SIG_DSL}`,
        },
      ],
    };
  }
  const expected = manifestSignaturePayload(contract, manifest);
  if (
    payload.packHash !== expected.packHash ||
    payload.id !== expected.id ||
    payload.version !== expected.version
  ) {
    return {
      ok: false,
      issues: [
        {
          path: 'manifest.sig',
          code: 'signature_mismatch',
          message:
            'manifest.sig payload does not match manifest.json (tampered or stale signature)',
        },
      ],
    };
  }
  return { ok: true, issues: [], signature: checked.value.signature };
}

export function signManifestDocument(contract, manifest, privateKeyPem) {
  return contract.signDocument(manifestSignaturePayload(contract, manifest), privateKeyPem);
}

export function signPackDirectory(contract, root, privateKeyPem) {
  const manifestPath = path.join(root, 'manifest.json');
  if (!existsSync(manifestPath)) throw new Error(`manifest.json not found in ${root}`);
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const checked = contract.validatePack(raw);
  if (!checked.ok || !checked.value) {
    const text = checked.issues.map((item) => `${item.path}: ${item.message}`).join('; ');
    throw new Error(`cannot sign invalid manifest: ${text}`);
  }
  const document = signManifestDocument(contract, checked.value, privateKeyPem);
  writeFileSync(path.join(root, 'manifest.sig'), `${JSON.stringify(document, null, 2)}\n`);
  return { manifest: checked.value, document };
}

function validatePackConfigDocument(contract, manifest, files) {
  const issues = [];
  const configDecl = manifest.files.find((file) => file.kind === 'config');
  if (!configDecl) return issues;
  const bytes = files.find((file) => file.path === configDecl.path)?.bytes;
  if (!bytes) return issues; // missing file reported by validatePackFiles
  let raw;
  try {
    raw = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    issues.push({
      path: configDecl.path,
      code: 'bad_json',
      message: 'pack config is not valid JSON',
    });
    return issues;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    issues.push({
      path: configDecl.path,
      code: 'bad_config',
      message: 'pack config must be an object',
    });
    return issues;
  }
  if (raw.dsl !== PKG_CONFIG_DSL) {
    issues.push({
      path: `${configDecl.path}.dsl`,
      code: 'bad_dsl',
      message: `expected ${PKG_CONFIG_DSL}`,
    });
  }
  if (raw.packId !== manifest.id) {
    issues.push({
      path: `${configDecl.path}.packId`,
      code: 'pack_mismatch',
      message: `packId must be ${manifest.id}`,
    });
  }
  if (raw.version !== manifest.version) {
    issues.push({
      path: `${configDecl.path}.version`,
      code: 'version_mismatch',
      message: `version must be ${manifest.version}`,
    });
  }
  const values = raw.values ?? {};
  if (typeof values !== 'object' || values === null || Array.isArray(values)) {
    issues.push({ path: `${configDecl.path}.values`, message: 'values must be an object' });
    return issues;
  }
  const schema = manifest.configSchema ?? {};
  for (const [key, value] of Object.entries(values)) {
    const decl = schema[key];
    if (!decl) {
      issues.push({
        path: `${configDecl.path}.values.${key}`,
        code: 'unknown_key',
        message: `${key} is not declared in configSchema`,
      });
      continue;
    }
    const error = contract.configValueError(decl, value);
    if (error) {
      issues.push({
        path: `${configDecl.path}.values.${key}`,
        code: 'invalid_value',
        message: `${key}: ${error}`,
      });
    }
  }
  return issues;
}

export function validatePackDirectory(options) {
  const { dir, contract, platform, trustedKeys, requireSignature = false } = options;
  const { files, issues: walkIssues } = readPackDirectory(dir);
  const issues = [...walkIssues];
  if (issues.some((item) => item.code === 'not_found' || item.code === 'not_directory')) {
    return { ok: false, issues, files };
  }
  if (files.length > 2048) {
    issues.push({
      path: 'files',
      code: 'too_many_files',
      message: `pack directory has ${files.length} files`,
    });
  }
  const manifestPath = path.join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    issues.push({
      path: 'manifest.json',
      code: 'missing_file',
      message: 'manifest.json is required',
    });
    return { ok: false, issues, files };
  }
  let manifestRaw;
  try {
    manifestRaw = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    issues.push({
      path: 'manifest.json',
      code: 'bad_json',
      message: `invalid JSON: ${error.message}`,
    });
    return { ok: false, issues, files };
  }
  const manifestCheck = contract.validatePack(manifestRaw, platform ? { platform } : {});
  if (!manifestCheck.ok || !manifestCheck.value) {
    issues.push(...manifestCheck.issues);
    return { ok: false, issues, manifestRaw, files };
  }
  const manifest = manifestCheck.value;
  const actual = contract.filesWithHashes(
    files.map((file) => ({ path: file.path, bytes: file.bytes })),
  );
  const fileCheck = contract.validatePackFiles(manifest, actual);
  if (!fileCheck.ok) issues.push(...fileCheck.issues);

  const configIssues = validatePackConfigDocument(contract, manifest, files);
  issues.push(...configIssues);

  let signatureVerified = false;
  const sigPath = path.join(dir, 'manifest.sig');
  if (existsSync(sigPath)) {
    if (!trustedKeys || trustedKeys.length === 0) {
      issues.push({
        path: 'manifest.sig',
        code: 'no_trusted_keys',
        message: 'manifest.sig present but no --key/--trusted-keys were provided to verify it',
      });
    } else {
      let sigDocument;
      try {
        sigDocument = JSON.parse(readFileSync(sigPath, 'utf8'));
      } catch (error) {
        issues.push({
          path: 'manifest.sig',
          code: 'bad_json',
          message: `invalid JSON: ${error.message}`,
        });
      }
      if (sigDocument !== undefined) {
        const sigCheck = verifyPackSignature(contract, manifest, sigDocument, trustedKeys);
        if (!sigCheck.ok) {
          issues.push(
            ...sigCheck.issues.map((item) => ({ ...item, path: `manifest.sig:${item.path}` })),
          );
        } else {
          signatureVerified = true;
        }
      }
    }
  } else if (requireSignature) {
    issues.push({
      path: 'manifest.sig',
      code: 'missing_signature',
      message: 'pack is not signed (run: nini-game sign <pack> --key <keyfile>)',
    });
  }

  return {
    ok: issues.length === 0,
    issues,
    manifest,
    manifestRaw,
    files,
    signatureVerified,
  };
}
