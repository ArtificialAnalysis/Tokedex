import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import { AnthropicSseDecodingError, parseSse, type SseEvent } from './parse-sse.js';

function bodyFromString(s: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(s));
      controller.close();
    },
  });
}

async function collect(body: ReadableStream<Uint8Array>): Promise<SseEvent[]> {
  const out: SseEvent[] = [];
  for await (const e of parseSse(body)) out.push(e);
  return out;
}

describe('anthropic parseSse', () => {
  test('surfaces both event name and data payload', async () => {
    const body = bodyFromString(
      ['event: message_start', 'data: {"a":1}', '', 'event: message_stop', 'data: {"b":2}', '', ''].join('\n')
    );
    const events = await collect(body);
    assert.equal(events.length, 2);
    assert.equal(events[0]?.event, 'message_start');
    assert.equal(events[0]?.data, '{"a":1}');
    assert.equal(events[1]?.event, 'message_stop');
    assert.equal(events[1]?.data, '{"b":2}');
  });

  test('records without an event line still yield (event is undefined)', async () => {
    const body = bodyFromString(['data: {"a":1}', '', ''].join('\n'));
    const events = await collect(body);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.event, undefined);
    assert.equal(events[0]?.data, '{"a":1}');
  });

  test('ignores SSE comment lines (`:` prefix)', async () => {
    const body = bodyFromString([': ping', 'event: message_start', 'data: {"a":1}', '', ''].join('\n'));
    const events = await collect(body);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.event, 'message_start');
  });

  test('handles CRLF line endings', async () => {
    const body = bodyFromString(['event: x', 'data: {"a":1}', '', ''].join('\r\n'));
    const events = await collect(body);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.event, 'x');
  });

  test('flushes a trailing record when the stream closes without a final blank line', async () => {
    const body = bodyFromString(['event: foo', 'data: {"a":1}'].join('\n'));
    const events = await collect(body);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.event, 'foo');
  });

  test('fails closed on invalid or incomplete UTF-8', async () => {
    for (const bytes of [
      new Uint8Array([
        ...new TextEncoder().encode('event: content_block_delta\ndata: {"text":"'),
        0xc3,
        0x28,
        ...new TextEncoder().encode('"}\n\n'),
      ]),
      new Uint8Array([
        ...new TextEncoder().encode('event: content_block_delta\ndata: {"text":"'),
        0xe2,
        0x82,
      ]),
    ]) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
      await assert.rejects(collect(body), AnthropicSseDecodingError);
    }
  });

  test('does not wait for provider cancellation to settle', async () => {
    let cancellations = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
      },
      cancel() {
        cancellations += 1;
        return new Promise<void>(() => {});
      },
    });
    const iterator = parseSse(body)[Symbol.asyncIterator]();

    assert.equal((await iterator.next()).value?.event, 'message_stop');
    await iterator.return?.();

    assert.equal(cancellations, 1);
  });
});
