import { test } from 'vitest';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import { ESLint, RuleTester } from 'eslint';

const ruleTester = new RuleTester({
  languageOptions: {
    parser: tsParser,
    parserOptions: {
      projectService: { allowDefaultProject: ['*.test.ts'] },
      tsconfigRootDir: import.meta.dirname,
    },
  },
});

test('uses dot notation for known static properties but preserves opaque maps', () => {
  ruleTester.run('@typescript-eslint/dot-notation', tsPlugin.rules['dot-notation']!, {
    valid: [
      {
        filename: 'dot-notation-fixture.test.ts',
        code: "declare const opaque: Record<string, string>; declare const key: string; opaque['known']; opaque[key];",
        options: [{ allowIndexSignaturePropertyAccess: true, allowKeywords: true }],
      },
      {
        filename: 'dot-notation-fixture.test.ts',
        code: "declare const wire: { readonly 'wire-name': string }; wire['wire-name'];",
        options: [{ allowIndexSignaturePropertyAccess: true, allowKeywords: true }],
      },
    ],
    invalid: [{
      filename: 'dot-notation-fixture.test.ts',
      code: "declare const known: { readonly staticName: string }; known['staticName'];",
      options: [{ allowIndexSignaturePropertyAccess: true, allowKeywords: true }],
      errors: [{ messageId: 'useDot' }],
      output: 'declare const known: { readonly staticName: string }; known.staticName;',
    }],
  });
});

test('repository config reaches examples and keeps the index-signature exceptions narrow', async () => {
  const filePath = resolve(import.meta.dirname, '../examples/lint-dot-notation.fixture.ts');
  const fixture = await readFile(filePath, 'utf8');
  const eslint = new ESLint({
    cwd: resolve(import.meta.dirname, '..'),
    ignore: false,
    // Keep lintText identical to the file TypeScript parses in CI. The probe
    // treats its local suppressions as disabled configuration instead.
    allowInlineConfig: false,
  });
  const [result] = await eslint.lintText(
    fixture,
    { filePath },
  );
  const rules = result.messages.map((message) => message.ruleId);
  const diagnostics = JSON.stringify(result.messages.map(({ ruleId, message, line, column }) => ({ ruleId, message, line, column })));
  if (!rules.includes('@typescript-eslint/dot-notation')) throw new Error(`expected known static property rejection: ${diagnostics}`);
  if (!rules.includes('no-restricted-syntax')) throw new Error(`expected static process.env rejection: ${diagnostics}`);
  if (result.errorCount !== 2) throw new Error(`expected only two static-access errors, received ${result.errorCount}: ${diagnostics}`);
});
