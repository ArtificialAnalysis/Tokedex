import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';

import { NetworkError, ProviderError } from '../errors.js';
import { parseProviderJsonResponse, readBoundedResponseBody, readBoundedResponseText } from './response-json.js';

describe('parseProviderJsonResponse', () => {

  it('classifies malformed successful JSON as a provider server error without echoing the body', async () => {
    const secret = 'credential-that-must-not-leak';
    await assert.rejects(
      parseProviderJsonResponse(new Response(`{"broken":"${secret}"`), 'test-provider', 'model'),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.data.subkind, 'ServerError');
        assert.equal(error.data.invalidResponse, true);
        assert.equal(error.data.providerCode, undefined);
        assert.equal(error.data.provider, 'test-provider');
        assert.equal(error.data.model, 'model');
        assert.ok(!error.message.includes(secret));
        return true;
      }
    );
  });

  it('keeps malformed JSON from another realm terminal while preserving cancellation precedence', async () => {
    const parse = runInNewContext('JSON.parse') as (input: string) => unknown;
    const secret = 'cross-realm-json-secret-marker';
    for (const cancellation of ['none', 'deadline', 'caller'] as const) {
      const controller = new AbortController();
      if (cancellation !== 'none') {
        controller.abort(new DOMException('fixture cancellation', cancellation === 'deadline' ? 'TimeoutError' : 'AbortError'));
      }
      const response = new Response();
      Object.defineProperty(response, 'json', {
        value: async (): Promise<unknown> => parse(`{"broken":"${secret}"`),
      });
      await assert.rejects(parseProviderJsonResponse(response, 'test-provider', 'model', controller.signal), (error: unknown) => {
        if (cancellation === 'none') {
          assert.ok(error instanceof ProviderError);
          assert.equal(error.data.subkind, 'ServerError');
          assert.equal(error.data.invalidResponse, true);
        } else {
          assert.ok(error instanceof NetworkError);
          assert.equal(error.data.subkind, cancellation === 'deadline' ? 'Timeout' : 'Abort');
        }
        assert.equal(error.data.provider, 'test-provider');
        assert.equal(error.data.model, 'model');
        assert.equal('cause' in error.data, false);
        assert.equal(error.message.includes(secret), false);
        return true;
      });
    }
  });

  it('preserves an aborted body read as a network cancellation', async () => {
    const secret = 'body-read-abort-secret-marker';
    const cause = new DOMException(`cancelled at https://unsafe.invalid/?key=${secret}`, 'AbortError');
    const response = new Response();
    Object.defineProperty(response, 'json', {
      value: async (): Promise<never> => {
        throw cause;
      },
    });
    await assert.rejects(parseProviderJsonResponse(response, 'test-provider', 'model'), (error: unknown) => {
      assert.ok(error instanceof NetworkError);
      assert.equal(error.data.subkind, 'Abort');
      assert.equal(error.data.provider, 'test-provider');
      assert.equal(error.data.model, 'model');
      assert.equal(error.data.cause, undefined);
      assert.equal(error.message.includes(secret), false);
      return true;
    });
  });
});

describe('readBoundedResponseText', () => {
  it('returns at most the configured UTF-8 byte prefix and cancels the remainder', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('123456789'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const text = await readBoundedResponseText(new Response(body), {
      maximumBytes: 5,
      deadlineMs: 100,
    });
    assert.equal(text, '12345');
    assert.equal(cancelled, true);
  });

  it('times out a stalled body without waiting for its cancel hook', async () => {
    const body = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => undefined);
      },
      cancel() {
        return new Promise<void>(() => undefined);
      },
    });
    const text = await readBoundedResponseText(new Response(body), {
      maximumBytes: 32,
      deadlineMs: 10,
    });
    assert.equal(text, '');
  });


  it('rejects invalid limits before acquiring the body', async () => {
    await assert.rejects(
      readBoundedResponseText(new Response('body'), { maximumBytes: 0, deadlineMs: 10 }),
      /maximumBytes/,
    );
    await assert.rejects(
      readBoundedResponseText(new Response('body'), { maximumBytes: 10, deadlineMs: Number.NaN }),
      /deadlineMs/,
    );
  });

  it('returns no preview for an already-locked body', async () => {
    const response = new Response('body');
    const reader = response.body?.getReader();
    assert.ok(reader);
    try {
      assert.equal(
        await readBoundedResponseText(response, { maximumBytes: 32, deadlineMs: 10 }),
        '',
      );
    } finally {
      reader.releaseLock();
    }
  });
});

describe('readBoundedResponseBody', () => {
  const options = { maximumBytes: 32, deadlineMs: 20 };
  const encode = (text: string) => new TextEncoder().encode(text);


  it('a body that stalls or errors after a partial value is incomplete', async () => {
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encode('{"message":"tok_PARTIAL')); },
      pull() { return new Promise<void>(() => undefined); },
    });
    assert.deepEqual(await readBoundedResponseBody(new Response(stalled), options), { text: '{"message":"tok_PARTIAL', complete: false });
    let sent = false;
    const errored = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) { sent = true; controller.enqueue(encode('{"message":"tok_PARTIAL')); } else controller.error(new Error('reset'));
      },
    });
    assert.equal((await readBoundedResponseBody(new Response(errored), options)).complete, false);
  });
});
