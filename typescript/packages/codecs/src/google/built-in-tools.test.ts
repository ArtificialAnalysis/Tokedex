import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  FidelityError,
  fidelityDecision,
  providerEgressContext,
  type CanonicalResponse,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type ProviderIngressContext,
} from '@tokedex/core/ir';
import { encodeCanonicalResponsesEvent } from '../responses/public/encode-event.js';
import { analyzeGeminiRequest } from './provider/analyze-request.js';
import { createGeminiStreamDecoder } from './provider/stream-decoder.js';
import { decodeGeminiResponse } from './provider/decode-response.js';
import { encodeGeminiRequest } from './provider/encode-request.js';
import { GEMINI_PROFILE } from './provider/profile.js';
import {
  createGoogleGenerateContentPublicStreamProjector,
  decodeCompiledGoogleGenerateContentRequest,
} from './compiled-native.js';
import { createGeminiQueryTally, GEMINI_BUILT_IN_TOOLS_EXTENSION, geminiBuiltInTools, geminiGroundingQueries, geminiToolCallQueries } from './built-in-tools.js';
import {
  GEMINI_CODE_EXECUTION_RESPONSE,
  GEMINI_CODE_EXECUTION_STREAM,
  GEMINI_MAPS_RESPONSE,
  GEMINI_SEARCH_RESPONSE,
  GEMINI_SEARCH_STREAM,
  GEMINI_SERVER_SIDE_INVOCATIONS_RESPONSE,
  GEMINI_URL_CONTEXT_RESPONSE,
} from './built-in-tools.fixtures.js';

const MODEL = 'fixture-gemini-tools';
const ingress = { publicModelId: MODEL, stream: false } as const;
const context = (): ProviderIngressContext => ({ profile: GEMINI_PROFILE, publicResponseIdFor: () => 'resp_public' });
const decode = (body: unknown) => decodeCompiledGoogleGenerateContentRequest(body, ingress, 'google.generate-content.request.v2');
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function providerBody(request: ReturnType<typeof decode>) {
  const report = analyzeGeminiRequest(request, GEMINI_PROFILE, 'strict', { requestContract: 'google.generate-content.request.v2' });
  assert.notEqual(report.fidelity, 'unsupported', JSON.stringify(report.issues));
  return encodeGeminiRequest(request, providerEgressContext(GEMINI_PROFILE, 'https://example.invalid', undefined, fidelityDecision(GEMINI_PROFILE, report)), { requestContract: 'google.generate-content.request.v2' });
}

function streamed(frames: readonly unknown[]): { readonly events: readonly ModelStreamEvent[]; readonly response: CanonicalResponse } {
  const decoder = createGeminiStreamDecoder(context());
  const events = [...frames.flatMap((frame) => decoder.decode(clone(frame))), ...decoder.finish()];
  const terminal = events.find((entry) => entry.event.type === 'response.completed')?.event;
  assert.ok(terminal?.type === 'response.completed');
  return { events, response: terminal.response };
}

const user = { role: 'user', parts: [{ text: 'Compute it.' }] };

