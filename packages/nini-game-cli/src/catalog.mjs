/** Signed catalog (`nge.catalog/1`) construction + verification for `publish` / `catalog`. */

import { joinKey, publicObjectUrl } from './tos.mjs';

export const CATALOG_DEFAULT_TTL = 24 * 3600;

export function catalogPackUrl({ publicBase, prefix = 'games/', manifest, packHash }) {
  return publicObjectUrl(
    publicBase,
    joinKey(prefix, manifest.id, manifest.version, packHash, 'manifest.json'),
  );
}

export function buildCatalogEntry({
  contract,
  manifest,
  packHash,
  publicBase,
  prefix = 'games/',
  keyId,
}) {
  const url = catalogPackUrl({ publicBase, prefix, manifest, packHash });
  const sizeBytes = manifest.files.reduce((sum, file) => sum + file.size, 0);
  return {
    id: manifest.id,
    version: manifest.version,
    packHash,
    sizeBytes,
    platforms: Object.keys(manifest.platforms),
    url,
    title: manifest.title,
    kind: 'visual',
    ...(keyId ? { keyId } : {}),
  };
}

export function buildSignedCatalog({
  contract,
  existing,
  entry,
  privateKeyPem,
  nowMs = Date.now(),
  ttlSeconds,
  version,
}) {
  const packs = [...(existing?.packs ?? []).filter((item) => item.id !== entry.id), entry].sort(
    (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const payload = {
    dsl: contract.DSL.catalog,
    version:
      version ??
      (existing && typeof existing.version === 'number' ? existing.version + 1 : 1),
    generatedAt: new Date(nowMs).toISOString(),
    ttlSeconds: ttlSeconds ?? existing?.ttlSeconds ?? CATALOG_DEFAULT_TTL,
    packs,
  };
  const signed = contract.signDocument(payload, privateKeyPem);
  return signed;
}

export function verifySignedCatalog(contract, document, trustedKeys, { nowMs } = {}) {
  return contract.verifyCatalogDocument(
    document,
    trustedKeys,
    nowMs !== undefined ? { now: nowMs } : {},
  );
}

export function findCatalogPack(document, id, platform) {
  const payload = document?.payload ?? document;
  if (!payload || !Array.isArray(payload.packs)) return undefined;
  return payload.packs.find(
    (item) => item.id === id && (!platform || item.platforms.includes(platform)),
  );
}
