import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'vitest';
import { AwsEventStreamDecoder, AwsEventStreamError, decodeAwsEventStream, type AwsEventStreamMessage } from './aws-event-stream.js';

interface Vector { readonly name: string; readonly bytes: string }
const VECTORS = JSON.parse(readFileSync(new URL('../../../../../conformance/vectors/aws-event-stream/frames.json', import.meta.url), 'utf8')) as {
  readonly valid: readonly (Vector & {
    readonly messages: readonly { readonly payload: string; readonly headers: Readonly<Record<string, { readonly type: string; readonly value: unknown }>> }[];
  })[];
  readonly invalid: readonly Vector[];
  readonly truncated: readonly Vector[];
  readonly preludeRefusals: readonly Vector[];
};

const bytes = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
const base64 = (value: Uint8Array) => btoa(String.fromCharCode(...value));

/** The vector's JSON form of a decoded message: bytes as base64, 64-bit values as decimal strings. */
function plain(message: AwsEventStreamMessage) {
  return {
    payload: base64(message.payload),
    headers: Object.fromEntries(Object.entries(message.headers).map(([name, header]) => [name, {
      type: header.type,
      value: header.value instanceof Uint8Array ? base64(header.value) : typeof header.value === 'bigint' ? header.value.toString() : header.value,
    }])),
  };
}

describe('AWS event-stream', () => {
  test('decodes every shared vector, whole and split at every byte', () => {
    assert.equal(VECTORS.valid.length, 7);
    for (const vector of VECTORS.valid) {
      const data = bytes(vector.bytes);
      assert.deepEqual(decodeAwsEventStream(data).map(plain), vector.messages, vector.name);
      for (let split = 1; split < data.byteLength; split += 1) {
        const decoder = new AwsEventStreamDecoder();
        const messages = [...decoder.push(data.subarray(0, split)), ...decoder.push(data.subarray(split))];
        decoder.end();
        assert.deepEqual(messages.map(plain), vector.messages, `${vector.name} split at ${split}`);
      }
      const decoder = new AwsEventStreamDecoder();
      const messages = [...data].flatMap((byte) => decoder.push(Uint8Array.of(byte)));
      decoder.end();
      assert.equal(messages.length, vector.messages.length, `${vector.name} byte by byte`);
    }
  });

  test('refuses a corrupt, malformed or truncated stream', () => {
    assert.equal(VECTORS.invalid.length, 14);
    for (const vector of [...VECTORS.invalid, ...VECTORS.truncated]) {
      assert.throws(() => decodeAwsEventStream(bytes(vector.bytes)), AwsEventStreamError, vector.name);
    }
  });

  test('refuses a bad prelude from its 12 bytes alone, before buffering the frame', () => {
    assert.equal(VECTORS.preludeRefusals.length, 5);
    for (const vector of VECTORS.preludeRefusals) {
      const prelude = bytes(vector.bytes);
      assert.equal(prelude.byteLength, 12, vector.name);
      assert.throws(() => new AwsEventStreamDecoder().push(prelude), AwsEventStreamError, vector.name);
    }
  });



});
