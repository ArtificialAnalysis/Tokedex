import assert from 'node:assert/strict';
import { test } from 'vitest';
import { resourceCleanup } from './resource-cleanup.js';


test('resource cleanup retains HTTP failure first, runs every step and does not flatten external aggregates', async () => {
  const http = new Error('HTTP close');
  const external = new AggregateError([new Error('external member')], 'external cleanup');
  const last = new Error('last cleanup');
  const order: string[] = [];
  const cleanup = resourceCleanup([
    () => { order.push('first'); throw external; },
    () => { order.push('last'); throw last; },
  ], 'fixture');
  await assert.rejects(cleanup.close(async () => { order.push('http'); throw http; }), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [http, external, last]);
    assert.equal(error.errors[0], http);
    assert.equal(error.errors[1], external);
    return true;
  });
  assert.deepEqual(order, ['http', 'first', 'last']);
});

test('resource cleanup preserves original startup identity on success and aggregates cleanup failures in order', async () => {
  const original = { syntheticStartupFailure: true };
  const order: string[] = [];
  await assert.rejects(resourceCleanup([() => { order.push('success'); }], 'fixture').failedStartup(original),
    (error: unknown) => error === original);
  const external = new AggregateError([new Error('member')], 'external');
  await assert.rejects(resourceCleanup([
    () => { order.push('failure'); throw external; },
    () => { order.push('after'); },
  ], 'fixture').failedStartup(original), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors[0], original);
    assert.equal(error.errors[1], external);
    assert.equal(error.errors.length, 2);
    return true;
  });
  assert.deepEqual(order, ['success', 'failure', 'after']);
});
