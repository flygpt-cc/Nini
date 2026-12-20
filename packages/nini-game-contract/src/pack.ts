/**
 * `.ngepack` manifest format (`nge.pack/1`) + validation.
 *
 * A pack is data + assets only. The validator enforces every hard limit from
 * design §6.1 before a single byte is trusted:
 *   - closed file-kind allow-list + forbidden executable/shader extensions;
 *   - safe relative paths (no traversal / absolute / dot segments);
 *   - per-platform variants (`pico` / `ios` / `android` / `web` / `desktop`);
 *   - per-platform total size, file count, texture dimension, triangle budget;
 *   - declared-vs-actual file list (extra/missing/size/hash mismatch), including
 *     a compression-ratio zip-bomb guard.
 */

import { canonicalJson } from './canonical';
import { isValidSha256Hex, sha256Hex } from './crypto';
import {
  DSL,
  FILE_KINDS,
  FORBIDDEN_EXTENSIONS,
  ID_PATTERN,
  KIND_EXTENSIONS,
  PACK_LIMITS,
  PATH_PATTERN,
  PLATFORMS,
  QUALITY_TIERS,
  REFRESH_RATES,
  SHA256_HEX_PATTERN,
  VERSION_PATTERN,
  type FileKind,
  type Platform,
  type QualityTier,
} from './limits';
import { issue, isPlainObject, type Issue, type ValidationResult } from './result';
import {
  validateConfigDefaults,
  validateConfigSchema,
  type ConfigSchema,
} from './schema';

export interface PackFileDecl {
  path: string;
  size: number;
  sha256: string;
  kind: FileKind;
  /** `'all'` (default) or one platform. */
  platform?: Platform | 'all';
  /** Optional compressed size on disk — used for the zip-bomb ratio check. */
  compressedSize?: number;
  /** Texture dimensions (declared; checked by the perf-budget gate too). */
  width?: number;
  height?: number;
  /** Triangle count for model/scene payloads. */
  triangles?: number;
}

export interface PlatformVariant {
  quality: QualityTier;
  /** Entry scene path for this platform (defaults to `manifest.entry`). */
  entry?: string;
  /** Every file path available in this platform variant. */
  files: string[];
  maxTextureDimension?: number;
  shadow?: boolean;
  maxPostFx?: number;
  targetRefreshRate?: number;
}

export interface PackManifest {
  dsl: typeof DSL.pack;
  id: string;
  version: string;
  title: string;
  /** Default entry scene JSON path (must be a declared `scene` file). */
  entry: string;
  engineVersion: string;
  files: PackFileDecl[];
  platforms: Partial<Record<Platform, PlatformVariant>>;
  configSchema?: ConfigSchema;
  configDefaults?: Record<string, unknown>;
  behaviorCount?: number;
  createdAt?: string;
}

export interface ActualPackFile {
  path: string;
  size: number;
  sha256?: string;
}

function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot).toLowerCase();
}

/** Returns a cleaned relative path or `null` when the path is unsafe. */
export function normalizePackPath(path: unknown): string | null {
  if (typeof path !== 'string') return null;
  if (path.length === 0 || path.length > PACK_LIMITS.maxPathLength) return null;
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) return null;
  for (let i = 0; i < path.length; i += 1) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  if (!PATH_PATTERN.test(path)) return null;
  const segments = path.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..' || segment.startsWith('.')) {
      return null;
    }
  }
  return path;
}

export function isForbiddenExtension(path: string): boolean {
  const ext = extensionOf(path);
  return (FORBIDDEN_EXTENSIONS as readonly string[]).includes(ext);
}

export function kindAllowsExtension(kind: FileKind, path: string): boolean {
  const ext = extensionOf(path);
  return KIND_EXTENSIONS[kind].includes(ext);
}

export function packHash(manifest: PackManifest): string {
  return sha256Hex(canonicalJson(manifest));
}

