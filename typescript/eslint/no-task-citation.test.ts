import { test } from 'vitest';
import { RuleTester } from 'eslint';
import tsParser from '@typescript-eslint/parser';
import rule from './no-task-citation.js';

const ruleTester = new RuleTester({
  languageOptions: { parser: tsParser, ecmaVersion: 'latest', sourceType: 'module' },
});

test('reports a comment that cites a task or pull request by its number alone', () => {
  const cited = (code: string, citation: string) => ({ code, errors: [{ messageId: 'citation', data: { citation } }] });
  ruleTester.run('no-task-citation', rule, {
    valid: [
      '// ## 5. Single sign-on\nrun();',
      '// See docs/user-management/README.md#5-single-sign-on.\nrun();',
      '// Works around https://github.com/microsoft/TypeScript/issues/1234.\nrun();',
      '// The border is #333, or #123456 in dark mode. The label is gray100 (#444).\nrun();',
      '/** An unencrypted PKCS#8 key, or a PKCS#12 archive. */\nrun();',
      "// Example #2 retries, so attempt #3's reply wins.\nrun();",
      '// Each issue is dated, and per member #1 comes first.\nrun();',
      "run('per #58 brief, task #16');",
    ],
    invalid: [
      cited('// Kept public per #58 brief.\nrun();', 'per #58'),
      cited('// The contract (task #16) pins these.\nrun();', 'task #16'),
      cited("// Deleted in #57's F1.\nrun();", "#57's F1"),
      cited('/**\n * Pinned by OBS0 (#16).\n */\nrun();', 'OBS0 (#16)'),
      cited('run(); // Fixed in PR #275.', 'PR #275'),
      cited('/* See issues #12 and #13. */\nrun();', 'issues #12'),
    ],
  });
});
