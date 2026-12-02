import { AwsEventStreamDecoder, awsEventStreamString, type AwsEventStreamMessage } from '@tokedex/core/provider-utils';
import type { SseEvent } from '@tokedex/codecs/anthropic';

/** A Bedrock stream whose framing or chunk payload is malformed. */
export class BedrockEventStreamError extends Error {
  /** The error's name. */
  override readonly name = 'BedrockEventStreamError';
}

// Bedrock's documented stream exceptions, as the Anthropic error type that
// classifies them the same way. An unlisted one is a plain `api_error`.
const EXCEPTION_TYPES: Readonly<Record<string, string>> = Object.freeze({
  throttlingException: 'rate_limit_error',
  serviceUnavailableException: 'overloaded_error',
  validationException: 'invalid_request_error',
  internalServerException: 'api_error',
  modelStreamErrorException: 'api_error',
  modelTimeoutException: 'api_error',
});

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function malformed(): never {
  throw new BedrockEventStreamError('Bedrock stream chunk is malformed');
}

function text(bytes: Uint8Array): string {
  try {
    return UTF8.decode(bytes);
  } catch {
    return malformed();
  }
}

/**
 * The deepest container nesting a chunk may use: serde_json's limit, which the
 * Rust port enforces, so the three SDKs refuse the same chunks.
 */
export const MAX_CHUNK_JSON_DEPTH = 127;

function withinDepth(source: string): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const character of source) {
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
    } else if (character === '"') inString = true;
    else if (character === '[' || character === '{') {
      depth += 1;
      if (depth > MAX_CHUNK_JSON_DEPTH) return false;
    } else if (character === ']' || character === '}') depth -= 1;
  }
  return true;
}

function json(source: string): unknown {
  if (!withinDepth(source)) malformed();
  try {
    return JSON.parse(source);
  } catch {
    return malformed();
  }
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined;
}

// Canonical padded base64 only: the decoded bytes must re-encode to the input,
// so nonzero padding bits are refused as Python and Rust refuse them.
function base64(source: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(source)) malformed();
  const binary = atob(source);
  if (btoa(binary) !== source) malformed();
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

// A header the message type requires: present, and a string.
function required(message: AwsEventStreamMessage, name: string): string {
  const value = awsEventStreamString(message, name);
  if (value === undefined) malformed();
  return value;
}

function errorEvent(type: string, message: unknown): SseEvent {
  const error = { type, message: typeof message === 'string' ? message : '' };
  return { event: 'error', data: JSON.stringify({ type: 'error', error }) };
}

function sseEvent(message: AwsEventStreamMessage): SseEvent | undefined {
  const kind = required(message, ':message-type');
  if (kind === 'exception') {
    const exception = required(message, ':exception-type');
    const payload = json(text(message.payload));
    return errorEvent(Object.hasOwn(EXCEPTION_TYPES, exception) ? EXCEPTION_TYPES[exception]! : 'api_error', field(payload, 'message'));
  }
  // A protocol-level error names itself in headers and has no typed payload.
  if (kind === 'error') {
    required(message, ':error-code');
    return errorEvent('api_error', required(message, ':error-message'));
  }
  if (kind !== 'event') malformed();
  // Bedrock's union has one documented event; another well-formed one is
  // skipped, as an AWS SDK skips an event its model does not know.
  if (required(message, ':event-type') !== 'chunk') return undefined;
  const bytes = field(json(text(message.payload)), 'bytes');
  if (typeof bytes !== 'string') malformed();
  // Decoded once: the event text is both what is parsed and what is passed on.
  const data = text(base64(bytes));
  const type = field(json(data), 'type');
  if (typeof type !== 'string') malformed();
  return { event: type, data };
}

/**
 * Bedrock InvokeModelWithResponseStream's body as the server-sent events the
 * Messages stream decoder reads: each `chunk` carries one Messages event as
 * base64 JSON, and each exception becomes a Messages `error` event.
 */
export async function* awsEventStreamSse(body: ReadableStream<Uint8Array>): AsyncIterable<SseEvent> {
  const decoder = new AwsEventStreamDecoder();
  const reader = body.getReader();
  let exhausted = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const message of decoder.push(value)) {
        const event = sseEvent(message);
        if (event !== undefined) yield event;
      }
    }
    exhausted = true;
    decoder.end();
  } finally {
    // As the SSE reader does: start the teardown without awaiting a
    // provider-controlled cancel, whose failure must not replace the outcome.
    if (!exhausted) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
