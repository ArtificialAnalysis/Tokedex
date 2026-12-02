import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { it } from 'vitest';
import { fileURLToPath } from 'node:url';

it('retired model-spelling inference has no production consumer', () => {
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  const skipped = new Set(['node_modules', 'dist', '.next', '.local', 'generated']);
  const sources = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return skipped.has(entry.name) ? [] : sources(path);
    return /\.(?:ts|tsx|mts|mjs)$/u.test(entry.name) && !/\.(?:test|test-d|fixtures)\.ts$/u.test(entry.name) ? [path] : [];
  });
  const reaching = ['packages', 'apps', 'examples']
    .filter((directory) => directory !== 'apps' || existsSync(join(root, directory)))
    .flatMap((directory) => sources(join(root, directory)))
    .filter((path) => /legacy-inferred-wire|legacyInferredAnthropicMessagesWire/u.test(readFileSync(path, 'utf8')))
    .map((path) => relative(root, path).split('\\').join('/'))
    .sort();
  assert.deepEqual(reaching, []);
});
