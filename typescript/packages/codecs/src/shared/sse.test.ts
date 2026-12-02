import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { parseSse, type SseEvent } from './sse.js';

// Helper: build a ReadableStream from a sequence of string chunks. Lets
// us test cross-chunk byte buffering by deliberately splitting the same
// logical event across multiple `enqueue` calls.
function streamOf(chunks: ReadonlyArray<string>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function collect(it: AsyncIterable<SseEvent>): Promise<SseEvent[]> {
  const out: SseEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

describe('parseSse', () => {

  it('parses multiple events separated by blank lines', async () => {
    const events = await collect(parseSse(streamOf(['data: one\n\ndata: two\n\ndata: three\n\n'])));
    assert.deepEqual(events, [{ data: 'one' }, { data: 'two' }, { data: 'three' }]);
  });

  it('handles CRLF line endings', async () => {
    const events = await collect(parseSse(streamOf(['data: a\r\n\r\ndata: b\r\n\r\n'])));
    assert.deepEqual(events, [{ data: 'a' }, { data: 'b' }]);
  });

  it('reassembles an event split across multiple byte chunks', async () => {
    // The `{"text"` straddles a chunk boundary; the closing brace
    // arrives in the next chunk.
    const events = await collect(parseSse(streamOf(['data: {"tex', 't":"hello', '"}\n\n'])));
    assert.deepEqual(events, [{ data: '{"text":"hello"}' }]);
  });

  it('ignores comment lines starting with `:`', async () => {
    const events = await collect(parseSse(streamOf([': ping\ndata: real\n\n'])));
    assert.deepEqual(events, [{ data: 'real' }]);
  });

  it('joins multi-line `data:` blocks with newline', async () => {
    const events = await collect(parseSse(streamOf(['data: line1\ndata: line2\n\n'])));
    assert.deepEqual(events, [{ data: 'line1\nline2' }]);
  });

  it('handles `data:` with no leading space (spec allows it)', async () => {
    const events = await collect(parseSse(streamOf(['data:nospace\n\n'])));
    assert.deepEqual(events, [{ data: 'nospace' }]);
  });

  it('flushes a trailing event when the stream closes without a final blank line', async () => {
    // Some servers omit the terminator on the last record.
    const events = await collect(parseSse(streamOf(['data: tail'])));
    assert.deepEqual(events, [{ data: 'tail' }]);
  });

  it('cancels the body when the consumer stops early, without waiting on the cancellation', async () => {
    let cancellations = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // An upstream that stays open after its first event.
        controller.enqueue(new TextEncoder().encode('data: first\n\n'));
      },
      cancel() {
        cancellations += 1;
        return new Promise<void>(() => {});
      },
    });
    for await (const event of parseSse(body)) {
      assert.deepEqual(event, { data: 'first' });
      break;
    }
    assert.equal(cancellations, 1);
  });

  it('cancels the body when the consumer fails, and keeps its failure', async () => {
    let cancellations = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: first\n\n'));
      },
      cancel() {
        cancellations += 1;
        throw new Error('cancel failed');
      },
    });
    await assert.rejects(async () => {
      for await (const _event of parseSse(body)) throw new Error('consumer failed');
    }, /consumer failed/);
    assert.equal(cancellations, 1);
  });

  it('does not cancel a body it read to the end', async () => {
    let cancellations = 0;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: only\n\n'));
        controller.close();
      },
      cancel() { cancellations += 1; },
    });
    assert.deepEqual(await collect(parseSse(body)), [{ data: 'only' }]);
    assert.equal(cancellations, 0);
  });
});
