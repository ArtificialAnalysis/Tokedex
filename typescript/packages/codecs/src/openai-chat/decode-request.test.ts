import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { REASONING_EFFORTS, type AssistantMessage } from '@tokedex/core';
import { FidelityError } from '@tokedex/core/ir';

import { canonicalizeCompiledOpenAiChatRequest, chatPublicIngress, decodeChatSdkRequest, decodeRequest, hasUnrepresentableAssistantFields, withChatPublicIngress } from './index.js';
import { WireParseError } from '../shared/errors.js';


describe('SDK assistant replay convenience views', () => {
  const assistant: AssistantMessage = {
    role: 'assistant', content: 'history',
    toolCalls: [{ id: 'call_1', name: 'lookup', arguments: { first: 1, nested: { left: 2, right: 3 } } }],
    replay: { schemaVersion: 1, assistantMessageId: 'turn_1', items: [
      { type: 'message', id: 'msg_1', assistantMessageId: 'turn_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'history', annotations: [] }] },
      { type: 'function_call', id: 'fc_1', assistantMessageId: 'turn_1', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: '{"first":1,"nested":{"left":2,"right":3}}', status: 'completed' },
    ] },
  };
  const decode = (message: AssistantMessage) => decodeChatSdkRequest({ model: 'fixture', messages: [message] });

  it('accepts equivalent plain text parts without changing authoritative replay', () => {
    for (const message of [
      assistant,
      { ...assistant, content: [{ type: 'text' as const, text: 'his' }, { type: 'text' as const, text: 'tory' }] },
    ]) assert.deepEqual(decode(message).input, assistant.replay!.items);
    const empty: AssistantMessage = { role: 'assistant', content: [], replay: { schemaVersion: 1, assistantMessageId: 'empty', items: [{ type: 'message', role: 'assistant', assistantMessageId: 'empty', content: [] }] } };
    assert.deepEqual(decode(empty).input, empty.replay!.items);
  });

  it('accepts object member order but keeps argument values and malformed strings exact', () => {
    const reordered: AssistantMessage = { ...assistant, toolCalls: [{ id: 'call_1', name: 'lookup', arguments: { nested: { right: 3, left: 2 }, first: 1 } }] };
    assert.deepEqual(decode(reordered).input, assistant.replay!.items);
    for (const argumentsValue of [{ first: true, nested: { left: 2, right: 3 } }, { first: 1, nested: { left: 3, right: 2 } }]) {
      assert.throws(() => decode({ ...assistant, toolCalls: [{ id: 'call_1', name: 'lookup', arguments: argumentsValue }] }), (error: unknown) => error instanceof FidelityError && error.phase === 'request');
    }
    const malformed: AssistantMessage = { ...assistant, toolCalls: [{ id: 'call_1', name: 'lookup', arguments: '{broken' }], replay: { ...assistant.replay!, items: [{ type: 'function_call', id: 'fc_1', assistantMessageId: 'turn_1', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: '{broken', status: 'completed' }] }, content: '' };
    assert.deepEqual(decode(malformed).input, malformed.replay!.items);
    assert.throws(() => decode({ ...malformed, toolCalls: [{ id: 'call_1', name: 'lookup', arguments: '{changed' }] }), (error: unknown) => error instanceof FidelityError && error.phase === 'request');
  });

  it('refuses contradictions and invalid envelopes in request phase', () => {
    for (const [message, path] of [
      [{ ...assistant, content: 'changed' }, '$.messages[].content'],
      [{ ...assistant, content: [{ type: 'image', source: { type: 'url', url: 'https://fixture.invalid/image.png' } }] }, '$.messages[].content'],
      [{ ...assistant, toolCalls: [] }, '$.messages[].toolCalls'],
      [{ ...assistant, reasoning: 'invented' }, '$.messages[].reasoning'],
      [{ ...assistant, reasoningSignature: '' }, '$.messages[].reasoningSignature'],
      [{ ...assistant, replay: { ...assistant.replay!, items: [] } }, '$.messages[].replay'],
    ] as const) assert.throws(() => decode(message), (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues.some((issue) => issue.path === path));
  });
});

interface ContentPartVectors {
  readonly successCases: ReadonlyArray<{ readonly name: string; readonly wirePart: unknown; readonly canonicalPart: unknown }>;
  readonly errorCases: ReadonlyArray<{ readonly name: string; readonly role?: string; readonly wirePart: unknown; readonly error: string }>;
}

const CONTENT_PART_VECTORS = JSON.parse(
  readFileSync(new URL('../../../../../conformance/vectors/openai-chat/content-parts.json', import.meta.url), 'utf8')
) as ContentPartVectors;

describe('OpenAI Chat cache affinity', () => {
  const body = { model: 'fixture', messages: [{ role: 'user', content: 'hello' }] };

  it('decodes the session key into shared prompt-cache handling', () => {
    const decoded = decodeRequest({ ...body, prompt_cache_key: 'client-session' });
    assert.equal(decoded.providerParams, undefined);
    assert.deepEqual(decodeChatSdkRequest(decoded.request).promptCache, { key: 'client-session' });
    assert.equal(decodeChatSdkRequest(decodeRequest({ ...body, prompt_cache_key: null }).request).promptCache, undefined);
    assert.throws(() => decodeRequest({ ...body, prompt_cache_key: 4 }), WireParseError);
  });
});

// `seed` — decode unit. The openai-chat
// decoder must route a top-level `seed` into the canonical `request.seed` core
// field AND EXCLUDE it from the provider_params lane (it joins CANONICAL_KEYS —
// else it would both decode to the core field AND ride the lane = double-apply /
// conflict). `seed` is not currently canonical, so it is collected into
// providerParams and request.seed is undefined.

describe('openai-chat decodeRequest: seed → canonical core field', () => {

  it('excludes seed from the provider_params lane (no double-apply)', () => {
    const decoded = decodeRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], seed: 42 });
    assert.equal(
      decoded.providerParams?.['seed'],
      undefined,
      'seed is canonical now → it must NOT also be collected into the provider_params lane'
    );
  });

});

