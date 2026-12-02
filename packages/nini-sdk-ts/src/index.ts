/**
 * `@nini/sdk-ts` — the only SDK the web and mobile apps consume.
 *
 * Protocol shapes mirror `packages/nini-protocol` (single source of truth);
 * see `docs/nini/protocol/20261202-nini-contract-v1.md`.
 */

export {
  NiniClient,
  NiniApiError,
  type ConnectOptions,
  type FileTreeQuery,
  type NiniClientOptions,
} from './client.js';

export * from './types.js';
