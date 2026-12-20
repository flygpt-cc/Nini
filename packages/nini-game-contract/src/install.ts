/**
 * Atomic pack install / rollback / last-known-good / GC state machine
 * (design §6.3), pure logic behind a small storage port.
 *
 * Storage layout (paths are relative to the port root):
 *   packs/<id>/<version>/<hash>.json   immutable payload blob
 *   state.json                          the install/lock state
 *   *.tmp                               staging; renamed into place atomically
 *
 * Invariants:
 *   - the payload is fully written and renamed BEFORE `state.json` flips
 *     `active`, so a crash/failure at any step leaves the old active playable;
 *   - `lastKnownGood` only advances after `markHealthy` (did not crash-loop);
 *   - `noteCrash` rolls back to `previous ?? lastKnownGood` after N crashes;
 *   - GC never removes active / previous / lastKnownGood / pending versions
 *     and evicts least-recently-used candidates first.
 */

import { canonicalJson } from './canonical';
import { isValidSha256Hex } from './crypto';
import { DSL, ID_PATTERN, VERSION_PATTERN } from './limits';
import { issue, type Issue } from './result';

export interface InstallStoragePort {
  read(path: string): string | null;
  write(path: string, content: string): void;
  remove(path: string): void;
  /** Immediate children names under `prefix` (prefix ending with `/` or ''). */
  list(prefix: string): string[];
  /** Rename `from` → `to`; replaces an existing `to`. */
  move(from: string, to: string): void;
}

export interface InstalledVersionRecord {
  packId: string;
  version: string;
  hash: string;
  sizeBytes: number;
  payloadPath: string;
  installedAt: string;
  lastUsedAt: string;
}

export interface PackSlotState {
  active: string;
  previous?: string;
  lastKnownGood?: string;
  pending?: string;
  crashCount: number;
  versions: Record<string, InstalledVersionRecord>;
}

export interface InstallState {
  schema: typeof DSL.installState;
  packs: Record<string, PackSlotState>;
}

export interface InstallInput {
  packId: string;
  version: string;
  hash: string;
  sizeBytes: number;
  /** Payload blob text; defaults to a small metadata JSON. */
  payload?: string;
}

export interface InstallResult {
  status: 'installed' | 'already-installed' | 'unchanged';
  active: string;
  previous?: string;
}

export interface CrashResult {
  rolledBack: boolean;
  active: string;
  crashCount: number;
  restoredFrom?: string;
}

export interface GcResult {
  removed: Array<{ packId: string; version: string; hash: string; bytes: number }>;
  freedBytes: number;
  totalBytes: number;
}

export interface InstallManagerOptions {
  now?: () => number;
  maxCrashBeforeRollback?: number;
}

export interface LaunchResult {
  active: string;
  rolledBack: boolean;
  restoredFrom?: string;
}

function versionKey(version: string, hash: string): string {
  return `${version}/${hash}`;
}

function emptyState(): InstallState {
  return { schema: DSL.installState, packs: {} };
}

function payloadPathFor(packId: string, version: string, hash: string): string {
  return `packs/${packId}/${version}/${hash}.json`;
}

function validateInstallInput(input: InstallInput): Issue[] {
  const issues: Issue[] = [];
  if (typeof input.packId !== 'string' || !ID_PATTERN.test(input.packId) || input.packId.length > 64) {
    issues.push(issue('packId', 'packId must be a valid pack id'));
  }
  if (typeof input.version !== 'string' || !VERSION_PATTERN.test(input.version)) {
    issues.push(issue('version', 'version must be semver x.y.z'));
  }
  if (!isValidSha256Hex(input.hash)) issues.push(issue('hash', 'hash must be 64 lowercase hex chars'));
  if (typeof input.sizeBytes !== 'number' || !Number.isInteger(input.sizeBytes) || input.sizeBytes < 0) {
    issues.push(issue('sizeBytes', 'sizeBytes must be a non-negative integer'));
  }
  return issues;
}

export class InstallManager {
  private readonly port: InstallStoragePort;
  private readonly now: () => number;
  private readonly maxCrash: number;

  constructor(port: InstallStoragePort, options: InstallManagerOptions = {}) {
    this.port = port;
    this.now = options.now ?? (() => Date.now());
    this.maxCrash = options.maxCrashBeforeRollback ?? 2;
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }

  loadState(): InstallState {
    const raw = this.port.read('state.json');
    if (!raw) return emptyState();
    try {
      const parsed = JSON.parse(raw) as Partial<InstallState>;
      if (parsed.schema !== DSL.installState || typeof parsed.packs !== 'object' || parsed.packs === null) {
        return emptyState();
      }
      return parsed as InstallState;
    } catch {
      return emptyState();
    }
  }

  private commitState(state: InstallState): void {
    const text = canonicalJson(state);
    const staging = 'state.tmp';
    this.port.write(staging, text);
    this.port.move(staging, 'state.json');
  }