/** Content-addressed path suffix (`sha256:<hex>`), the storage key shape. */
export function contentAddress(sha256: string): string {
  return `sha256:${sha256}`;
}

function validateFileDecl(
  raw: unknown,
  index: number,
  issues: Issue[],
): PackFileDecl | null {
  const at = `files[${index}]`;
  if (!isPlainObject(raw)) {
    issues.push(issue(at, 'file declaration must be an object'));
    return null;
  }
  const path = normalizePackPath(raw.path);
  if (!path) {
    issues.push(issue(`${at}.path`, 'unsafe or invalid pack path', 'bad_path'));
  } else if (isForbiddenExtension(path)) {
    issues.push(issue(`${at}.path`, `forbidden file extension: ${path}`, 'forbidden_extension'));
  }
  if (!FILE_KINDS.includes(raw.kind as FileKind)) {
    issues.push(issue(`${at}.kind`, `kind must be one of ${FILE_KINDS.join('|')}`));
  } else if (path && !kindAllowsExtension(raw.kind as FileKind, path)) {
    issues.push(
      issue(`${at}.path`, `${raw.kind} does not allow extension of ${path}`, 'kind_extension_mismatch'),
    );
  }
  if (typeof raw.size !== 'number' || !Number.isInteger(raw.size) || raw.size < 0) {
    issues.push(issue(`${at}.size`, 'size must be a non-negative integer'));
  } else if (raw.size > PACK_LIMITS.maxFileSizeBytes) {
    issues.push(issue(`${at}.size`, `file exceeds ${PACK_LIMITS.maxFileSizeBytes} bytes`, 'too_large'));
  }
  if (!isValidSha256Hex(raw.sha256)) {
    issues.push(issue(`${at}.sha256`, 'sha256 must be 64 lowercase hex chars', 'bad_sha256'));
  }
  let platform: Platform | 'all' = 'all';
  if (raw.platform !== undefined) {
    if (raw.platform !== 'all' && !PLATFORMS.includes(raw.platform as Platform)) {
      issues.push(issue(`${at}.platform`, `platform must be one of ${PLATFORMS.join('|')}|all`));
    } else {
      platform = raw.platform as Platform | 'all';
    }
  }
  let compressedSize: number | undefined;
  if (raw.compressedSize !== undefined) {
    if (
      typeof raw.compressedSize !== 'number' ||
      !Number.isInteger(raw.compressedSize) ||
      raw.compressedSize <= 0
    ) {
      issues.push(issue(`${at}.compressedSize`, 'compressedSize must be a positive integer'));
    } else {
      compressedSize = raw.compressedSize;
      if (typeof raw.size === 'number' && raw.size / raw.compressedSize > PACK_LIMITS.maxCompressionRatio) {
        issues.push(
          issue(
            `${at}.compressedSize`,
            `compression ratio ${(raw.size / raw.compressedSize).toFixed(1)} exceeds ${PACK_LIMITS.maxCompressionRatio}`,
            'zip_bomb',
          ),
        );
      }
    }
  }
  let width: number | undefined;
  let height: number | undefined;
  for (const [key, target] of [
    ['width', 'width'],
    ['height', 'height'],
  ] as const) {
    const value = raw[key];
    if (value !== undefined) {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
        issues.push(issue(`${at}.${key}`, 'must be a positive integer'));
      } else if (raw.kind === 'texture' && value > PACK_LIMITS.maxTextureDimension) {
        issues.push(
          issue(
            `${at}.${key}`,
            `texture dimension ${value} exceeds ${PACK_LIMITS.maxTextureDimension}`,
            'texture_too_large',
          ),
        );
      } else if (target === 'width') width = value;
      else height = value;
    }
  }
  let triangles: number | undefined;
  if (raw.triangles !== undefined) {
    if (typeof raw.triangles !== 'number' || !Number.isInteger(raw.triangles) || raw.triangles < 0) {
      issues.push(issue(`${at}.triangles`, 'triangles must be a non-negative integer'));
    } else if (raw.triangles > PACK_LIMITS.maxTrianglesPerScene) {
      issues.push(issue(`${at}.triangles`, `triangles exceed ${PACK_LIMITS.maxTrianglesPerScene}`, 'too_many_triangles'));
    } else {
      triangles = raw.triangles;
    }
  }
  return {
    path: path ?? '',
    size: typeof raw.size === 'number' ? raw.size : 0,
    sha256: typeof raw.sha256 === 'string' ? raw.sha256 : '',
    kind: raw.kind as FileKind,
    platform,
    ...(compressedSize !== undefined ? { compressedSize } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(triangles !== undefined ? { triangles } : {}),
  };
}

