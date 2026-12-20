/**
 * `nge.config/1` — signed remote config with TTL, rollout, kill switch,
 * layered merge and last-known-good fallback (design §6.2).
 *
 * Layering (lowest → highest):
 *   1. `configSchema` defaults + `configDefaults` (inside the pack)
 *   2. remote-config entries that target the device (rollout / cohort / percent)
 *   3. local debug overrides
 *
 * Only keys declared in `configSchema` can be changed; anything else is skipped
 * with a warning. A failed signature / expired / malformed document never
 * blocks startup: callers keep `lastKnownGood` (or pack defaults).
 */

import { canonicalJson, isJsonValue, utf8ByteLength } from './canonical';
import { sha256Hex, verifyDocument, type SignedDocument, type TrustedKeys } from './crypto';
import {
  CONFIG_KEY_PATTERN,
  CONFIG_LIMITS,
  DSL,
  PACK_LIMITS,
} from './limits';
import { issue, isPlainObject, type Issue, type ValidationResult } from './result';
import {
  configValueError,
  validateConfigDefaults,
  validateConfigSchema,
  type ConfigSchema,
} from './schema';

export interface RolloutRule {
  /** 0–100. 0 never matches, 100 always matches (still cohort-filtered). */
  percent: number;
  cohorts?: string[];
  salt?: string;
}

export interface ConfigEntry {
  key: string;
  value: unknown;
  /** Undefined / `'*'` targets every pack. */
  packId?: string;
  rollout?: RolloutRule;
}

export interface KillSwitch {
  global?: boolean;
  packs?: string[];
  reason?: string;
}

export interface ConfigDocument {
  dsl: typeof DSL.config;
  version: number;
  issuedAt: string;
  ttlSeconds: number;
  killSwitch?: KillSwitch;
  entries: ConfigEntry[];
}

export type SignedConfigDocument = SignedDocument<ConfigDocument>;

export interface ConfigContext {
  deviceHash?: string;
  cohort?: string;
}

export type ConfigSource = 'schema-default' | 'pack-default' | 'remote' | 'local';

export interface ConfigWarning {
  key?: string;
  code: string;
  message: string;
}

export interface ResolvedConfig {
  ok: boolean;
  killed: boolean;
  killReason?: string;
  values: Record<string, unknown>;
  sources: Record<string, ConfigSource>;
  warnings: ConfigWarning[];
}

export interface LiveConfigState {
  active?: SignedConfigDocument;
  lastKnownGood?: SignedConfigDocument;
  lastGoodAt?: string;
  lastAttemptAt?: string;
  lastError?: string;
}

export function createLiveConfigState(): LiveConfigState {
  return {};
}

function validateRollout(raw: unknown, at: string, issues: Issue[]): void {
  if (!isPlainObject(raw)) {
    issues.push(issue(at, 'rollout must be an object'));
    return;
  }
  if (
    typeof raw.percent !== 'number' ||
    !Number.isFinite(raw.percent) ||
    raw.percent < 0 ||
    raw.percent > 100
  ) {
    issues.push(issue(`${at}.percent`, 'percent must be a number in [0, 100]'));
  }
  if (raw.cohorts !== undefined) {
    if (
      !Array.isArray(raw.cohorts) ||
      raw.cohorts.length > CONFIG_LIMITS.maxCohorts ||
      !raw.cohorts.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 64)
    ) {
      issues.push(issue(`${at}.cohorts`, `cohorts must be ≤${CONFIG_LIMITS.maxCohorts} non-empty strings`));
    }
  }
  if (raw.salt !== undefined && (typeof raw.salt !== 'string' || raw.salt.length > 64)) {
    issues.push(issue(`${at}.salt`, 'salt must be a string (≤64 chars)'));
  }
}

function validateKillSwitch(raw: unknown, issues: Issue[]): void {
  if (!isPlainObject(raw)) {
    issues.push(issue('killSwitch', 'killSwitch must be an object'));
    return;
  }
  if (raw.global !== undefined && typeof raw.global !== 'boolean') {
    issues.push(issue('killSwitch.global', 'global must be boolean'));
  }
  if (raw.packs !== undefined) {
    if (
      !Array.isArray(raw.packs) ||
      raw.packs.length > 256 ||
      !raw.packs.every((item) => typeof item === 'string' && item.length <= 64)
    ) {
      issues.push(issue('killSwitch.packs', 'packs must be a list of pack ids'));
    }
  }
  if (raw.reason !== undefined && (typeof raw.reason !== 'string' || raw.reason.length > 256)) {
    issues.push(issue('killSwitch.reason', 'reason must be ≤256 chars'));
  }
}

