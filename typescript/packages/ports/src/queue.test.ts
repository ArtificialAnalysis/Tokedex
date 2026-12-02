import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { createInMemoryBlobStore } from './blob-store.js';
import { createInMemoryQueueFactory } from './queue.js';

describe('in-memory queue', () => {
  it('delivers in batches, retries unacknowledged messages and dead-letters after the attempt cap', async () => {
    const dead: Array<{ body: unknown; attempts: number }> = [];
    const queues = createInMemoryQueueFactory({ maxBatchSize: 2, maxAttempts: 2, pollMs: 5, onDeadLetter: (_queue, body, attempts) => dead.push({ body, attempts }) });
    const producer = queues.producer<{ n: number }>('work');
    await producer.sendBatch([{ n: 1 }, { n: 2 }, { n: 3 }]);
    const seen: number[] = [];
    const subscription = queues.consumer<{ n: number }>('work').subscribe((batch) => {
      assert.ok(batch.messages.length <= 2);
      for (const message of batch.messages) {
        seen.push(message.body.n);
        if (message.body.n === 2) message.retry();
        else message.ack();
      }
    });
    const deadline = Date.now() + 2_000;
    while ((dead.length === 0 || queues.pending('work') > 0) && Date.now() < deadline) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 10));
    }
    await subscription.close();
    assert.deepEqual(seen.filter((n) => n !== 2), [1, 3]);
    assert.equal(seen.filter((n) => n === 2).length, 2, 'the retried message was delivered twice');
    assert.deepEqual(dead, [{ body: { n: 2 }, attempts: 2 }]);
    assert.equal(queues.pending('work'), 0);
  });
});

describe('in-memory blob store', () => {
  it('stores, lists, heads and deletes under validated keys', async () => {
    const blobs = createInMemoryBlobStore(() => 42);
    const metadata = await blobs.put('payloads/a.bin', new Uint8Array([1, 2, 3]), { contentType: 'application/octet-stream' });
    assert.deepEqual(metadata, { size: 3, storedAt: 42, contentType: 'application/octet-stream' });
    await blobs.put('payloads/b.bin', new Uint8Array([4]));
    assert.deepEqual(await blobs.list('payloads/'), ['payloads/a.bin', 'payloads/b.bin']);
    assert.deepEqual([...(await blobs.get('payloads/a.bin'))!.bytes], [1, 2, 3]);
    assert.equal((await blobs.head('payloads/b.bin'))?.size, 1);
    assert.equal(await blobs.delete('payloads/a.bin'), true);
    assert.equal(await blobs.delete('payloads/a.bin'), false);
    await assert.rejects(() => blobs.put('../escape', new Uint8Array()), /invalid blob key/);
    await assert.rejects(() => blobs.get('a//b'), /invalid blob key/);
  });
});