describe('openai-chat assistant ingress provenance', () => {
  it('keeps an echoed reasoning_content and retains the presence of unknown fields the legacy ChatRequest shape drops', () => {
    const body = {
      model: 'm',
      messages: [
        { role: 'assistant', content: 'thinking', reasoning_content: 'private reasoning', signature: 'signed-state' },
        { role: 'user', content: 'continue' },
      ],
    };
    assert.equal(hasUnrepresentableAssistantFields(body), true);
    assert.deepEqual(decodeRequest(body).request.messages[0], { role: 'assistant', content: 'thinking', reasoning: 'private reasoning' });
  });



  it('retains content-part and extra-content state before lossy decoding', () => {
    for (const field of ['signature', 'reasoning_content']) {
      assert.equal(hasUnrepresentableAssistantFields({ messages: [{ role: 'assistant', content: [{ type: 'text', text: 'previous', [field]: 'state' }] }] }), true);
    }
    for (const extra of [{ unreviewed: { signed_state: 'state' } }, { google: { thought_signature: 'state', unknown: true } }, { google: { thought_signature: '' } }]) {
      const body = { model: 'm', messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' }, extra_content: extra }] }] };
      assert.equal(hasUnrepresentableAssistantFields(body), true);
      assert.doesNotThrow(() => decodeRequest(body), 'same-native decoding remains unchanged');
    }
  });

  it('admits only the exact opaque Google tool-signature carrier', () => {
    assert.equal(hasUnrepresentableAssistantFields({
      model: 'm', messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' }, extra_content: { google: { thought_signature: 'state' } } }] }],
    }), false);
  });
});

describe('openai-chat decodeRequest: assistant refusal history', () => {
  it('keeps the refusal lane distinct and rejects malformed refusal values', () => {
    const decoded = decodeRequest({
      model: 'm',
      messages: [{ role: 'assistant', content: null, refusal: 'cannot comply' }],
    });
    assert.deepEqual(decoded.request.messages[0], {
      role: 'assistant',
      content: '',
      refusal: 'cannot comply',
    });
    assert.deepEqual(
      decodeRequest({
        model: 'm',
        messages: [{ role: 'assistant', content: [{ type: 'refusal', refusal: 'array refusal' }] }],
      }).request.messages[0],
      { role: 'assistant', content: '', refusal: 'array refusal' }
    );
    assert.throws(
      () => decodeRequest({ model: 'm', messages: [{ role: 'assistant', content: null, refusal: 7 }] }),
      /assistant "refusal" must be a string or null/
    );
  });
});

// `logprobs` + `topLogprobs` — decode unit.
// The openai-chat decoder routes the top-level `logprobs`(bool) → request.logprobs
// and `top_logprobs`(num) → request.topLogprobs (NOTE the camelCase core spelling
// of the second field), AND EXCLUDES both from the provider_params lane (they join
// CANONICAL_KEYS — else they would both decode to a core field AND ride the lane =
// double-apply / conflict). Neither is currently canonical, so both are collected
// into providerParams and the request fields are undefined.

describe('openai-chat decodeRequest: logprobs/top_logprobs → canonical core fields', () => {



  it('leaves request.logprobs/topLogprobs unset when absent', () => {
    const decoded = decodeRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(decoded.request.logprobs, undefined, 'absent logprobs → unset (exactOptional, no `| undefined`)');
    assert.equal(decoded.request.topLogprobs, undefined, 'absent top_logprobs → unset');
  });
});

// `parallelToolCalls` — decode unit. The openai-chat decoder
// routes a top-level `parallel_tool_calls`(bool) → request.parallelToolCalls
// (camelCase core spelling) AND EXCLUDES it from the provider_params lane (joins
// CANONICAL_KEYS — else it double-applies). Not currently canonical, so it is
// collected into providerParams and request.parallelToolCalls is undefined.

describe('openai-chat decodeRequest: parallel_tool_calls → canonical core field', () => {

  it('excludes parallel_tool_calls from the provider_params lane (no double-apply)', () => {
    const decoded = decodeRequest({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      parallel_tool_calls: true,
    });
    assert.equal(
      decoded.providerParams?.['parallel_tool_calls'],
      undefined,
      'parallel_tool_calls is canonical → not collected into the lane'
    );
  });

});

// ── Colocated unit coverage for the message / tool / content / error surface ──
// The decoder is the wire→IR boundary; previously the only colocated tests here
// covered the three new scalar fields above. The gateway ingress suite exercises
// these paths transitively (its `parseChatCompletionsRequest` delegates straight
// to this `decodeRequest`), but the codec is a standalone published package and
// deserves its own safety net so a silent break in parsing fails a CODEC test.

const U = (content: unknown): { role: string; content: unknown } => ({ role: 'user', content });

describe('openai-chat decodeRequest: Copilot stream_options → portable stream controls', () => {
  it('decodes the GitHub Copilot streaming usage request without creating provider params', () => {
    const decoded = decodeRequest({
      model: 'aa/anthropic',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      stream_options: { include_usage: true },
    });

    assert.equal(decoded.request.stream, true);
    assert.deepEqual(decoded.request.streamOptions, { includeUsage: true });
    assert.equal(decoded.providerParams, undefined);
  });

  it('consumes Copilot CLI disabled snippy metadata but retains non-inert variants for gating', () => {
    const base = { model: 'aa/anthropic', messages: [{ role: 'user', content: 'hi' }] };
    assert.equal(decodeRequest({ ...base, snippy: { enabled: false } }).providerParams, undefined);
    assert.deepEqual(decodeRequest({ ...base, snippy: { enabled: true } }).providerParams, {
      snippy: { enabled: true },
    });
  });

  it('validates the stream_options object and its include_usage field', () => {
    const base = { model: 'm', messages: [U('hi')], stream: true };
    assert.throws(() => decodeRequest({ ...base, stream_options: null }), /"stream_options" must be an object/);
    assert.throws(() => decodeRequest({ ...base, stream_options: { include_usage: 'yes' } }), /include_usage.*boolean/);
    assert.throws(() => decodeRequest({ ...base, stream_options: { future_field: true } }), /unsupported field "future_field"/);
  });
});

describe('openai-chat decodeRequest: reasoning_effort', () => {

  for (const effort of REASONING_EFFORTS) {
  }


  it('rejects an unknown effort value with a message naming the field and every allowed value', () => {
    assert.throws(
      () => decodeRequest({ model: 'm', messages: [U('hi')], reasoning_effort: 'tiny' }),
      (err: unknown) => {
        assert.ok(err instanceof WireParseError);
        assert.match(err.message, /"reasoning_effort"/);
        for (const effort of REASONING_EFFORTS) assert.match(err.message, new RegExp(`\\b${effort}\\b`));
        return true;
      }
    );
  });

  it('rejects a non-string reasoning_effort instead of dropping it', () => {
    assert.throws(
      () => decodeRequest({ model: 'm', messages: [U('hi')], reasoning_effort: 2 }),
      /"reasoning_effort" must be one of/
    );
  });

});

describe('openai-chat decodeRequest: shared content-part conformance vectors', () => {
  for (const vector of CONTENT_PART_VECTORS.successCases) {
    it(vector.name, () => {
      const decoded = decodeRequest({ model: 'm', messages: [U([vector.wirePart])] });
      const msg = decoded.request.messages[0];
      if (msg?.role !== 'user' || !Array.isArray(msg.content)) throw new Error('shape');
      assert.deepEqual(msg.content[0], vector.canonicalPart);
    });
  }
  for (const vector of CONTENT_PART_VECTORS.errorCases) {
    it(vector.name, () => {
      const message = vector.role === 'tool'
        ? { role: 'tool', tool_call_id: 'call_1', content: [vector.wirePart] }
        : U([vector.wirePart]);
      assert.throws(() => decodeRequest({ model: 'm', messages: [message] }), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, vector.error);
        return true;
      });
    });
  }
});

