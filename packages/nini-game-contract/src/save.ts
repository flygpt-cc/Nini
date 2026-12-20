/**
 * `nge.save/1` and `nge.replay/1` — versioned saves and the replay hash chain
 * (design §6.3).
 *
 *   save hash   = sha256(canonicalJson(save without `hash`))
 *   replay hash = sha256(prevHash + canonicalJson({ tick, input, stateHash }))
 *
 * `prevHash` starts at `replay.initialHash` (defaults to 64 zeros). Tampering
 * with any entry breaks every later hash, and `verifyReplay` reports the first
 * broken index instead of silently accepting the log.
 */

import { canonicalJson, utf8ByteLength } from './canonical';
import { isValidSha256Hex, sha256Hex } from './crypto';
import { DSL, PACK_LIMITS, SAVE_LIMITS, VERSION_PATTERN } from './limits';
import { issue, isPlainObject, type Issue, type ValidationResult } from './result';

export const ZERO_HASH = '0'.repeat(64);

export interface SaveDocument {
  dsl: typeof DSL.save;
  engineVersion: string;
  packId: string;
  packVersion: string;
  packHash: string;
  seed: number;
  tick: number;
  createdAt: string;
  snapshot: unknown;
  parentHash?: string;
  hash: string;
}

export type SaveBody = Omit<SaveDocument, 'hash'>;

export function computeSaveHash(body: SaveBody): string {
  return sha256Hex(canonicalJson(body));
}

export interface SaveInput {
  engineVersion: string;
  packId: string;
  packVersion: string;
  packHash: string;
  seed: number;
  tick: number;
  createdAt?: string;
  snapshot: unknown;
  parentHash?: string;
}

export function createSave(input: SaveInput): SaveDocument {
  const body: SaveBody = {
    dsl: DSL.save,
    engineVersion: input.engineVersion,
    packId: input.packId,
    packVersion: input.packVersion,
    packHash: input.packHash,
    seed: input.seed,
    tick: input.tick,
    createdAt: input.createdAt ?? new Date(0).toISOString(),
    snapshot: input.snapshot,
    ...(input.parentHash !== undefined ? { parentHash: input.parentHash } : {}),
  };
  return { ...body, hash: computeSaveHash(body) };
}

export function validateSaveDocument(raw: unknown): ValidationResult<SaveDocument> {
  const issues: Issue[] = [];
  if (!isPlainObject(raw)) return { ok: false, issues: [issue('save', 'save must be an object')] };
  if (raw.dsl !== DSL.save) issues.push(issue('dsl', `expected ${DSL.save}`, 'bad_dsl'));
  if (typeof raw.engineVersion !== 'string' || !VERSION_PATTERN.test(raw.engineVersion)) {
    issues.push(issue('engineVersion', 'engineVersion must be semver x.y.z'));
  }
  if (typeof raw.packId !== 'string' || raw.packId.length === 0 || raw.packId.length > 64) {
    issues.push(issue('packId', 'packId must be a non-empty string'));
  }
  if (typeof raw.packVersion !== 'string' || raw.packVersion.length === 0) {
    issues.push(issue('packVersion', 'packVersion must be a non-empty string'));
  }
  if (!isValidSha256Hex(raw.packHash)) issues.push(issue('packHash', 'packHash must be 64 hex chars'));
  if (typeof raw.seed !== 'number' || !Number.isInteger(raw.seed)) {
    issues.push(issue('seed', 'seed must be an integer'));
  }
  if (
    typeof raw.tick !== 'number' ||
    !Number.isInteger(raw.tick) ||
    raw.tick < 0 ||
    raw.tick > SAVE_LIMITS.maxTick
  ) {
    issues.push(issue('tick', 'tick must be a non-negative integer'));
  }
  if (typeof raw.createdAt !== 'string' || Number.isNaN(Date.parse(raw.createdAt))) {
    issues.push(issue('createdAt', 'createdAt must be an ISO timestamp'));
  }
  if (!('snapshot' in raw)) issues.push(issue('snapshot', 'snapshot is required'));
  if (raw.parentHash !== undefined && !isValidSha256Hex(raw.parentHash)) {
    issues.push(issue('parentHash', 'parentHash must be 64 hex chars'));
  }
  if (!isValidSha256Hex(raw.hash)) issues.push(issue('hash', 'hash must be 64 hex chars'));
  let size = 0;
  try {
    size = utf8ByteLength(JSON.stringify(raw));
  } catch {
    issues.push(issue('save', 'save is not serialisable'));
  }
  if (size > SAVE_LIMITS.maxSnapshotBytes + 4096) {
    issues.push(issue('save', 'save exceeds size limit', 'too_large'));
  }
  if (issues.length > 0) return { ok: false, issues };
  const document = raw as unknown as SaveDocument;
  const { hash: _hash, ...body } = document;
  const expected = computeSaveHash(body);
  if (expected !== document.hash) {
    issues.push(issue('hash', `save hash mismatch (expected ${expected})`, 'hash_mismatch'));
    return { ok: false, issues };
  }
  return { ok: true, issues: [], value: document };
}