describe('Google Search for Responses', () => {
  const options = { requestContract: 'google.generate-content.request.v2' } as const;
  const request = {
    model: MODEL, input: 'Compute it.', toolChoice: 'auto',
    tools: [{ type: 'function', name: 'run', parameters: { type: 'object' } }, { type: 'web_search' }],
  } as const;
  const translated = { ...context(), requestModel: MODEL, translateWebSearch: true };
  const [fn, call, result] = GEMINI_SERVER_SIDE_INVOCATIONS_RESPONSE.candidates[0].content.parts;
  const groundingMetadata = {
    webSearchQueries: ['one'],
    groundingChunks: [{ web: { uri: 'https://example.org/news' } }, { web: { uri: 'javascript:alert()' } }],
  };
  const candidate = (parts: readonly unknown[]) => ({ content: { role: 'model', parts } });
  const response = (parts: readonly unknown[]) => ({ candidates: [{ ...candidate(parts), groundingMetadata, finishReason: 'STOP' }] });
  const expectedAction = {
    type: 'search', query: 'Paris news headline current',
    queries: ['Paris news headline current', 'Paris latest news headline 2026'],
    sources: [{ type: 'url', url: 'https://example.org/news' }],
  };

  it('combines automatic function tools and an unrestricted search only under best effort', () => {
    const report = analyzeGeminiRequest(request, GEMINI_PROFILE, 'best_effort', options);
    const body = encodeGeminiRequest(request, providerEgressContext(GEMINI_PROFILE, 'https://example.invalid', undefined, fidelityDecision(GEMINI_PROFILE, report)), options);
    assert.deepEqual(body.tools, [{ functionDeclarations: [{ name: 'run', parametersJsonSchema: { type: 'object' } }] }, { googleSearch: {} }]);
    assert.deepEqual(body.toolConfig, { functionCallingConfig: { mode: 'AUTO' }, includeServerSideToolInvocations: true });
    assert.equal(analyzeGeminiRequest(request, GEMINI_PROFILE, 'strict', options).fidelity, 'unsupported');
    assert.equal(analyzeGeminiRequest(request, GEMINI_PROFILE, 'best_effort').fidelity, 'unsupported');
    for (const conflict of [
      { tools: [{ type: 'web_search', filters: { allowed_domains: ['example.org'] } }] },
      { tools: [{ type: 'web_search' }, { type: 'web_search' }] },
      { toolChoice: 'none' },
      { extensions: { 'google.gemini': { toolConfig: { includeServerSideToolInvocations: false } } } },
    ] as const)
      assert.equal(analyzeGeminiRequest({ ...request, ...conflict }, GEMINI_PROFILE, 'best_effort', options).fidelity, 'unsupported');
  });

  it('retains client calls and reports only searches Gemini actually ran', () => {
    const plain = decodeGeminiResponse({ candidates: [{ ...candidate([fn]), finishReason: 'STOP' }] }, translated).responses[0]!;
    assert.deepEqual(plain.output.map((item) => item.type), ['function_call']);
    const answer = decodeGeminiResponse(response([fn, call, result]), translated).responses[0]!;
    assert.deepEqual(answer.output.map((item) => item.type), ['function_call', 'web_search_call']);
    const search = answer.output[1]!;
    assert.ok(search.type === 'web_search_call');
    assert.equal(search.status, 'completed');
    assert.deepEqual(search.action, expectedAction);
    assert.equal(geminiGroundingQueries(answer), 3, 'two queries in the call and one distinct query in grounding');
    assert.doesNotMatch(JSON.stringify(search), /search_suggestions|thoughtSignature/u);
    assert.throws(() => decodeGeminiResponse(response([call]), translated), /Missing Google Search result/);
    assert.throws(() => decodeGeminiResponse(response([result]), translated), /unmatched invocation/);
    assert.throws(() => decodeGeminiResponse(response([call, result, result]), translated), /unmatched invocation/);
    assert.throws(() => decodeGeminiResponse(response([call, { toolResponse: { ...result.toolResponse, response: { error: 'failed' } } }]), translated), /Invalid Google Search result/);
  });

  it('counts distinct non-empty search queries across translated calls and grounding', () => {
    const invocation = (id: string, queries: string[]) => [
      { toolCall: { ...call.toolCall, id, args: { queries } } },
      { toolResponse: { ...result.toolResponse, id } },
    ];
    const answer = decodeGeminiResponse({ candidates: [{
      ...candidate([...invocation('first', ['a', 'a', 'b']), ...invocation('second', ['a', 'b', 'b'])]),
      groundingMetadata: { webSearchQueries: ['b', '', 'c', 'c'] }, finishReason: 'STOP',
    }] }, translated).responses[0]!;
    assert.equal(geminiToolCallQueries(answer.output[0]), 2);
    assert.equal(geminiGroundingQueries(answer), 3);
  });

  it('keeps Maps queries and unknown call counts separate from Search deduplication', () => {
    const item = (toolType: string, queries?: string[]) => ({
      type: 'opaque', dialect: 'google.gemini', nativeType: 'toolCall', data: { toolCall: { toolType, args: { queries } } },
    });
    assert.equal(geminiToolCallQueries(item('GOOGLE_MAPS', ['a', 'a'])), 2);
    assert.equal(geminiToolCallQueries(item('GOOGLE_SEARCH_WEB')), 1);
    assert.equal(geminiToolCallQueries(item('GOOGLE_SEARCH_WEB', ['', '  '])), 0);
    assert.equal(geminiGroundingQueries({ output: [], extensions: { 'google.gemini': {
      groundingMetadata: { groundingChunks: [{ maps: {} }], webSearchQueries: ['a', 'a'] },
    } } }), 2);
    const tally = createGeminiQueryTally();
    tally.note({ ...item('GOOGLE_MAPS', ['a', 'a']), id: 'maps' });
    tally.note({ ...item('GOOGLE_SEARCH_WEB', ['a', 'a']), id: 'search' });
    tally.noteResponse({ extensions: { 'google.gemini': { groundingMetadata: { webSearchQueries: ['a', 'b', 'b'] } } } });
    assert.equal(tally.count(), 4, 'two Maps queries, one Search query and one further query in grounding');
  });

  it('accepts a Vertex search result with just a matching id and type without inventing sources', () => {
    const { toolType, id } = result.toolResponse;
    const reply = { toolResponse: { toolType, id } };
    const candidateWithSearch = {
      ...candidate([call, reply, { text: 'News.' }]), finishReason: 'STOP',
      groundingMetadata: { webSearchQueries: call.toolCall.args.queries },
    };
    const [search] = decodeGeminiResponse({ candidates: [candidateWithSearch] }, translated).responses[0]!.output;
    assert.ok(search?.type === 'web_search_call' && search.status === 'completed');
    assert.deepEqual(search.action, { type: 'search', query: expectedAction.query, queries: expectedAction.queries });
    assert.throws(() => decodeGeminiResponse(response([call, { toolResponse: { toolType, id: 'wrong' } }]), translated), /unmatched invocation/);
  });

  it('maps Gemini byte spans to the cited text in buffered and streamed translated answers', () => {
    const uri = 'https://example.org/news';
    const redirect = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/fixture';
    const prefix = '☕ 😀 ';
    const title = 'Café';
    const metadata = {
      groundingChunks: [{ web: { uri, title } }, { web: { uri: redirect, title: 'another.example' } }],
      groundingSupports: [{ segment: { partIndex: 2, startIndex: 9, endIndex: 14, text: title }, groundingChunkIndices: [0, 1] }],
    };
    const expected = [
      { type: 'url_citation', title, url: uri, startIndex: prefix.length, endIndex: prefix.length + title.length },
      { type: 'url_citation', title: 'another.example', url: redirect, startIndex: prefix.length, endIndex: prefix.length + title.length },
    ];
    const finish = (parts: readonly unknown[]) => ({
      candidates: [{ ...candidate(parts), groundingMetadata: metadata, finishReason: 'STOP' }],
    });
    const buffered = decodeGeminiResponse(finish([call, result, { text: prefix + title }]), translated).responses[0]!;
    const decoder = createGeminiStreamDecoder(translated);
    const events = [call, result, { text: prefix }, { text: title }].flatMap((part) => decoder.decode({ candidates: [candidate([part])] }));
    events.push(...decoder.decode(finish([])), ...decoder.finish());
    const terminal = events.at(-1)?.event;
    assert.ok(terminal?.type === 'response.completed');
    for (const answer of [buffered, terminal.response]) {
      const item = answer.output[1];
      assert.ok(item?.type === 'message');
      assert.deepEqual(item.content, [{ type: 'output_text', text: prefix + title, annotations: expected }]);
    }
    assert.deepEqual(events.flatMap(({ event }) => event.type === 'response.output_text.annotation.added' ? [event.annotation] : []), expected);
    const wire = events.flatMap((event) => encodeCanonicalResponsesEvent(event, {
      dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'sse', fidelityPolicy: 'best_effort',
    }));
    assert.deepEqual(wire.flatMap((frame) => frame['type'] === 'response.output_text.annotation.added' ? [frame['annotation']] : []),
      expected.map((row) => ({ type: row.type, title: row.title, url: row.url, start_index: row.startIndex, end_index: row.endIndex })));
    const sequence = events.map(({ event }) => event.type);
    assert.ok(sequence.lastIndexOf('response.output_text.annotation.added') < sequence.indexOf('response.output_text.done'));
  });

  it('rebases citations only onto the Gemini part the provider supported', () => {
    const segment = { text: 'News', endIndex: 4 };
    const metadata = {
      ...groundingMetadata,
      groundingSupports: [{ segment: { ...segment, partIndex: 3 }, groundingChunkIndices: [0] }],
    };
    const frame = { candidates: [{
      ...candidate([call, result, { text: 'News: ' }, { text: 'News.' }]), finishReason: 'STOP',
      groundingMetadata: metadata,
    }] };
    const decoder = createGeminiStreamDecoder(translated);
    const events = [...decoder.decode(frame), ...decoder.finish()];
    const terminal = events.at(-1)?.event;
    assert.ok(terminal?.type === 'response.completed');
    const expected = [{ type: 'url_citation', title: 'https://example.org/news', url: 'https://example.org/news', startIndex: 6, endIndex: 10 }];
    for (const answer of [decodeGeminiResponse(frame, translated).responses[0]!, terminal.response]) {
      const item = answer.output.at(-1);
      assert.ok(item?.type === 'message');
      assert.deepEqual(item.content, [{ type: 'output_text', text: 'News: News.', annotations: expected }]);
    }
    assert.deepEqual(events.flatMap(({ event }) => event.type === 'response.output_text.annotation.added' ? [event.annotation] : []), expected);
  });

  it('joins split-frame deltas within the cited Gemini part without crossing part boundaries', () => {
    const decoder = createGeminiStreamDecoder(translated);
    const frames = [
      candidate([call, result, { text: 'News: ' }, { text: 'Ne' }]),
      candidate([{ text: 'ws.' }, { text: '', thoughtSignature: 'c2ln' }]),
      candidate([{ text: 'More' }]),
      {
        ...candidate([]), finishReason: 'STOP',
        groundingMetadata: {
          ...groundingMetadata,
          groundingSupports: [
            { segment: { partIndex: 2, startIndex: 4, endIndex: 8, text: ': Ne' }, groundingChunkIndices: [0] },
            { segment: { partIndex: 3, endIndex: 4, text: 'News' }, groundingChunkIndices: [0] },
            { segment: { partIndex: 4, endIndex: 4, text: 'More' }, groundingChunkIndices: [0] },
            { segment: { partIndex: 5, endIndex: 4, text: 'More' }, groundingChunkIndices: [0] },
          ],
        },
      },
    ];
    const events = [...frames.flatMap((frame) => decoder.decode({ candidates: [frame] })), ...decoder.finish()];
    assert.deepEqual(events.flatMap(({ event }) => event.type === 'response.output_text.annotation.added' ? [event.annotation] : []), [
      { type: 'url_citation', title: 'https://example.org/news', url: 'https://example.org/news', startIndex: 6, endIndex: 10 },
      { type: 'url_citation', title: 'https://example.org/news', url: 'https://example.org/news', startIndex: 11, endIndex: 15 },
    ]);
  });

  it('applies a support only once if repeated text omits a part index and precedes a client call', () => {
    const metadata = {
      ...groundingMetadata,
      groundingSupports: [{ segment: { text: 'News', endIndex: 4 }, groundingChunkIndices: [0] }],
    };
    const frame = { candidates: [{
      ...candidate([call, result, { text: 'News: ' }, { text: 'News.' }, fn]), finishReason: 'STOP', groundingMetadata: metadata,
    }] };
    const decoder = createGeminiStreamDecoder(translated);
    const events = [...decoder.decode(frame), ...decoder.finish()];
    const terminal = events.at(-1)?.event;
    assert.ok(terminal?.type === 'response.completed');
    for (const answer of [decodeGeminiResponse(frame, translated).responses[0]!, terminal.response]) {
      const item = answer.output[1];
      assert.ok(item?.type === 'message');
      assert.deepEqual(item.content, [{ type: 'output_text', text: 'News: News.', annotations: [
        { type: 'url_citation', title: 'https://example.org/news', url: 'https://example.org/news', startIndex: 0, endIndex: 4 },
      ] }]);
    }
  });

  it('keeps a cited Gemini text part open for late grounding across another search, function or thought', () => {
    const nextSearch = [
      { toolCall: { ...call.toolCall, id: 'second' } },
      { toolResponse: { ...result.toolResponse, id: 'second' } },
    ];
    const uri = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/fixture';
    const text = { text: 'News.' };
    const terminal = {
      finishReason: 'STOP',
      groundingMetadata: {
        groundingChunks: [{ web: { uri, title: 'Source' } }],
        groundingSupports: [{ segment: { partIndex: 2, endIndex: 4, text: 'News' }, groundingChunkIndices: [0] }],
      },
    };
    for (const tail of [nextSearch, [fn, text], [{ thought: true, text: 'News.' }, text]]) {
      const parts = [call, result, text, ...tail];
      const buffered = decodeGeminiResponse({ candidates: [{ ...candidate(parts), ...terminal }] }, translated).responses[0]!;
      const decoder = createGeminiStreamDecoder(translated);
      const events = parts.flatMap((part) => decoder.decode({ candidates: [candidate([part])] }));
      assert.ok(events.some(({ event }) => event.type === 'response.output_text.delta' && event.outputIndex === 1));
      assert.ok(!events.some(({ event }) => 'outputIndex' in event && event.outputIndex === 1 && event.type.endsWith('.done')));
      events.push(...decoder.decode({ candidates: [{ ...candidate([]), ...terminal }] }), ...decoder.finish());
      const completed = events.at(-1)?.event;
      assert.ok(completed?.type === 'response.completed');
      const messages = (answer: CanonicalResponse) => answer.output.flatMap((item) => item.type === 'message' ? [item.content] : []);
      assert.deepEqual(messages(completed.response), messages(buffered));
      const wire = events.flatMap((event) => encodeCanonicalResponsesEvent(event, {
        dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'sse', fidelityPolicy: 'best_effort',
      }));
      const citations = wire.filter((frame) => frame['type'] === 'response.output_text.annotation.added');
      assert.deepEqual(citations.map((frame) => [frame['output_index'], frame['annotation']]), [
        [1, { type: 'url_citation', url: uri, title: 'Source', start_index: 0, end_index: 4 }],
      ]);
      const first = wire.filter((frame) => frame['output_index'] === 1);
      assert.deepEqual(first.slice(-4).map((frame) => frame['type']), [
        'response.output_text.annotation.added', 'response.output_text.done', 'response.content_part.done', 'response.output_item.done',
      ]);
    }
  });

  it('rejects late support for pre-search text and never moves it to an identical later answer', () => {
    const decoder = createGeminiStreamDecoder(translated);
    const text = { text: 'News.' };
    const events = [...decoder.decode({ candidates: [candidate([text, call, result, text, fn])] })];
    events.push(...decoder.decode({ candidates: [{
      ...candidate([]), finishReason: 'STOP',
      groundingMetadata: {
        ...groundingMetadata,
        groundingSupports: [
          { segment: { partIndex: 0, endIndex: 4, text: 'News' }, groundingChunkIndices: [0] },
          { segment: { partIndex: 3, endIndex: 4, text: 'Fake' }, groundingChunkIndices: [0] },
        ],
      },
    }] }), ...decoder.finish());
    assert.equal(events.some(({ event }) => event.type === 'response.output_text.annotation.added'), false);
    assert.deepEqual(events.flatMap(({ event }) => event.type === 'response.output_text.done' ? [event.text] : []), ['News.', 'News.']);
  });

  it('does not turn ungrounded URLs or invalid Gemini supports into answer citations', () => {
    const segment = { text: 'News', endIndex: 4 };
    const answer = (supports: unknown[], parts: unknown[] = [call, result]) =>
      decodeGeminiResponse({ candidates: [{
        ...candidate([...parts, { text: 'News.' }]), finishReason: 'STOP',
        groundingMetadata: { ...groundingMetadata, groundingSupports: supports },
      }] }, translated).responses[0]!.output.at(-1);
    const valid = { segment, groundingChunkIndices: [0] };
    const invalid = [
      ...[1, 2, -1, 0.1, '0'].map((index) => ({ segment, groundingChunkIndices: [index] })),
      ...[{ partIndex: 9 }, { startIndex: -1 }, { endIndex: 9 }, { endIndex: 4.5 }, { text: 'Fake' }]
        .map((change) => ({ segment: { ...segment, ...change }, groundingChunkIndices: [0] })),
    ];
    for (const item of [answer([]), answer(invalid), answer([valid], [])]) {
      assert.ok(item?.type === 'message');
      assert.deepEqual(item.content, [{ type: 'output_text', text: 'News.', annotations: [] }]);
    }
    const item = answer([valid, valid]);
    assert.ok(item?.type === 'message');
    assert.deepEqual(item.content, [{ type: 'output_text', text: 'News.', annotations: [
      { type: 'url_citation', title: 'https://example.org/news', url: 'https://example.org/news', startIndex: 0, endIndex: 4 },
    ] }]);
  });

  it('joins streamed queries with late grounding without disturbing text order or synthesizing an extra item', () => {
    const decoder = createGeminiStreamDecoder(translated);
    const { toolType, id } = result.toolResponse;
    const frames = [call, { toolResponse: { toolType, id } }, { text: 'News.' }].map((part) => ({ candidates: [candidate([part])] }));
    const events = [...frames, response([])].flatMap((frame) => decoder.decode(frame));
    events.push(...decoder.finish());
    const added = events.flatMap(({ event }) => event.type === 'response.output_item.added' ? [event.item] : []);
    assert.deepEqual(added.map((item) => item.type), ['web_search_call', 'message']);
    assert.ok(added[0]?.type === 'web_search_call' && added[0].status === 'in_progress');
    const terminal = events.at(-1)?.event;
    assert.ok(terminal?.type === 'response.completed');
    const [search, text] = terminal.response.output;
    assert.ok(search?.type === 'web_search_call');
    assert.equal(search.id, added[0]?.id);
    assert.equal(search.status, 'completed');
    assert.deepEqual(search.action, expectedAction);
    assert.equal(text?.type, 'message');
  });
});