describe('openai-chat decodeRequest: validation + required fields', () => {
  it('rejects a non-object body', () => {
    assert.throws(() => decodeRequest(null), /must be a JSON object/);
    assert.throws(() => decodeRequest('nope'), /must be a JSON object/);
  });
  it('rejects a missing / empty / non-string model', () => {
    assert.throws(() => decodeRequest({ messages: [U('hi')] }), /"model" is required/);
    assert.throws(() => decodeRequest({ model: '', messages: [U('hi')] }), /"model" is required/);
  });
  it('rejects missing / empty / non-array messages', () => {
    assert.throws(() => decodeRequest({ model: 'm' }), /"messages" is required/);
    assert.throws(() => decodeRequest({ model: 'm', messages: [] }), /"messages" is required/);
  });
});

describe('openai-chat decodeRequest: message roles', () => {
  it('maps system / developer / user / assistant / tool roles', () => {
    const decoded = decodeRequest({
      model: 'm',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'developer', content: 'dev' }, // o-series rename of system
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'yo' },
        { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
      ],
    });
    const m = decoded.request.messages;
    assert.equal(m[0]?.role, 'system');
    assert.equal(m[1]?.role, 'system'); // developer → system
    assert.equal(m[1]?.role === 'system' ? m[1].content : undefined, 'dev');
    assert.equal(m[2]?.role, 'user');
    assert.equal(m[3]?.role, 'assistant');
    assert.equal(m[4]?.role, 'tool');
    assert.equal(m[4]?.role === 'tool' ? m[4].toolCallId : undefined, 'call_1');
  });


});

