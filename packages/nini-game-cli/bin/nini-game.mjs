#!/usr/bin/env node
/** `nini-game` CLI entry point (validate / sign / publish / catalog / keygen). */

import { main } from '../src/cli.mjs';

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;

  },
  (error) => {
    process.stderr.write(`nini-game: ${error?.message ?? String(error)}\n`);
    process.exitCode = 1;
  },
);