  install(input: InstallInput, options: { makeActive?: boolean } = {}): InstallResult {
    const issues = validateInstallInput(input);
    if (issues.length > 0) {
      throw new Error(`invalid install input: ${issues.map((item) => item.message).join('; ')}`);
    }
    const state = this.loadState();
    const slot: PackSlotState = state.packs[input.packId] ?? {
      active: '',
      crashCount: 0,
      versions: {},
    };
    const key = versionKey(input.version, input.hash);
    const stored = slot.versions[key];
    const makeActive = options.makeActive ?? true;

    if (stored) {
      const changed: string[] = [];
      if (makeActive && slot.active !== key) {
        if (slot.active) slot.previous = slot.active;
        slot.active = key;
        slot.pending = key;
        slot.crashCount = 0;
        changed.push('active');
      }
      const stamp = this.isoNow();
      if (stored.lastUsedAt !== stamp) {
        stored.lastUsedAt = stamp;
        changed.push('touch');
      }
      state.packs[input.packId] = slot;
      if (changed.length > 0) this.commitState(state);
      return {
        status: changed.includes('active') ? 'installed' : 'already-installed',
        active: slot.active,
        ...(slot.previous ? { previous: slot.previous } : {}),
      };
    }

    // 1. write payload to staging, then atomically rename into content-addressed path.
    const finalPath = payloadPathFor(input.packId, input.version, input.hash);
    const stagingPath = `staging/${input.packId}-${input.version}-${input.hash}.tmp`;
    const payload =
      input.payload ??
      canonicalJson({
        packId: input.packId,
        version: input.version,
        hash: input.hash,
        sizeBytes: input.sizeBytes,
      });
    this.port.write(stagingPath, payload);
    try {
      this.port.move(stagingPath, finalPath);
    } catch (error) {
      try {
        this.port.remove(stagingPath);
      } catch {
        /* staging cleanup is best effort; state was never touched */
      }
      throw error;
    }

    // 2. only after the blob is in place, record it and (optionally) switch active.
    const stamp = this.isoNow();
    slot.versions[key] = {
      packId: input.packId,
      version: input.version,
      hash: input.hash,
      sizeBytes: input.sizeBytes,
      payloadPath: finalPath,
      installedAt: stamp,
      lastUsedAt: stamp,
    };
    let previous: string | undefined;
    if (makeActive) {
      if (slot.active && slot.active !== key) previous = slot.active;
      slot.active = key;
      slot.pending = key;
      slot.crashCount = 0;
      if (previous) slot.previous = previous;
    }
    state.packs[input.packId] = slot;
    this.commitState(state);
    return {
      status: 'installed',
      active: slot.active || key,
      ...(previous ? { previous } : {}),
    };
  }

  /** Record a clean boot/run; the pending version becomes last-known-good. */
  markHealthy(packId: string): { lastKnownGood: string } {
    const state = this.loadState();
    const slot = state.packs[packId];
    if (!slot || !slot.active) throw new Error(`pack ${packId} is not installed`);
    slot.lastKnownGood = slot.active;
    delete slot.pending;
    slot.crashCount = 0;
    this.commitState(state);
    return { lastKnownGood: slot.lastKnownGood };
  }

  /**
   * Record a crash of the pending (not yet healthy) version. Once the crash
   * counter reaches the threshold, automatically roll back to
   * `previous ?? lastKnownGood`.
   */
  noteCrash(packId: string): CrashResult {
    const state = this.loadState();
    const slot = state.packs[packId];
    if (!slot || !slot.active) throw new Error(`pack ${packId} is not installed`);
    if (!slot.pending || slot.pending !== slot.active) {
      return { rolledBack: false, active: slot.active, crashCount: slot.crashCount };
    }
    slot.crashCount += 1;
    if (slot.crashCount < this.maxCrash) {
      this.commitState(state);
      return { rolledBack: false, active: slot.active, crashCount: slot.crashCount };
    }
    const target =
      (slot.previous && slot.versions[slot.previous] ? slot.previous : undefined) ??
      (slot.lastKnownGood && slot.versions[slot.lastKnownGood] ? slot.lastKnownGood : undefined);
    if (!target || target === slot.active) {
      slot.crashCount = this.maxCrash;
      this.commitState(state);
      return { rolledBack: false, active: slot.active, crashCount: slot.crashCount };
    }
    slot.active = target;
    delete slot.pending;
    slot.crashCount = 0;
    this.commitState(state);
    return {
      rolledBack: true,
      active: slot.active,
      crashCount: 0,
      restoredFrom: target,
    };
  }