describe('openai-chat decodeRequest: multimodal user content', () => {

  it('keeps every OpenAI detail, original included, and treats null as absent', () => {
    for (const detail of ['auto', 'low', 'high', 'original'] as const) {
      const decoded = decodeRequest({ model: 'm', messages: [U([{ type: 'image_url', image_url: { url: 'https://x/y.png', detail } }])] });
      const msg = decoded.request.messages[0];
      if (msg?.role !== 'user' || !Array.isArray(msg.content)) throw new Error('shape');
      assert.deepEqual(msg.content[0], { type: 'image', source: { type: 'url', url: 'https://x/y.png' }, detail });
    }
    const decoded = decodeRequest({ model: 'm', messages: [U([{ type: 'image_url', image_url: { url: 'https://x/y.png', detail: null } }])] });
    const msg = decoded.request.messages[0];
    if (msg?.role !== 'user' || !Array.isArray(msg.content)) throw new Error('shape');
    assert.deepEqual(msg.content[0], { type: 'image', source: { type: 'url', url: 'https://x/y.png' } });
  });

  it('refuses an unrecognized detail value rather than dropping it', () => {
    for (const detail of ['ultra', 'ORIGINAL', 3]) {
      assert.throws(
        () => decodeRequest({ model: 'm', messages: [U([{ type: 'image_url', image_url: { url: 'https://x/y.png', detail } }])] }),
        { name: 'WireParseError', message: 'image_url.detail must be one of auto, low, high, original' },
      );
    }
  });



  it('throws on a bad image_url part and an unknown part type', () => {
    assert.throws(() => decodeRequest({ model: 'm', messages: [U([{ type: 'image_url', image_url: {} }])] }), /image_url/);
    assert.throws(() => decodeRequest({ model: 'm', messages: [U([{ type: 'video', url: 'x' }])] }), /unsupported user content part type/);
  });



  it('refuses audio in a file part regardless of MIME casing', () => {
    for (const mediaType of ['audio/wav', 'Audio/WAV']) {
      assert.throws(
        () => decodeRequest({ model: 'm', messages: [U([{ type: 'file', file: { file_data: `data:${mediaType};base64,AAEC` } }])] }),
        new RegExp(`unsupported file content MIME type "${mediaType}"`)
      );
    }
  });

  it('decodes an uploaded file ID as an OpenAI-owned file reference, with its name', () => {
    const { request } = decodeRequest({ model: 'm', messages: [U([{ type: 'file', file: { file_id: 'file-abc', filename: 'report.pdf' } }])] });
    assert.deepEqual(request.messages[0]?.content, [{ type: 'file', source: { type: 'file_id', fileId: 'file-abc', provider: 'openai' }, filename: 'report.pdf' }]);
  });

  it('rejects malformed file parts, file IDs beside data and data that is neither a base64 data URL nor a web URL', () => {
    assert.throws(
      () => decodeRequest({ model: 'm', messages: [U([{ type: 'file', file: {} }])] }),
      /file content part requires a "file" object with a string "file_data" or "file_id"/
    );
    assert.throws(
      () => decodeRequest({ model: 'm', messages: [U([{ type: 'file', file: { file_id: 'file-abc', file_data: 'data:application/pdf;base64,AAEC' } }])] }),
      /takes either "file_data" or "file_id", not both/
    );
    for (const fileId of ['', 7]) {
      assert.throws(
        () => decodeRequest({ model: 'm', messages: [U([{ type: 'file', file: { file_id: fileId } }])] }),
        /file "file_id" must be a non-empty string/,
      );
    }
    for (const fileData of ['video/mp4,AAEC', 'data:text/plain,Hi', 'ftp://example.test/report.pdf', 'report.pdf']) {
      assert.throws(
        () => decodeRequest({ model: 'm', messages: [U([{ type: 'file', file: { file_data: fileData } }])] }),
        /file "file_data" must be a base64 data URL or an http\(s\) URL/,
        fileData,
      );
    }
  });



  it('decodes input_audio wav and mp3 formats to pinned canonical MIME types', () => {
    for (const [format, mediaType] of [
      ['wav', 'audio/wav'],
      ['mp3', 'audio/mpeg'],
    ] as const) {
      const decoded = decodeRequest({
        model: 'm',
        messages: [U([{ type: 'input_audio', input_audio: { data: 'SGk=', format } }])],
      });
      const msg = decoded.request.messages[0];
      if (msg?.role !== 'user' || !Array.isArray(msg.content)) throw new Error('shape');
      assert.deepEqual(msg.content[0], { type: 'audio', source: { type: 'base64', mediaType, data: 'SGk=' } });
    }
  });

  it('rejects malformed and unsupported input_audio formats', () => {
    assert.throws(
      () => decodeRequest({ model: 'm', messages: [U([{ type: 'input_audio', input_audio: { data: 'SGk=' } }])] }),
      /input_audio content part requires an "input_audio" object with string "data" and "format"/
    );
    assert.throws(
      () => decodeRequest({ model: 'm', messages: [U([{ type: 'input_audio', input_audio: { data: 'SGk=', format: 'flac' } }])] }),
      /unsupported input_audio format "flac"/
    );
  });
});

