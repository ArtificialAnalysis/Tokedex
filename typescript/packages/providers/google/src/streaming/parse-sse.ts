// Google's `:streamGenerateContent?alt=sse` endpoint streams plain SSE:
// every record is a `data: { GenerateContentResponse }` line. Unlike
// Anthropic there are no `event:` lines and no terminator event — the
// stream simply ends when the connection closes (the final data frame
// carries `finishReason` + `usageMetadata`).
//
// We surface just the `data` payload. Records without a `data:` line
// (comments, blank keepalives) are skipped.

export interface SseEvent {
  readonly data: string;
}

export class GoogleSseDecodingError extends Error {
  constructor() {
    super('Google SSE was not valid UTF-8');
    this.name = 'GoogleSseDecodingError';
  }
}

export class GoogleSseRecordTooLargeError extends Error {
  constructor() {
    super('Google SSE record exceeded the supported size');
    this.name = 'GoogleSseRecordTooLargeError';
  }
}

// An individual SSE record is one incremental generation delta. An
// unterminated record this large is malformed upstream data, not a valid
// response that the adapter should buffer indefinitely.
const MAX_PENDING_RECORD_CHARS = 1_048_576;

export async function* parseSse(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  // Characters already examined for a separator. Starting from scratch per
  // chunk makes an unterminated record quadratic to parse.
  let scanned = 0;
  let pendingCr = false;
  let exhausted = false;
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted === true) onAbort();

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        exhausted = true;
        let tail: string;
        try {
          tail = decoder.decode();
        } catch {
          throw new GoogleSseDecodingError();
        }
        buffer += (pendingCr ? '\r' : '') + tail;
        assertRecordWithinLimit(buffer);
        const trailing = flushRecord(buffer);
        if (trailing !== undefined) yield trailing;
        return;
      }
      let text: string;
      try {
        text = decoder.decode(value, { stream: true });
      } catch {
        throw new GoogleSseDecodingError();
      }
      if (pendingCr) {
        text = `\r${text}`;
        pendingCr = false;
      }
      if (text.endsWith('\r')) {
        pendingCr = true;
        text = text.slice(0, -1);
      }
      buffer += text.replace(/\r\n/g, '\n');

      let index = buffer.indexOf('\n\n', Math.max(0, scanned - 1));
      while (index !== -1) {
        const record = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        assertRecordWithinLimit(record);
        const event = parseRecord(record);
        if (event !== undefined) yield event;
        index = buffer.indexOf('\n\n');
      }
      scanned = buffer.length;
      assertRecordWithinLimit(buffer);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (!exhausted) {
      // Do not await a provider-controlled cancellation promise: consumers
      // must be able to stop a teed or otherwise unread stream promptly.
      void reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}

function assertRecordWithinLimit(record: string): void {
  if (record.length > MAX_PENDING_RECORD_CHARS) throw new GoogleSseRecordTooLargeError();
}

function flushRecord(raw: string): SseEvent | undefined {
  const trimmed = raw.replace(/\r\n/g, '\n');
  if (trimmed.trim() === '') return undefined;
  return parseRecord(trimmed);
}

function parseRecord(raw: string): SseEvent | undefined {
  const lines = raw.split('\n');
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith(':')) continue; // SSE comment
    if (line.startsWith('data:')) {
      const rest = line.slice('data:'.length);
      dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest);
    }
    // Ignore event:, id:, retry: — Google's SSE carries only data lines.
  }
  if (dataLines.length === 0) return undefined;
  return { data: dataLines.join('\n') };
}
