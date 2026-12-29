import { assertJsonStructureBounds, RequestBoundsError } from '@tokedex/core/ir';

// A wire-parse failure thrown by a codec's server-direction `decodeRequest`
// on a malformed inbound body. Codecs depend only on `@tokedex/core`, so
// they cannot throw the gateway's typed errors; the gateway catches
// `WireParseError` at the edge and returns its message in a 400, so a message
// may name a request path but nothing the caller did not send.
export class WireParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WireParseError';
  }
}

/** Nesting, key-count and finite-number limits, before a decoder reads any value. */
export function assertWireRequestBounds(value: unknown, path = '$'): void {
  try {
    assertJsonStructureBounds(value, path);
  } catch (error) {
    if (error instanceof RequestBoundsError) throw new WireParseError(error.message);
    throw error;
  }
}

export function parseWireRequestEnvelope(value: unknown): { body: Record<string, unknown>; model: string } {
  assertWireRequestBounds(value);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WireParseError('request body must be a JSON object');
  }
  const body = value as Record<string, unknown>;
  const model = body['model'];
  if (typeof model !== 'string' || model === '') {
    throw new WireParseError('"model" is required and must be a non-empty string');
  }
  return { body, model };
}