export function validatePack(
  raw: unknown,
  options: { platform?: Platform; now?: number } = {},
): ValidationResult<PackManifest> {
  const issues: Issue[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [issue('manifest', 'manifest must be an object')] };
  }
  if (raw.dsl !== DSL.pack) {
    issues.push(issue('dsl', `expected ${DSL.pack}`, 'bad_dsl'));
  }
  if (typeof raw.id !== 'string' || raw.id.length > PACK_LIMITS.maxIdLength || !ID_PATTERN.test(raw.id)) {
    issues.push(issue('id', 'id must match [a-z0-9][a-z0-9._-]* (≤64 chars)', 'bad_id'));
  }
  if (
    typeof raw.version !== 'string' ||
    raw.version.length > PACK_LIMITS.maxVersionLength ||
    !VERSION_PATTERN.test(raw.version)
  ) {
    issues.push(issue('version', 'version must be semver x.y.z', 'bad_version'));
  }
  if (
    typeof raw.title !== 'string' ||
    raw.title.length === 0 ||
    raw.title.length > PACK_LIMITS.maxTitleLength
  ) {
    issues.push(issue('title', 'title must be 1–120 chars'));
  }
  if (typeof raw.engineVersion !== 'string' || !VERSION_PATTERN.test(raw.engineVersion)) {
    issues.push(issue('engineVersion', 'engineVersion must be semver x.y.z'));
  }
  if (raw.createdAt !== undefined) {
    if (typeof raw.createdAt !== 'string' || Number.isNaN(Date.parse(raw.createdAt))) {
      issues.push(issue('createdAt', 'createdAt must be an ISO date'));
    }
  }

  // ---- files ---------------------------------------------------------------
  const files: PackFileDecl[] = [];
  const seenPaths = new Set<string>();
  if (!Array.isArray(raw.files) || raw.files.length === 0) {
    issues.push(issue('files', 'files must be a non-empty array'));
  } else {
    if (raw.files.length > PACK_LIMITS.maxFiles) {
      issues.push(
        issue('files', `pack has ${raw.files.length} files, limit is ${PACK_LIMITS.maxFiles}`, 'too_many_files'),
      );
    }
    raw.files.forEach((entry, index) => {
      const decl = validateFileDecl(entry, index, issues);
      if (!decl) return;
      if (decl.path) {
        if (seenPaths.has(decl.path)) {
          issues.push(issue(`files[${index}].path`, `duplicate file path ${decl.path}`, 'duplicate_path'));
        }
        seenPaths.add(decl.path);
      }
      files.push(decl);
    });
  }

  const byPath = new Map(files.map((file) => [file.path, file]));
  const sceneCount = files.filter((file) => file.kind === 'scene').length;
  if (sceneCount > PACK_LIMITS.maxScenes) {
    issues.push(issue('files', `pack has ${sceneCount} scenes, limit is ${PACK_LIMITS.maxScenes}`, 'too_many_scenes'));
  }
  const textureCount = files.filter((file) => file.kind === 'texture').length;
  if (textureCount > PACK_LIMITS.maxTextures) {
    issues.push(issue('files', `pack has ${textureCount} textures, limit is ${PACK_LIMITS.maxTextures}`, 'too_many_textures'));
  }
  const triangles = files.reduce((sum, file) => sum + (file.triangles ?? 0), 0);
  if (triangles > PACK_LIMITS.maxTrianglesPerPack) {
    issues.push(
      issue('files', `pack declares ${triangles} triangles, limit is ${PACK_LIMITS.maxTrianglesPerPack}`, 'too_many_triangles'),
    );
  }
  if (raw.behaviorCount !== undefined) {
    if (
      typeof raw.behaviorCount !== 'number' ||
      !Number.isInteger(raw.behaviorCount) ||
      raw.behaviorCount < 0 ||
      raw.behaviorCount > PACK_LIMITS.maxBehaviors
    ) {
      issues.push(issue('behaviorCount', `behaviorCount must be 0–${PACK_LIMITS.maxBehaviors}`));
    }
  }

  // ---- entry ---------------------------------------------------------------
  const entry = normalizePackPath(raw.entry);
  if (!entry) {
    issues.push(issue('entry', 'entry must be a safe relative path', 'bad_path'));
  } else {
    const entryDecl = byPath.get(entry);
    if (!entryDecl) {
      issues.push(issue('entry', `entry ${entry} is not declared in files`, 'missing_entry'));
    } else if (entryDecl.kind !== 'scene') {
      issues.push(issue('entry', `entry ${entry} must be a scene file (got ${entryDecl.kind})`));
    }
  }

  // ---- platforms -----------------------------------------------------------
  const platforms: Partial<Record<Platform, PlatformVariant>> = {};
  if (!isPlainObject(raw.platforms)) {
    issues.push(issue('platforms', 'platforms must be an object with at least one platform variant'));
  } else {
    const keys = Object.keys(raw.platforms);
    if (keys.length === 0) {
      issues.push(issue('platforms', 'at least one platform variant is required'));
    }
    for (const key of keys) {
      if (!PLATFORMS.includes(key as Platform)) {
        issues.push(issue(`platforms.${key}`, `unknown platform (allowed: ${PLATFORMS.join('|')})`, 'bad_platform'));
        continue;
      }
      const variantRaw = (raw.platforms as Record<string, unknown>)[key];
      const at = `platforms.${key}`;
      if (!isPlainObject(variantRaw)) {
        issues.push(issue(at, 'platform variant must be an object'));
        continue;
      }
      const variantIssuesBefore = issues.length;
      if (!QUALITY_TIERS.includes(variantRaw.quality as QualityTier)) {
        issues.push(issue(`${at}.quality`, `quality must be one of ${QUALITY_TIERS.join('|')}`));
      }
      let variantEntry = entry;
      if (variantRaw.entry !== undefined) {
        const parsed = normalizePackPath(variantRaw.entry);
        if (!parsed) issues.push(issue(`${at}.entry`, 'unsafe entry path', 'bad_path'));
        else variantEntry = parsed;
      }
      const variantFiles: string[] = [];
      if (!Array.isArray(variantRaw.files) || variantRaw.files.length === 0) {
        issues.push(issue(`${at}.files`, 'platform variant needs a non-empty file list'));
      } else {
        for (const [i, item] of variantRaw.files.entries()) {
          const path = normalizePackPath(item);
          if (!path) {
            issues.push(issue(`${at}.files[${i}]`, 'unsafe file path', 'bad_path'));
            continue;
          }
          if (!byPath.has(path)) {
            issues.push(issue(`${at}.files[${i}]`, `${path} is not declared in files`, 'unknown_file'));
            continue;
          }
          if (variantFiles.includes(path)) {
            issues.push(issue(`${at}.files[${i}]`, `duplicate path ${path}`, 'duplicate_path'));
            continue;
          }
          const decl = byPath.get(path) as PackFileDecl;
          if (decl.platform !== 'all' && decl.platform !== key) {
            issues.push(
              issue(`${at}.files[${i}]`, `${path} is declared for platform ${decl.platform}`, 'platform_mismatch'),
            );
            continue;
          }
          variantFiles.push(path);
        }
        const entryDecl = variantEntry ? byPath.get(variantEntry) : undefined;
        if (
          variantEntry &&
          (!entryDecl || !variantFiles.includes(variantEntry) || entryDecl.kind !== 'scene')
        ) {
          issues.push(issue(`${at}.entry`, `variant entry ${variantEntry} must be a scene in variant files`));
        }
        const totalSize = variantFiles.reduce((sum, path) => sum + (byPath.get(path)?.size ?? 0), 0);
        const limit = PACK_LIMITS.maxPackBytes[key as Platform];
        if (totalSize > limit) {
          issues.push(
            issue(`${at}.files`, `platform pack size ${totalSize} exceeds ${limit} bytes`, 'too_large'),
          );
        }
        const variantTriangles = variantFiles.reduce(
          (sum, path) => sum + (byPath.get(path)?.triangles ?? 0),
          0,
        );
        if (variantTriangles > PACK_LIMITS.maxTrianglesPerPack) {
          issues.push(issue(`${at}.files`, `variant triangles ${variantTriangles} exceed budget`, 'too_many_triangles'));
        }
      }
      let maxTextureDimension: number | undefined;
      if (variantRaw.maxTextureDimension !== undefined) {
        if (
          typeof variantRaw.maxTextureDimension !== 'number' ||
          !Number.isInteger(variantRaw.maxTextureDimension) ||
          variantRaw.maxTextureDimension < 1 ||
          variantRaw.maxTextureDimension > PACK_LIMITS.maxTextureDimension
        ) {
          issues.push(issue(`${at}.maxTextureDimension`, 'must be a positive integer within limits'));
        } else {
          maxTextureDimension = variantRaw.maxTextureDimension;
        }
      }
      let maxPostFx: number | undefined;
      if (variantRaw.maxPostFx !== undefined) {
        if (
          typeof variantRaw.maxPostFx !== 'number' ||
          !Number.isInteger(variantRaw.maxPostFx) ||
          variantRaw.maxPostFx < 0 ||
          variantRaw.maxPostFx > 16
        ) {
          issues.push(issue(`${at}.maxPostFx`, 'must be an integer 0–16'));
        } else {
          maxPostFx = variantRaw.maxPostFx;
        }
      }
      let targetRefreshRate: number | undefined;
      if (variantRaw.targetRefreshRate !== undefined) {
        if (!REFRESH_RATES.includes(variantRaw.targetRefreshRate as 72 | 90 | 120)) {
          issues.push(issue(`${at}.targetRefreshRate`, `must be one of ${REFRESH_RATES.join('|')}`));
        } else {
          targetRefreshRate = variantRaw.targetRefreshRate as number;
        }
      }
      if (variantRaw.shadow !== undefined && typeof variantRaw.shadow !== 'boolean') {
        issues.push(issue(`${at}.shadow`, 'shadow must be boolean'));
      }
      if (issues.length === variantIssuesBefore) {
        platforms[key as Platform] = {
          quality: variantRaw.quality as QualityTier,
          ...(variantRaw.entry !== undefined && variantEntry ? { entry: variantEntry } : {}),
          files: variantFiles,
          ...(maxTextureDimension !== undefined ? { maxTextureDimension } : {}),
          ...(typeof variantRaw.shadow === 'boolean' ? { shadow: variantRaw.shadow } : {}),
          ...(maxPostFx !== undefined ? { maxPostFx } : {}),
          ...(targetRefreshRate !== undefined ? { targetRefreshRate } : {}),
        };
      }
    }
  }

  // ---- config --------------------------------------------------------------
  let configSchema: ConfigSchema | undefined;
  if (raw.configSchema !== undefined) {
    const checked = validateConfigSchema(raw.configSchema);
    const schemaValue = checked.value;
    if (!checked.ok || !schemaValue) {
      issues.push(...checked.issues.map((item) => ({ ...item, path: item.path })));
    } else {
      configSchema = schemaValue;
      if (raw.configDefaults !== undefined) {
        const defaults = validateConfigDefaults(schemaValue, raw.configDefaults);
        if (!defaults.ok) issues.push(...defaults.issues);
      }
    }
  } else if (raw.configDefaults !== undefined) {
    issues.push(issue('configDefaults', 'configDefaults requires configSchema'));
  }

  if (options.platform && !platforms[options.platform]) {
    issues.push(issue('platforms', `pack has no variant for platform ${options.platform}`, 'missing_platform'));
  }

  if (issues.length > 0) return { ok: false, issues };
  const manifest: PackManifest = {
    dsl: DSL.pack,
    id: raw.id as string,
    version: raw.version as string,
    title: raw.title as string,
    entry: entry as string,
    engineVersion: raw.engineVersion as string,
    files,
    platforms,
    ...(configSchema ? { configSchema } : {}),
    ...(raw.configDefaults !== undefined
      ? { configDefaults: raw.configDefaults as Record<string, unknown> }
      : {}),
    ...(raw.behaviorCount !== undefined ? { behaviorCount: raw.behaviorCount as number } : {}),
    ...(raw.createdAt !== undefined ? { createdAt: raw.createdAt as string } : {}),
  };
  return { ok: true, issues: [], value: manifest };
}