describe('openai-chat decodeRequest: multimodal tool content (OpenAI superset)', () => {
  const T = (content: unknown): { role: string; tool_call_id: string; content: unknown } => ({
    role: 'tool',
    tool_call_id: 'call_1',
    content,
  });

  it('keeps string tool content a string (byte-identical to today)', () => {
    const decoded = decodeRequest({ model: 'm', messages: [T('36 rows')] });
    const msg = decoded.request.messages[0];
    assert.ok(msg?.role === 'tool');
    if (msg?.role !== 'tool') return;
    assert.equal(msg.content, '36 rows');
  });

  it('flattens a text-only array to a string', () => {
    const decoded = decodeRequest({
      model: 'm',
      messages: [T([{ type: 'text', text: 'part1' }, { type: 'text', text: 'part2' }])],
    });
    const msg = decoded.request.messages[0];
    if (msg?.role !== 'tool') throw new Error('shape');
    assert.equal(msg.content, 'part1part2');
  });


  it('rejects a non-text/non-image wire part in tool content', () => {
    assert.throws(
      () => decodeRequest({ model: 'm', messages: [T([{ type: 'input_audio', input_audio: {} }])] }),
      /unsupported tool content part type "input_audio"/
    );
  });



  it('rejects video and audio tool content loudly instead of decoding it', () => {
    assert.throws(
      () => decodeRequest({ model: 'm', messages: [T([{ type: 'file', file: { file_data: 'data:video/mp4;base64,AAEC' } }])] }),
      /unsupported tool content part type "file"/
    );
    for (const mediaType of ['audio/wav', 'VIDEO/MP4']) {
      assert.throws(
        () => decodeRequest({ model: 'm', messages: [T([{ type: 'file', file: { file_data: `data:${mediaType};base64,AAEC` } }])] }),
        /unsupported tool content part type "file"/
      );
    }
    assert.throws(
      () => decodeRequest({ model: 'm', messages: [T([{ type: 'input_audio', input_audio: { data: 'SGk=', format: 'wav' } }])] }),
      /unsupported tool content part type "input_audio"/
    );
  });
});

