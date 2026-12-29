import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'vitest';
import { ESLint } from 'eslint';

test('repository config rejects inline import types without rejecting dynamic imports', async () => {
  const eslint = new ESLint({
    cwd: resolve(import.meta.dirname, '..'),
    overrideConfig: { languageOptions: { parserOptions: { project: null } } },
    ruleFilter: ({ ruleId }) => ruleId === '@typescript-eslint/consistent-type-imports',
  });
  for (const filePath of [
    'packages/engine/src/engine.ts',
    'integration/endpoint/targets/types.ts',
  ]) {
    for (const [code, errors] of [
      ["type Request = import('@tokedex/core').ChatRequest;", 1],
      ["type TestModule = typeof import('node:test');", 1],
      ["type Test = typeof import('node:test').test;", 1],
      [
        "import { ChatRequest } from '@tokedex/core'; type Request = ChatRequest;",
        1,
      ],
      [
        "import type { ChatRequest } from '@tokedex/core'; type Request = ChatRequest;",
        0,
      ],
      [
        "import type * as nodeTest from 'node:test'; type TestModule = typeof nodeTest;",
        0,
      ],
      ["const tests = await import('node:test');", 0],
    ] as const) {
      const [result] = await eslint.lintText(code, { filePath });
      assert.equal(
        result!.errorCount,
        errors,
        JSON.stringify(result!.messages),
      );
      assert.ok(
        result!.messages.every(
          ({ ruleId }) =>
            ruleId === '@typescript-eslint/consistent-type-imports',
        ),
      );
    }
  }
});
