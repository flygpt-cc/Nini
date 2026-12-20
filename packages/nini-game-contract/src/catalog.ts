/**
 * `nge.catalog/1` — the signed list of published visual packs (design §6.1).
 */

import { utf8ByteLength } from './canonical';
import { isValidSha256Hex, verifyDocument, type SignedDocument, type TrustedKeys } from './crypto';
import { DSL, ID_PATTERN, PACK_LIMITS, PLATFORMS, VERSION_PATTERN, type Platform } from './limits';
import { issue, isPlainObject, type Issue, type ValidationResult } from './result';

export interface CatalogPackEntry {
  id: string;
  version: string;
  /** SHA-256 of the manifest (content address of the pack). */
  packHash: string;
  sizeBytes: number;
  platforms: Platform[];
  /** Absolute https URL to the `.ngepack` object (or pack directory prefix). */
  url: string;
  title?: string;
  kind?: 'visual' | 'text';
  keyId?: string;
}

export interface CatalogDocument {
  dsl: typeof DSL.catalog;
  version: number;
  generatedAt: string;
  ttlSeconds: number;
  packs: CatalogPackEntry[];
}

export type SignedCatalogDocument = SignedDocument<CatalogDocument>;

export function validateCatalogDocument(
  raw: unknown,
  options: { now?: number } = {},
): ValidationResult<CatalogDocument> {
  const issues: Issue[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [issue('catalog', 'catalog must be an object')] };
  }
  if (raw.dsl !== DSL.catalog) issues.push(issue('dsl', `expected ${DSL.catalog}`, 'bad_dsl'));
  if (
    typeof raw.version !== 'number' ||
    !Number.isInteger(raw.version) ||
    raw.version < 0
  ) {
    issues.push(issue('version', 'version must be a non-negative integer'));
  }
  const generatedMs = typeof raw.generatedAt === 'string' ? Date.parse(raw.generatedAt) : Number.NaN;
  if (typeof raw.generatedAt !== 'string' || Number.isNaN(generatedMs)) {
    issues.push(issue('generatedAt', 'generatedAt must be an ISO timestamp'));
  }
  if (
    typeof raw.ttlSeconds !== 'number' ||
    !Number.isFinite(raw.ttlSeconds) ||
    raw.ttlSeconds <= 0 ||
    raw.ttlSeconds > 30 * 24 * 3600
  ) {
    issues.push(issue('ttlSeconds', 'ttlSeconds must be in (0, 30 days]'));
  }
  const packs: CatalogPackEntry[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(raw.packs)) {
    issues.push(issue('packs', 'packs must be an array'));
  } else {
    if (raw.packs.length > PACK_LIMITS.maxCatalogEntries) {
      issues.push(issue('packs', `too many entries (max ${PACK_LIMITS.maxCatalogEntries})`, 'too_many_entries'));
    }
    raw.packs.forEach((entry, index) => {
      const at = `packs[${index}]`;
      if (!isPlainObject(entry)) {
        issues.push(issue(at, 'entry must be an object'));
        return;
      }
      if (typeof entry.id !== 'string' || !ID_PATTERN.test(entry.id) || entry.id.length > PACK_LIMITS.maxIdLength) {
        issues.push(issue(`${at}.id`, 'invalid pack id'));
      } else if (seen.has(entry.id)) {
        issues.push(issue(`${at}.id`, `duplicate pack id ${entry.id}`, 'duplicate_id'));
      } else {
        seen.add(entry.id);
      }
      if (typeof entry.version !== 'string' || !VERSION_PATTERN.test(entry.version)) {
        issues.push(issue(`${at}.version`, 'version must be semver x.y.z'));
      }
      if (!isValidSha256Hex(entry.packHash)) {
        issues.push(issue(`${at}.packHash`, 'packHash must be 64 lowercase hex chars'));
      }
      if (
        typeof entry.sizeBytes !== 'number' ||
        !Number.isInteger(entry.sizeBytes) ||
        entry.sizeBytes < 0
      ) {
        issues.push(issue(`${at}.sizeBytes`, 'sizeBytes must be a non-negative integer'));
      }
      if (
        !Array.isArray(entry.platforms) ||
        entry.platforms.length === 0 ||
        !entry.platforms.every((item) => PLATFORMS.includes(item as Platform))
      ) {
        issues.push(issue(`${at}.platforms`, `platforms must be a non-empty subset of ${PLATFORMS.join('|')}`));
      }
      if (typeof entry.url !== 'string' || entry.url.length === 0 || entry.url.length > 512) {
        issues.push(issue(`${at}.url`, 'url must be a non-empty string (≤512 chars)'));
      } else if (!/^https?:\/\//.test(entry.url) && !entry.url.startsWith('/games/')) {
        issues.push(issue(`${at}.url`, 'url must be https:// (or /games/ relative)', 'bad_url'));
      } else if (entry.url.includes('..')) {
        issues.push(issue(`${at}.url`, 'url must not contain ..', 'bad_url'));
      }
      if (entry.title !== undefined && (typeof entry.title !== 'string' || entry.title.length > 120)) {
        issues.push(issue(`${at}.title`, 'title must be ≤120 chars'));
      }
      if (entry.kind !== undefined && entry.kind !== 'visual' && entry.kind !== 'text') {
        issues.push(issue(`${at}.kind`, 'kind must be visual|text'));
      }
      if (entry.keyId !== undefined && (typeof entry.keyId !== 'string' || !/^[0-9a-f]{16}$/.test(entry.keyId))) {
        issues.push(issue(`${at}.keyId`, 'keyId must be 16 lowercase hex chars'));
      }
      packs.push({
        id: entry.id as string,
        version: entry.version as string,
        packHash: entry.packHash as string,
        sizeBytes: entry.sizeBytes as number,
        platforms: Array.isArray(entry.platforms) ? (entry.platforms as Platform[]) : [],
        url: entry.url as string,
        ...(entry.title !== undefined ? { title: entry.title as string } : {}),
        ...(entry.kind !== undefined ? { kind: entry.kind as 'visual' | 'text' } : {}),
        ...(entry.keyId !== undefined ? { keyId: entry.keyId as string } : {}),
      });
    });
  }
  try {
    if (utf8ByteLength(JSON.stringify(raw)) > PACK_LIMITS.maxCatalogBytes) {
      issues.push(issue('catalog', `catalog exceeds ${PACK_LIMITS.maxCatalogBytes} bytes`, 'too_large'));
    }
  } catch {
    issues.push(issue('catalog', 'catalog is not serialisable'));
  }
  if (issues.length === 0 && options.now !== undefined) {
    const expires = Date.parse(raw.generatedAt as string) + (raw.ttlSeconds as number) * 1000;
    if (expires <= options.now) issues.push(issue('ttlSeconds', 'catalog TTL expired', 'expired'));
  }
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    issues: [],
    value: {
      dsl: DSL.catalog,
      version: raw.version as number,
      generatedAt: raw.generatedAt as string,
      ttlSeconds: raw.ttlSeconds as number,
      packs,
    },
  };
}

export function verifyCatalogDocument(
  document: unknown,
  keys: TrustedKeys,
  options: { now?: number } = {},
): ValidationResult<SignedCatalogDocument> {
  const signatureCheck = verifyDocument<CatalogDocument>(document, keys);
  if (!signatureCheck.ok || !signatureCheck.value) return { ok: false, issues: signatureCheck.issues };
  const payloadCheck = validateCatalogDocument(signatureCheck.value.payload, options);
  if (!payloadCheck.ok || !payloadCheck.value) return { ok: false, issues: payloadCheck.issues };
  return {
    ok: true,
    issues: [],
    value: { payload: payloadCheck.value, signature: signatureCheck.value.signature },
  };
}

export function findCatalogEntry(
  doc: CatalogDocument,
  id: string,
  platform?: Platform,
): CatalogPackEntry | undefined {
  return doc.packs.find(
    (entry) => entry.id === id && (platform === undefined || entry.platforms.includes(platform)),
  );
}