  /** Called at startup; touches LRU and rolls back if the crash budget was hit. */
  onLaunch(packId: string): LaunchResult {
    const state = this.loadState();
    const slot = state.packs[packId];
    if (!slot || !slot.active) throw new Error(`pack ${packId} is not installed`);
    let rolledBack = false;
    let restoredFrom: string | undefined;
    if (slot.pending && slot.pending === slot.active && slot.crashCount >= this.maxCrash) {
      const target =
        (slot.previous && slot.versions[slot.previous] ? slot.previous : undefined) ??
        (slot.lastKnownGood && slot.versions[slot.lastKnownGood] ? slot.lastKnownGood : undefined);
      if (target && target !== slot.active) {
        slot.active = target;
        delete slot.pending;
        slot.crashCount = 0;
        rolledBack = true;
        restoredFrom = target;
      }
    }
    const record = slot.versions[slot.active];
    if (record) record.lastUsedAt = this.isoNow();
    this.commitState(state);
    return {
      active: slot.active,
      rolledBack,
      ...(restoredFrom ? { restoredFrom } : {}),
    };
  }

  rollback(packId: string): { rolledBack: boolean; active: string; previous?: string } {
    const state = this.loadState();
    const slot = state.packs[packId];
    if (!slot || !slot.active) throw new Error(`pack ${packId} is not installed`);
    const target =
      (slot.previous && slot.versions[slot.previous] ? slot.previous : undefined) ??
      (slot.lastKnownGood && slot.versions[slot.lastKnownGood] ? slot.lastKnownGood : undefined);
    if (!target || target === slot.active) {
      return { rolledBack: false, active: slot.active };
    }
    const oldActive = slot.active;
    slot.active = target;
    slot.previous = oldActive;
    delete slot.pending;
    slot.crashCount = 0;
    this.commitState(state);
    return { rolledBack: true, active: target, previous: oldActive };
  }

  resolveActive(packId: string): InstalledVersionRecord | undefined {
    const slot = this.loadState().packs[packId];
    if (!slot) return undefined;
    const key =
      (slot.active && slot.versions[slot.active] && slot.active) ||
      (slot.lastKnownGood && slot.lastKnownGood);
    return key ? slot.versions[key] : undefined;
  }

  usageBytes(): number {
    const state = this.loadState();
    let total = 0;
    for (const slot of Object.values(state.packs)) {
      for (const record of Object.values(slot.versions)) total += record.sizeBytes;
    }
    return total;
  }

  /**
   * Evict least-recently-used non-protected versions until total size is under
   * `maxBytes`. Active / previous / lastKnownGood / pending are never evicted.
   */
  gc(options: { maxBytes: number }): GcResult {
    if (!Number.isFinite(options.maxBytes) || options.maxBytes < 0) {
      throw new Error('gc maxBytes must be a non-negative number');
    }
    const state = this.loadState();
    const removed: GcResult['removed'] = [];
    let freed = 0;
    let total = 0;
    const candidates: Array<{ packId: string; key: string; record: InstalledVersionRecord }> = [];
    for (const [packId, slot] of Object.entries(state.packs)) {
      const protectedKeys = new Set(
        [slot.active, slot.previous, slot.lastKnownGood, slot.pending].filter(
          (item): item is string => typeof item === 'string' && item.length > 0,
        ),
      );
      for (const [key, record] of Object.entries(slot.versions)) {
        total += record.sizeBytes;
        if (!protectedKeys.has(key)) candidates.push({ packId, key, record });
      }
    }
    candidates.sort((a, b) => a.record.lastUsedAt.localeCompare(b.record.lastUsedAt));
    for (const candidate of candidates) {
      if (total <= options.maxBytes) break;
      const slot = state.packs[candidate.packId];
      if (!slot || !slot.versions[candidate.key]) continue;
      try {
        this.port.remove(candidate.record.payloadPath);
      } catch {
        /* missing blob: drop the record anyway so GC makes progress */
      }
      delete slot.versions[candidate.key];
      total -= candidate.record.sizeBytes;
      freed += candidate.record.sizeBytes;
      removed.push({
        packId: candidate.packId,
        version: candidate.record.version,
        hash: candidate.record.hash,
        bytes: candidate.record.sizeBytes,
      });
      if (Object.keys(slot.versions).length === 0) delete state.packs[candidate.packId];
    }
    if (removed.length > 0) this.commitState(state);
    return { removed, freedBytes: freed, totalBytes: total };
  }
}

/** In-memory port used by tests and dry-run tooling. */
export function createMemoryInstallStorage(): InstallStoragePort & {
  dump(): Record<string, string>;
} {
  const files = new Map<string, string>();
  return {
    read(path) {
      return files.has(path) ? (files.get(path) as string) : null;
    },
    write(path, content) {
      files.set(path, content);
    },
    remove(path) {
      files.delete(path);
    },
    list(prefix) {
      const names = new Set<string>();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        if (rest.length > 0) names.add(rest.split('/')[0]);
      }
      return [...names].sort();
    },
    move(from, to) {
      if (!files.has(from)) throw new Error(`move: missing ${from}`);
      files.set(to, files.get(from) as string);
      files.delete(from);
    },
    dump() {
      return Object.fromEntries([...files.entries()].sort(([a], [b]) => a.localeCompare(b)));
    },
  };
}