export interface SaveCompatibility {
  compatible: boolean;
  requiresMigration: boolean;
  reasons: string[];
}

export function checkSaveCompatibility(
  save: SaveDocument,
  current: { packHash?: string; packVersion?: string; engineVersion?: string },
): SaveCompatibility {
  const reasons: string[] = [];
  let requiresMigration = false;
  if (current.packHash && current.packHash !== save.packHash) {
    reasons.push('pack_hash_mismatch');
  }
  if (current.packVersion && current.packVersion !== save.packVersion) {
    reasons.push('pack_version_mismatch');
    requiresMigration = true;
  }
  if (current.engineVersion && current.engineVersion !== save.engineVersion) {
    reasons.push('engine_version_mismatch');
    requiresMigration = true;
  }
  return { compatible: reasons.length === 0, requiresMigration, reasons };
}

export function verifySave(
  raw: unknown,
  options: {
    packHash?: string;
    packVersion?: string;
    engineVersion?: string;
    expectCompatible?: boolean;
  } = {},
): ValidationResult<SaveDocument> {
  const checked = validateSaveDocument(raw);
  if (!checked.ok || !checked.value) return { ok: false, issues: checked.issues };
  const compat = checkSaveCompatibility(checked.value, options);
  if (options.expectCompatible !== false && !compat.compatible) {
    return {
      ok: false,
      issues: compat.reasons.map((reason) =>
        issue('save', `save is incompatible with current pack/engine: ${reason}`, reason),
      ),
    };
  }
  return { ok: true, issues: [], value: checked.value };
}

/** Verify chained saves (each `parentHash` points at the previous `hash`). */
export function verifySaveChain(chain: readonly unknown[]): ValidationResult<SaveDocument[]> {
  const issues: Issue[] = [];
  const checked: SaveDocument[] = [];
  for (let i = 0; i < chain.length; i += 1) {
    const result = validateSaveDocument(chain[i]);
    if (!result.ok || !result.value) {
      issues.push(
        ...result.issues.map((item) => ({
          ...item,
          path: `chain[${i}].${item.path}`,
        })),
      );
      continue;
    }
    const save = result.value;
    if (i > 0 && checked[i - 1]) {
      const prev = checked[i - 1];
      if (!save.parentHash) {
        issues.push(issue(`chain[${i}].parentHash`, 'chained save is missing parentHash', 'chain_broken'));
      } else if (save.parentHash !== prev.hash) {
        issues.push(issue(`chain[${i}].parentHash`, 'parentHash does not match previous save', 'chain_broken'));
      }
      if (
        save.packId !== prev.packId ||
        save.packHash !== prev.packHash ||
        save.seed !== prev.seed
      ) {
        issues.push(issue(`chain[${i}]`, 'save chain mixes packs or seeds', 'chain_mismatch'));
      }
      if (save.tick < prev.tick) {
        issues.push(issue(`chain[${i}].tick`, 'tick moved backwards', 'tick_regression'));
      }
    }
    checked.push(save);
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, issues: [], value: checked };
}

export interface ReplayEntry {
  tick: number;
  input: unknown;
  stateHash: string;
  hash: string;
}

export type ReplayEntryBody = Omit<ReplayEntry, 'hash'>;

export interface ReplayDocument {
  dsl: typeof DSL.replay;
  engineVersion: string;
  packId: string;
  packVersion: string;
  packHash: string;
  seed: number;
  initialHash: string;
  entries: ReplayEntry[];
}

export function replayEntryHash(prevHash: string, body: ReplayEntryBody): string {
  return sha256Hex(
    `${prevHash}${canonicalJson({ tick: body.tick, input: body.input, stateHash: body.stateHash })}`,
  );
}

export interface ReplayInput {
  engineVersion: string;
  packId: string;
  packVersion: string;
  packHash: string;
  seed: number;
  initialHash?: string;
}

export function createReplay(input: ReplayInput): ReplayDocument {
  return {
    dsl: DSL.replay,
    engineVersion: input.engineVersion,
    packId: input.packId,
    packVersion: input.packVersion,
    packHash: input.packHash,
    seed: input.seed,
    initialHash: input.initialHash ?? ZERO_HASH,
    entries: [],
  };
}

export function replayTipHash(replay: ReplayDocument): string {
  return replay.entries.length === 0
    ? replay.initialHash
    : replay.entries[replay.entries.length - 1].hash;
}

export function appendReplayEntry(
  replay: ReplayDocument,
  entry: { tick: number; input: unknown; stateHash: string },
): ReplayDocument {
  const prevHash = replayTipHash(replay);
  const body: ReplayEntryBody = {
    tick: entry.tick,
    input: entry.input,
    stateHash: entry.stateHash,
  };
  const hash = replayEntryHash(prevHash, body);
  return {
    ...replay,
    entries: [...replay.entries, { ...body, hash }],
  };
}

