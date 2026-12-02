// Anthropic Messages API streams use event-typed SSE — every record
// carries an `event: <type>` line plus a `data: { ... }` JSON line.
// (OpenAI's SSE only uses `data:` lines and ignores `event:`.)
//
// Example record:
//   event: content_block_delta
//   data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}
//
// We surface BOTH the event name and the data payload so the chunk
// extractor can dispatch on event type. Records without a recognized
// `data:` line are skipped (ping events, comments, etc.).

import { sseRecords } from '../shared/sse.js';

export interface SseEvent {
  readonly event: string | undefined;
  readonly data: string;
}

export class AnthropicSseDecodingError extends Error {
  constructor() {
    super('Anthropic SSE was not valid UTF-8');
    this.name = 'AnthropicSseDecodingError';
  }
}

/**
 * Stream `event: ... \n data: ...` records out of a
 * `ReadableStream<Uint8Array>`. The records are read as the OpenAI SSE
 * parser reads them; this one also surfaces the `event:` field on the
 * yielded `SseEvent`, and refuses a body that is not valid UTF-8.
 */
export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncIterable<SseEvent> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const decode = (chunk: Uint8Array | undefined): string => {
    try {
      return chunk === undefined ? decoder.decode() : decoder.decode(chunk, { stream: true });
    } catch {
      throw new AnthropicSseDecodingError();
    }
  };
  for await (const record of sseRecords(body, decode)) {
    const event = parseRecord(record);
    if (event !== undefined) yield event;
  }
}

function parseRecord(raw: string): SseEvent | undefined {
  const lines = raw.split('\n');
  const dataLines: string[] = [];
  let event: string | undefined;
  for (const line of lines) {
    if (line.startsWith(':')) continue; // SSE comment
    if (line.startsWith('event:')) {
      const rest = line.slice('event:'.length);
      event = rest.startsWith(' ') ? rest.slice(1) : rest;
      continue;
    }
    if (line.startsWith('data:')) {
      const rest = line.slice('data:'.length);
      dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest);
    }
    // Ignore id:, retry: — not used for Anthropic streaming.
  }
  if (dataLines.length === 0) return undefined;
  return { event, data: dataLines.join('\n') };
}
