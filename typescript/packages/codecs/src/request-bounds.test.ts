import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'vitest';
import {
  createInvocationSecretRegistry,
  REQUEST_CONTROL_MAX_ITEMS,
  REQUEST_LIST_TOTAL_MAX_ITEMS,
  REQUEST_MAX_DEPTH,
  RequestBoundsError,
  type CanonicalResponseRequest,
} from '@tokedex/core/ir';
import { decodeRequest as decodeChat, WireParseError } from './openai-chat/index.js';
import { decodeRequest as decodeResponses, decodeCanonicalResponsesRequest } from './responses/index.js';
import { decodeRequest as decodeAnthropic, decodeCompiledAnthropicRequest } from './anthropic/index.js';
import { decodeCompiledGoogleGenerateContentRequest } from './google/index.js';

function canonicalResponses(body: unknown): CanonicalResponseRequest {
  const sensitiveValues = createInvocationSecretRegistry();
  try {
    return decodeCanonicalResponsesRequest(body, { sensitiveValues, request: {
      dialect: 'openai.responses', clientProfile: 'fixture', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict',
    } }).value.request;
  } finally { sensitiveValues.dispose(); }
}

function nested(depth: number, leaf: unknown = null): unknown {
  let value = leaf;
  for (let level = 0; level < depth; level++) value = [value];
  return value;
}

/** A JSON body with `1e400`, which parses to Infinity, at the marked position. */
function withInfinity(body: unknown): unknown {
  return JSON.parse(JSON.stringify(body).replace('"__infinity__"', '1e400'));
}

const belowLimit = { get below(): never { throw new Error('a value past the depth limit was read'); } };

const endpoints: readonly {
  name: string;
  decode: (body: unknown) => unknown;
  historyKey: string;
  message: unknown;
  base: Record<string, unknown>;
  content: (values: unknown[]) => unknown;
  tools: (values: unknown[]) => unknown;
}[] = [
  ...[
    { name: 'Chat', decode: decodeChat },
    { name: 'legacy Anthropic', decode: decodeAnthropic },
    { name: 'native Anthropic', decode: decodeCompiledAnthropicRequest },
  ].map((endpoint) => ({
    ...endpoint, historyKey: 'messages', message: { role: 'user', content: 'hello' },
    base: { model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }], max_tokens: 16 },
    content: (values: unknown[]) => ({ model: 'fixture-model', messages: [{ role: 'user', content: values }], max_tokens: 16 }),
    tools: (values: unknown[]) => ({ model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }], max_tokens: 16, tools: [endpoint.name === 'Chat'
      ? { type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { code: { type: 'string', enum: values } } } } }
      : { name: 'lookup', input_schema: { type: 'object', properties: { code: { type: 'string', enum: values } } } }] }),
  })),
  ...[
    { name: 'legacy Responses', decode: decodeResponses },
    { name: 'canonical Responses', decode: canonicalResponses },
  ].map((endpoint) => ({
    ...endpoint, historyKey: 'input', message: { type: 'message', role: 'user', content: 'hello' },
    base: { model: 'fixture-model', input: 'hello' },
    content: (values: unknown[]) => ({ model: 'fixture-model', input: [{ type: 'message', role: 'user', content: values }] }),
    tools: (values: unknown[]) => ({ model: 'fixture-model', input: 'hello', tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: { code: { type: 'string', enum: values } } } }] }),
  })),
  {
    name: 'Google', decode: (body) => decodeCompiledGoogleGenerateContentRequest(body, { publicModelId: 'fixture-model', stream: false }),
    historyKey: 'contents', message: { role: 'user', parts: [{ text: 'hello' }] },
    base: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
    content: (values) => ({ contents: [{ role: 'user', parts: values }] }),
    tools: (values) => ({ contents: [{ parts: [{ text: 'hello' }] }], tools: [{ functionDeclarations: [{ name: 'lookup', parameters: { type: 'object', properties: { code: { type: 'string', enum: values } } } }] }] }),
  },
];

const refusal = (pattern: RegExp) => (error: unknown) => error instanceof WireParseError && pattern.test(error.message);

