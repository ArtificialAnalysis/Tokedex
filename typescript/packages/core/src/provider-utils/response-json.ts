import { NetworkError, ProviderError } from '../errors.js';
import { networkErrorSubkind } from './network-error.js';

/**
 * Decode a successful provider response without letting malformed JSON escape
 * as an untyped provider-author error. HTTP succeeded, but the payload is still
 * invalid upstream availability evidence. Body-read failures retain their
 * transport classification instead.
 */
export async function parseProviderJsonResponse(
  response: Response,
  provider: string,
  model: string,
  signal?: AbortSignal,
): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    const subkind = networkErrorSubkind(error, signal);
    const malformedJson = error instanceof SyntaxError
      || (Object.prototype.toString.call(error) === '[object Error]' && (error as Error).name === 'SyntaxError');
    if (subkind !== 'Other' || !malformedJson) {
      throw new NetworkError({
        kind: 'Network',
        subkind,
        provider,
        model,
        message: subkind === 'Abort'
          ? `${provider}: response body read was aborted`
          : subkind === 'Timeout'
            ? `${provider}: response body read timed out`
            : `${provider}: response body read failed`,
      });
    }
    throw new ProviderError({
      kind: 'Provider',
      subkind: 'ServerError',
      provider,
      model,
      invalidResponse: true,
      message: `${provider}: upstream returned malformed JSON in a successful response`,
    });
  }
}

/** Limits for reading a response body as text. */
export interface BoundedResponseTextOptions {
  /** Most body bytes read; must be a positive safe integer. */
  readonly maximumBytes: number;
  /** Time allowed for reading the body, in milliseconds; must be a positive safe integer. */
  readonly deadlineMs: number;
}

// A hostile or broken stream can resolve reads forever without producing
// bytes. Bound that path independently of the timer because an endless chain
// of already-resolved promises can starve the timer queue.
const MAX_ZERO_PROGRESS_BODY_CHUNKS = 1_024;

/**
 * Read a bounded preview from a provider response body for classification.
 * The preview is deliberately incomplete evidence: callers must never expose
 * it directly and must classify safely when truncation or timeout occurs.
 */
export async function readBoundedResponseText(
  response: Response,
  options: BoundedResponseTextOptions,
): Promise<string> {
  return (await readBoundedResponseBody(response, options)).text;
}

/** A bounded preview, and whether it is the whole body. */
export interface BoundedResponseBody {
  /** The text read, which may stop short of the body. */
  readonly text: string;
  /**
   * The body ended cleanly within the limits. An incomplete preview can hold a
   * prefix of a sent value that exact-value scrubbing cannot recognize, so it
   * is for classification only, never for diagnostics.
   */
  readonly complete: boolean;
}

/** As `readBoundedResponseText`, and says whether the whole body was read. */
export async function readBoundedResponseBody(
  response: Response,
  options: BoundedResponseTextOptions,
): Promise<BoundedResponseBody> {
  if (!Number.isSafeInteger(options.maximumBytes) || options.maximumBytes <= 0) {
    throw new RangeError('maximumBytes must be a positive safe integer');
  }
  if (!Number.isSafeInteger(options.deadlineMs) || options.deadlineMs <= 0) {
    throw new RangeError('deadlineMs must be a positive safe integer');
  }
  if (response.body === null) return { text: '', complete: true };

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = response.body.getReader();
  } catch {
    // A locked or otherwise unreadable provider body is not useful
    // classification evidence. Return no preview rather than leaking an
    // untyped stream implementation error across the provider boundary.
    return { text: '', complete: false };
  }
  const decoder = new TextDecoder();
  const deadlineReached = Symbol('bounded-response-text-deadline');
  let text = '';
  let consumed = 0;
  let zeroProgressChunks = 0;
  let completed = false;
  let cancelRequested = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingRead: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  const deadline = new Promise<typeof deadlineReached>((resolve) => {
    deadlineTimer = setTimeout(() => resolve(deadlineReached), options.deadlineMs);
  });
  const deadlineAt = Date.now() + options.deadlineMs;
  const cancelWithoutWaiting = () => {
    if (cancelRequested) return;
    cancelRequested = true;
    void reader.cancel('bounded response preview finished').catch(() => undefined);
  };

  try {
    while (consumed < options.maximumBytes) {
      if (Date.now() >= deadlineAt || zeroProgressChunks >= MAX_ZERO_PROGRESS_BODY_CHUNKS) {
        cancelWithoutWaiting();
        break;
      }
      pendingRead = reader.read();
      const next = await Promise.race([pendingRead, deadline]);
      if (next === deadlineReached) {
        cancelWithoutWaiting();
        await pendingRead.catch(() => undefined);
        pendingRead = undefined;
        break;
      }
      pendingRead = undefined;
      const { done, value } = next;
      if (done) {
        completed = true;
        break;
      }
      if (value.byteLength === 0) {
        zeroProgressChunks += 1;
        continue;
      }
      zeroProgressChunks = 0;
      const accepted = Math.min(value.byteLength, options.maximumBytes - consumed);
      text += decoder.decode(value.subarray(0, accepted), { stream: true });
      consumed += accepted;
      if (accepted < value.byteLength) break;
    }
    return { text: text + decoder.decode(), complete: completed };
  } catch {
    return { text, complete: false };
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    if (!completed) cancelWithoutWaiting();
    if (pendingRead !== undefined) await pendingRead.catch(() => undefined);
    reader.releaseLock();
  }
}

/** A cut response cannot establish that a 404 can move to another provider. */
export async function readNotFoundBody(response: Response): Promise<BoundedResponseBody> {
  const limit = 64 * 1024;
  const body = await readBoundedResponseBody(response, { maximumBytes: limit + 1, deadlineMs: 250 });
  // The reader counts bytes before decoding. Reaching limit + 1 never returns complete.
  return body.complete ? body : { text: '', complete: false };
}