describe('Gemini built-in tools', () => {
  it('sends each built-in tool and its controls to Gemini exactly as the caller wrote them', () => {
    const tools = [
      { functionDeclarations: [{ name: 'lookup_weather', parametersJsonSchema: { type: 'object' } }] },
      { googleSearch: { timeRangeFilter: { startTime: '2026-01-01T00:00:00Z', endTime: '2026-11-01T00:00:00Z' } } },
      { urlContext: {} },
      { codeExecution: {} },
      { googleMaps: { enableWidget: true } },
    ];
    const toolConfig = {
      functionCallingConfig: { mode: 'AUTO' },
      retrievalConfig: { latLng: { latitude: 37.7749, longitude: -122.4194 }, languageCode: 'en' },
      includeServerSideToolInvocations: true,
    };
    const request = decode({ contents: [user], tools, toolConfig });
    assert.deepEqual(request.tools?.map((tool) => tool.type), ['function'], 'only declared functions become canonical tools');
    assert.deepEqual([...geminiBuiltInTools(request)], ['googleSearch', 'urlContext', 'codeExecution', 'googleMaps']);
    const body = providerBody(request);
    assert.deepEqual(body.tools, tools);
    assert.deepEqual(body.toolConfig, toolConfig);
  });


  it('refuses built-in tool fields Gemini refuses or the gateway has not installed', () => {
    const refused: readonly (readonly [unknown, unknown, RegExp])[] = [
      [[{ googleSearch: { excludeDomains: ['example.com'] } }], undefined, /tools\[0\]\.googleSearch\.excludeDomains: is not installed/],
      [[{ googleSearch: { timeRangeFilter: { startTime: 'yesterday', endTime: '2026-11-01T00:00:00Z' } } }], undefined, /timeRangeFilter\.startTime: expected an RFC 3339 timestamp/],
      [[{ codeExecution: { language: 'PYTHON' } }], undefined, /codeExecution\.language: is not installed/],
      [[{ googleMaps: { enableWidget: 'yes' } }], undefined, /enableWidget: expected a boolean/],
      [[{ urlContext: {} }, { urlContext: {} }], undefined, /tools\[1\]\.urlContext: each built-in tool may be named once/],
      [[{ googleSearch: {}, codeExecution: {} }], undefined, /tools\[0\]\.googleSearch: parameter is not installed/],
      [[{ googleSearchRetrieval: {} }], undefined, /tools\[0\]\.googleSearchRetrieval: parameter is not installed/],
      [undefined, { retrievalConfig: { latLng: { latitude: 1, longitude: 2 } } }, /retrievalConfig: applies only with a built-in tool/],
      [[{ googleMaps: {} }], { retrievalConfig: { latLng: { latitude: 91, longitude: 2 } } }, /latLng\.latitude: expected degrees from -90 to 90/],
      [[{ googleSearch: {} }], { includeServerSideToolInvocations: 'yes' }, /includeServerSideToolInvocations: expected a boolean/],
    ];
    for (const [tools, toolConfig, message] of refused) {
      assert.throws(() => decode({ contents: [user], ...(tools === undefined ? {} : { tools }), ...(toolConfig === undefined ? {} : { toolConfig }) }), message);
    }
  });

  it('refuses a built-in tool extension the encoder cannot add beside the canonical tools', () => {
    const request = decode({ contents: [user], tools: [{ functionDeclarations: [{ name: 'f' }] }], toolConfig: { functionCallingConfig: { mode: 'ANY' } } });
    const egress = (report: ReturnType<typeof analyzeGeminiRequest>) => providerEgressContext(GEMINI_PROFILE, 'https://example.invalid', undefined, fidelityDecision(GEMINI_PROFILE, report));
    // The mode is the canonical choice's to write.
    const restated = { ...request, extensions: { [GEMINI_BUILT_IN_TOOLS_EXTENSION]: { tools: [{ googleSearch: {} }], toolConfig: { functionCallingConfig: { mode: 'NONE' } } } } };
    const report = analyzeGeminiRequest(restated, GEMINI_PROFILE, 'strict', { requestContract: 'google.generate-content.request.v2' });
    assert.equal(report.fidelity, 'unsupported');
    assert.ok(report.issues.some((issue) => issue.path === `$.extensions["${GEMINI_BUILT_IN_TOOLS_EXTENSION}"].toolConfig.functionCallingConfig`), JSON.stringify(report.issues));
    assert.throws(() => encodeGeminiRequest(restated, egress(report)), FidelityError);
    // The google.gemini passthrough, where provider defaults ride, still may not replace the tools the request writes.
    const passthrough = { ...request, extensions: { 'google.gemini': { tools: [{ googleSearch: {} }] } } };
    const passthroughReport = analyzeGeminiRequest(passthrough, GEMINI_PROFILE, 'strict', { requestContract: 'google.generate-content.request.v2' });
    assert.ok(passthroughReport.issues.some((issue) => issue.path === '$.extensions.google.gemini.tools'), JSON.stringify(passthroughReport.issues));
  });


  it('refuses to say that no tool runs beside a built-in one, unless functions are declared too', () => {
    const toolConfig = { functionCallingConfig: { mode: 'NONE' } };
    const options = { requestContract: 'google.generate-content.request.v2' } as const;
    for (const policy of ['strict', 'best_effort'] as const) for (const tool of ['googleSearch', 'urlContext', 'codeExecution', 'googleMaps']) {
      const report = analyzeGeminiRequest(decode({ contents: [user], tools: [{ [tool]: {} }], toolConfig }), GEMINI_PROFILE, policy, options);
      assert.deepEqual(report.issues.map((issue) => [issue.path, issue.feature]), [['$.toolChoice', 'tool choice "none" beside a Google tool']], tool);
    }
    const functions = { functionDeclarations: [{ name: 'run', parametersJsonSchema: { type: 'object', properties: {} } }] };
    const both = providerBody(decode({ contents: [user], tools: [{ googleSearch: {} }, functions], toolConfig: { ...toolConfig, includeServerSideToolInvocations: true } }));
    assert.deepEqual(both['toolConfig'], { ...toolConfig, includeServerSideToolInvocations: true });
  });

  it('streams code execution Parts in order, each in one frame, with the usage Gemini reported last', () => {
    const { events, response } = streamed(GEMINI_CODE_EXECUTION_STREAM);
    assert.deepEqual(response.output.map((item) => item.type === 'opaque' ? item.nativeType : item.type), ['executableCode', 'codeExecutionResult', 'message']);
    assert.deepEqual(response.extensions?.['google.gemini']?.['usageMetadata'], GEMINI_CODE_EXECUTION_STREAM.at(-1)!.usageMetadata);
    const projector = createGoogleGenerateContentPublicStreamProjector();
    const frames = events.flatMap((event) => projector.project(event)).map((frame) => JSON.parse(frame.replace(/^data: /u, '')) as { candidates?: { content?: { parts: Record<string, unknown>[] } }[] });
    const parts = frames.flatMap((frame) => frame.candidates?.[0]?.content?.parts ?? []);
    assert.deepEqual(parts.slice(0, 2), [GEMINI_CODE_EXECUTION_STREAM[0].candidates[0].content.parts[0], GEMINI_CODE_EXECUTION_STREAM[1].candidates[0].content.parts[0]]);
    assert.equal(parts.slice(2).map((part) => part.text).join(''), 'The sum of the first 50 prime numbers is **5117**.');
  });

  it('replays code execution and server-side tool Parts in a chat history to Gemini as they came', () => {
    const modelTurn = clone(GEMINI_SERVER_SIDE_INVOCATIONS_RESPONSE.candidates[0].content);
    const codeTurn = clone(GEMINI_CODE_EXECUTION_RESPONSE.candidates[0].content);
    const request = decode({
      contents: [user, codeTurn, user, modelTurn, { role: 'user', parts: [{ functionResponse: { id: modelTurn.parts[0].functionCall.id, name: 'lookup_weather', response: { forecast: 'sunny' } } }] }],
      tools: [{ googleSearch: {} }, { codeExecution: {} }, { functionDeclarations: [{ name: 'lookup_weather' }] }],
      toolConfig: { includeServerSideToolInvocations: true },
    });
    const replayed = (request.input as readonly { type: string }[]).filter((item) => item.type === 'opaque');
    assert.equal(replayed.length, 4);
    const body = providerBody(request) as { contents: { role: string; parts: unknown[] }[] };
    assert.deepEqual(body.contents[1], codeTurn);
    assert.deepEqual(body.contents[3], modelTurn);
  });

  it('refuses a malformed code execution or server-side tool Part, in history and from Gemini', () => {
    const turn = (part: unknown) => decode({ contents: [user, { role: 'model', parts: [part] }, user] });
    assert.throws(() => turn({ executableCode: { language: 'PYTHON' } }), /executableCode\.code: expected a string/);
    assert.throws(() => turn({ codeExecutionResult: { outcome: 'OUTCOME_OK', exitCode: 0 } }), /codeExecutionResult\.exitCode: is not installed/);
    assert.throws(() => turn({ toolCall: { toolType: '', args: {} } }), /toolCall\.toolType: expected a non-empty string/);
    assert.throws(() => turn({ toolResponse: { toolType: 'GOOGLE_SEARCH_WEB', response: 'text' } }), /toolResponse\.response: expected an object/);
    assert.throws(() => turn({ executableCode: { language: 'PYTHON', code: '' }, thoughtSignature: '' }), /thoughtSignature: expected a non-empty string/);
    const response = clone(GEMINI_CODE_EXECUTION_RESPONSE) as unknown as { candidates: { content: { parts: Record<string, unknown>[] } }[] };
    response.candidates[0]!.content.parts[1] = { codeExecutionResult: { output: '5117\n' } };
    assert.throws(() => decodeGeminiResponse(response, context()), /codeExecutionResult\.outcome: expected a string/);
  });


  it('counts the Search and Maps queries grounding lists, buffered and streamed, and none for URL context', () => {
    const one = (wire: unknown): ModelInvocationResult['responses'][number] => decodeGeminiResponse(clone(wire), context()).responses[0]!;
    assert.equal(geminiGroundingQueries(one(GEMINI_SEARCH_RESPONSE)), GEMINI_SEARCH_RESPONSE.candidates[0].groundingMetadata.webSearchQueries.length);
    assert.equal(geminiGroundingQueries(one(GEMINI_MAPS_RESPONSE)), GEMINI_MAPS_RESPONSE.candidates[0].groundingMetadata.webSearchQueries.length);
    assert.equal(geminiGroundingQueries(one(GEMINI_URL_CONTEXT_RESPONSE)), 0);
    assert.equal(geminiGroundingQueries(one(GEMINI_CODE_EXECUTION_RESPONSE)), 0);
    const { response } = streamed(GEMINI_SEARCH_STREAM);
    assert.equal(geminiGroundingQueries(response), GEMINI_SEARCH_STREAM[3].candidates[0].groundingMetadata.webSearchQueries.length);
    assert.deepEqual(response.extensions?.['google.gemini']?.['groundingMetadata'], GEMINI_SEARCH_STREAM[3].candidates[0].groundingMetadata);
  });

});
