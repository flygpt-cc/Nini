/**
 * Registry of every classic game. `classic-catalog` reads `meta` from these
 * specs — never hand-maintain a separate game list.
 *
 * Games land here as they are implemented (C100-101..115 for M1).
 */
import type { AnyGameSpec } from '../kernel/types.ts';

export const GAMES: readonly AnyGameSpec[] = [];
