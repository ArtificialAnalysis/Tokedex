import { resolve } from 'node:path';
import { ESLint, Linter } from 'eslint';
import { expect, test } from 'vitest';

const TYPESCRIPT = resolve(import.meta.dirname, '..');
const config = await new ESLint({ cwd: TYPESCRIPT }).calculateConfigForFile(resolve(TYPESCRIPT, 'packages/engine/src/index.ts')) as Linter.Config;

/** What one rule reports for `code`, with the options the repository gives it. The file is never on disk, so the parser reads `code`. */
function reported(rule: string, code: string): number[] {
  const messages = new Linter({ cwd: import.meta.dirname }).verify(code, {
    files: ['**/*.ts'],
    languageOptions: {
      parser: config.languageOptions!.parser,
      parserOptions: { projectService: { allowDefaultProject: ['*.ts'], defaultProject: '../tsconfig.base.json' }, tsconfigRootDir: import.meta.dirname },
    },
    plugins: config.plugins,
    rules: { [rule]: config.rules![rule] },
  }, { filename: 'typed-rules-fixture.ts' });
  expect(messages.map((message) => message.ruleId)).toEqual(messages.map(() => rule));
  return messages.map((message) => message.line);
}

test('a promise is awaited, returned or marked void, and is never passed where nothing awaits it', () => {
  expect(reported('@typescript-eslint/no-floating-promises', `declare function save(): Promise<void>;
save();
void save();
await save();
`)).toEqual([2]);
  expect(reported('@typescript-eslint/no-misused-promises', `declare function on(listener: () => void): void;
declare function save(): Promise<void>;
on(async () => { await save(); });
on(() => { void save(); });
if (save()) on(() => {});
`)).toEqual([3, 5]);
});

test('an assertion that changes nothing is refused', () => {
  expect(reported('@typescript-eslint/no-unnecessary-type-assertion', `declare const name: string;
declare const maybe: string | undefined;
export const values = [name as string, name!, maybe!, maybe as string];
`)).toEqual([3, 3]);
});

test('a switch covers its union or has a default, and always has one when its value is not a union', () => {
  expect(reported('@typescript-eslint/switch-exhaustiveness-check', `declare const kind: 'a' | 'b';
declare const status: string;
export function check(): void {
  switch (kind) { case 'a': break; }
  switch (kind) { case 'a': break; case 'b': break; }
  switch (kind) { case 'a': break; default: break; }
  switch (status) { case 'a': break; }
  switch (status) { case 'a': break; default: break; }
}
`)).toEqual([4, 7]);
});

test('an unused name is refused unless an underscore says it is deliberate', () => {
  expect(reported('@typescript-eslint/no-unused-vars', `const left = 1;
const _kept = 1;
type _Checked = string;
export const first = (used: number, _second: number) => used;
export const last = (used: number, second: number) => used;
export const { left: _dropped, ...rest } = { left: 1, right: 2 };
`)).toEqual([1, 5]);
});
