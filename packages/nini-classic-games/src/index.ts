/**
 * `@nini/classic-games` — the classic-100 game kernel.
 *
 * Layers (see docs/arch-design/architecture/20261223-classic100-architecture.md):
 *   kernel         (-1) types, hash, ticker, ports (pure, no I/O)
 *   infrastructure (0)  storage adapters (implement StoragePort)
 *   domain         (1)  games / ai / catalog / wordbank
 *   application    (2)  session
 *   interface      (3)  render / shells / share
 */
export * from './kernel/types.ts';
export * from './kernel/hash.ts';
export * from './kernel/ticker.ts';
export * from './ports/index.ts';
export * from './storage/index.ts';