/**
 * Compare the declared manifest against the files actually on disk / in the
 * archive. Extra files are rejected (an undeclared executable is not "ignored"
 * — it is the attack), missing/size/hash mismatches are rejected too.
 */
export function validatePackFiles(
  manifest: PackManifest,
  actual: readonly ActualPackFile[],
): ValidationResult<{ checked: number }> {
  const issues: Issue[] = [];
  const declared = new Map(manifest.files.map((file) => [file.path, file]));
  const seen = new Set<string>();
  for (const [index, file] of actual.entries()) {
    const at = `actual[${index}]`;
    const path = normalizePackPath(file.path);
    if (!path) {
      issues.push(issue(`${at}.path`, 'unsafe actual file path', 'bad_path'));
      continue;
    }
    if (isForbiddenExtension(path)) {
      issues.push(issue(`${at}.path`, `forbidden extension: ${path}`, 'forbidden_extension'));
    }
    if (seen.has(path)) {
      issues.push(issue(`${at}.path`, `duplicate actual file ${path}`, 'duplicate_path'));
    }
    seen.add(path);
    const decl = declared.get(path);
    if (!decl) {
      issues.push(issue(`${at}.path`, `${path} is not declared in manifest`, 'undeclared_file'));
      continue;
    }
    if (file.size !== decl.size) {
      issues.push(
        issue(`${at}.size`, `${path}: declared ${decl.size} bytes, actual ${file.size}`, 'size_mismatch'),
      );
    }
    if (file.sha256 !== undefined) {
      if (!SHA256_HEX_PATTERN.test(file.sha256)) {
        issues.push(issue(`${at}.sha256`, 'actual sha256 must be 64 lowercase hex chars', 'bad_sha256'));
      } else if (file.sha256 !== decl.sha256) {
        issues.push(issue(`${at}.sha256`, `${path}: sha256 mismatch`, 'hash_mismatch'));
      }
    }
  }
  for (const path of declared.keys()) {
    if (!seen.has(path)) {
      issues.push(issue(`files.${path}`, `${path} is declared but missing`, 'missing_file'));
    }
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, issues: [], value: { checked: actual.length } };
}

/** Turn file bytes into `ActualPackFile[]` (size + real sha256) for `validatePackFiles`. */
export function filesWithHashes(
  contents: ReadonlyArray<{ path: string; bytes: Uint8Array }>,
): ActualPackFile[] {
  return contents.map((entry) => ({
    path: entry.path,
    size: entry.bytes.length,
    sha256: sha256Hex(entry.bytes),
  }));
}
