import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { fidelityDecision, providerEgressContext, type CanonicalResponse, type ModelStreamEvent, type OutputItem } from '@tokedex/core/ir';
import { analyzeGeminiRequest } from './provider/analyze-request.js';
import { encodeGeminiRequest } from './provider/encode-request.js';
import { GEMINI_PROFILE } from './provider/profile.js';
import { createGoogleGenerateContentPublicStreamProjector, decodeCompiledGoogleCountTokensRequest, decodeCompiledGoogleGenerateContentRequest, encodeCompiledGoogleGenerateContentResponse } from './compiled-native.js';

function providerBody(request: ReturnType<typeof decodeCompiledGoogleGenerateContentRequest>) {
  const report = analyzeGeminiRequest(request, GEMINI_PROFILE);
  return encodeGeminiRequest(request, providerEgressContext(GEMINI_PROFILE, 'https://example.invalid', undefined, fidelityDecision(GEMINI_PROFILE, report)));
}

describe('compiled native Google GenerateContent codec', () => {
  it('takes model and stream only from the admitted URL facts', () => {
    const request = decodeCompiledGoogleGenerateContentRequest({
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }], generationConfig: { temperature: 0.2 },
    }, { publicModelId: 'gemini-3.1-pro-preview', stream: true });
    assert.equal(request.model, 'gemini-3.1-pro-preview');
    assert.equal(request.stream, true);
    assert.equal(request.fidelity, undefined, 'the wire carries no caller fidelity policy');
    assert.deepEqual(request.input, [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }]);
    assert.throws(() => decodeCompiledGoogleGenerateContentRequest({ model: 'wrong', contents: [{ parts: [{ text: 'hello' }] }] }, { publicModelId: 'admitted', stream: false }), /not installed/);
    assert.throws(() => decodeCompiledGoogleGenerateContentRequest({ contents: [{ parts: [{ text: 'hello' }] }], cachedContent: 'cachedContents/one' }, { publicModelId: 'admitted', stream: false }), /not installed/);
    const thinking = decodeCompiledGoogleGenerateContentRequest({
      contents: [{ parts: [{ text: 'hello' }] }], generationConfig: { thinkingConfig: { thinkingBudget: 256, includeThoughts: true } },
    }, { publicModelId: 'admitted', stream: false });
    assert.deepEqual(thinking.reasoning, { budgetTokens: 256 });
    assert.equal(decodeCompiledGoogleGenerateContentRequest({
      contents: [{ parts: [{ text: 'hello' }] }], generationConfig: { thinkingConfig: { thinkingBudget: 99999, includeThoughts: true } },
    }, { publicModelId: 'admitted', stream: false }).reasoning?.budgetTokens, 99999, 'compiled Group domain admission owns the effective budget ceiling');
    assert.throws(() => decodeCompiledGoogleGenerateContentRequest({
      contents: [{ parts: [{ text: 'hello' }] }], generationConfig: { thinkingConfig: { thinkingBudget: 256, includeThoughts: false } },
    }, { publicModelId: 'admitted', stream: false }), /admits only true/);
  });


  it('v2 preserves caller thought inclusion and accepts only documented level spellings', () => {
    const ingress = { publicModelId: 'admitted', stream: false };
    for (const [wire, effort] of [['low', 'low'], ['HIGH', 'high'], ['xhigh', 'xhigh'], ['XHIGH', 'xhigh']] as const) {
      assert.deepEqual(
        decodeCompiledGoogleGenerateContentRequest({
          contents: [{ parts: [{ text: 'hello' }] }],
          generationConfig: { thinkingConfig: { thinkingLevel: wire, includeThoughts: false } },
        }, ingress, 'google.generate-content.request.v2').reasoning,
        { effort, includeThoughts: false },
      );
    }
    assert.deepEqual(
      decodeCompiledGoogleGenerateContentRequest({
        contents: [{ parts: [{ text: 'hello' }] }],
        generationConfig: { thinkingConfig: { includeThoughts: true } },
      }, ingress, 'google.generate-content.request.v2').reasoning,
      { includeThoughts: true },
    );
    assert.throws(() => decodeCompiledGoogleGenerateContentRequest({
      contents: [{ parts: [{ text: 'hello' }] }],
      generationConfig: { thinkingConfig: { thinkingLevel: 'Low' } },
    }, ingress, 'google.generate-content.request.v2'), /official level string|upper-case SDK enum/);
    assert.throws(() => decodeCompiledGoogleGenerateContentRequest({
      contents: [{ parts: [{ text: 'hello' }] }],
      generationConfig: { thinkingConfig: { thinkingLevel: 'low', thinkingBudget: 1 } },
    }, ingress, 'google.generate-content.request.v2'), /mutually exclusive/);
  });


  it('decodes a countTokens generateContentRequest whole, naming only the URL model and never a stream', () => {
    const request = {
      contents: [{ parts: [{ text: 'weather' }] }],
      systemInstruction: { parts: [{ text: 'Be terse.' }] },
      tools: [{ functionDeclarations: [{ name: 'weather', parameters: { type: 'object' } }] }],
      toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
      generationConfig: { maxOutputTokens: 64, thinkingConfig: { thinkingLevel: 'low' } },
    };
    const ingress = { publicModelId: 'fixture-model' };
    const expected = decodeCompiledGoogleGenerateContentRequest(request, { ...ingress, stream: false }, 'google.generate-content.request.v2');
    assert.equal(expected.fidelity, undefined);
    for (const model of [undefined, 'models/fixture-model', 'fixture-model']) {
      const nested = model === undefined ? request : { model, ...request };
      assert.deepEqual(decodeCompiledGoogleCountTokensRequest({ generateContentRequest: nested }, ingress, 'google.generate-content.request.v2'), expected, String(model));
    }
    assert.equal(expected.instructions, 'Be terse.');
    assert.equal(expected.maxOutputTokens, 64);
    for (const model of ['models/other-model', 'other-model', 'tunedModels/fixture-model', 7]) {
      assert.throws(() => decodeCompiledGoogleCountTokensRequest({ generateContentRequest: { model, ...request } }, ingress), /\$\.generateContentRequest\.model: must name the model in the URL/u, String(model));
    }
    assert.throws(() => decodeCompiledGoogleCountTokensRequest({ generateContentRequest: { ...request, stream: true } }, ingress), /\$\.generateContentRequest\.stream: parameter is not installed/u);
    assert.throws(() => decodeCompiledGoogleCountTokensRequest({ generateContentRequest: { contents: 'hello' } }, ingress), /\$\.generateContentRequest\.contents: expected a non-empty array/u, 'a nested refusal names the field the caller sent');
    assert.throws(() => decodeCompiledGoogleCountTokensRequest({ contents: request.contents, generateContentRequest: request }, ingress), /mutually exclusive/u);
    assert.throws(() => decodeCompiledGoogleCountTokensRequest({ generateContentRequest: [] }, ingress), /\$\.generateContentRequest: expected an object/u);
  });



  it('refuses output shapes, settings and tool choices Gemini would refuse or this gateway cannot return', () => {
    const decode = (body: Record<string, unknown>) => decodeCompiledGoogleGenerateContentRequest({ contents: [{ parts: [{ text: 'Hi' }] }], ...body }, { publicModelId: 'admitted', stream: false });
    for (const [body, pattern] of [
      [{ generationConfig: { responseMimeType: 'application/json', responseSchema: {}, responseJsonSchema: {} } }, /mutually exclusive/u],
      [{ generationConfig: { responseJsonSchema: { type: 'object' } } }, /responseMimeType: a response schema needs a responseMimeType/u],
      [{ generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } }, /returns text only/u],
      [{ generationConfig: { mediaResolution: 'HIGH' } }, /MEDIA_RESOLUTION_\* level/u],
      [{ generationConfig: { seed: 1.5 } }, /seed: expected an integer/u],
      [{ generationConfig: { topK: 2.5 } }, /topK: expected an integer/u],
      [{ generationConfig: { logprobs: 3 } }, /logprobs: needs responseLogprobs: true/u],
      [{ generationConfig: { responseLogprobs: false, logprobs: 3 } }, /logprobs: needs responseLogprobs: true/u],
      [{ generationConfig: { speechConfig: {} } }, /speechConfig: parameter is not installed/u],
      [{ safetySettings: { category: 'HARM_CATEGORY_HARASSMENT' } }, /safetySettings: expected an array/u],
      [{ safetySettings: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE', method: 'SEVERITY' }] }, /method: parameter is not installed/u],
      [{ cachedContent: 'cachedContents/one' }, /cachedContent: parameter is not installed/u],
      [{ serviceTier: 'priority' }, /serviceTier: parameter is not installed/u],
      [{ tools: [{ functionDeclarations: [{ name: 'a' }] }], toolConfig: { functionCallingConfig: { mode: 'VALIDATED' } } }, /unsupported mode/u],
      [{ tools: [{ functionDeclarations: [{ name: 'a' }] }], toolConfig: { functionCallingConfig: { mode: 'AUTO', allowedFunctionNames: ['a'] } } }, /unsupported mode/u],
      [{ contents: [{ parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' }, mediaResolution: { level: 'LOW' } }] }] }, /mediaResolution\.level/u],
    ] as const) assert.throws(() => decode(body), pattern, JSON.stringify(body));
  });


  it('retains signed model thought parts and resolves an id-less function response only when unambiguous', () => {
    const request = decodeCompiledGoogleGenerateContentRequest({
      contents: [
        { role: 'model', parts: [
          { text: '', thought: true, thoughtSignature: 'signed-empty' },
          { functionCall: { name: 'lookup', args: { city: 'Brisbane' } } },
        ] },
        { role: 'user', parts: [{ functionResponse: { name: 'lookup', response: { temperature: 24 } } }] },
      ],
    }, { publicModelId: 'gemini-3.1-pro-preview', stream: false });
    assert.ok(Array.isArray(request.input));
    const input = request.input;
    assert.equal(input[0]?.type, 'reasoning');
    assert.deepEqual(input[0].content[0], {
      type: 'reasoning_text', text: '', providerState: [{ type: 'google.thought_signature', signature: 'signed-empty', encoding: 'base64' }],
    });
    const call = input[1];
    assert.equal(input[2]?.type, 'function_call_output');
    assert.equal(input[2].callId, call.callId);
    assert.throws(() => decodeCompiledGoogleGenerateContentRequest({
      contents: [
        { role: 'model', parts: [{ functionCall: { name: 'lookup', args: {} } }, { functionCall: { name: 'lookup', args: {} } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'lookup', response: {} } }] },
      ],
    }, { publicModelId: 'gemini', stream: false }), /multiple matching/);
  });

  it('replays exact native omitted and explicit tool IDs, object results, and schema spelling to Google', () => {
    const omitted = providerBody(decodeCompiledGoogleGenerateContentRequest({ contents: [
      { role: 'model', parts: [{ functionCall: { name: 'weather', args: { city: 'Brisbane' } }, thoughtSignature: 'signed' }] },
      { role: 'user', parts: [{ functionResponse: { name: 'weather', response: { temperature: 24 } } }] },
    ], tools: [{ functionDeclarations: [{ name: 'weather', parameters: { type: 'object' } }] }] }, { publicModelId: 'gemini', stream: false }));
    assert.deepEqual(omitted.tools, [{ functionDeclarations: [{ name: 'weather', parameters: { type: 'object' } }] }]);
    assert.deepEqual(omitted.contents, [
      { role: 'model', parts: [{ functionCall: { name: 'weather', args: { city: 'Brisbane' } }, thoughtSignature: 'signed' }] },
      { role: 'user', parts: [{ functionResponse: { name: 'weather', response: { temperature: 24 } } }] },
    ]);
    const explicit = providerBody(decodeCompiledGoogleGenerateContentRequest({ contents: [
      { role: 'model', parts: [{ functionCall: { id: 'call_native', name: 'weather', args: {} }, thoughtSignature: 'signed' }] },
      { role: 'user', parts: [{ functionResponse: { id: 'call_native', name: 'weather', response: {} } }] },
    ], tools: [{ functionDeclarations: [{ name: 'weather', parametersJsonSchema: { type: 'object' } }] }] }, { publicModelId: 'gemini', stream: false }));
    assert.deepEqual(explicit.tools, [{ functionDeclarations: [{ name: 'weather', parametersJsonSchema: { type: 'object' } }] }]);
    assert.deepEqual(explicit.contents, [
      { role: 'model', parts: [{ functionCall: { id: 'call_native', name: 'weather', args: {} }, thoughtSignature: 'signed' }] },
      { role: 'user', parts: [{ functionResponse: { id: 'call_native', name: 'weather', response: {} } }] },
    ]);
  });

  it('rejects duplicate tool call and tool response identities', () => {
    const ingress = { publicModelId: 'gemini', stream: false };
    assert.throws(() => decodeCompiledGoogleGenerateContentRequest({
      contents: [
        { role: 'model', parts: [{ functionCall: { id: 'duplicate', name: 'first', args: {} } }, { functionCall: { id: 'duplicate', name: 'second', args: {} } }] },
      ],
    }, ingress), /duplicate function call duplicate/);
    assert.throws(() => decodeCompiledGoogleGenerateContentRequest({
      contents: [
        { role: 'model', parts: [{ functionCall: { id: 'call', name: 'lookup', args: {} } }] },
        { role: 'user', parts: [{ functionResponse: { id: 'call', name: 'lookup', response: {} } }, { functionResponse: { id: 'call', name: 'lookup', response: {} } }] },
      ],
    }, ingress), /function call call already has a response/);
    assert.throws(() => decodeCompiledGoogleGenerateContentRequest({
      contents: [
        { role: 'model', parts: [{ functionCall: { name: 'lookup', args: {} } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'lookup', response: {} } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'lookup', response: {} } }] },
      ],
    }, ingress), /no matching/);
  });

  it('preserves model version, response ID, usage, safety and signed thought parts', () => {
    const wire = encodeCompiledGoogleGenerateContentResponse({
      responses: [{
        id: 'resp_public', providerResponseId: 'native-response', object: 'response', provider: 'google', model: 'native-model', createdAt: 1, status: 'completed',
        output: [{ type: 'reasoning', id: 'reasoning_1', assistantMessageId: 'message_1', content: [{ type: 'reasoning_text', text: 'think', providerState: [{ type: 'google.thought_signature', signature: 'signed', encoding: 'base64' }] }], summary: [] }],
        usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 }, termination: { reason: 'stop', nativeReason: 'STOP' },
        extensions: { 'google.gemini': { modelVersion: 'native-model', safetyRatings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', probability: 'NEGLIGIBLE' }] } },
      }], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 7 }],
    });
    assert.deepEqual(wire, {
      candidates: [{ index: 7, content: { role: 'model', parts: [{ text: 'think', thought: true, thoughtSignature: 'signed' }] }, finishReason: 'STOP', safetyRatings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', probability: 'NEGLIGIBLE' }] }],
      modelVersion: 'native-model', responseId: 'native-response', usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 },
    });
  });

  it('reuses a coherent native usage snapshot and top-level model status', () => {
    const usageMetadata = { promptTokenCount: 100, toolUsePromptTokenCount: 8, candidatesTokenCount: 35, thoughtsTokenCount: 96, totalTokenCount: 239, trafficType: 'ON_DEMAND', serviceTier: 'standard' };
    const response: CanonicalResponse = { id: 'r', object: 'response', provider: 'google', model: 'm', createdAt: 1, status: 'completed', output: [{ type: 'message', id: 'm', assistantMessageId: 'm', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }], usage: { inputTokens: 108, outputTokens: 131, totalTokens: 239, inputTokensDetails: { toolUseTokens: 8 }, outputTokensDetails: { answerTokens: 35, reasoningTokens: 96 } }, termination: { reason: 'stop' }, extensions: { 'google.gemini': { usageMetadata, modelStatus: { modelStage: 'GA' } } } };
    assert.deepEqual(encodeCompiledGoogleGenerateContentResponse({ responses: [response], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] }).usageMetadata, usageMetadata);
    assert.throws(() => encodeCompiledGoogleGenerateContentResponse({ responses: [{ ...response, extensions: { 'google.gemini': { usageMetadata: { ...usageMetadata, promptTokenCount: 99 } } } }], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] }), /inconsistent/);
    assert.throws(() => encodeCompiledGoogleGenerateContentResponse({ responses: [{ ...response, extensions: { 'google.gemini': { usageMetadata: { ...usageMetadata, serviceTier: '' } } } }], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] }), /serviceTier/);
    assert.throws(() => encodeCompiledGoogleGenerateContentResponse({ responses: [{ ...response, extensions: { 'google.gemini': { usageMetadata: { ...usageMetadata, futureField: 'unexpected' } } } }], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] }), /futureField/);
  });

  it('replays optional native usage presence without fabricating totals or canonical accounting', () => {
    const partial: CanonicalResponse = {
      id: 'partial', object: 'response', provider: 'google', model: 'm', createdAt: 1, status: 'completed', output: [], termination: { reason: 'stop' },
      extensions: { 'google.gemini': { usageMetadata: { totalTokenCount: 15, trafficType: 'ON_DEMAND', promptTokensDetails: [{ modality: 'TEXT', tokenCount: 10 }] } } },
    };
    assert.deepEqual(encodeCompiledGoogleGenerateContentResponse({ responses: [partial], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] }).usageMetadata, partial.extensions?.['google.gemini']?.usageMetadata);

    const complete: CanonicalResponse = {
      ...partial,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      extensions: { 'google.gemini': { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } } },
    };
    assert.deepEqual(encodeCompiledGoogleGenerateContentResponse({ responses: [complete], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] }).usageMetadata, { promptTokenCount: 10, candidatesTokenCount: 5 });
    assert.throws(() => encodeCompiledGoogleGenerateContentResponse({
      responses: [{ ...complete, extensions: { 'google.gemini': { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 16 } } } }],
      coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    }), /inconsistent token counts/);

    const projector = createGoogleGenerateContentPublicStreamProjector();
    projector.project({ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.created', sequenceNumber: 0, responseId: 'partial', response: { ...partial, status: 'in_progress' } } });
    assert.equal(projector.project({ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 1, responseId: 'partial', response: partial } })[0], 'data: {"candidates":[{"index":0,"finishReason":"STOP"}],"usageMetadata":{"totalTokenCount":15,"trafficType":"ON_DEMAND","promptTokensDetails":[{"modality":"TEXT","tokenCount":10}]}}\n\n');
    assert.equal(projector.project({
      event: {
        type: 'invocation.completed', sequenceNumber: 0,
        result: { invocation: { id: 'blocked' }, responses: [], coordinates: [], extensions: { 'google.gemini': { promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { totalTokenCount: 15 } } } },
      },
    })[0], 'data: {"usageMetadata":{"totalTokenCount":15},"promptFeedback":{"blockReason":"SAFETY"}}\n\n');
  });


  it('emits incremental native SSE parts and a separate terminal metadata frame', () => {
    const projector = createGoogleGenerateContentPublicStreamProjector();
    const created: ModelStreamEvent = { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.created', sequenceNumber: 0, responseId: 'r', response: { id: 'r', object: 'response', provider: 'google', model: 'native', createdAt: 1, status: 'in_progress', output: [] } } };
    const delta: ModelStreamEvent = { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_text.delta', sequenceNumber: 1, responseId: 'r', itemId: 'm', outputIndex: 0, contentIndex: 0, delta: 'hello' } };
    const terminal: ModelStreamEvent = { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 2, responseId: 'r', response: { id: 'r', providerResponseId: 'native', object: 'response', provider: 'google', model: 'native', createdAt: 1, completedAt: 2, status: 'completed', output: [], termination: { reason: 'stop', nativeReason: 'STOP' } } } };
    assert.deepEqual(projector.project(created), []);
    assert.equal(projector.project(delta)[0], 'data: {"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"hello"}]}}]}\n\n');
    assert.equal(projector.project(terminal)[0], 'data: {"candidates":[{"index":0,"finishReason":"STOP"}],"responseId":"native"}\n\n');
  });



  it('preserves candidate metadata in both buffered and streamed native terminal frames', () => {
    const metadata = {
      citationMetadata: { citations: [{ startIndex: 0 }] }, finishMessage: 'safe', tokenCount: 5,
      groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.invalid' } }] },
      urlContextMetadata: { urlMetadata: [{ urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' }] },
      avgLogprobs: -0.2, logprobsResult: { chosenCandidates: [{ token: 'safe' }] },
    };
    const response: CanonicalResponse = { id: 'r', object: 'response', provider: 'google', model: 'm', createdAt: 1, status: 'completed', output: [], termination: { reason: 'stop' }, extensions: { 'google.gemini': metadata } };
    const result = { responses: [response], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
    assert.deepEqual(encodeCompiledGoogleGenerateContentResponse(result), { candidates: [{ index: 0, content: { role: 'model', parts: [] }, finishReason: 'STOP', ...metadata }] });
    const projector = createGoogleGenerateContentPublicStreamProjector();
    projector.project({ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.created', sequenceNumber: 0, responseId: 'r', response: { ...response, status: 'in_progress', output: [] } } });
    assert.equal(projector.project({ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 1, responseId: 'r', response } })[0], 'data: {"candidates":[{"index":0,"finishReason":"STOP","citationMetadata":{"citations":[{"startIndex":0}]},"finishMessage":"safe","groundingMetadata":{"groundingChunks":[{"web":{"uri":"https://example.invalid"}}]},"urlContextMetadata":{"urlMetadata":[{"urlRetrievalStatus":"URL_RETRIEVAL_STATUS_SUCCESS"}]},"avgLogprobs":-0.2,"logprobsResult":{"chosenCandidates":[{"token":"safe"}]},"tokenCount":5}]}\n\n');
  });

  it('refuses an item no Gemini Part can say, buffered and streamed', () => {
    const call = { type: 'function_call', id: 'fc', idSource: 'provider', assistantMessageId: 'm', callId: 'c', callIdSource: 'router', name: 'lookup', arguments: '{}' } as const;
    const base: CanonicalResponse = { id: 'r', object: 'response', provider: 'openai', model: 'm', createdAt: 1, status: 'completed', output: [], termination: { reason: 'tool_calls' } };
    const at = { responseIndex: 0, inputIndex: 0, candidateIndex: 0 };
    const buffered = (item: OutputItem) => encodeCompiledGoogleGenerateContentResponse({ responses: [{ ...base, output: [item] }], coordinates: [at] });
    const streamed = (item: OutputItem) => {
      const projector = createGoogleGenerateContentPublicStreamProjector();
      projector.project({ ...at, event: { type: 'response.created', sequenceNumber: 0, responseId: 'r', response: { ...base, status: 'in_progress' } } });
      return projector.project({ ...at, event: { type: 'response.output_item.added', sequenceNumber: 1, responseId: 'r', outputIndex: 0, item } });
    };
    const direct = { ...call, caller: { type: 'direct' } } as const;
    assert.deepEqual(buffered(direct).candidates, [{ index: 0, content: { role: 'model', parts: [{ functionCall: { name: 'lookup', args: {} } }] }, finishReason: 'STOP' }]);
    assert.deepEqual(streamed(direct), []);
    for (const [item, feature] of [
      [{ ...call, caller: { type: 'program', caller_id: 'p' } }, /function-call metadata/u],
      [{ ...call, namespace: 'crm' }, /function-call metadata/u],
      [{ type: 'custom_tool_call', id: 'ct', idSource: 'provider', assistantMessageId: 'm', callId: 'c', callIdSource: 'router', name: 'run', input: 'x' }, /custom_tool_call output/u],
    ] as const) {
      assert.throws(() => buffered(item), feature);
      assert.throws(() => streamed(item), feature);
    }
  });
});
