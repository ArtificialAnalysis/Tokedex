import { expect, test } from 'vitest';

import { changedLines, chooseTests, shownText, testsIn, testsNaming } from './stress-changed-tests.mjs';

/** Four tests of three lines each, every one naming a button of its own and Save. */
const SOURCE = ['one', 'two', 'three', 'four'].map((name) => `test('${name}', async () => {\n  await click('Open ${name}'); await click('Save');\n});`).join('\n');
const LIST = { suites: [{ specs: [{ file: 'a.test.mjs', line: 1 }, { file: 'a.test.mjs', line: 4 }], suites: [{ specs: [{ file: 'a.test.mjs', line: 7 }, { file: 'a.test.mjs', line: 10 }, { file: 'a.test.mjs', line: 10 }] }] }] };
const tests = testsIn(LIST, () => SOURCE);

test('each test takes up its file from its own line to the next test, listed once however many cases it has', () => {
  expect(tests.map(({ line, end, cases }) => [line, end, cases])).toEqual([[1, 3, 1], [4, 6, 1], [7, 9, 1], [10, Infinity, 2]]);
  expect(tests[1].text).toBe("test('two', async () => {\n  await click('Open two'); await click('Save');\n});");
});

test('a diff gives the lines the change wrote, and where it only took lines away', () => {
  const changed = changedLines('diff --git a/test/a.test.mjs b/test/a.test.mjs\n--- a/test/a.test.mjs\n+++ b/test/a.test.mjs\n@@ -5 +5,2 @@ x\n-old\n+new\n+newer\n@@ -9,2 +10,0 @@\n-gone\n-gone\n');
  expect([...changed]).toEqual([['test/a.test.mjs', [[5, 6], [10, 10]]]]);
});

test('labels are read from quoted and JSX text, and code is not', () => {
  expect([...shownText(`<Button title="Close drawer">Create key</Button>\nconst path = '/control/v1/me'; const kind = 'inference';\n<h2>Key defaults</h2>`)]).toEqual(['Close drawer', 'Create key', 'Key defaults']);
});

test('the tests that name what fewest others do come first', () => {
  expect(testsNaming(tests, new Set(['Save', 'Open three'])).map(({ line }) => line)).toEqual([7, 1, 4, 10]);
});

test('a change runs its own tests repeatedly, then the tests that name what it shows, and always the same ones', () => {
  const change = { tests, changed: new Map([['test/a.test.mjs', [[5, 5]]], ['frontend/three.tsx', [[1, 1]]]]), sources: ['<Button>Open three</Button>'], seed: 7 };
  const chosen = chooseTests(change);
  expect(chosen.own.map(({ line }) => line)).toEqual([4]);
  expect(chosen.repeats).toBe(10);
  expect(chosen.others).toHaveLength(3);
  expect(chosen.others[0].line).toBe(7);
  expect(chooseTests(change)).toEqual(chosen);
});

test('the runs are capped however much a change touches', () => {
  const many = Array.from({ length: 600 }, (_, index) => ({ file: 'b.test.mjs', line: index + 1, end: index + 1, cases: 1, text: '' }));
  const { own, repeats, others } = chooseTests({ tests: many, changed: new Map([['test/b.test.mjs', [[1, 40]]]]), sources: [], seed: 3 });
  expect([own.length * repeats, others.length]).toEqual([40, 80]);
  expect(chooseTests({ tests: many, changed: new Map([['test/b.test.mjs', [[1, 600]]]]), sources: [], seed: 3 }).own).toHaveLength(60);
  // Each case of a loop is a run.
  const loops = chooseTests({ tests: many.map((test) => ({ ...test, cases: 8 })), changed: new Map([['test/b.test.mjs', [[1, 600]]]]), sources: [], seed: 3 });
  expect([loops.own.length, loops.others.length]).toEqual([7, 10]);
});
