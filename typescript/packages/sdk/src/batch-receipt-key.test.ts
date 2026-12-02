import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, onTestFinished } from 'vitest';
import { localBatchReceiptSecret } from './batch-receipt-key.js';
import { BatchClientError, embeddedBatches } from './batch.js';

it('creates one private key across concurrent first uses and refuses unsafe local state before dispatch', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sdk-batch-key-'));
  const oldState = process.env.XDG_STATE_HOME;
  const oldSecret = process.env.TOKEDEX_BATCH_RECEIPT_SECRET;
  const restore = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  onTestFinished(async () => {
    restore('XDG_STATE_HOME', oldState);
    restore('TOKEDEX_BATCH_RECEIPT_SECRET', oldSecret);
    await rm(root, { recursive: true, force: true });
  });
  process.env.XDG_STATE_HOME = join(root, 'state');
  delete process.env.TOKEDEX_BATCH_RECEIPT_SECRET;
  const app = join(process.env.XDG_STATE_HOME, 'tokedex');
  const path = join(app, 'batch-receipt.key');
  const keys = await Promise.all(Array.from({ length: 12 }, () => localBatchReceiptSecret()));
  assert.equal(new Set(keys).size, 1);
  assert.match(keys[0]!, /^[0-9a-f]{64}$/u);
  assert.equal(await readFile(path, 'utf8'), keys[0] + '\n');
  assert.deepEqual(await readdir(app), ['batch-receipt.key']);
  if (process.platform !== 'win32') {
    assert.equal((await lstat(app)).mode & 0o777, 0o700);
    assert.equal((await lstat(path)).mode & 0o777, 0o600);
  }
  let dispatches = 0;
  const engine: Parameters<typeof embeddedBatches>[0] = {
    submitBatch: async () => { dispatches++; throw new Error('dispatched'); },
    reopenBatch: async () => assert.fail('no job exists'),
  };
  const batches = embeddedBatches(engine, 'fixture', {}, Date.now);
  const submit = () => batches.create({ model: 'fixture', operation: 'messages', items: [{ customId: 'one', body: {} }] });
  const unavailable = (error: unknown) => error instanceof BatchClientError && error.status === 503;
  await writeFile(path, 'broken\n');
  await assert.rejects(submit(), unavailable);
  assert.equal(await readFile(path, 'utf8'), 'broken\n', 'corrupt keys must never be silently rotated');
  if (process.platform !== 'win32') {
    await writeFile(path, keys[0] + '\n');
    await chmod(path, 0o644);
    await assert.rejects(submit(), unavailable);
    await unlink(path);
    const other = join(root, 'other.key');
    await writeFile(other, keys[0] + '\n', { mode: 0o600 });
    await symlink(other, path);
    await assert.rejects(submit(), unavailable);
    await unlink(path);
    await mkdir(path);
    await assert.rejects(submit(), unavailable);
  }
  assert.equal(dispatches, 0);
  process.env.TOKEDEX_BATCH_RECEIPT_SECRET = 'fixture-env-secret';
  await assert.rejects(submit(), (error: unknown) => error instanceof BatchClientError && error.status === 502);
  assert.equal(dispatches, 1, 'an explicitly configured secret bypasses local key storage');
});
