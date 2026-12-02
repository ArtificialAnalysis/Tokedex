// A request body read no further than the route accepts, before anything parses
// it. The surfaces that answer strangers (the `/auth/v1` plane and the leak
// report) read bodies before anyone is known, and the control gate, the OTLP
// ingest and the gateway's `/v1` read them for anyone holding a key or token, so a
// body must never cost more than its cap: a declared Content-Length over it is
// refused unread, and a body without one (a chunked upload) is read only until
// it crosses the cap, then abandoned. Add to Slack reads slack.com's reply the
// same way. It lives outside `access/` because the request path may not import
// User Management code.

/** What a body is read from: a request, or a reply fetched through undici, whose stream type is Node's own. */
interface BodySource {
  readonly headers: { get(name: string): string | null };
  readonly body: { getReader(): ReadableStreamDefaultReader<Uint8Array> } | null;
}

/**
 * The body's bytes, or undefined when it is larger than `maxBytes`. A body
 * refused for its declared length is left unread, for the caller to cancel
 * when it holds a connection.
 */
export async function readBoundedBody(source: BodySource, maxBytes: number): Promise<Uint8Array | undefined> {
  const declared = Number(source.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) return undefined;
  if (source.body === null) return new Uint8Array(0);
  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) {
        // Cancelling is cleanup only: a stream whose cancel never settles
        // must not hold the refusal back.
        void reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/**
 * A `/v1` body parsed, with the bytes it was: the limits gate estimates input
 * from their count, never from a re-serialization, and the compiled gateway
 * digests them. Undefined when it is larger than `maxBytes`, which at zero or
 * below caps nothing and reads the whole body. A body that
 * is not JSON throws the parser's `SyntaxError`.
 */
export async function readJsonBody(
  request: Request,
  maxBytes: number,
  parse: (text: string) => unknown = JSON.parse,
): Promise<{ readonly value: unknown; readonly bytes: Uint8Array } | undefined> {
  const body = maxBytes <= 0 ? new Uint8Array(await request.arrayBuffer()) : await readBoundedBody(request, maxBytes);
  if (body === undefined) return undefined;
  return { value: parse(new TextDecoder().decode(body)), bytes: body };
}
