import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'vitest';
import { repositoryRoot } from './authority.mjs';
import { consume, closeConsumers } from './parity.mjs';
import { packageProvenance, pythonConsumerPath, rustConsumerPath, rustEngineConsumerPath } from './provenance.mjs';
import { checkpointLiveInvocation } from './live-support.mjs';

test('Python execution selects the Tokedex interpreter override', () => {
  const path = join(tmpdir(), 'tokedex-python-consumer');
  assert.equal(pythonConsumerPath({}), join(repositoryRoot, 'python/.venv/bin/python'));
  assert.equal(pythonConsumerPath({ TOKEDEX_SDK_PYTHON: path }), path);
  assert.equal(pythonConsumerPath({ TOKEDEX_SDK_PYTHON: relative(repositoryRoot, path) }), path);
});

test('TypeScript provenance discovers the unscoped SDK and its workspace dependencies', async () => {
  const provenance = await packageProvenance(['typescript']);
  assert.match(provenance.typescript.sha256, /^[0-9a-f]{64}$/u);
  assert.ok(provenance.typescript.files > 1, 'runtime provenance includes the SDK and its dependencies');
});

test('Rust execution and provenance use the same explicit immutable consumer', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sdk-consumer-'));
  const path = join(directory, 'qualified-consumer.mjs');
  const bytes = `#!${process.execPath}\nimport { createInterface } from 'node:readline';\ncreateInterface({ input: process.stdin }).on('line', line => process.stdout.write(JSON.stringify({ selected: 'immutable-fixture', operation: JSON.parse(line).operation }) + '\\n'));\n`;
  const original = process.env.TOKEDEX_SDK_RUST_CONSUMER;
  const environment = { ...process.env, TOKEDEX_SDK_RUST_CONSUMER: path, TOKEDEX_ENGINE_RUST_CONSUMER: path };
  try {
    await writeFile(path, bytes, { mode: 0o755 });
    assert.equal(rustConsumerPath({}), join(repositoryRoot, 'rust/target/debug/examples/sdk_consumer'));
    assert.equal(rustConsumerPath(environment), path);
    assert.equal(rustConsumerPath({ TOKEDEX_SDK_RUST_CONSUMER: relative(repositoryRoot, path) }), path);
    assert.deepEqual(await consume('rust', { operation: 'fixture-probe' }, environment), { selected: 'immutable-fixture', operation: 'fixture-probe' });
    assert.equal(rustEngineConsumerPath({}), join(repositoryRoot, 'rust/target/debug/examples/engine_consumer'));
    assert.equal(rustEngineConsumerPath(environment), path);
    assert.deepEqual(await consume('rust', { operation: 'responses.create' }, environment), { selected: 'immutable-fixture', operation: 'responses.create' });
    const internal = await packageProvenance(['rust'], environment, 'engine');
    assert.equal(internal.rust.consumerSurface, 'engine');
    assert.equal(internal.rust.consumerBinarySha256, createHash('sha256').update(bytes).digest('hex'));
    const provenance = await packageProvenance(['rust'], environment);
    assert.equal(provenance.rust.consumerBinarySha256, createHash('sha256').update(bytes).digest('hex'));
    const report = { packages: provenance, cells: [] };
    const checkpoint = join(directory, 'checkpoint.json');
    const persist = () => writeFile(checkpoint, JSON.stringify(report));
    const first = { language: 'rust', operation: 'fixture-probe' };
    report.cells.push(first);
    await checkpointLiveInvocation(report, first, 'rust', persist, environment);
    assert.equal(JSON.parse(await readFile(checkpoint, 'utf8')).cells[0].disposition, 'in-progress', 'the cell exists on disk before transport starts');
    await writeFile(path, `${bytes}\n// changed consumer\n`);
    const second = { language: 'rust', operation: 'fixture-probe' };
    report.cells.push(second);
    let invoked = false;
    await assert.rejects(async () => {
      await checkpointLiveInvocation(report, second, 'rust', persist, environment);
      invoked = true;
    }, /frozen rust package changed/u);
    assert.equal(invoked, false, 'a changed executable cannot dispatch the next call');
    const interrupted = JSON.parse(await readFile(checkpoint, 'utf8'));
    assert.equal(interrupted.cells[1].disposition, 'interrupted');
    assert.equal(interrupted.interruption.reason, 'frozen-package-changed');
    assert.deepEqual(interrupted.interruption.packages, ['rust']);
    assert.equal(interrupted.cells[1].requests, undefined, 'a stopped preflight invents no provider result');
    assert.equal(process.env.TOKEDEX_SDK_RUST_CONSUMER, original);
  } finally {
    closeConsumers();
    await rm(directory, { recursive: true, force: true });
  }
});