export function validateConfigDocument(
  raw: unknown,
  options: { now?: number } = {},
): ValidationResult<ConfigDocument> {
  const issues: Issue[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [issue('config', 'configuration must be an object')] };
  }
  if (raw.dsl !== DSL.config) {
    issues.push(issue('dsl', `expected ${DSL.config}`, 'bad_dsl'));
  }
  if (
    typeof raw.version !== 'number' ||
    !Number.isInteger(raw.version) ||
    raw.version < 0 ||
    raw.version > CONFIG_LIMITS.maxVersion
  ) {
    issues.push(issue('version', 'version must be a non-negative integer', 'bad_version'));
  }
  const issuedMs = typeof raw.issuedAt === 'string' ? Date.parse(raw.issuedAt) : Number.NaN;
  if (typeof raw.issuedAt !== 'string' || Number.isNaN(issuedMs)) {
    issues.push(issue('issuedAt', 'issuedAt must be an ISO timestamp'));
  }
  if (
    typeof raw.ttlSeconds !== 'number' ||
    !Number.isFinite(raw.ttlSeconds) ||
    raw.ttlSeconds <= 0 ||
    raw.ttlSeconds > CONFIG_LIMITS.maxTtlSeconds
  ) {
    issues.push(
      issue('ttlSeconds', `ttlSeconds must be in (0, ${CONFIG_LIMITS.maxTtlSeconds}]`, 'bad_ttl'),
    );
  }
  if (raw.killSwitch !== undefined) validateKillSwitch(raw.killSwitch, issues);

  const entries: ConfigEntry[] = [];
  if (!Array.isArray(raw.entries)) {
    issues.push(issue('entries', 'entries must be an array'));
  } else {
    if (raw.entries.length > CONFIG_LIMITS.maxEntries) {
      issues.push(
        issue('entries', `entries ${raw.entries.length} exceed ${CONFIG_LIMITS.maxEntries}`, 'too_many_entries'),
      );
    }
    raw.entries.forEach((entry, index) => {
      const at = `entries[${index}]`;
      if (!isPlainObject(entry)) {
        issues.push(issue(at, 'entry must be an object'));
        return;
      }
      if (typeof entry.key !== 'string' || !CONFIG_KEY_PATTERN.test(entry.key) || entry.key.length > 64) {
        issues.push(issue(`${at}.key`, 'invalid config key'));
      }
      if (!isJsonValue(entry.value)) {
        issues.push(issue(`${at}.value`, 'value must be valid JSON', 'bad_value'));
      }
      if (
        entry.packId !== undefined &&
        entry.packId !== '*' &&
        (typeof entry.packId !== 'string' || entry.packId.length > PACK_LIMITS.maxIdLength)
      ) {
        issues.push(issue(`${at}.packId`, 'packId must be a pack id or "*"'));
      }
      if (entry.rollout !== undefined) validateRollout(entry.rollout, `${at}.rollout`, issues);
      // A huge single entry is a cheap DoS; bound it.
      try {
        const size = utf8ByteLength(canonicalJson(entry));
        if (size > PACK_LIMITS.maxConfigDocumentBytes / 4) {
          issues.push(issue(at, 'entry is too large', 'too_large'));
        }
      } catch {
        issues.push(issue(`${at}.value`, 'value is not canonical JSON', 'bad_value'));
      }
      entries.push({
        key: entry.key as string,
        value: entry.value,
        ...(entry.packId !== undefined ? { packId: entry.packId as string } : {}),
        ...(entry.rollout !== undefined ? { rollout: entry.rollout as RolloutRule } : {}),
      });
    });
  }

  let documentSize = 0;
  try {
    documentSize = utf8ByteLength(canonicalJson(raw));
  } catch {
    issues.push(issue('config', 'configuration is not serialisable'));
  }
  if (documentSize > PACK_LIMITS.maxConfigDocumentBytes) {
    issues.push(issue('config', `configuration exceeds ${PACK_LIMITS.maxConfigDocumentBytes} bytes`, 'too_large'));
  }

  if (issues.length === 0 && options.now !== undefined && typeof raw.issuedAt === 'string' && typeof raw.ttlSeconds === 'number') {
    const expires = Date.parse(raw.issuedAt) + raw.ttlSeconds * 1000;
    if (expires <= options.now) {
      issues.push(issue('ttlSeconds', 'configuration TTL has expired', 'expired'));
    } else if (Date.parse(raw.issuedAt) > options.now + 5 * 60_000) {
      issues.push(issue('issuedAt', 'issuedAt is in the future', 'not_yet_valid'));
    }
  }

  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    issues: [],
    value: {
      dsl: DSL.config,
      version: raw.version as number,
      issuedAt: raw.issuedAt as string,
      ttlSeconds: raw.ttlSeconds as number,
      ...(raw.killSwitch !== undefined ? { killSwitch: raw.killSwitch as KillSwitch } : {}),
      entries,
    },
  };
}

