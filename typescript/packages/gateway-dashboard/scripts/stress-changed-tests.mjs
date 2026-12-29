// Runs the browser tests a change can affect again and again on a slow
// computer with late, uneven replies (test/stress.mjs), so a test or a page
// that only sometimes works fails before it merges. gateway.yml's
// `browser-stress` job runs it on a pull request.
//
//   node scripts/stress-changed-tests.mjs --base <commit> [--workers <n>]
//
// The tests the change wrote or edited run first, ten times each while they
// are few. Then come the tests that name what the changed files show, those
// with the rarest names first, and a sample of the rest. The numbers of runs
// are capped, so the job's time does not grow with the change. The seed is the
// commit's own: a rerun chooses the same tests and the same delays.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { isInvokedAsMain } from '../../../scripts/invoked-as-main.mjs';

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** Runs of the tests a change wrote, and how often each runs when they are few. */
const CHANGED_RUNS = 60;
const REPEATS = 10;
/** Runs of other tests, once each. Half are chosen for what they name; the rest at random. */
const OTHER_RUNS = 80;

/** Every browser test, with the lines of its file it takes up and how many cases a loop makes of it. */
export function testsIn({ suites }, source) {
  const specs = suites.flatMap(function specsOf(suite) {
    return [...(suite.specs ?? []), ...(suite.suites ?? []).flatMap(specsOf)];
  });
  return specs.map(({ file, line }) => {
    const next = Math.min(...specs.filter((other) => other.file === file && other.line > line).map((other) => other.line));
    const cases = specs.filter((other) => other.file === file && other.line === line).length;
    return { file, line, end: next - 1, cases, text: source(file).split('\n').slice(line - 1, next - 1).join('\n') };
  }).filter((test, index, all) => all.findIndex(({ file, line }) => file === test.file && line === test.line) === index);
}

/** The lines each file has after a change that the change wrote: `git diff --unified=0`. */
export function changedLines(diff) {
  const files = new Map();
  let lines;
  for (const line of diff.split('\n')) {
    const file = /^\+\+\+ b\/(.+)$/u.exec(line)?.[1];
    if (file !== undefined) files.set(file, lines = []);
    const [, start, count = '1'] = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/u.exec(line) ?? [];
    // A hunk that only removes lines sits after the line it names.
    if (start !== undefined) lines?.push([Number(start), Number(start) + Math.max(Number(count), 1) - 1]);
  }
  return files;
}

/** What a page's source shows a person: its quoted and JSX text that starts as a label does. */
export function shownText(source) {
  return new Set([...source.matchAll(/'([^'\n]+)'|"([^"\n]+)"|>\s*([^<>{}\n]+?)\s*(?=[<{\n])/gu)]
    .map((match) => match[1] ?? match[2] ?? match[3])
    .filter((text) => /^[A-Z][a-z]+(?: \S+)*$/u.test(text) && text.length >= 6 && text.length <= 80));
}

/** The tests that name any of `shown`, those that share a name with the fewest others first. */
export function testsNaming(tests, shown) {
  const scores = new Map();
  for (const text of shown) {
    const naming = tests.filter((test) => test.text.includes(text));
    for (const test of naming) scores.set(test, (scores.get(test) ?? 0) + 1 / naming.length);
  }
  return [...scores].sort(([, left], [, right]) => right - left).map(([test]) => test);
}

/** `items` in an order `seed` chooses. */
export function shuffled(items, seed) {
  const rank = (index) => {
    const mixed = Math.imul((seed ^ index) + 0x9e3779b9, 0x85ebca6b);
    return Math.imul(mixed ^ (mixed >>> 13), 0xc2b2ae35) >>> 0;
  };
  return items.map((item, index) => [rank(index), item]).sort(([left], [right]) => left - right).map(([, item]) => item);
}

const casesOf = (tests) => tests.reduce((total, { cases }) => total + cases, 0);

/** The first of `tests` that fit in `runs` runs, a case each: always one, however many cases it has. */
function capped(tests, runs) {
  const chosen = [];
  for (const test of tests) if (chosen.length === 0 || casesOf(chosen) + test.cases <= runs) chosen.push(test);
  return chosen;
}

/** What to run for a change: its own tests, and others it may affect. */
export function chooseTests({ tests, changed, sources, seed }) {
  const own = capped(shuffled(tests.filter(({ file, line, end }) => (changed.get(`test/${file}`) ?? []).some(([from, to]) => from <= end && to >= line)), seed), CHANGED_RUNS);
  const rest = shuffled(tests.filter((test) => !own.includes(test)), seed);
  const naming = capped(testsNaming(rest, new Set(sources.flatMap((source) => [...shownText(source)]))), OTHER_RUNS / 2);
  return {
    own,
    repeats: Math.max(1, Math.min(REPEATS, Math.floor(CHANGED_RUNS / casesOf(own)))),
    others: capped([...naming, ...rest.filter((test) => !naming.includes(test))], OTHER_RUNS),
  };
}

function main() {
  const { values: { base, workers } } = parseArgs({ options: { base: { type: 'string' }, workers: { type: 'string' } } });
  if (base === undefined) throw new Error('Pass --base <commit>: what the change is compared with');
  const git = (...args) => execFileSync('git', args, { cwd: PACKAGE, encoding: 'utf8', maxBuffer: 2 ** 28 });
  const playwright = (args, options) => spawnSync('pnpm', ['exec', 'playwright', 'test', ...args], { cwd: PACKAGE, encoding: 'utf8', maxBuffer: 2 ** 28, ...options });

  const changed = changedLines(git('diff', '--unified=0', '--relative', '--no-ext-diff', '--diff-filter=d', base, '--', '.'));
  const listed = playwright(['--list', '--reporter=json']);
  if (listed.status !== 0) throw new Error(`Playwright could not list the browser tests:\n${listed.stdout}${listed.stderr}`);
  const read = (file) => readFileSync(resolve(PACKAGE, file), 'utf8');
  const tests = testsIn(JSON.parse(listed.stdout), (file) => read(`test/${file}`));
  const sources = [...changed.keys()].filter((file) => /^(?:frontend|src)\/.+\.tsx?$/u.test(file) && !/\.(?:test|fixtures|generated)\./u.test(file)).map(read);
  const seed = Number.parseInt(git('rev-parse', 'HEAD^{tree}').slice(0, 7), 16);
  const { own, repeats, others } = chooseTests({ tests, changed, sources, seed });

  for (const [what, chosen, times] of [['this change wrote or edited', own, repeats], ['this change may affect', others, 1]]) {
    if (chosen.length === 0) continue;
    console.log(`\n${casesOf(chosen)} tests ${what}, ${times === 1 ? 'once' : `${times} times`} each, with TOKEDEX_TEST_STRESS=${seed}`);
    const run = playwright([...(workers === undefined ? [] : ['--workers', workers]), '--repeat-each', String(times), ...chosen.map(({ file, line }) => `${file}:${line}`)], { stdio: 'inherit', env: { ...process.env, TOKEDEX_TEST_STRESS: String(seed) } });
    if (run.status !== 0) return run.status ?? 1;
  }
  return 0;
}

if (isInvokedAsMain(import.meta.url)) process.exitCode = main();
