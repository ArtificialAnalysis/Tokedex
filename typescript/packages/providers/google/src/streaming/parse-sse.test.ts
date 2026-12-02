import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import { GoogleSseDecodingError, GoogleSseRecordTooLargeError, parseSse, type SseEvent } from './parse-sse.js';

function streamFrom(chunks: ReadonlyArray<string>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) {
        controller.enqueue(encoder.encode(chunks[i] ?? ''));
        i += 1;
      } else {
        controller.close();
      }
    },
  });
}

async function collect(body: ReadableStream<Uint8Array>): Promise<SseEvent[]> {
  const out: SseEvent[] = [];
  for await (const e of parseSse(body)) out.push(e);
  return out;
}

describe('google parseSse', () => {
  test('joins a CRLF separator split across chunk boundaries', async () => {
    const body = streamFrom(['data: {"a":1}\r\n\r', '\ndata: {"b":2}\r\n\r\n']);
    assert.deepEqual(await collect(body), [{ data: '{"a":1}' }, { data: '{"b":2}' }]);
  });

  test('fails closed on an unterminated record above the size ceiling', async () => {
    const body = streamFrom(['data: ', 'x'.repeat(1_048_577)]);
    await assert.rejects(collect(body), GoogleSseRecordTooLargeError);
  });

  test('accepts an exactly bounded terminated record', async () => {
    const record = `data: ${'x'.repeat(1_048_576 - 'data: '.length)}`;
    const events = await collect(streamFrom([`${record}\n\n`]));
    assert.equal(events[0]?.data.length, 1_048_576 - 'data: '.length);
  });

  test('fails closed on a terminated record above the size ceiling', async () => {
    const record = `data: ${'x'.repeat(1_048_577 - 'data: '.length)}`;
    await assert.rejects(collect(streamFrom([`${record}\n\n`])), GoogleSseRecordTooLargeError);
  });
  test('extracts data payloads from data:-only frames', async () => {
    const body = streamFrom(['data: {"a":1}\n\n', 'data: {"b":2}\n\n']);
    const events = await collect(body);
    assert.deepEqual(events, [{ data: '{"a":1}' }, { data: '{"b":2}' }]);
  });

  test('handles frames split across read boundaries', async () => {
    const body = streamFrom(['data: {"x":', '"split"}\n\n']);
    const events = await collect(body);
    assert.deepEqual(events, [{ data: '{"x":"split"}' }]);
  });

  test('skips comment/keepalive lines and flushes a trailing record', async () => {
    const body = streamFrom([': keepalive\n\n', 'data: {"last":true}']);
    const events = await collect(body);
    assert.deepEqual(events, [{ data: '{"last":true}' }]);
  });

  test('fails closed on invalid or incomplete UTF-8', async () => {
    for (const bytes of [
      new Uint8Array([...new TextEncoder().encode('data: {"text":"'), 0xc3, 0x28, ...new TextEncoder().encode('"}\n\n')]),
      new Uint8Array([...new TextEncoder().encode('data: {"text":"'), 0xe2, 0x82]),
    ]) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
      await assert.rejects(collect(body), GoogleSseDecodingError);
    }
  });

  test('cancels a pending body read when the caller signal aborts', async () => {
    let cancellations = 0;
    const abort = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancellations += 1;
      },
    });
    const iterator = parseSse(body, abort.signal)[Symbol.asyncIterator]();
    const pending = iterator.next();

    abort.abort();

    assert.equal((await pending).done, true);
    assert.equal(cancellations, 1);
  });
});