describe('openai-chat decodeRequest: assistant tool_calls (string args preserved)', () => {
  it('keeps arguments as the raw JSON string (lossless passthrough)', () => {
    const decoded = decodeRequest({
      model: 'm',
      messages: [
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"SF"}' } }] },
      ],
    });
    const msg = decoded.request.messages[0];
    if (msg?.role !== 'assistant') throw new Error('shape');
    const tc = msg.toolCalls?.[0];
    assert.equal(tc?.id, 'c1');
    assert.equal(tc?.name, 'get_weather');
    assert.equal(tc?.arguments, '{"city":"SF"}'); // STRING, not parsed (decode side)
  });

  it('throws when a tool_call is missing id or function.name, or tool_calls is not an array', () => {
    assert.throws(() => decodeRequest({ model: 'm', messages: [{ role: 'assistant', content: '', tool_calls: {} }] }), /must be an array/);
    assert.throws(() => decodeRequest({ model: 'm', messages: [{ role: 'assistant', content: '', tool_calls: [{ function: { name: 'f', arguments: '{}' } }] }] }), /string "id"/);
    assert.throws(() => decodeRequest({ model: 'm', messages: [{ role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: {} }] }] }), /string "name"/);
  });
});

  describe('openai-chat decodeRequest: tools / tool_choice / response_format / stop', () => {
    it('keeps public custom identities for admission without changing the SDK bridge', () => {
      const body = { model: 'm', messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'custom', custom: { name: 'patch', description: 'Patch', format: { type: 'text' } } }],
        tool_choice: { type: 'custom', custom: { name: 'patch' } } };
      const decoded = decodeRequest(body);
      const sdk = decodeChatSdkRequest(decoded.request);
      assert.equal(sdk.tools?.[0]?.type, 'function');
      assert.deepEqual(sdk.toolChoice, { type: 'function', name: 'patch' });
      const admitted = withChatPublicIngress(sdk, decoded.rawRequest);
      assert.deepEqual(admitted.tools, [{ type: 'custom', name: 'patch', description: 'Patch', format: { type: 'text' } }]);
      assert.deepEqual(admitted.toolChoice, { type: 'custom', name: 'patch' });
      assert.equal(sdk.tools?.[0]?.type, 'function');
    });

    it("holds a public custom tool's grammar as Responses does, which Chat nests", () => {
      const decoded = decodeRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'custom', custom: { name: 'patch', format: { type: 'grammar', grammar: { syntax: 'lark', definition: 'start: "x"' } } } }] });
      const admitted = withChatPublicIngress(decodeChatSdkRequest(decoded.request), decoded.rawRequest);
      assert.deepEqual(admitted.tools, [{ type: 'custom', name: 'patch', format: { type: 'grammar', syntax: 'lark', definition: 'start: "x"' } }]);
    });

    it('adapts OpenAI custom grammar tools to portable string-input tools', () => {
      const request = decodeRequest({
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{
          type: 'custom',
          custom: {
            name: 'apply_patch',
            description: 'Apply a patch',
            format: { type: 'grammar', syntax: 'lark', definition: 'start: /.+/' },
          },
        }],
      });
      assert.deepEqual(request.request.tools?.[0]?.jsonSchema, {
        type: 'object',
        properties: { input: { type: 'string', description: 'Apply a patch' } },
        required: ['input'],
        additionalProperties: false,
      });
    });

  it('maps tools to passthrough ToolDef (jsonSchema kept, never strict)', () => {
    const decoded = decodeRequest({
      model: 'm',
      messages: [U('hi')],
      tools: [{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object', properties: {} } } }],
    });
    const t = decoded.request.tools?.[0];
    assert.equal(t?.name, 'f');
    assert.equal(t?.description, 'd');
    assert.deepEqual(t?.jsonSchema, { type: 'object', properties: {} });
    assert.equal(t?.strictCompatible, false);
  });
  it('preserves five distinct function parameter states without coercion', () => {
    const values = [undefined, null, {}, { anyOf: [{ type: 'string' }] }, { type: 'object', properties: {} }] as const;
    for (const [index, parameters] of values.entries()) {
      const fn = { name: `f${index}`, ...(parameters !== undefined ? { parameters } : {}) };
      const tool = decodeRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: fn }] }).request.tools?.[0];
      assert.equal(Object.prototype.hasOwnProperty.call(tool, 'jsonSchema'), parameters !== undefined);
      if (parameters !== undefined) assert.deepEqual(tool?.jsonSchema, parameters);
    }
    assert.throws(
      () => decodeRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'bad', parameters: [] } }] }),
      /parameters.*object or null/,
    );
  });

  it('names the tool type field and the value it got', () => {
    const decode = (tool: Record<string, unknown>) => decodeRequest({
      model: 'm', messages: [U('hi')], tools: [{ type: 'function', function: { name: 'ok' } }, tool],
    });
    const fn = { function: { name: 'f' } };
    assert.throws(() => decode({ type: null, ...fn }), { name: 'WireParseError', message: '"tools[1].type" must be "function" or "custom", got null' });
    assert.throws(() => decode({ type: 'web_search', ...fn }), { message: '"tools[1].type" must be "function" or "custom", got "web_search"' });
    assert.throws(() => decode(fn), { message: '"tools[1].type" is missing; it must be "function" or "custom"' });
    assert.throws(() => decode({ type: { secret: 'x'.repeat(1000) }, ...fn }), { message: '"tools[1].type" must be "function" or "custom", got an object' });
    assert.throws(() => decode({ type: ['function'], ...fn }), { message: '"tools[1].type" must be "function" or "custom", got an array' });
    assert.throws(() => decode({ type: 'x'.repeat(1000), ...fn }), { message: `"tools[1].type" must be "function" or "custom", got "${'x'.repeat(64)}…"` });
  });

  it('empty tools array → undefined; non-array tools → throw', () => {
    assert.equal(decodeRequest({ model: 'm', messages: [U('hi')], tools: [] }).request.tools, undefined);
    assert.throws(() => decodeRequest({ model: 'm', messages: [U('hi')], tools: {} }), /"tools" must be an array/);
  });

  it('maps tool_choice variants and throws on a malformed one', () => {
    assert.equal(decodeRequest({ model: 'm', messages: [U('hi')], tool_choice: 'required' }).request.toolChoice, 'required');
    assert.deepEqual(
      decodeRequest({ model: 'm', messages: [U('hi')], tool_choice: { type: 'function', function: { name: 'f' } } }).request.toolChoice,
      { type: 'tool', name: 'f' }
    );
    assert.throws(() => decodeRequest({ model: 'm', messages: [U('hi')], tool_choice: { type: 'banana' } }), /tool_choice/);
  });

  it('maps response_format text / json_object / json_schema and throws on unknown', () => {
    assert.equal(decodeRequest({ model: 'm', messages: [U('hi')], response_format: { type: 'text' } }).request.responseFormat, 'text');
    assert.equal(decodeRequest({ model: 'm', messages: [U('hi')], response_format: { type: 'json_object' } }).request.responseFormat, 'json');
    const rf = decodeRequest({
      model: 'm',
      messages: [U('hi')],
      response_format: { type: 'json_schema', json_schema: { name: 'p', schema: { type: 'object' }, strict: true } },
    }).request.responseFormat;
    assert.deepEqual(rf, { jsonSchema: { type: 'object' }, name: 'p', strict: true });
    assert.throws(() => decodeRequest({ model: 'm', messages: [U('hi')], response_format: { type: 'xml' } }), /unsupported response_format/);
  });

  it('preserves omitted, null, false, and true response_format strictness', () => {
    const decode = (strict: boolean | null | undefined) =>
      decodeRequest({
        model: 'm',
        messages: [U('hi')],
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'p',
            schema: { type: 'object' },
            ...(strict !== undefined ? { strict } : {}),
          },
        },
      }).request.responseFormat;
    assert.deepEqual(decode(undefined), { jsonSchema: { type: 'object' }, name: 'p' });
    assert.deepEqual(decode(null), { jsonSchema: { type: 'object' }, name: 'p', strict: null });
    assert.deepEqual(decode(false), { jsonSchema: { type: 'object' }, name: 'p', strict: false });
    assert.deepEqual(decode(true), { jsonSchema: { type: 'object' }, name: 'p', strict: true });
  });

  it('normalizes stop: string → [string], array passes, non-string → throw', () => {
    assert.deepEqual(decodeRequest({ model: 'm', messages: [U('hi')], stop: 'END' }).request.stopSequences, ['END']);
    assert.deepEqual(decodeRequest({ model: 'm', messages: [U('hi')], stop: ['a', 'b'] }).request.stopSequences, ['a', 'b']);
    assert.throws(() => decodeRequest({ model: 'm', messages: [U('hi')], stop: 5 }), /"stop" must be a string or array/);
  });
});

