import { imageBytes, text, type ChatRequest } from '@tokedex/core';
import type { ContractFixtures, StreamFraming } from '@tokedex/_test-suite';
import { createCompiledBedrockConverseClient } from './index.js';

// Invented bodies in the shapes of Bedrock's Converse API
// (POST /model/{modelId}/converse and /converse-stream):
//   • The model is only in the path; the body has `messages` of typed blocks.
//   • Errors are `{ message }`, typed only by the `x-amzn-ErrorType` header.
//   • The stream is AWS event-stream framing: each event's `:event-type`
//     header names it and its payload is the event's JSON. It ends with
//     `metadata`, carrying usage and metrics.

export const ORIGIN = 'https://bedrock-runtime.us-east-1.amazonaws.com';
const MODEL = 'fixture.converse-model-v1';

const basicRequest: ChatRequest = { model: MODEL, messages: [{ role: 'user', content: 'Hi' }] };

const basicNativeResponse = {
  output: { message: { role: 'assistant', content: [{ text: 'Hello!' }] } },
  stopReason: 'end_turn',
  usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 },
  metrics: { latencyMs: 120 },
};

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

/** One event-stream frame with string headers, as the Smithy spec lays it out. */
export function frame(headers: Readonly<Record<string, string>>, payload: Uint8Array): Uint8Array {
  const encoder = new TextEncoder();
  const parts: number[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const n = encoder.encode(name), v = encoder.encode(value);
    parts.push(n.length, ...n, 7, v.length >> 8, v.length & 0xff, ...v);
  }
  const total = 12 + parts.length + payload.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, parts.length);
  view.setUint32(8, crc32(out.subarray(0, 8)));
  out.set(parts, 12);
  out.set(payload, 12 + parts.length);
  view.setUint32(total - 4, crc32(out.subarray(0, total - 4)));
  return out;
}

// A record `event: <eventType>` frames as that event; `event: exception <type>`
// frames as a stream exception. The data line is the payload as sent.
export const CONVERSE_STREAM_FRAMING: StreamFraming = {
  name: 'aws-event-stream',
  contentType: 'application/vnd.amazon.eventstream',
  encode(record) {
    const name = /^event: (.+)$/mu.exec(record)?.[1];
    const data = /^data: (.*)$/mu.exec(record)?.[1];
    if (name === undefined || data === undefined) throw new TypeError(`not a fixture record: ${record}`);
    const payload = new TextEncoder().encode(data);
    const exception = /^exception (\w+)$/u.exec(name)?.[1];
    return exception === undefined
      ? frame({ ':event-type': name, ':content-type': 'application/json', ':message-type': 'event' }, payload)
      : frame({ ':exception-type': exception, ':content-type': 'application/json', ':message-type': 'exception' }, payload);
  },
};

function records(events: readonly (readonly [string, unknown])[]): string {
  return events.map(([name, payload]) => `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`).join('');
}

const metadata = (inputTokens: number, outputTokens: number) =>
  ['metadata', { usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }, metrics: { latencyMs: 95 } }] as const;

export const bedrockConverseContractFixtures: ContractFixtures = {
  name: 'amazon-bedrock',
  makeProvider: (fetchImpl) => createCompiledBedrockConverseClient({
    baseUrl: ORIGIN,
    // The contract exercises the wire, not SigV4: client.test.ts signs for real.
    authorize: async (request) => ({ ...request.headers, authorization: 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/fixture' }),
    fetch: fetchImpl,
  }, () => {}),
  streamFraming: CONVERSE_STREAM_FRAMING,

  base: {
    basicRequest,
    basicNativeRequest: { messages: [{ role: 'user', content: [{ text: 'Hi' }] }] },
    basicNativeResponse,
    basicExpectedResponse: {
      provider: 'amazon-bedrock',
      text: 'Hello!',
      finishReason: 'stop',
      usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 },
    },
    modelInWireBody: false,
    auth401Response: { status: 401, headers: { 'x-amzn-ErrorType': 'UnrecognizedClientException' }, body: { message: 'The security token included in the request is invalid.' } },
    rateLimit429Response: { status: 429, headers: { 'Retry-After': '5', 'x-amzn-ErrorType': 'ThrottlingException' }, body: { message: 'Too many requests, please wait before trying again.' } },
    contextOverflowResponse: { status: 400, headers: { 'x-amzn-ErrorType': 'ValidationException' }, body: { message: 'Input is too long for requested model.' } },
    untypedBadRequestResponse: { status: 400, headers: { 'x-amzn-ErrorType': 'ValidationException' }, body: { message: 'The provided model identifier is invalid.' } },
  },

  vision: {
    imageBytesRequest: { model: MODEL, messages: [{ role: 'user', content: [text('describe'), imageBytes(new Uint8Array([72, 105]), 'image/png')] }] },
    imageBytesNativeResponse: basicNativeResponse,
    // Converse sends image bytes as base64 in `source.bytes`: "Hi" is SGk=.
    base64WireMarker: /"format":"png","source":\{"bytes":"SGk="\}/u,
  },

  streaming: {
    basicRequest,
    basicStreamingSseBody: records([
      ['messageStart', { role: 'assistant' }],
      ['contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Hel' } }],
      ['contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'lo!' } }],
      ['contentBlockStop', { contentBlockIndex: 0 }],
      ['messageStop', { stopReason: 'end_turn' }],
      metadata(8, 3),
    ]),
    midStreamErrorSseBody: records([
      ['messageStart', { role: 'assistant' }],
      ['contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Hel' } }],
      ['exception throttlingException', { message: 'Too many tokens, please wait before trying again.' }],
    ]),
    midStreamErrorExpected: { subkind: 'RateLimit', message: 'bedrock converse stream: provider reported an exception' },
  },

  toolStreaming: {
    basicRequest,
    toolCallStreamingSseBody: records([
      ['messageStart', { role: 'assistant' }],
      ['contentBlockStart', { contentBlockIndex: 0, start: { toolUse: { toolUseId: 'tooluse_fixture_0', name: 'get_weather' } } }],
      ['contentBlockDelta', { contentBlockIndex: 0, delta: { toolUse: { input: '{"city":' } } }],
      ['contentBlockDelta', { contentBlockIndex: 0, delta: { toolUse: { input: '"Tokyo"}' } } }],
      ['contentBlockStop', { contentBlockIndex: 0 }],
      ['messageStop', { stopReason: 'tool_use' }],
      metadata(10, 12),
    ]),
    expectedToolCalls: [{ id: 'tooluse_fixture_0', name: 'get_weather', arguments: { city: 'Tokyo' } }],
  },
};