export function validateReplayDocument(
  raw: unknown,
  options: {
    packHash?: string;
    packVersion?: string;
    engineVersion?: string;
    expectCompatible?: boolean;
  } = {},
): ValidationResult<ReplayDocument> {
  const issues: Issue[] = [];
  if (!isPlainObject(raw)) return { ok: false, issues: [issue('replay', 'replay must be an object')] };
  if (raw.dsl !== DSL.replay) issues.push(issue('dsl', `expected ${DSL.replay}`, 'bad_dsl'));
  if (typeof raw.engineVersion !== 'string' || !VERSION_PATTERN.test(raw.engineVersion)) {
    issues.push(issue('engineVersion', 'engineVersion must be semver x.y.z'));
  }
  if (typeof raw.packId !== 'string' || raw.packId.length === 0 || raw.packId.length > 64) {
    issues.push(issue('packId', 'packId must be a non-empty string'));
  }
  if (typeof raw.packVersion !== 'string' || raw.packVersion.length === 0) {
    issues.push(issue('packVersion', 'packVersion must be a non-empty string'));
  }
  if (!isValidSha256Hex(raw.packHash)) issues.push(issue('packHash', 'packHash must be 64 hex chars'));
  if (typeof raw.seed !== 'number' || !Number.isInteger(raw.seed)) {
    issues.push(issue('seed', 'seed must be an integer'));
  }
  if (!isValidSha256Hex(raw.initialHash)) {
    issues.push(issue('initialHash', 'initialHash must be 64 hex chars', 'bad_initial_hash'));
  }
  if (options.packHash && raw.packHash !== options.packHash) {
    issues.push(issue('packHash', 'replay packHash does not match pack', 'pack_hash_mismatch'));
  }
  if (options.packVersion && raw.packVersion !== options.packVersion) {
    issues.push(issue('packVersion', 'replay packVersion does not match pack', 'pack_version_mismatch'));
  }
  if (options.engineVersion && raw.engineVersion !== options.engineVersion) {
    issues.push(issue('engineVersion', 'replay engineVersion does not match engine', 'engine_version_mismatch'));
  }
  if (!Array.isArray(raw.entries)) {
    issues.push(issue('entries', 'entries must be an array'));
    return { ok: false, issues };
  }
  if (raw.entries.length > PACK_LIMITS.maxReplayEntries) {
    issues.push(issue('entries', 'too many replay entries', 'too_many_entries'));
  }
  let prevHash = typeof raw.initialHash === 'string' ? raw.initialHash : ZERO_HASH;
  let lastTick = -1;
  const entries: ReplayEntry[] = [];
  raw.entries.forEach((entry, index) => {
    const at = `entries[${index}]`;
    if (!isPlainObject(entry)) {
      issues.push(issue(at, 'entry must be an object'));
      return;
    }
    if (
      typeof entry.tick !== 'number' ||
      !Number.isInteger(entry.tick) ||
      entry.tick < 0 ||
      entry.tick > SAVE_LIMITS.maxTick
    ) {
      issues.push(issue(`${at}.tick`, 'tick must be a non-negative integer'));
    } else if (entry.tick <= lastTick && lastTick >= 0) {
      issues.push(issue(`${at}.tick`, 'tick must strictly increase', 'tick_regression'));
    } else {
      lastTick = entry.tick as number;
    }
    if (!isValidSha256Hex(entry.stateHash)) {
      issues.push(issue(`${at}.stateHash`, 'stateHash must be 64 hex chars'));
    }
    if (!isValidSha256Hex(entry.hash)) {
      issues.push(issue(`${at}.hash`, 'hash must be 64 hex chars'));
    } else if (
      typeof entry.tick === 'number' &&
      typeof entry.stateHash === 'string'
    ) {
      const expected = replayEntryHash(prevHash, {
        tick: entry.tick as number,
        input: entry.input,
        stateHash: entry.stateHash as string,
      });
      if (expected !== entry.hash) {
        issues.push(issue(`${at}.hash`, 'replay hash chain broken', 'hash_mismatch'));
      } else {
        prevHash = entry.hash as string;
      }
    }
    entries.push({
      tick: entry.tick as number,
      input: entry.input,
      stateHash: entry.stateHash as string,
      hash: entry.hash as string,
    });
  });
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    issues: [],
    value: {
      dsl: DSL.replay,
      engineVersion: raw.engineVersion as string,
      packId: raw.packId as string,
      packVersion: raw.packVersion as string,
      packHash: raw.packHash as string,
      seed: raw.seed as number,
      initialHash: raw.initialHash as string,
      entries,
    },
  };
}

export function verifyReplay(
  raw: unknown,
  options: {
    packHash?: string;
    packVersion?: string;
    engineVersion?: string;
  } = {},
): ValidationResult<ReplayDocument> {
  return validateReplayDocument(raw, options);
}