describe('openai-chat decodeRequest: max-token spellings + provider_params collect-all', () => {
  it('collects non-canonical knobs into providerParams and EXCLUDES canonical keys', () => {
    const decoded = decodeRequest({ model: 'm', messages: [U('hi')], temperature: 0.5, frequency_penalty: 0.7, user: 'u-42' });
    assert.equal(decoded.providerParams?.['frequency_penalty'], 0.7);
    assert.equal(decoded.providerParams?.['user'], 'u-42');
    assert.equal(decoded.providerParams?.['temperature'], undefined, 'canonical key not swept into the lane');
    assert.equal(decoded.providerParams?.['model'], undefined);
  });
});

describe('openai-chat assistant ingress for compiled cross-dialect Groups', () => {
  const withAssistant = (fields: Record<string, unknown>) => ({
    model: 'm',
    messages: [
      { role: 'user', content: 'look up x' },
      { role: 'assistant', content: null, ...fields, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
    ],
  });

  it('names bare reasoning text echoed back as the only assistant state outside the admitted subset, replayable only from reasoning_content', () => {
    for (const [echo, replayable] of [
      [{ reasoning_text: 'plan', reasoning_wire_field: 'reasoning_content' }, false],
      [{ reasoning_content: 'plan' }, true],
      [{ reasoning_text: 'plan' }, false],
    ] as const) {
      assert.deepEqual(chatPublicIngress(withAssistant(echo)), { unsignedReasoningEcho: true, ...(replayable ? { replayable: true } : {}) }, JSON.stringify(echo));
    }
  });

  it('replays, omits or refuses a reasoning_content echo as the Group says, and refuses state no echo carries', () => {
    const canonical = (assistant: Record<string, unknown>) => {
      const body = { model: 'm', messages: [{ role: 'user', content: 'Read it.' }, { role: 'assistant', content: 'LGGRHJ7K', ...assistant }, { role: 'user', content: 'Again?' }] };
      return withChatPublicIngress(decodeChatSdkRequest(decodeRequest(body).request), body);
    };
    const echo = { reasoning_content: 'I will read page 1.' };
    const replayed = canonicalizeCompiledOpenAiChatRequest(canonical(echo), { reasoningEcho: 'replay' });
    assert.ok(Array.isArray(replayed.input));
    assert.deepEqual(replayed.input.map((item) => item.type === 'message' ? `${item.role} message` : item.type), ['user message', 'reasoning', 'assistant message', 'user message']);
    const reasoning = replayed.input[1];
    assert.ok(reasoning?.type === 'reasoning');
    assert.deepEqual([reasoning.id, reasoning.content, reasoning.encryptedContent, reasoning.providerState], [undefined, [{ type: 'reasoning_text', text: echo.reasoning_content }], undefined, undefined]);
    assert.ok(!JSON.stringify(replayed).includes('tokedex.chat-public'), 'no ingress marker reaches the target');

    const omitted = canonicalizeCompiledOpenAiChatRequest(canonical(echo), { reasoningEcho: 'omit' });
    assert.ok(Array.isArray(omitted.input) && omitted.input.every((item) => item.type !== 'reasoning'));
    assert.throws(() => canonicalizeCompiledOpenAiChatRequest(canonical(echo)), /\$\.messages/u, 'refused by default');
    // Copilot's echo field never reaches the input, so there is nothing to replay.
    assert.throws(() => canonicalizeCompiledOpenAiChatRequest(canonical({ reasoning_text: 'plan', reasoning_wire_field: 'reasoning_content' }), { reasoningEcho: 'replay' }), /\$\.messages/u);
    for (const state of [{ ...echo, signature: 'signed' }, { ...echo, reasoning_opaque: 'opaque' }]) {
      assert.throws(() => canonicalizeCompiledOpenAiChatRequest(canonical(state), { reasoningEcho: 'replay' }), /\$\.messages/u, JSON.stringify(state));
    }
  });

  it('accepts echoed stream indices only when they identify the same function call in history', () => {
    const call = (index: unknown) => ({ id: 'call_one', type: 'function', index, function: { name: 'lookup', arguments: '{}' } });
    const history = (last: Record<string, unknown>) => ({ messages: [{ role: 'assistant', tool_calls: [call(0), { ...last, id: 'call_two' }] }] });
    assert.equal(chatPublicIngress(history(call(1))), undefined);
    for (const index of [0, 2, '1', null]) {
      assert.deepEqual(chatPublicIngress(history(call(index))), { unrepresentableAssistantFields: true });
    }
    assert.deepEqual(chatPublicIngress(history({ ...call(1), signature: 'state' })), { unrepresentableAssistantFields: true });
  });

  it('keeps any other assistant state unrepresentable, echo or not', () => {
    for (const fields of [
      { reasoning_text: 'plan', reasoning_opaque: 'signed' },
      { reasoning_content: 'plan', signature: 'signed' },
      { reasoning_content: { text: 'plan' } },
      { signature: 'signed' },
    ]) {
      assert.deepEqual(chatPublicIngress(withAssistant(fields)), { unrepresentableAssistantFields: true }, JSON.stringify(fields));
    }
  });

});
