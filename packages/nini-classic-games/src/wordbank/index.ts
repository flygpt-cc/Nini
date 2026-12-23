/**
 * classic-wordbank — shared, static word/level data for word & puzzle games.
 * Same source on web and mobile; no fetch at runtime. Budget: <= 60 KB gzip
 * for the whole bank (asserted by scripts/wordbank.test.mjs).
 */
export * from './five-letter.ts';

/** Whole-bank gzip budget from the architecture (§6 / A6). */
export const WORDBANK_MAX_GZIP_BYTES = 60 * 1024;