export function isConfigExpired(doc: ConfigDocument, now: number): boolean {
  return Date.parse(doc.issuedAt) + doc.ttlSeconds * 1000 <= now;
}

export function verifyConfigDocument(
  document: unknown,
  keys: TrustedKeys,
  options: { now?: number } = {},
): ValidationResult<SignedConfigDocument> {
  const signatureCheck = verifyDocument<ConfigDocument>(document, keys);
  if (!signatureCheck.ok || !signatureCheck.value) {
    return { ok: false, issues: signatureCheck.issues };
  }
  const payloadCheck = validateConfigDocument(signatureCheck.value.payload, options);
  if (!payloadCheck.ok || !payloadCheck.value) {
    return { ok: false, issues: payloadCheck.issues };
  }
  return {
    ok: true,
    issues: [],
    value: { payload: payloadCheck.value, signature: signatureCheck.value.signature },
  };
}

/** Deterministic 0–99.99 bucket for a device hash, salted. */
export function rolloutBucket(deviceHash: string, salt = ''): number {
  const digest = sha256Hex(`${salt}:${deviceHash}`);
  const top = parseInt(digest.slice(0, 8), 16);
  return (top % 10_000) / 100;
}

export function matchesRollout(rule: RolloutRule | undefined, context: ConfigContext): boolean {
  if (!rule) return true;
  if (rule.cohorts && rule.cohorts.length > 0) {
    if (!context.cohort || !rule.cohorts.includes(context.cohort)) return false;
  }
  if (rule.percent >= 100) return true;
  if (rule.percent <= 0) return false;
  if (!context.deviceHash) return false; // fail closed without a device hash
  return rolloutBucket(context.deviceHash, rule.salt ?? '') < rule.percent;
}

export function isKilled(doc: ConfigDocument | undefined, packId: string): { killed: boolean; reason?: string } {
  if (!doc?.killSwitch) return { killed: false };
  if (doc.killSwitch.global) {
    return { killed: true, reason: doc.killSwitch.reason ?? 'global kill switch' };
  }
  if (Array.isArray(doc.killSwitch.packs) && doc.killSwitch.packs.includes(packId)) {
    return { killed: true, reason: doc.killSwitch.reason ?? `kill switch for ${packId}` };
  }
  return { killed: false };
}

export interface ResolveConfigInput {
  packId: string;
  schema?: ConfigSchema;
  packDefaults?: Record<string, unknown>;
  remote?: ConfigDocument;
  localOverrides?: Record<string, unknown>;
  context?: ConfigContext;
}

export function resolveConfig(input: ResolveConfigInput): ResolvedConfig {
  const warnings: ConfigWarning[] = [];
  const values: Record<string, unknown> = {};
  const sources: Record<string, ConfigSource> = {};
  const schemaCheck = validateConfigSchema(input.schema ?? {});
  if (!schemaCheck.ok || !schemaCheck.value) {
    return {
      ok: false,
      killed: false,
      values,
      sources,
      warnings: schemaCheck.issues.map((item) => ({
        key: item.path.replace(/^configSchema\./, ''),
        code: item.code ?? 'bad_schema',
        message: `${item.path}: ${item.message}`,
      })),
    };
  }
  const schema = schemaCheck.value;

  // 1. schema defaults
  for (const [key, decl] of Object.entries(schema)) {
    if (decl.default !== undefined) {
      values[key] = decl.default;
      sources[key] = 'schema-default';
    }
  }

  // 2. pack defaults
  if (input.packDefaults !== undefined) {
    const checked = validateConfigDefaults(schema, input.packDefaults);
    for (const item of checked.issues) {
      warnings.push({
        key: item.path.replace(/^configDefaults\./, ''),
        code: item.code ?? 'invalid_value',
        message: `${item.path}: ${item.message}`,
      });
    }
    for (const [key, value] of Object.entries(checked.value)) {
      values[key] = value;
      sources[key] = 'pack-default';
    }
  }

  // 3. remote entries (only if not killed)
  const remote = input.remote;
  const kill = isKilled(remote, input.packId);
  if (remote) {
    const ctx = input.context ?? {};
    for (const [index, entry] of remote.entries.entries()) {
      if (entry.packId && entry.packId !== '*' && entry.packId !== input.packId) continue;
      if (!matchesRollout(entry.rollout, ctx)) continue;
      const decl = schema[entry.key];
      if (!decl) {
        warnings.push({
          key: entry.key,
          code: 'unknown_key',
          message: `remote entry ${index} sets undeclared key ${entry.key}`,
        });
        continue;
      }
      const error = configValueError(decl, entry.value);
      if (error) {
        warnings.push({
          key: entry.key,
          code: 'invalid_value',
          message: `remote entry ${index} (${entry.key}): ${error}`,
        });
        continue;
      }
      values[entry.key] = entry.value;
      sources[entry.key] = 'remote';
    }
  }

  // 4. local debug overrides
  if (input.localOverrides) {
    for (const [key, value] of Object.entries(input.localOverrides)) {
      const decl = schema[key];
      if (!decl) {
        warnings.push({ key, code: 'unknown_key', message: `local override sets undeclared key ${key}` });
        continue;
      }
      const error = configValueError(decl, value);
      if (error) {
        warnings.push({ key, code: 'invalid_value', message: `local override (${key}): ${error}` });
        continue;
      }
      values[key] = value;
      sources[key] = 'local';
    }
  }

  return {
    ok: true,
    killed: kill.killed,
    ...(kill.reason ? { killReason: kill.reason } : {}),
    values,
    sources,
    warnings,
  };
}

