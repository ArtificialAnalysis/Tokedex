import { test } from 'vitest';
import { RuleTester } from 'eslint';
import tsParser from '@typescript-eslint/parser';
import rule from './require-public-jsdoc.js';

const ruleTester = new RuleTester({
  languageOptions: { parser: tsParser, ecmaVersion: 'latest', sourceType: 'module' },
});

test('requires doc comments on exports and their public members', () => {
  ruleTester.run('require-public-jsdoc', rule, {
    valid: [
      '/** Does it. */\nexport function run(): void {}',
      '/** Options. */\nexport interface Options {\n  /** The name. */\n  readonly name: string;\n}',
      '/** A type. */\nexport type Kind = "a" | "b";',
      '/** A value. */\nexport const value = 1;',
      '/** Overloaded. */\nexport function run(a: string): void;\nexport function run(a: number): void;\nexport function run(a: unknown): void {}',
      '/** A class. */\nexport class Thing {\n  #hidden = 1;\n  private secret = 2;\n  constructor() {}\n  /** Runs. */\n  run(): void {}\n}',
      '/** Resources. */\nexport interface Resource {\n  /** Creates. */\n  create(a: string): void;\n  create(a: number): void;\n}',
      'function internal(): void {}',
      'interface Internal { name: string }',
      'export { other } from "./other.js";',
    ],
    invalid: [
      { code: 'export function run(): void {}', errors: [{ messageId: 'missing' }] },
      { code: '// Not a doc comment.\nexport const value = 1;', errors: [{ messageId: 'missing' }] },
      { code: 'export type Kind = "a";', errors: [{ messageId: 'missing' }] },
      { code: '/** Options. */\nexport interface Options {\n  readonly name: string;\n}', errors: [{ messageId: 'missing' }] },
      { code: '/** A class. */\nexport class Thing {\n  run(): void {}\n}', errors: [{ messageId: 'missing' }] },
    ],
  });
});
