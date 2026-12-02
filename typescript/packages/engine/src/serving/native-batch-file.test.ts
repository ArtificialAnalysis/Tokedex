import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { submitFileBatch, submitXaiBatch } from './native-batch-file.js';
import { nativeBatchHttp, NativeBatchProviderError, NativeBatchTransportError, type NativeBatchHttp } from './native-batch-wire.js';

async function readUpload(init: Parameters<NativeBatchHttp>[2]) {
  assert.ok(init?.contentType);
  assert.ok(init.body);
  const form = await new Response(init.body, { headers: { 'content-type': init.contentType } }).formData();
  const file = form.get('file');
  assert.ok(file instanceof File);
  assert.match(file.name, /\.jsonl$/u);
  const lines = (await file.text()).trimEnd().split('\n').map((line) => JSON.parse(line));
  return { purpose: form.get('purpose'), lines };
}



test('xAI submits Responses JSONL without a purpose field and reads every result page', async () => {
  const request = { model: 'provider-model', input: 'Hello' };
  const success = { batch_request_id: 'request-1', batch_result: { response: { responses: { id: 'response-1' } } } };
  const failure = { batch_request_id: 'request-2', error_message: 'cancelled' };
  const resultSignal = new AbortController().signal;
  const http: NativeBatchHttp = async (method, path, init, signal) => {
    switch (`${method} ${path}`) {
      case 'POST /v1/files': {
        const { purpose, lines } = await readUpload(init);
        assert.equal(purpose, null);
        assert.deepEqual(lines, [
          { custom_id: 'request-1', method: 'POST', url: '/v1/responses', body: request },
          { custom_id: 'request-2', method: 'POST', url: '/v1/responses', body: request },
        ]);
        return Response.json({ id: 'input-file' });
      }
      case 'POST /v1/batches':
        assert.deepEqual(JSON.parse(init?.body ?? ''), { name: 'tokedex', input_file_id: 'input-file' });
        return Response.json({ batch_id: 'batch-id' });
      case 'POST /v1/batches/batch-id:cancel':
        return Response.json({ batch_id: 'batch-id', state: { num_cancelled: 1 } });
      case 'GET /v1/batches/batch-id/results?limit=100':
        assert.equal(signal, resultSignal);
        return Response.json({ results: [success], pagination_token: 'a+/=' });
      case 'GET /v1/batches/batch-id/results?limit=100&pagination_token=a%2B%2F%3D':
        assert.equal(signal, resultSignal);
        return Response.json({ results: [failure], pagination_token: null });
      default:
        assert.fail(`Unexpected call ${method} ${path}`);
    }
  };

  const batch = await submitXaiBatch(http, '/v1', '/v1/responses', [
    { customId: 'request-1', body: request }, { customId: 'request-2', body: request },
  ]);
  assert.equal(batch.id, 'batch-id');
  assert.deepEqual((await batch.cancel()).state, { num_cancelled: 1 });
  assert.deepEqual(await batch.results(resultSignal), { kind: 'inline', data: [success, failure] });
});


test('file-backed Batch deletes only its uploaded input after a definite create rejection', async () => {
  for (const [driver, base] of [['openai-files', '/v1'], ['openai-files', '/fixture'], ['xai-files', '/v1']] as const) {
    const calls: string[] = [];
    const signal = new AbortController().signal;
    const http = nativeBatchHttp('https://fixture.invalid', { 'x-fixture': 'pinned' }, async (request) => {
      assert.equal(request.url.startsWith('https://fixture.invalid/'), true);
      return { ...request.headers, authorization: 'Bearer fixture-key' };
    }, async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.headers.get('authorization'), 'Bearer fixture-key');
      assert.equal(request.headers.get('x-fixture'), 'pinned');
      if (request.method !== 'DELETE') assert.equal(init?.signal, signal);
      assert.equal(init?.signal?.aborted, false);
      assert.equal(init?.redirect, 'manual');
      const path = new URL(request.url).pathname;
      calls.push(`${request.method} ${path}`);
      if (request.method === 'POST' && path === `${base}/files`) return Response.json({ id: 'owned-input' });
      if (request.method === 'POST' && path === `${base}/batches`) return Response.json({ error: { code: 'invalid_request_error' } }, { status: 400 });
      assert.equal(request.method, 'DELETE');
      assert.equal(path, `${base}/files/owned-input`);
      return Response.json({ deleted: true });
    });
    const items = [{ customId: 'one', body: { messages: [] } }];
    await assert.rejects(driver === 'xai-files' ? submitXaiBatch(http, base, '/v1/chat/completions', items, signal)
      : submitFileBatch(http, driver, base, '/v1/chat/completions', items, signal), (error: unknown) => {
      assert.ok(error instanceof NativeBatchProviderError);
      assert.equal(error.status, 400);
      return true;
    });
    assert.deepEqual(calls, [`POST ${base}/files`, `POST ${base}/batches`, `DELETE ${base}/files/owned-input`]);
  }
});

