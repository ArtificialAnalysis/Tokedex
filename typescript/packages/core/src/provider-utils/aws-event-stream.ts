/**
 * AWS event-stream framing (`application/vnd.amazon.eventstream`), as Bedrock
 * Runtime streams responses. Web-runtime portable: no `node:` modules.
 *
 * Each message is a 12-byte prelude (total length, headers length, prelude
 * CRC32), typed headers, a payload and a CRC32 over everything before it.
 * Every SDK reproduces `conformance/vectors/aws-event-stream/frames.json`.
 */

/** One decoded header value, tagged with its wire type. 64-bit values stay exact as bigint. */
export type AwsEventStreamHeaderValue =
  | { readonly type: 'boolean'; readonly value: boolean }
  | { readonly type: 'byte' | 'short' | 'integer'; readonly value: number }
  | { readonly type: 'long' | 'timestamp'; readonly value: bigint }
  | { readonly type: 'bytes'; readonly value: Uint8Array }
  | { readonly type: 'string' | 'uuid'; readonly value: string };

/** One decoded event-stream message. */
export interface AwsEventStreamMessage {
  /** The message's headers by name, such as `:event-type` and `:message-type`. */
  readonly headers: Readonly<Record<string, AwsEventStreamHeaderValue>>;
  /** The payload bytes, uninterpreted. */
  readonly payload: Uint8Array;
}

/** Thrown for a malformed, oversized or truncated stream. */
export class AwsEventStreamError extends Error {
  /** The error's name. */
  override readonly name = 'AwsEventStreamError';
}

