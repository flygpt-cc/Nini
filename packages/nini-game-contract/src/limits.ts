/**
 * NGE v3 constants and hard limits.
 *
 * The design doc (§6.1, §6.2, §6.3, §6.4) is the source of truth for every
 * number here; validation, docs and tests read this one object so they cannot
 * drift apart.
 */

export const DSL = {
  pack: 'nge.pack/1',
  packConfig: 'nge.pack-config/1',
  catalog: 'nge.catalog/1',
  config: 'nge.config/1',
  save: 'nge.save/1',
  replay: 'nge.replay/1',
  room: 'nge.room/1',
  bridge: 'nini.hostbridge/1',
  signature: 'nge.sig/1',
  installState: 'nge.install-state/1',
} as const;

export const PLATFORMS = ['pico', 'ios', 'android', 'web', 'desktop'] as const;
export type Platform = (typeof PLATFORMS)[number];

export const QUALITY_TIERS = ['low', 'medium', 'high'] as const;
export type QualityTier = (typeof QUALITY_TIERS)[number];

export const REFRESH_RATES = [72, 90, 120] as const;
export type RefreshRate = (typeof REFRESH_RATES)[number];

/** Single letter prefix for byte-size constants so the table stays readable. */
const MiB = 1024 * 1024;
const KiB = 1024;

export const PACK_LIMITS = {
  /** Per-platform pack byte ceiling (design §6.1: PICO ≤150–200MiB, Web/mobile smaller). */
  maxPackBytes: {
    pico: 200 * MiB,
    ios: 120 * MiB,
    android: 150 * MiB,
    web: 64 * MiB,
    desktop: 512 * MiB,
  } as Record<Platform, number>,
  maxFiles: 512,
  maxScenes: 200,
  maxBehaviors: 2000,
  maxTextures: 128,
  maxTextureDimension: 4096,
  maxTrianglesPerScene: 250_000,
  maxTrianglesPerPack: 1_000_000,
  /** declared size / compressed size ceiling (zip-bomb guard). */
  maxCompressionRatio: 50,
  maxJsonBytes: 2 * MiB,
  maxFileSizeBytes: 128 * MiB,
  maxPathLength: 160,
  maxIdLength: 64,
  maxVersionLength: 32,
  maxTitleLength: 120,
  maxConfigKeys: 128,
  maxConfigDocumentBytes: 256 * KiB,
  maxCatalogBytes: 512 * KiB,
  maxCatalogEntries: 256,
  maxSaveBytes: 4 * MiB,
  maxReplayEntries: 100_000,
  maxReplayBytes: 8 * MiB,
} as const;

export const FILE_KINDS = [
  'scene',
  'config',
  'ui',
  'texture',
  'model',
  'audio',
  'font',
  'data',
] as const;
export type FileKind = (typeof FILE_KINDS)[number];

/** Extensions each declared file kind may carry. */
export const KIND_EXTENSIONS: Record<FileKind, readonly string[]> = {
  scene: ['.json'],
  config: ['.json'],
  ui: ['.json'],
  texture: ['.ktx2', '.astc', '.png', '.jpg', '.jpeg', '.webp'],
  model: ['.glb', '.gltf'],
  audio: ['.ogg', '.wav', '.mp3'],
  font: ['.ttf', '.otf'],
  data: ['.json', '.bin'],
};

/**
 * Never allowed in a remote pack (design §2.2 / §3.3): remote packs are data,
 * not code. This list is checked before the kind allow-list so a `.gd` file
 * cannot hide behind a `.json` declaration either.
 */
export const FORBIDDEN_EXTENSIONS = [
  '.gd',
  '.gdshader',
  '.glsl',
  '.shader',
  '.cs',
  '.wasm',
  '.so',
  '.dylib',
  '.dll',
  '.exe',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.py',
  '.lua',
  '.rb',
  '.sh',
  '.bat',
  '.cmd',
  '.jar',
  '.dex',
  '.gdextension',
  '.pck',
  '.zip',
] as const;

/** Any segment starting with `.` is denied (covers dotfiles and `.`/`..`). */
export const PATH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
export const ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
export const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
export const CONFIG_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]*$/;
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export const RELAY_KINDS = ['input', 'snapshot', 'state', 'hash', 'event'] as const;
export type RelayKind = (typeof RELAY_KINDS)[number];

export const ROOM_LIMITS = {
  minPlayers: 2,
  maxPlayers: 8,
  roomCodeLength: 6,
  nameMaxLength: 24,
  tokenMinLength: 16,
  tokenMaxLength: 128,
  maxMessageBytes: 64 * KiB,
  maxRelayPayloadBytes: 16 * KiB,
  maxRelaySequence: 2 ** 31 - 1,
  reconnectGraceSeconds: 10,
  defaultTtlSeconds: 30 * 60,
  maxRoomsPerProcess: 10_000,
  maxMessagesPerWindow: 120,
  messageWindowSeconds: 10,
} as const;

export const ROOM_CODE_PATTERN = /^\d{6}$/;
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

export const SAVE_LIMITS = {
  maxSnapshotBytes: 3 * MiB,
  maxTick: 2 ** 31 - 1,
} as const;

export const CONFIG_LIMITS = {
  maxTtlSeconds: 30 * 24 * 3600,
  maxEntries: 512,
  maxCohorts: 32,
  maxVersion: 2 ** 31 - 1,
} as const;
