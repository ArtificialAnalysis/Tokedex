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
import { analyzeGeminiRequest, createGeminiStreamDecoder, decodeGeminiResponse, encodeGeminiRequest, GEMINI_PROFILE } from './canonical.js';
import {
  createGoogleGenerateContentPublicStreamProjector,
  decodeCompiledGoogleGenerateContentRequest,
} from './compiled-native.js';
import { GEMINI_BUILT_IN_TOOLS_EXTENSION, geminiBuiltInTools, geminiGroundingQueries } from './built-in-tools.js';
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
