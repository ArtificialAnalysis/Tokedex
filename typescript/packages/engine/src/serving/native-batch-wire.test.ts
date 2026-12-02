import assert from 'node:assert/strict';
import { test } from 'vitest';
import { nativeBatchHttp, NativeBatchProviderError, NativeBatchTransportError } from './native-batch-wire.js';

const origin = 'https://fixture.invalid';
const authorize = async (request: { headers: Record<string, string> }) => request.headers;


test('Native Batch diagnostic parsing caps bytes and cancels incomplete bodies', async () => {
  for (const kind of ['oversized', 'incomplete', 'invalid']) {
    let cancelled = false;
    const response = kind === 'invalid' ? new Response('invalid JSON', { status: 400 }) : new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        if (kind === 'oversized') controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: { code: 'invalid_dataset', message: 'x'.repeat(5000) } })));
      },
      cancel() { cancelled = true; },
    }), { status: 400 });
    const http = nativeBatchHttp(origin, {}, authorize, async () => response);
    await assert.rejects(http('POST', '/v1/batches'), (error: unknown) => {
      assert.ok(error instanceof NativeBatchProviderError);
      assert.deepEqual(error.diagnostic, { kind: 'http', reason: 'invalid_request' });
      return true;
    });
    if (kind !== 'invalid') assert.equal(cancelled, true);
  }
});

test('Native Batch diagnostic parsing preserves aborts and sanitizes transport failures', async () => {
  const controller = new AbortController();
  const reason = new Error('fixture abort');
  let cancelled = false;
  const http = nativeBatchHttp(origin, {}, authorize, async () => {
    queueMicrotask(() => controller.abort(reason));
    return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 400 });
  });
  await assert.rejects(http('POST', '/v1/batches', undefined, controller.signal), (error) => error === reason);
  assert.equal(cancelled, true);

  const transport = nativeBatchHttp(origin, {}, authorize, async () => { throw new Error('private-detail-sentinel'); });
  await assert.rejects(transport('POST', '/v1/batches'), (error: unknown) => {
    assert.ok(error instanceof NativeBatchTransportError);
    assert.deepEqual(error.diagnostic, { kind: 'transport' });
    assert.equal(error.message, 'Native Batch transport failed');
    return true;
  });
});

test('withholds even a classified provider code when it echoes the configured Batch credential', async () => {
  const http = nativeBatchHttp(origin, {}, async (request, context) => {
    context.registerSensitiveValues('quota');
    return { ...request.headers, authorization: 'Bearer quota' };
  }, async () => Response.json({ error: { code: 'insufficient_quota', message: 'used quota' } }, { status: 403 }));
  await assert.rejects(http('POST', '/fixture'), (error: unknown) => {
    assert.ok(error instanceof NativeBatchProviderError);
    assert.deepEqual(error.diagnostic, { kind: 'http', reason: 'permission_denied' });
    return true;
  });
});
