import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { ChatDelta } from '@tokedex/core';

import type { StreamFraming, StreamingFixtures } from './fixtures.js';
import { makeRecordingFetch, streamRecords, streamResponse, type ProviderFactory } from './internal/helpers.js';

/**
 * Streaming contract suite — gated on `streaming` capability. Covers
 * basic happy-path delta emission, cancellation via AbortSignal, and
 * mid-stream error propagation through the iterator.
 */
export function runStreamingContract(name: string, makeProvider: ProviderFactory, fixtures: StreamingFixtures, framing?: StreamFraming): void {
  describe(`provider contract (streaming): ${name}`, () => {
    // Invariant: stream yields ChatDeltas with text content.
    test('stream() yields text-bearing ChatDeltas from a happy-path SSE body', async () => {
      const { fetch: f } = makeRecordingFetch(() => streamResponse(fixtures.basicStreamingSseBody, framing));
      const provider = makeProvider(f);
      assert.ok(
        provider.stream !== undefined,
        `provider "${provider.name}" does not implement stream() — streaming invariants cannot run`
      );
      const ctx = { signal: new AbortController().signal };
      const deltas: ChatDelta[] = [];
      for await (const d of provider.stream(fixtures.basicRequest, ctx)) {
        deltas.push(d);
      }
      assert.ok(deltas.length > 0, 'expected ≥1 delta from stream');
      assert.ok(
        deltas.some((d) => typeof d.text === 'string' && d.text.length > 0),
        'expected at least one delta with non-empty text'
      );
    });

    // Invariant: cancellation honors AbortSignal — aborting tears the stream
    // DOWN; it must not silently drain the buffered body.
    //
    // The previous version of this test was toothless: it served a fully
    // buffered SSE body via a mock fetch that ignored the signal, then merely
    // asserted "≤3 deltas after abort". Short fixtures (e.g. Google's 2-frame
    // body) yield ≤3 deltas regardless, so a provider that completely ignored
    // AbortSignal still passed.
    //
    // Real `fetch` errors the response body stream when its signal aborts.
    // This mock mirrors that fidelity: it watches the signal the PROVIDER
    // forwarded to fetch (`init.signal`) and errors the body on abort,
    // delivering one SSE record per `pull()` so the abort bites on the very
    // next read. A provider that fails to forward `ctx.signal` never sees the
    // abort, drains the buffer to a clean close, and does NOT throw — which
    // now fails the assertion.
    test('stream() honors AbortSignal cancellation mid-iteration', async () => {
      const controller = new AbortController();
      let forwardedSignal: AbortSignal | undefined | null = undefined;
      let sawForwardCall = false;
      const f: typeof fetch = async (_input, init) => {
        sawForwardCall = true;
        forwardedSignal = init?.signal;
        const records = streamRecords(fixtures.basicStreamingSseBody);
        const encoder = new TextEncoder();
        const encode = (record: string) => (framing === undefined ? encoder.encode(record) : framing.encode(record.replace(/\n\n$/u, '')));
        if (framing !== undefined) records.splice(0, records.length, ...records.filter((record) => record.trim() !== ''));
        let i = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(c) {
            // Mirror fetch: an aborted signal errors the in-flight body.
            if (forwardedSignal?.aborted === true) {
              c.error(new DOMException('The operation was aborted.', 'AbortError'));
              return;
            }
            if (i < records.length) {
              c.enqueue(encode(records[i] ?? ''));
              i += 1;
            } else {
              c.close();
            }
          },
        });
        return new Response(body, { status: 200, headers: { 'Content-Type': framing?.contentType ?? 'text/event-stream' } });
      };

      const provider = makeProvider(f);
      assert.ok(provider.stream !== undefined);
      const ctx = { signal: controller.signal };

      let firstDeltaSeen = false;
      let yieldedAfterAbort = 0;
      let threw = false;
      try {
        for await (const _delta of provider.stream(fixtures.basicRequest, ctx)) {
          if (firstDeltaSeen) {
            yieldedAfterAbort += 1;
            if (yieldedAfterAbort > 50) break; // runaway guard
          } else {
            firstDeltaSeen = true;
            controller.abort();
          }
        }
      } catch {
        // AbortError (or a wrapped transport error) is expected once the
        // provider observes the aborted body.
        threw = true;
      }

      assert.ok(sawForwardCall, 'provider must call the injected fetch');
      assert.ok(
        forwardedSignal !== undefined && forwardedSignal !== null,
        'provider must forward ctx.signal to fetch — otherwise an abort can never cancel the in-flight request'
      );
      assert.equal(
        threw || yieldedAfterAbort === 0,
        true,
        'aborting mid-stream must tear the stream down (surface an error or stop immediately) — ' +
          'a provider that ignores AbortSignal would keep draining the buffered body instead'
      );
    });

    // Invariant: stream errors after a delta yields surface through the
    // iterator's next throw — consumers MUST observe the failure. Silent
    // truncation is a regression.
    test('stream() propagates mid-stream errors through the iterator', async () => {
      const { fetch: f } = makeRecordingFetch(() => streamResponse(fixtures.midStreamErrorSseBody, framing));
      const provider = makeProvider(f);
      assert.ok(provider.stream !== undefined);
      const ctx = { signal: new AbortController().signal };
      const deltas: ChatDelta[] = [];
      let caught: unknown;
      let threw = false;
      try {
        for await (const d of provider.stream(fixtures.basicRequest, ctx)) {
          deltas.push(d);
        }
      } catch (e) {
        threw = true;
        caught = e;
      }
      assert.equal(threw, true, 'expected mid-stream error to propagate to the iterator');
      assert.ok(deltas.length >= 1, 'expected ≥1 delta before the error fixture triggers');
      // When the fixture pins the classified result, assert it
      // byte-exactly — mid-stream sites drop upstream prose for a fixed
      // client-authored string, and every port must emit the SAME string.
      const expected = fixtures.midStreamErrorExpected;
      if (expected !== undefined) {
        const data = (caught as { data?: { subkind?: string; message?: string } }).data;
        assert.ok(data !== undefined, 'expected a typed RouterError with .data');
        assert.equal(data.subkind, expected.subkind, 'mid-stream error subkind diverged from the vector');
        assert.equal(data.message, expected.message, 'mid-stream error message diverged from the vector pin');
      }
    });
  });
}