export interface ApplyLiveConfigResult {
  state: LiveConfigState;
  applied: boolean;
  reason: 'applied' | 'invalid' | 'stale_version' | 'same_version';
  issues: Issue[];
}

/**
 * Apply a candidate signed config. Invalid / expired / downgraded candidates
 * never replace the current config — the old `active` stays, and `lastKnownGood`
 * remains available if the active later expires while offline.
 */
export function applyLiveConfig(
  state: LiveConfigState,
  candidate: unknown,
  options: { keys: TrustedKeys; now?: number },
): ApplyLiveConfigResult {
  const nowIso = new Date(options.now ?? Date.now()).toISOString();
  const checked = verifyConfigDocument(candidate, options.keys, { now: options.now });
  if (!checked.ok || !checked.value) {
    const next: LiveConfigState = {
      ...state,
      lastAttemptAt: nowIso,
      lastError: checked.issues[0]?.message ?? 'invalid config',
    };
    return { state: next, applied: false, reason: 'invalid', issues: checked.issues };
  }
  const candidateDoc = checked.value.payload;
  if (state.active) {
    const activeVersion = state.active.payload.version;
    if (candidateDoc.version < activeVersion) {
      const next: LiveConfigState = {
        ...state,
        lastAttemptAt: nowIso,
        lastError: `stale config version ${candidateDoc.version} < ${activeVersion}`,
      };
      return {
        state: next,
        applied: false,
        reason: 'stale_version',
        issues: [issue('version', 'config version is older than active', 'stale_version')],
      };
    }
    if (candidateDoc.version === activeVersion) {
      return { state, applied: false, reason: 'same_version', issues: [] };
    }
  }
  const next: LiveConfigState = {
    ...state,
    active: checked.value,
    lastKnownGood: checked.value,
    lastGoodAt: nowIso,
    lastAttemptAt: nowIso,
  };
  delete next.lastError;
  return { state: next, applied: true, reason: 'applied', issues: [] };
}

export interface ActiveConfigResolution {
  document?: ConfigDocument;
  signed?: SignedConfigDocument;
  from: 'active' | 'last-known-good' | 'none';
  stale: boolean;
  reason?: string;
}

/** Never throws: expired active falls back to last-known-good (offline LKG). */
export function resolveActiveConfig(
  state: LiveConfigState,
  now: number,
): ActiveConfigResolution {
  if (state.active) {
    const doc = state.active.payload;
    if (!isConfigExpired(doc, now) && Date.parse(doc.issuedAt) <= now + 5 * 60_000) {
      return {
        document: doc,
        signed: state.active,
        from: 'active',
        stale: false,
      };
    }
    const lkg = state.lastKnownGood;
    if (lkg) {
      return {
        document: lkg.payload,
        signed: lkg,
        from: 'last-known-good',
        stale: true,
        reason: isConfigExpired(doc, now) ? 'expired' : 'not_yet_valid',
      };
    }
    return { from: 'none', stale: true, reason: 'expired' };
  }
  if (state.lastKnownGood) {
    return {
      document: state.lastKnownGood.payload,
      signed: state.lastKnownGood,
      from: 'last-known-good',
      stale: true,
      reason: 'no_active',
    };
  }
  return { from: 'none', stale: false };
}

export function configDocumentDigest(doc: ConfigDocument): string {
  return sha256Hex(canonicalJson(doc));
}
