import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createClientRequestLifecycleV2 } from './client-request-lifecycle-v2.js';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}

test('public delivery permits a pending tool request but controller settlement precedes its execution', async () => {
  const delivered = deferred();
  const release = deferred();
  const secondStarted = deferred();
  const outcomes: string[] = [];
  const lifecycle = createClientRequestLifecycleV2<number>({ signal: new AbortController().signal,
    executeRequest: async (request, { afterDelivery }) => {
      if (request === 1) {
        const outcome = afterDelivery();
        delivered.resolve();
        outcomes.push(await outcome);
        await release.promise; // Simulated controller settlement, after EOF.
      } else {
        const outcome = afterDelivery();
        secondStarted.resolve();
        outcomes.push(await outcome);
      }
    },
  });
  const first = lifecycle.submit(1);
  await delivered.promise;
  const second = lifecycle.submit(2);
  assert.deepEqual(outcomes, []);
  release.resolve();
  await first;
  await secondStarted.promise;
  await lifecycle.finishTurn(1, () => undefined);
  await second;
  assert.deepEqual(outcomes, ['continue', 'continue']);
  assert.equal(lifecycle.completed, false);
  lifecycle.stop();
});

test('three turn oracles gate the last reservation without an extra request', async () => {
  const deliveries = [deferred(), deferred(), deferred()];
  const outcomes: string[] = [];
  const lifecycle = createClientRequestLifecycleV2<number>({ signal: new AbortController().signal,
    executeRequest: async (request, { afterDelivery }) => {
      const outcome = afterDelivery();
      deliveries[request - 1]!.resolve();
      outcomes.push(await outcome);
    },
  });
  let validations = 0;
  for (let turn = 1; turn <= 3; turn++) {
    const request = lifecycle.submit(turn);
    await deliveries[turn - 1]!.promise;
    assert.equal(lifecycle.completed, false, 'EOF does not establish client success');
    await lifecycle.finishTurn(turn, () => { validations++; });
    await request;
  }
  assert.equal(validations, 3);
  assert.deepEqual(outcomes, ['continue', 'continue', 'passed']);
  assert.equal(lifecycle.completed, true);
  await assert.rejects(lifecycle.submit(4), /closed/);
});

test('overlap before delivery aborts the active request and starts no second executor', async () => {
  const entered = deferred();
  let calls = 0;
  const lifecycle = createClientRequestLifecycleV2<number>({ signal: new AbortController().signal,
    executeRequest: async (_request, { signal }) => {
      calls++;
      const aborted = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      entered.resolve();
      await aborted;
      throw new Error('cancelled delivery');
    },
  });
  const first = assert.rejects(lifecycle.submit(1));
  await entered.promise;
  await assert.rejects(lifecycle.submit(2), /overlap/);
  await first;
  assert.equal(calls, 1);
});

test('oracle failure and cancellation after EOF cannot produce a completed case', async () => {
  for (const cancellation of [false, true]) {
    const delivered = deferred();
    const abort = new AbortController();
    const lifecycle = createClientRequestLifecycleV2<number>({ signal: abort.signal,
      executeRequest: async (_request, { afterDelivery }) => {
        const outcome = afterDelivery();
        delivered.resolve();
        await outcome;
      },
    });
    const rejected = assert.rejects(lifecycle.submit(1));
    await delivered.promise;
    if (cancellation) abort.abort();
    else await assert.rejects(lifecycle.finishTurn(1, () => { throw new Error('missing task oracle'); }));
    await rejected;
    assert.equal(lifecycle.completed, false);
    await assert.rejects(lifecycle.submit(2), /closed/);
  }
});

test('an asynchronous oracle is rejected without waiting for its unresolved promise', async () => {
  const delivered = deferred();
  const lifecycle = createClientRequestLifecycleV2<number>({ signal: new AbortController().signal,
    executeRequest: async (_request, { afterDelivery }) => {
      const outcome = afterDelivery();
      delivered.resolve();
      await outcome;
    },
  });
  const neverSettles = (): unknown => new Promise<void>(() => undefined);
  const request = assert.rejects(lifecycle.submit(1));
  await delivered.promise;
  await assert.rejects(lifecycle.finishTurn(1, neverSettles));
  await request;
  assert.equal(lifecycle.completed, false);
});
