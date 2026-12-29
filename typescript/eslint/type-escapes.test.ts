import { resolve } from 'node:path';
import { ESLint, Linter } from 'eslint';
import { expect, test } from 'vitest';

const TYPESCRIPT = resolve(import.meta.dirname, '..');
const RULES = ['no-restricted-syntax', '@typescript-eslint/ban-ts-comment'];

/**
 * What the repository's config reports for `code` at `path`, under these rules
 * alone. They need no type information, and with it the parser would read the
 * file on disk in CI instead of `code`.
 */
async function errors(path: string, code: string): Promise<(string | null)[]> {
  const config = await new ESLint({ cwd: TYPESCRIPT }).calculateConfigForFile(resolve(TYPESCRIPT, path)) as Linter.Config;
  const messages = new Linter().verify(code, {
    files: ['**/*.{ts,mts}'],
    languageOptions: { parser: config.languageOptions!.parser },
    plugins: config.plugins,
    rules: Object.fromEntries(RULES.map((rule) => [rule, config.rules![rule]])),
  }, { filename: path });
  return messages.map((message) => message.ruleId);
}

test('production code may not cast to any, and still names environment variables statically', async () => {
  const code = "export const cast = JSON.parse('1') as any;\nexport const name = process.env['HOME'];\nexport const typed = JSON.parse('1') as Set<any>;\n";
  expect(await errors('packages/engine/src/index.ts', code)).toEqual(['no-restricted-syntax', 'no-restricted-syntax']);
  expect(await errors('packages/engine/src/index.mts', '<any>JSON.parse("1");')).toEqual(['no-restricted-syntax']);
  expect(await errors('packages/engine/src/contracts/errors.test.ts', code)).toEqual(['no-restricted-syntax']);
});

test('production code may not read a number loosely', async () => {
  const loose = "export const a = parseInt(text, 10);\nexport const b = Number.parseFloat(text);\nexport const c = Number(text) || 50;\n";
  expect(await errors('packages/engine/src/index.ts', loose)).toEqual(['no-restricted-syntax', 'no-restricted-syntax', 'no-restricted-syntax']);
  expect(await errors('packages/engine/src/index.ts', 'export const byte = Number.parseInt(hex, 16);\nexport const n = Number(text);\n')).toEqual([]);
});

test('production code may not copy the list of efforts', async () => {
  expect(await errors('packages/engine/src/index.ts', "export const levels = new Set(['low', 'medium', 'high', 'xhigh']);\n")).toEqual(['no-restricted-syntax']);
  expect(await errors('packages/core/src/types.ts', "export const REASONING_EFFORTS = ['none', 'low', 'medium', 'high'] as const;\n")).toEqual([]);
  expect(await errors('packages/engine/src/index.ts', "export const levels = ['low', 'high'];\nexport const some = REASONING_EFFORTS.filter((effort) => effort !== 'none');\n")).toEqual([]);
});

test('no file may silence the compiler with ts-ignore or ts-nocheck', async () => {
  const banned = '@typescript-eslint/ban-ts-comment';
  expect(await errors('packages/engine/src/index.ts', '// @ts-ignore\nexport const a = 1;\n')).toEqual([banned]);
  expect(await errors('packages/engine/src/contracts/errors.test.ts', '// @ts-nocheck\nexport const a = 1;\n')).toEqual([banned]);
  expect(await errors('packages/engine/src/contracts/errors.test.ts', '// @ts-expect-error a wrong call\nexport const a = 1;\n')).toEqual([]);
});

test('production code may not expect a compiler error', async () => {
  const code = '// @ts-expect-error a wrong call\nexport const a = 1;\n';
  expect(await errors('packages/engine/src/index.ts', code)).toEqual(['@typescript-eslint/ban-ts-comment']);
});

test('no file may give any another name', async () => {
  const code = 'export type Loose = any;\nexport type Rows = Record<string, any>;\n';
  expect(await errors('packages/engine/src/index.ts', code)).toEqual(['no-restricted-syntax']);
  expect(await errors('packages/engine/src/contracts/errors.test.ts', code)).toEqual(['no-restricted-syntax']);
});