describe('public wire request bounds', () => {
  it('keeps the envelope errors and checks structure first', () => {
    const objectError = 'request body must be a JSON object';
    const modelError = '"model" is required and must be a non-empty string';
    for (const decode of [decodeChat, decodeAnthropic, decodeResponses]) {
      for (const [body, message] of [
        [null, objectError], [[], objectError], ['text', objectError],
        [{}, modelError], [{ model: '' }, modelError], [{ model: 42 }, modelError],
      ] as const) {
        assert.throws(() => decode(body), (error: unknown) => error instanceof WireParseError && error.message === message);
      }
      for (const body of [nested(REQUEST_MAX_DEPTH, belowLimit), { model: '', future: nested(REQUEST_MAX_DEPTH, belowLimit) }]) {
        assert.throws(() => decode(body), refusal(/nesting is deeper than 256 levels$/));
      }
      assert.throws(() => decode(withInfinity({ model: '', future: ['__infinity__'] })), refusal(/^\$\.future\[0\]: number must be finite$/));
    }
  });

  it('refuses a deep body within a small subprocess heap', () => {
    // A walk that kept a frame or path per level could not fit this heap.
    const result = spawnSync(process.execPath, ['--max-old-space-size=64', '--input-type=module', '--eval', `
      import assert from 'node:assert/strict';
      import { decodeRequest, WireParseError } from ${JSON.stringify(import.meta.resolve('@tokedex/codecs/openai-chat'))};
      const depth = 400000;
      const body = JSON.parse('{"model":"m","messages":[{"role":"user","content":"hi"}],"tools":[{"type":"function","function":{"name":"f","parameters":{"type":"object","x":' + '['.repeat(depth) + ']'.repeat(depth) + '}}}]}');
      assert.throws(() => decodeRequest(body), (error) => error instanceof WireParseError && /nesting is deeper/.test(error.message));
    `], { encoding: 'utf8' });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, `${result.signal ?? ''}\n${result.stderr.slice(-2_000)}`);
  });

  it('names a short refusal path through mixed nesting and long keys', () => {
    const body = withInfinity({ model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }],
      future: { a: [{ values: [1, '__infinity__'] }] } });
    assert.throws(() => decodeChat(body), refusal(/^\$\.future\.a\[0\]\.values\[1\]: number must be finite$/));
    const deep = withInfinity({ model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }],
      future: JSON.parse(`${'{"a":'.repeat(REQUEST_MAX_DEPTH - 8)}[{"values":[1,"__infinity__"]}]${'}'.repeat(REQUEST_MAX_DEPTH - 8)}`) });
    assert.throws(() => decodeChat(deep), refusal(/^\$\.future(\.a){7}…: number must be finite$/));
    const key = 'k'.repeat(1_000_000);
    assert.throws(() => decodeChat({ model: 'fixture-model', messages: [], [key]: [Number.NaN] }), (error: unknown) =>
      error instanceof WireParseError && error.message === `$["${'k'.repeat(40)}…"][0]: number must be finite`);
  });

  it('skips SDK cycles without skipping a refused sibling', () => {
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    assert.throws(() => decodeChat({ future: { cycle } }), /"model" is required/);
    assert.throws(() => decodeChat({ future: { cycle, nested: [{ values: [Number.NaN] }] } }), refusal(/^\$\.future\.nested\[0\]\.values\[0\]: number must be finite$/));
  });


  for (const endpoint of endpoints) {
    for (const shape of ['history', 'content', 'tool schema', 'unknown field'] as const) {
      const at = (value: unknown) => shape === 'history' ? { ...endpoint.base, [endpoint.historyKey]: [value] }
        : shape === 'content' ? endpoint.content([value])
          : shape === 'tool schema' ? endpoint.tools([value])
            : { ...endpoint.base, future: { outer: [{ inner: [value] }] } };
      it(`${endpoint.name} refuses deep nesting and non-finite numbers in ${shape} before decoding`, () => {
        assert.throws(() => endpoint.decode(at(nested(REQUEST_MAX_DEPTH, belowLimit))), refusal(/nesting is deeper than 256 levels$/));
        assert.throws(() => endpoint.decode(withInfinity(at('__infinity__'))), refusal(/number must be finite$/));
      });
    }

  }




  it('refuses a JSON include list of any size with one canonical refusal', () => {
    const body: unknown = JSON.parse(JSON.stringify({ model: 'fixture-model', input: 'hello', include: Array<number>(REQUEST_CONTROL_MAX_ITEMS * 64).fill(0) }));
    assert.throws(() => canonicalResponses(body), (error: unknown) =>
      error instanceof RequestBoundsError && error.message === `$.include: has more than ${REQUEST_CONTROL_MAX_ITEMS} items`);
  });

  it('applies shared request bounds to recursive Responses history logprobs without changing their output contract', () => {
    const body = (logprobs: unknown) => ({ model: 'fixture-model', input: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello', logprobs }] }] });
    const row = { token: 'x', logprob: -1, bytes: [120], top_logprobs: [{ token: 'y', logprob: -2, bytes: null }] };
    const request = canonicalResponses(body([row]));
    assert.ok(Array.isArray(request.input));
    const message = request.input[0];
    assert.ok(message?.type === 'message' && message.role === 'assistant' && Array.isArray(message.content));
    assert.deepEqual(message.content[0], { type: 'output_text', text: 'hello', annotations: [], logprobs: [{ token: 'x', logprob: -1, bytes: [120], topLogprobs: [{ token: 'y', logprob: -2, bytes: null }] }] });
    for (const bad of [{ ...row, bytes: ['120'] }, { ...row, logprob: Number.NaN }, { ...row, top_logprobs: [{ token: 1, logprob: -1 }] }]) {
      assert.throws(() => canonicalResponses(body([bad])));
    }
    assert.throws(() => canonicalResponses(body([{ token: 'x', logprob: -1, bytes: Array<number>(REQUEST_LIST_TOTAL_MAX_ITEMS - 2).fill(0) }])), RequestBoundsError);
    let nestedRow: unknown = { get below(): never { throw new Error('read below history depth limit'); } };
    for (let level = 0; level < REQUEST_MAX_DEPTH / 2; level++) nestedRow = { token: 'x', logprob: -1, top_logprobs: [nestedRow] };
    assert.throws(() => canonicalResponses(body([nestedRow])), refusal(/nesting is deeper/));
  });
});
