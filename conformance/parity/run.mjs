// Launch framework tests only. The temporary exchanges include a disposable
// signing identity. Publish only the verifier's separate report directory.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { selection } from './compatibility/selection.mjs';
import { testConcurrency } from '../../typescript/vitest.concurrency.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const selected = selection(process.argv.slice(2), process.env);
const { filter, drivers } = selected;
const workers = filter ? 1 : testConcurrency() ?? Math.min(32, availableParallelism());
assert.ok(Number.isSafeInteger(workers) && workers >= 1 && workers <= 32, 'Use 1–32 workers');
const report = process.env.TOKEDEX_PARITY_REPORT
  ? resolve(process.env.TOKEDEX_PARITY_REPORT)
  : mkdtempSync(join(tmpdir(), 'sdk-report-'));
if (process.env.TOKEDEX_PARITY_REPORT) mkdirSync(report, { mode: 0o700 });
const vitest = [process.execPath, 'node_modules/vitest/vitest.mjs', 'run'];
const compatibility = [
  ...vitest,
  '--config',
  'packages/gateway/vitest.compatibility.config.mts',
  '--reporter=dot',
];
const cargo = [
  'cargo',
  'test',
  ...['engine', 'codecs', 'core'].flatMap((p) => ['--config', 'profile.dev.package.tokedex-' + p + '.opt-level=2']),
  '-p',
  'tokedex',
  '--test',
  'parity',
  '--locked',
];
// On larger runners split the independent SDK replays between two pools.
// Keep smaller local runs and single-case diagnostics serial across languages.
const parallel = workers >= 8;
const goldenWorkers = parallel ? Math.floor(workers / 2) : workers;
// Rust replays the routed catalogue much more slowly than Python.
// Reserve about a third of the cores for Python, rounding up.
const pythonWorkers = parallel ? Math.ceil(workers * 5 / 16) : workers;
const rustWorkers = parallel ? workers - pythonWorkers : workers;
const pytest = (count) => ['uv', 'run', '--no-sync', 'pytest', '-n', String(count), '-q', '--tb=short'];
const referenceWorkers = Math.min(workers, 16);
const timings = { workers, referenceWorkers, pythonWorkers, rustWorkers };
const start = performance.now();
const elapsed = (since) => Math.round((performance.now() - since) / 10) / 100;

function run(label, subtree, [program, ...args], options = {}) {
  const t = performance.now();
  return new Promise((resolve) => {
    const job = spawn(program, args, {
      cwd: join(root, subtree),
      // Node can switch its output descriptors to nonblocking mode. Give
      // Python and Rust their own pipes so progress writes cannot hit EAGAIN
      // when Vitest fills the CI log pipe. Forward both streams with backpressure.
      stdio: program === process.execPath ? 'inherit' : ['inherit', 'pipe', 'pipe'],
      env: { ...process.env, AA_TEST_CONCURRENCY: String(workers), ...options },
    });
    job.stdout?.pipe(process.stdout, { end: false });
    job.stderr?.pipe(process.stderr, { end: false });
    job.on('error', (error) => console.error(label, error.message));
    job.once('close', (code) => {
      timings[label] = { seconds: elapsed(t), code };
      console.log(label, code === 0 ? 'passed' : 'failed', timings[label].seconds + 's');
      if (code !== 0) process.exitCode = 1;
      resolve(code === 0);
    });
  });
}

// Run every driver even after another fails. Keep the sealed expectations
// independent of the comparison with the current gateway.
async function goldens(build) {
  const started = performance.now();
  // Vitest workers wait on the shared catalogue and on curl. Use that
  // time for Python, then Rust, against the same read-only goldens.
  const vitestRun = run('golden-ts', 'typescript', [...vitest, '--project', 'parity:gateway', '--project', 'parity:typescript']);
  if (!parallel) await vitestRun;
  const py = await run('golden-py', 'python', [...pytest(goldenWorkers), 'tests/parity']);
  const rs = (await build) && await run('golden-rs', 'rust', [...cargo, '--', '--test-threads', String(goldenWorkers)]);
  const ts = await vitestRun;
  const read = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url)));
  const ids = readdirSync(new URL('cases/', import.meta.url), { recursive: true }).filter((file) => file.endsWith('.json')).map((file) => file.slice(0, -'.json'.length));
  const modes = { embedded: 0, 'gateway-client': 0 };
  for (const id of ids)
    for (const mode of read('cases/' + id + '.json').modes) modes[mode]++;
  const summary = { passed: ts && py && rs, seconds: elapsed(started), fixtures: ids.length, modes };
  writeFileSync(join(report, 'goldens.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log('Committed parity fixtures', summary);
}

async function catalogue(matrix, build) {
  const env = {
    TOKEDEX_PARITY_MATRIX: matrix,
    TOKEDEX_PARITY_REPORT: report,
    TOKEDEX_PARITY_CASE: filter,
    TOKEDEX_PARITY_LANGUAGES: drivers.join(','),
    AA_TEST_CONCURRENCY: '1',
  };
  const replayed = await Promise.all(
    Array.from({ length: referenceWorkers }, (_, index) =>
      run('reference-' + index, 'typescript', compatibility, {
        ...env,
        MATRIX_INDEX: String(index),
        MATRIX_SHARDS: String(referenceWorkers),
        TOKEDEX_PARITY_PHASE: 'reference',
      }),
    ),
  );
  // Retain both drivers' evidence when one fails. Verification also checks
  // missing files, IDs, unexpected results and incomplete reference batches.
  const hasReference = replayed.some(Boolean);
  const pythonRun = !drivers.includes('python') || hasReference && run('python', 'python', [...pytest(pythonWorkers), 'tests/parity/catalogue_matrix.py'], env);
  if (!parallel) await pythonRun;
  const rs = !drivers.includes('rust') || (await build) && hasReference &&
    await run('rust', 'rust', [...cargo, '--', 'catalogue-matrix', '--test-threads', String(rustWorkers)], env);
  const py = await pythonRun;
  await run('compare', 'typescript', compatibility, {
    ...env,
    TOKEDEX_PARITY_PHASE: 'verify',
    TOKEDEX_PARITY_DRIVERS: replayed.every(Boolean) && py && rs ? 'complete' : 'failed',
  });
}

console.log('SDK parity report', report);
const matrix = mkdtempSync(join(tmpdir(), 'sdk-exchanges-'));
try {
  const build = drivers.includes('rust') && run('build', 'rust', [...cargo, '--no-run'], { CARGO_BUILD_JOBS: String(Math.min(workers, 6)) });
  if (selected.goldens) await goldens(build);
  if (selected.catalogue) await catalogue(matrix, build);
} finally {
  rmSync(matrix, { recursive: true, force: true });
  timings.totalSeconds = elapsed(start);
  writeFileSync(join(report, 'timings.json'), JSON.stringify(timings, null, 2) + '\n');
  console.log('SDK parity report', report, timings.totalSeconds + 's');
}
