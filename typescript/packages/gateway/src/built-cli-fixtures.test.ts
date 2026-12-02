import assert from 'node:assert/strict';
import { test } from 'vitest';

import { assertBuiltCliIsCurrent } from './built-cli.fixtures.js';


test('a stale build refuses with the command that fixes it', () => {
  const stale = () => "01:17:29 AM - A non-dry build would build project '/repo/typescript/packages/gateway/tsconfig.json'\n";
  assert.throws(() => assertBuiltCliIsCurrent(stale), /older than its source \(\/repo\/typescript\/packages\/gateway\/tsconfig\.json would be rebuilt\)\. Run `pnpm build:refs`/u);
  assertBuiltCliIsCurrent(() => "01:17:29 AM - Project '/repo/typescript/packages/gateway/tsconfig.json' is up to date\n");
});

test('dry-run output it cannot read refuses rather than passes', () => {
  assert.throws(() => assertBuiltCliIsCurrent(() => "01:17:29 AM - Projekt '/repo/typescript/packages/gateway/tsconfig.json' wird neu gebaut\n"), /could not tell/u);
  assert.throws(() => assertBuiltCliIsCurrent(() => ''), /could not tell/u);
});

test('the built CLI is current in this checkout, as every lane and pnpm test build it first', () => {
  assertBuiltCliIsCurrent();
});
