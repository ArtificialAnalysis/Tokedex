#!/usr/bin/env node
import { readFileSync } from 'node:fs';

try {
  // Fail before Node tries to infer .js module types (and emits a warning stack).
  const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
  if (manifest.type !== 'module') throw new Error('Invalid CLI package layout');
  await import('./dist/bin.js');
} catch {
  // Imports precede run() and cannot use its envelope (or its manifest-derived name).
  process.stderr.write(`${JSON.stringify({ error: {
    code: 'CLI_INSTALLATION_INVALID',
    hint: 'Unable to load the CLI package and its executable metadata.',
    fix: 'Reinstall the complete CLI package with its package.json, dependencies and built files.',
  } })}\n`);
  process.exitCode = 1;
}
