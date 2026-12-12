import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';

test('the Responses host rows import nothing, so the isolated catalogue build can load them', () => {
  const source = readFileSync(new URL('./responses-hosts.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^\s*(?:import|export\s+[^;]*\sfrom)\s/mu);
});