test('file-backed Batch preserves the original error and sanitizes a failed cleanup', async () => {
  const failure = new NativeBatchProviderError(422, 'invalid_request');
  const calls: string[] = [];
  const http: NativeBatchHttp = async (method, path) => {
    calls.push(`${method} ${path}`);
    if (path === '/v1/files') return Response.json({ id: 'owned-input' });
    if (method === 'DELETE') throw new NativeBatchProviderError(403, 'private-detail-sentinel');
    throw failure;
  };
  await assert.rejects(submitFileBatch(http, 'openai-files', '/v1', '/v1/chat/completions', [{ customId: 'one', body: {} }]), (error: unknown) => {
    assert.equal(error, failure);
    assert.deepEqual(failure.diagnostic, {
      kind: 'http', reason: 'invalid_request', code: 'invalid_request',
      cleanup: { outcome: 'failed', kind: 'http', status: 403 },
    });
    assert.equal(JSON.stringify(error).includes('private-detail-sentinel'), false);
    return true;
  });
  assert.equal(calls.filter((call) => call === 'POST /v1/batches').length, 1);
});

test('file-backed Batch bounds cleanup and preserves the rejection when cleanup is aborted', async (context) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  context.onTestFinished(() => { vi.useRealTimers(); });
  for (const reason of ['caller', 'deadline']) {
    const controller = new AbortController();
    const failure = new NativeBatchProviderError(400);
    let cleaning: () => void = () => undefined;
    const cleanupStarted = new Promise<void>((resolve) => { cleaning = resolve; });
    const calls: string[] = [];
    const http: NativeBatchHttp = async (method, path, _init, signal) => {
      calls.push(`${method} ${path}`);
      if (path === '/v1/files') return Response.json({ id: 'owned-input' });
      if (method !== 'DELETE') throw failure;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        cleaning();
      });
    };
    const pending = submitFileBatch(http, 'openai-files', '/v1', '/v1/chat/completions', [{ customId: 'one', body: {} }], controller.signal);
    await cleanupStarted;
    if (reason === 'caller') controller.abort();
    else vi.advanceTimersByTime(5000);
    await assert.rejects(pending, (error) => error === failure);
    assert.deepEqual(failure.diagnostic, {
      kind: 'http', reason: 'invalid_request', cleanup: { outcome: 'failed', kind: reason === 'caller' ? 'aborted' : 'timeout' },
    });
    assert.deepEqual(calls, ['POST /v1/files', 'POST /v1/batches', 'DELETE /v1/files/owned-input']);
  }
});

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

