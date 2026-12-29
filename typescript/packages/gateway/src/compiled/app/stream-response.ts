import { encodePublicStreamRecord } from '@tokedex/codecs/internal/public-wire';
import { GatewayError, type DialectBinding, type CompiledProjectedStreamEvent } from '@tokedex/engine';
import type { DialectErrorEncoding } from '../standard-bindings.js';
import type { FidelityDecision } from '@tokedex/core/ir';
import { compiledStreamAuthenticationError } from './http-errors.js';
import { compiledPublicError } from '../errors.js';

function streamFrames(values: readonly unknown[]): readonly string[] {
  const frames = values.map((value) => {
    try { return encodePublicStreamRecord(value); } catch {
      throw new GatewayError('Configuration', 'trusted compiled stream projection emitted an invalid record');
    }
  });
  return Object.freeze(frames);
}

export function streamResponse(
  binding: DialectBinding,
  errors: DialectErrorEncoding | undefined,
  createStream: (signal: AbortSignal) => AsyncGenerator<CompiledProjectedStreamEvent, void, void>,
  requestSignal: AbortSignal,
  // Read at commitment: the first public frame follows route selection and
  // fidelity admission, so both are final by then.
  commitHeaders: () => Record<string, string>,
  onEvent?: (event: CompiledProjectedStreamEvent) => void | Promise<void>,
  onFailure?: (error: unknown, committed: boolean) => void,
  onCancelled?: (committed: boolean) => void,
  onCleanup?: () => void,
  onComplete?: () => void,
  requestId?: string,
  responseProjectionReport?: () => FidelityDecision | undefined,
): Promise<Response> {
  const contentType = binding.codec.stream?.contentType;
  const encodeStreamError = errors?.stream;
  if (contentType === undefined || encodeStreamError === undefined) throw new GatewayError('BadRequest', 'streaming is not installed on this gateway');
  const abort = new AbortController();
  let failed = false;
  let committed = false;
  let cleanup: () => void = () => undefined;
  const fail = (error: unknown): void => {
    if (failed) return;
    failed = true;
    onFailure?.(error, committed);
  };
  const abortFromRequest = () => {
    onCancelled?.(committed);
    abort.abort(requestSignal.reason);
  };
  if (requestSignal.aborted) abortFromRequest();
  else requestSignal.addEventListener('abort', abortFromRequest, { once: true });
  const release = (): void => requestSignal.removeEventListener('abort', abortFromRequest);
  const stream = createStream(abort.signal);
  const iterator = stream[Symbol.asyncIterator]();
  let cleaned = false;
  cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    release();
    abort.abort();
    onCleanup?.();
    // Do not await iterator cleanup: an upstream `next()` may be stalled, but
    // consumer cancellation must promptly abort the request transport.
    void iterator.return?.().catch(() => undefined);
  };
  if (requestSignal.aborted) cleanup();
  let pendingSequence = -1;
  let lastEmittedSequence = -1;
  const prefetch = async (): Promise<readonly string[]> => {
    try {
      for (;;) {
        const next = await iterator.next();
        if (abort.signal.aborted) throw abort.signal.reason;
        if (next.done) throw new GatewayError('ProviderInvalidResponse', 'compiled stream ended before a public frame');
        const upstreamAuthentication = compiledStreamAuthenticationError(next.value.event);
        if (upstreamAuthentication !== undefined)
          throw new GatewayError('ProviderConfiguration', upstreamAuthentication.message);
        const frames = streamFrames(next.value.publicEvents);
        await onEvent?.(next.value);
        // The session persists the turn inside `next()`, and `onEvent` may
        // await. A client abort during either is still pre-commit: never
        // manufacture a 200 response or leave the request without its
        // non-200 terminal record.
        if (abort.signal.aborted) throw abort.signal.reason;
        if (frames.length > 0) {
          if (next.value.event.event.type !== 'invocation.completed') pendingSequence = next.value.event.event.sequenceNumber;
          return frames;
        }
      }
    } catch (error) {
      fail(error);
      cleanup();
      throw error;
    }
  };
  return prefetch().then((first) => {
    const encoder = new TextEncoder();
    let pending = [...first];
    let terminal = false;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (cancelled) return;
        try {
          while (pending.length === 0 && !terminal) {
            const next = await iterator.next();
            if (cancelled || abort.signal.aborted) return;
            if (next.done) {
              terminal = true;
              break;
            }
            const upstreamAuthentication = compiledStreamAuthenticationError(next.value.event);
            if (upstreamAuthentication !== undefined)
              throw new GatewayError('ProviderConfiguration', upstreamAuthentication.message);
            pending = [...streamFrames(next.value.publicEvents)];
            await onEvent?.(next.value);
            if (next.value.event.event.type !== 'invocation.completed') pendingSequence = next.value.event.event.sequenceNumber;
          }
          const frame = pending.shift();
          if (frame !== undefined) {
            controller.enqueue(encoder.encode(frame));
            lastEmittedSequence = pendingSequence;
            return;
          }
        } catch (error) {
          // A public frame already fixed the HTTP status. The matching native
          // binding owns its safe in-band terminal error shape.
          if (cancelled || abort.signal.aborted) return;
          fail(error);
          try {
            const report = responseProjectionReport?.();
            pending = [...encodeStreamError(compiledPublicError(error, requestId === undefined ? {} : { requestId }), { sequenceNumber: lastEmittedSequence + 1, ...(report === undefined ? {} : { responseProjectionReport: report }) })];
            if (pending.some((frame) => typeof frame !== 'string')) throw new GatewayError('Configuration', 'trusted dialect error encoder emitted a non-string frame');
            terminal = true;
            const frame = pending.shift();
            if (frame !== undefined && !cancelled) {
              controller.enqueue(encoder.encode(frame));
              return;
            }
          } catch (framingError) {
            cleanup();
            controller.error(framingError);
            return;
          }
        }
        if (!cancelled) {
          cleanup();
          controller.close();
          if (!failed) onComplete?.();
        }
      },
      cancel() {
        cancelled = true;
        onCancelled?.(committed);
        cleanup();
      },
    });
    try {
      const response = new Response(body, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
          ...commitHeaders(),
        },
      });
      committed = true;
      return response;
    } catch (error) {
      cleanup();
      throw error;
    }
  });
}
