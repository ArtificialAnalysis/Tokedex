// The in-process drain that feeds the embedded store.
//
// It implements the existing `OtelDrain` seam (otel.ts), so it composes ALONGSIDE
// the external OTLP drains rather than replacing them: the recorder simply gets
// one more drain in its list and hands each finished call to all of them. The
// recorder already isolates a throwing drain from the request path (it wraps
// each `export` in try/catch + warn); this drain adds the SECOND half of the
// isolation contract — it never BLOCKS either:
//
//   - `export` only maps + enqueues (O(1)) and returns synchronously. It never
//     awaits a SQLite write, so an inference request is never held on disk I/O.
//   - The bounded queue drops the OLDEST item on overflow and counts the drop.
//     A full or wedged store sheds spans and reports `degraded` health; it never
//     applies backpressure to, or fails, a request.
//   - The actual write happens on a deferred/interval flush, off the request's
//     stack. A write failure is caught and recorded as health, never rethrown.

import type { OtelDrain, OtelExportPayload, OtelExportRecord } from '../otel.js';
import { toStoredRecord } from './ingest.js';
import type { IngestHealth, StoredCall } from './records.js';
import { sanitizeRequestedModel, type ObservabilityWriteStore } from '@tokedex/ports';

export interface DrainOptions {
  readonly masterCapture: boolean;
  readonly queueCapacity?: number;
  readonly batchSize?: number;
  readonly flushIntervalMs?: number;
  // Surfaced (not thrown) when a batch write fails; defaults to console.warn.
  readonly warn?: (message: string, error: unknown) => void;
}

const DEFAULT_QUEUE_CAPACITY = 4096;
const DEFAULT_BATCH_SIZE = 256;
const DEFAULT_FLUSH_INTERVAL_MS = 250;

export interface EmbeddedStoreDrain {
  readonly drain: OtelDrain;
  // Synchronously hand everything currently queued to the store (used by tests
  // and shutdown). Returns the number of calls handed over; an asynchronous
  // store may still be writing them, see `settled`.
  flush(): number;
  health(): IngestHealth;
  // Stop the flush timer and flush remaining items. Idempotent.
  stop(): number;
  // Resolves once every batch handed to an asynchronous store has landed or
  // failed. Resolves immediately for a synchronous store.
  settled(): Promise<void>;
}

export function createEmbeddedStoreDrain(store: ObservabilityWriteStore, options: DrainOptions): EmbeddedStoreDrain {
  const capacity = options.queueCapacity ?? DEFAULT_QUEUE_CAPACITY;
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  const warn =
    options.warn ??
    ((message: string, error: unknown): void => {
      // eslint-disable-next-line no-console
      console.warn(message, error);
    });

  const queue: StoredCall[] = [];
  let droppedSinceStart = 0;
  let lastErrorAt: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  // Batches an asynchronous store is still writing, so shutdown can wait for
  // them before the store's connection goes away.
  const inFlight = new Set<Promise<void>>();

  function scheduleFlush(delayMs: number): void {
    if (timer !== undefined || stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      flush();
    }, delayMs);
    // Never keep the event loop (or the process) alive just to flush telemetry.
    timer.unref?.();
  }

  function enqueue(call: StoredCall): void {
    if (queue.length >= capacity) {
      // Drop-oldest: protect the hot path by shedding the stalest span, not the
      // freshest. Count it so `/status` can report degraded capture.
      queue.shift();
      droppedSinceStart += 1;
    }
    queue.push(call);
    // Defer the write to a timer so it runs OFF the request stack. A near-full
    // batch flushes promptly (next tick); otherwise it rides the interval.
    scheduleFlush(queue.length >= batchSize ? 0 : flushIntervalMs);
  }

  function flush(): number {
    if (queue.length === 0) return 0;
    let written = 0;
    // Drain in batches so one giant backlog is still written in bounded chunks.
    while (queue.length > 0) {
      const batch = queue.splice(0, batchSize);
      const failed = (error: unknown): void => {
        // Store failure degrades capture; it must never propagate. The batch is
        // dropped (already spliced out) and counted as loss.
        droppedSinceStart += batch.length;
        lastErrorAt = new Date().toISOString();
        warn('[tokedex] embedded observability store write failed — batch dropped', error);
      };
      try {
        const result = store.recordBatch(batch);
        // A shared backend writes asynchronously; its failure surfaces through
        // the same health counters when it lands, and `settled` waits for it.
        if (result instanceof Promise) {
          const tracked: Promise<void> = result.then(
            () => undefined,
            (error: unknown) => failed(error),
          );
          inFlight.add(tracked);
          void tracked.finally(() => inFlight.delete(tracked));
        }
        written += batch.length;
      } catch (error) {
        failed(error);
      }
    }
    return written;
  }

  const drain: OtelDrain = {
    name: 'embedded-store',
    recordLocalGatewayOutcome(outcome, requestedModel) {
      if (stopped) return;
      const call = toStoredRecord(outcome, { masterCapture: options.masterCapture });
      enqueue({ ...call, ...(outcome.code === 'model_not_found' && outcome.status === 404 ? { requestedModel: sanitizeRequestedModel(requestedModel) } : {}) });
    },
    export(_payload: OtelExportPayload, call?: OtelExportRecord): void {
      // We rely on the STRUCTURED call (start/terminal/traceEvents), not the OTLP
      // payload, so ingest is exact and never re-parses wire JSON. The recorder
      // always passes it on a terminal export.
      if (call === undefined || stopped) return;
      try {
        enqueue(toStoredRecord(call, { masterCapture: options.masterCapture }));
      } catch (error) {
        // Mapping should never throw, but if it does it must not reach the
        // request — record and move on.
        lastErrorAt = new Date().toISOString();
        warn('[tokedex] embedded observability ingest failed — span dropped', error);
      }
    },
  };

  function health(): IngestHealth {
    return {
      queueDepth: queue.length,
      queueCapacity: capacity,
      droppedSinceStart,
      degraded: droppedSinceStart > 0 || lastErrorAt !== null,
      lastErrorAt,
    };
  }

  function stop(): number {
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    return flush();
  }
  async function settled(): Promise<void> {
    while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  }


  return { drain, flush, health, stop, settled };
}