for (const blockedPhase of ['authorization', 'body cancellation'] as const) {
  for (const interruption of ['deadline', 'caller abort'] as const) {
    test(`file-backed Batch cleanup bounds stalled ${blockedPhase} on ${interruption} without late effects`, async (context) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      context.onTestFinished(() => { vi.useRealTimers(); });
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        for (const lateOutcome of ['completion', 'rejection'] as const) {
          const controller = new AbortController();
          const cleaning = deferred<void>();
          const authorization = deferred<Readonly<Record<string, string>>>();
          const cancellation = deferred<void>();
          const calls: string[] = [];
          const rawHttp = nativeBatchHttp('https://fixture.invalid', {}, async (request) => {
            if (request.method === 'DELETE' && blockedPhase === 'authorization') {
              cleaning.resolve();
              return authorization.promise;
            }
            return request.headers;
          }, async (input, init) => {
            const request = new Request(input, init);
            const path = new URL(request.url).pathname;
            calls.push(`${request.method} ${path}`);
            if (request.method === 'POST' && path === '/v1/files') return Response.json({ id: 'owned-input' });
            if (request.method === 'POST' && path === '/v1/batches') {
              return Response.json({ error: { code: 'invalid_request_error' } }, { status: 400 });
            }
            assert.equal(request.method, 'DELETE');
            assert.equal(path, '/v1/files/owned-input');
            return new Response(new ReadableStream({
              cancel() { cleaning.resolve(); return cancellation.promise; },
            }));
          });
          let original: unknown;
          const http: NativeBatchHttp = async (...args) => {
            try { return await rawHttp(...args); } catch (error) {
              if (args[0] === 'POST' && args[1] === '/v1/batches') original = error;
              throw error;
            }
          };
          let settled = false;
          let returned: unknown;
          const pending = submitFileBatch(http, 'openai-files', '/v1', '/v1/chat/completions', [{ customId: 'one', body: {} }], controller.signal)
            .then(() => { settled = true; }, (error: unknown) => { settled = true; returned = error; });
          await cleaning.promise;
          if (interruption === 'deadline') vi.advanceTimersByTime(5000);
          else controller.abort();
          await nextTurn();
          try {
            assert.equal(settled, true, `cleanup stayed pending during ${blockedPhase} after ${interruption}`);
            assert.ok(original instanceof NativeBatchProviderError);
            assert.equal(returned, original);
            const diagnostic = original.diagnostic;
            assert.deepEqual(diagnostic, {
              kind: 'http', reason: 'invalid_request', code: 'invalid_request_error',
              cleanup: { outcome: 'failed', kind: interruption === 'deadline' ? 'timeout' : 'aborted' },
            });
            if (blockedPhase === 'authorization') {
              if (lateOutcome === 'completion') authorization.resolve({});
              else authorization.reject(new Error('private-detail-sentinel'));
            } else if (lateOutcome === 'completion') cancellation.resolve();
            else cancellation.reject(new Error('private-detail-sentinel'));
            await nextTurn();
            assert.deepEqual(original.diagnostic, diagnostic);
            assert.deepEqual(calls, [
              'POST /v1/files', 'POST /v1/batches',
              ...(blockedPhase === 'body cancellation' ? ['DELETE /v1/files/owned-input'] : []),
            ]);
            assert.deepEqual(unhandled, []);
          } finally {
            // Release pending cleanup even if an assertion fails.
            authorization.resolve({});
            cancellation.resolve();
            await pending;
          }
        }
      } finally {
        process.removeListener('unhandledRejection', onUnhandled);
      }
    });
  }
}

test('file-backed Batch retains inputs after success or an ambiguous create outcome and never resubmits', async () => {
  for (const outcome of ['success', 'transport', 'server', 'timeout', 'conflict', 'malformed', 'abort']) {
    const calls: string[] = [];
    const controller = new AbortController();
    const http: NativeBatchHttp = async (method, path) => {
      calls.push(`${method} ${path}`);
      if (path === '/v1/files') return Response.json({ id: 'owned-input' });
      assert.equal(method, 'POST');
      assert.equal(path, '/v1/batches');
      if (outcome === 'transport') throw new NativeBatchTransportError();
      if (outcome === 'server') throw new NativeBatchProviderError(503);
      if (outcome === 'timeout') throw new NativeBatchProviderError(408);
      if (outcome === 'conflict') throw new NativeBatchProviderError(409);
      if (outcome === 'malformed') return new Response('invalid JSON');
      if (outcome === 'abort') { controller.abort(); controller.signal.throwIfAborted(); }
      return Response.json({ id: 'job', status: 'validating' });
    };
    const pending = submitFileBatch(http, 'openai-files', '/v1', '/v1/chat/completions', [{ customId: 'one', body: {} }], controller.signal);
    if (outcome === 'success') assert.equal((await pending).id, 'job');
    else await assert.rejects(pending);
    assert.deepEqual(calls, ['POST /v1/files', 'POST /v1/batches']);
  }
});

test('file-backed Batch does not create a job or delete unknown inputs after upload failure', async () => {
  const calls: string[] = [];
  const failure = new NativeBatchProviderError(400);
  const http: NativeBatchHttp = async (method, path) => { calls.push(`${method} ${path}`); throw failure; };
  await assert.rejects(submitFileBatch(http, 'openai-files', '/v1', '/v1/chat/completions', [{ customId: 'one', body: {} }]), (error) => error === failure);
  assert.deepEqual(calls, ['POST /v1/files']);
});