const PRELUDE = 12;
const MINIMUM = PRELUDE + 4;
// A local memory bound, not a protocol check: the largest legal frame under
// https://smithy.io/2.0/aws/amazon-eventstream.html (a 24 MiB payload, 128 KiB
// of encoded headers, the prelude and the message CRC). The spec forbids
// clients from enforcing the payload and header limits themselves, so no
// legal frame is refused; anything larger is refused from its prelude.
const MAX_FRAME = 24 * 1024 * 1024 + 128 * 1024 + MINIMUM;
// Header names are 1..255 bytes and string and byte-array values 1..32767.
const MAX_VALUE = 32767;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// ignoreBOM keeps a legal leading U+FEFF in each independently decoded field.
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function text(bytes: Uint8Array): string {
  try {
    return UTF8.decode(bytes);
  } catch {
    throw new AwsEventStreamError('event-stream header text is not UTF-8');
  }
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function parseHeaders(bytes: Uint8Array): Record<string, AwsEventStreamHeaderValue> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Null-prototype storage: a `__proto__` header is an ordinary own key.
  const headers = Object.create(null) as Record<string, AwsEventStreamHeaderValue>;
  let offset = 0;
  const need = (count: number) => {
    if (offset + count > bytes.byteLength) throw new AwsEventStreamError('event-stream header overruns its block');
  };
  while (offset < bytes.byteLength) {
    need(1);
    const nameLength = bytes[offset]!;
    offset += 1;
    if (nameLength === 0) throw new AwsEventStreamError('event-stream header name is empty');
    need(nameLength + 1);
    const name = text(bytes.subarray(offset, offset + nameLength));
    offset += nameLength;
    const kind = bytes[offset]!;
    offset += 1;
    let value: AwsEventStreamHeaderValue;
    switch (kind) {
      case 0: case 1: value = { type: 'boolean', value: kind === 0 }; break;
      case 2: need(1); value = { type: 'byte', value: view.getInt8(offset) }; offset += 1; break;
      case 3: need(2); value = { type: 'short', value: view.getInt16(offset) }; offset += 2; break;
      case 4: need(4); value = { type: 'integer', value: view.getInt32(offset) }; offset += 4; break;
      case 5: case 8:
        need(8);
        value = { type: kind === 5 ? 'long' : 'timestamp', value: view.getBigInt64(offset) };
        offset += 8;
        break;
      case 6: case 7: {
        need(2);
        const length = view.getUint16(offset);
        offset += 2;
        if (length === 0 || length > MAX_VALUE) throw new AwsEventStreamError('event-stream header value length out of range');
        need(length);
        const raw = bytes.slice(offset, offset + length);
        offset += length;
        value = kind === 6 ? { type: 'bytes', value: raw } : { type: 'string', value: text(raw) };
        break;
      }
      case 9: {
        need(16);
        const h = hex(bytes.subarray(offset, offset + 16));
        offset += 16;
        value = { type: 'uuid', value: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` };
        break;
      }
      default: throw new AwsEventStreamError(`unknown event-stream header type ${kind}`);
    }
    if (Object.hasOwn(headers, name)) throw new AwsEventStreamError('duplicate event-stream header');
    headers[name] = value;
  }
  return headers;
}

/** Every refusal the 12-byte prelude alone decides; returns the frame's total length. */
function checkedPrelude(prelude: Uint8Array): number {
  const view = new DataView(prelude.buffer, prelude.byteOffset, PRELUDE);
  const total = view.getUint32(0);
  const headersLength = view.getUint32(4);
  if (crc32(prelude.subarray(0, 8)) !== view.getUint32(8)) throw new AwsEventStreamError('event-stream prelude CRC mismatch');
  if (total < MINIMUM || total > MAX_FRAME) throw new AwsEventStreamError('event-stream message length out of range');
  if (headersLength > total - MINIMUM) throw new AwsEventStreamError('event-stream headers overrun the message');
  return total;
}

/** Decodes one complete frame whose prelude was already checked. */
function decodeFrame(frame: Uint8Array): AwsEventStreamMessage {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const headersLength = view.getUint32(4);
  const end = frame.byteLength - 4;
  if (crc32(frame.subarray(0, end)) !== view.getUint32(end)) throw new AwsEventStreamError('event-stream message CRC mismatch');
  return {
    headers: parseHeaders(frame.subarray(PRELUDE, PRELUDE + headersLength)),
    payload: frame.slice(PRELUDE + headersLength, end),
  };
}

/**
 * An incremental decoder: push response bytes as they arrive and take the
 * complete messages; `end()` refuses a stream that stops mid-message. The
 * prelude is checked as soon as its 12 bytes arrive, and each byte is then
 * copied once, into a buffer of exactly the frame's declared length.
 */
export class AwsEventStreamDecoder {
  readonly #prelude = new Uint8Array(PRELUDE);
  #preludeFilled = 0;
  #frame: Uint8Array | undefined;
  #frameFilled = 0;

  /** Appends bytes and returns every message they complete. */
  push(chunk: Uint8Array): AwsEventStreamMessage[] {
    const messages: AwsEventStreamMessage[] = [];
    let offset = 0;
    while (offset < chunk.byteLength) {
      if (this.#frame === undefined) {
        const count = Math.min(PRELUDE - this.#preludeFilled, chunk.byteLength - offset);
        this.#prelude.set(chunk.subarray(offset, offset + count), this.#preludeFilled);
        this.#preludeFilled += count;
        offset += count;
        if (this.#preludeFilled < PRELUDE) break;
        this.#frame = new Uint8Array(checkedPrelude(this.#prelude));
        this.#frame.set(this.#prelude);
        this.#frameFilled = PRELUDE;
        this.#preludeFilled = 0;
      }
      const frame = this.#frame;
      const count = Math.min(frame.byteLength - this.#frameFilled, chunk.byteLength - offset);
      frame.set(chunk.subarray(offset, offset + count), this.#frameFilled);
      this.#frameFilled += count;
      offset += count;
      if (this.#frameFilled === frame.byteLength) {
        this.#frame = undefined;
        messages.push(decodeFrame(frame));
      }
    }
    return messages;
  }

  /** Refuses leftover bytes: the stream ended inside a message. */
  end(): void {
    if (this.#preludeFilled > 0 || this.#frame !== undefined) throw new AwsEventStreamError('event-stream ended inside a message');
  }
}

/** Decodes a whole buffered event stream. */
export function decodeAwsEventStream(bytes: Uint8Array): AwsEventStreamMessage[] {
  const decoder = new AwsEventStreamDecoder();
  const messages = decoder.push(bytes);
  decoder.end();
  return messages;
}

/** A string header's value, or undefined. */
export function awsEventStreamString(message: AwsEventStreamMessage, name: string): string | undefined {
  const header = message.headers[name];
  return header?.type === 'string' ? header.value : undefined;
}
