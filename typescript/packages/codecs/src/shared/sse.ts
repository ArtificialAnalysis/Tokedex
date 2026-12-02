// Minimal Server-Sent Events parser. OpenAI Chat Completions streams use
// the standard `data: <json>` event format with `data: [DONE]` as the
// terminator. We don't need event types, IDs, or retry hints — only the
// data line content. Keeping this in the provider package (not core) so
// each provider can specialize parsing if it ever needs to (Anthropic,
// for example, uses event types).

export interface SseEvent {
  readonly data: string;
}

/**
 * Stream `data: ...` events out of a `ReadableStream<Uint8Array>` (the
 * body of a `Response`). Handles cross-chunk byte buffering and CRLF /
 * LF line endings. Yields one `SseEvent` per blank-line-separated
 * record, with `data` being the concatenation of all `data:` lines in
 * that record (rare but spec-allowed: multi-line `data:` blocks).
 *
 * Honors backpressure naturally because it's an async iterator — the
 * upstream `reader.read()` only advances when the consumer iterates.
 *
 * A body read failure, including the caller's `AbortSignal` cancelling
 * the fetch, rejects the iteration. A consumer that stops before the body
 * ends cancels it, so an abandoned stream does not hold its connection.
 */
export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncIterable<SseEvent> {
  const decoder = new TextDecoder();
  // An incomplete multi-byte tail at the end of the body is dropped.
  for await (const record of sseRecords(body, (chunk) => (chunk === undefined ? '' : decoder.decode(chunk, { stream: true })))) {
    const event = parseRecord(record);
    if (event !== undefined) yield event;
  }
}

/**
 * The blank-line-separated records of an SSE body, CRLF normalized to LF,
 * read only as the consumer iterates. `decode` turns each chunk into text,
 * and is called once more with no chunk when the body ends. The last record
 * is yielded even without its closing blank line, which some servers omit.
 * A consumer that stops before the body ends cancels it.
 */
export async function* sseRecords(
  body: ReadableStream<Uint8Array>,
  decode: (chunk: Uint8Array | undefined) => string,
): AsyncGenerator<string, void, void> {
  const reader = body.getReader();
  let buffer = '';
  let exhausted = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        exhausted = true;
        const trailing = (buffer + decode(undefined)).replace(/\r\n/g, '\n');
        if (trailing.trim() !== '') yield trailing;
        return;
      }
      buffer += decode(value);

      // Split on the SSE record separator. The spec defines records as
      // "two consecutive line breaks" — `\n\n` covers LF; `\r\n\r\n`
      // covers CRLF. We normalize CRLF→LF first so a single split works.
      const parts = buffer.replace(/\r\n/g, '\n').split('\n\n');

      // The last element is the not-yet-terminated record — keep it in
      // the buffer for the next read pass.
      buffer = parts.pop() ?? '';
      yield* parts;
    }
  } finally {
    if (!exhausted) {
      // Start the upstream teardown without awaiting it: a provider-controlled
      // cancel promise, such as one branch of a teed body, may not settle
      // promptly, and its failure must not replace the iteration's own outcome.
      void reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}

function parseRecord(raw: string): SseEvent | undefined {
  const lines = raw.split('\n');
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith(':')) continue; // SSE comment
    if (line.startsWith('data:')) {
      // Per spec, strip a single leading space after the colon if
      // present (most servers send `data: foo`, some send `data:foo`).
      const rest = line.slice('data:'.length);
      dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest);
    }
    // Ignore event:, id:, retry: — not needed for OpenAI Chat Completions.
  }
  if (dataLines.length === 0) return undefined;
  return { data: dataLines.join('\n') };
}
