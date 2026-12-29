import { resolve } from 'node:path';
import { ESLint, type Linter } from 'eslint';
import { expect, test } from 'vitest';

const TYPESCRIPT = resolve(import.meta.dirname, '..');

/** The rules that fail the build for a file at `path`. */
async function enforced(path: string): Promise<ReadonlySet<string>> {
  const { rules = {} } = await new ESLint({ cwd: TYPESCRIPT }).calculateConfigForFile(resolve(TYPESCRIPT, path)) as Linter.Config;
  return new Set(Object.keys(rules).filter((name) => {
    const [level] = [rules[name]].flat();
    return level === 2 || level === 'error';
  }));
}

// Each of these would have caught a bug that shipped. A later config block
// that names the same files can switch one off without a word.
const EVERYWHERE = [
  '@typescript-eslint/no-floating-promises', '@typescript-eslint/no-misused-promises', '@typescript-eslint/switch-exhaustiveness-check',
  '@typescript-eslint/no-unnecessary-type-assertion', '@typescript-eslint/no-unused-vars',
];
const PRODUCTION = [
  '@typescript-eslint/await-thenable', '@typescript-eslint/return-await', '@typescript-eslint/no-base-to-string', '@typescript-eslint/restrict-template-expressions', '@typescript-eslint/require-array-sort-compare',
  '@typescript-eslint/use-unknown-in-catch-callback-variable', 'tokedex/fetch-declares-redirect', 'no-restricted-syntax',
];

test.each([
  ['packages/engine/src/index.ts', [...EVERYWHERE, ...PRODUCTION]],
  ['packages/gateway/src/index.ts', [...EVERYWHERE, ...PRODUCTION]],
  ['packages/providers/openai/src/client.ts', [...EVERYWHERE, ...PRODUCTION]],
  // The dashboard's pages only call the gateway that serves them.
  ['packages/gateway-dashboard/frontend/components/common.tsx', [...EVERYWHERE, ...PRODUCTION.filter((rule) => rule !== 'tokedex/fetch-declares-redirect'), 'react-hooks/rules-of-hooks']],
  ['packages/engine/src/boundary.test.ts', EVERYWHERE],
  ['packages/gateway-dashboard/test/browser.test.mjs', ['tokedex/steady-browser-tests']],
])('%s fails the build on every rule that applies to it', async (path, rules) => {
  const active = await enforced(path);
  expect(rules.filter((rule) => !active.has(rule))).toEqual([]);
});
