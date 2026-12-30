import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';

import { assertCanonicalResponseRequest, createInvocationSecretRegistry, FidelityError, fidelityDecision, fidelityReport, providerEgressContext } from '@tokedex/core/ir';
import type { IngressRequestContext, ProviderIngressContext } from '@tokedex/core/ir';
import { ANTHROPIC_MESSAGES_PROFILE } from '../anthropic/provider/profile.js';
import { decodeAnthropicResponse } from '../anthropic/provider/decode-response.js';
import { createAnthropicPublicStreamProjector } from '../anthropic/public-canonical.js';
import { decodeChatSdkRequest } from '../openai-chat/sdk/decode-request.js';
import { encodeChatSdkResponse, encodeReplayableChatSdkResponse } from '../openai-chat/sdk/encode-response.js';
import { decodeCanonicalResponsesRequest } from '../responses/public/decode-request.js';
import { encodeCanonicalResponsesResponse } from '../responses/public/encode-response.js';
import { analyzeGeminiRequest } from './provider/analyze-request.js';
import { createGeminiStreamDecoder } from './provider/stream-decoder.js';
import { decodeGeminiResponse } from './provider/decode-response.js';
import { encodeGeminiRequest } from './provider/encode-request.js';
import { GEMINI_PROFILE } from './provider/profile.js';
import { geminiRefusedControls } from './provider/request-options.js';
import { REVIEWED_GEMINI_REFUSED_CONTROLS } from './reviewed-google-facts.generated.js';

const ingress: IngressRequestContext = {
  dialect: 'openai.responses',
  clientProfile: 'openai-sdk',
  endpoint: '/v1/responses',
  transport: 'json',
  fidelityPolicy: 'strict',
  apiVersion: '2026-08-01',
};

function context(): ProviderIngressContext {
  return {
    profile: GEMINI_PROFILE,
    publicResponseIdFor: () => 'resp_public',
  };
}

function raw(usageMetadata: Record<string, number>): Record<string, unknown> {
  return {
    responseId: 'gemini-native',
    modelVersion: 'gemini-2.5-flash',
    candidates: [{
      index: 0,
      content: { role: 'model', parts: [{ functionCall: { id: 'call_native', name: 'submit_route_probe', args: { route: 'google' } } }] },
      finishReason: 'STOP',
    }],
    usageMetadata,
  };
}


it('refuses MiniMax signed thinking echoed through the replayable Chat SDK carrier at both fidelities', () => {
  const result = decodeAnthropicResponse({
    id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture-source',
    content: [{ type: 'thinking', thinking: 'private source thought', signature: 'fixture-source-signature' }, { type: 'text', text: 'visible answer' }],
    stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
  }, { profile: ANTHROPIC_MESSAGES_PROFILE, publicResponseIdFor: () => 'resp_fixture' }, 'minimax');
  const chat = encodeReplayableChatSdkResponse(result);
  assert.ok(chat.assistant);
  const request = decodeChatSdkRequest({ model: 'fixture-target', messages: [{ role: 'user', content: 'question' }, chat.assistant, { role: 'user', content: 'continue' }] });
  assertCanonicalResponseRequest(request);
  assert.ok(Array.isArray(request.input));
  assert.deepEqual(request.input.find((item) => item.type === 'reasoning')?.providerState, [{ type: 'minimax.thinking', signature: 'fixture-source-signature' }]);
  for (const policy of ['strict', 'best_effort'] as const) for (const requestContract of ['google.generate-content.request.v1', 'google.generate-content.request.v2'] as const) {
    const report = analyzeGeminiRequest(request, GEMINI_PROFILE, policy, { requestContract });
    assert.equal(report.fidelity, 'unsupported', JSON.stringify(report));
    assert.ok(report.issues.some((issue) => issue.code === 'provider.fidelity.google.foreign_reasoning_replay' && issue.path === '$.input[1].providerState'));
    assert.deepEqual(report.degradations, []);
    const egress = providerEgressContext(GEMINI_PROFILE, 'https://example.invalid', undefined, fidelityDecision(GEMINI_PROFILE, fidelityReport(), policy));
    assert.throws(() => encodeGeminiRequest(request, egress, { requestContract }), (error: unknown) => error instanceof FidelityError
      && error.issues.some((issue) => issue.code === 'provider.fidelity.google.foreign_reasoning_replay' && issue.path === '$.input[1].providerState'));
  }
});

describe('a replayed reasoning summary', () => {
  // Grok Build's second turn on a Gemini model: it sends the reasoning item back with its text copied into the summary.
  const recorded = JSON.parse(readFileSync(new URL('../../../../../conformance/fixtures/grok_build_gemini_second_turn_request.json', import.meta.url), 'utf8')) as {
    readonly input: readonly Record<string, unknown>[];
  };
  const reasoningIndex = recorded.input.findIndex((item) => item['type'] === 'reasoning');
  const thought = ((recorded.input[reasoningIndex]!['content'] as { text: string }[])[0]!).text;
  const decode = (body: unknown) => {
    const sensitiveValues = createInvocationSecretRegistry(() => 'google-canonical-test');
    try {
      const { value } = decodeCanonicalResponsesRequest(body, { request: { ...ingress, endpoint: '/v1/responses', transport: 'sse' }, sensitiveValues });
      assertCanonicalResponseRequest(value.request);
      return value.request;
    } finally {
      sensitiveValues.dispose();
    }
  };
  // The recorded request asks for encrypted reasoning, which only the v2 contract discloses rather than refuses.
  const encode = (body: unknown, policy: 'strict' | 'best_effort', requestContract: 'google.generate-content.request.v2') => {
    const request = decode(body);
    const report = analyzeGeminiRequest(request, GEMINI_PROFILE, policy, { requestContract });
    const egress = providerEgressContext(GEMINI_PROFILE, 'https://example.invalid', undefined, fidelityDecision(GEMINI_PROFILE, fidelityReport(), policy));
    return { report, body: () => encodeGeminiRequest(request, egress, { requestContract }) };
  };

  it('drops a summary that repeats its reasoning text, at both fidelities and with nothing to disclose', () => {
    for (const policy of ['strict', 'best_effort'] as const) {
      const { report } = encode(recorded, policy, 'google.generate-content.request.v2');
      assert.deepEqual([...report.issues, ...report.degradations].filter((issue) => issue.path.startsWith(`$.input[${reasoningIndex}]`)), [], policy);
    }
    // The bare codec has no Group admission for the recorded prompt cache key or unsigned call, so it encodes at best effort.
    const contents = encode(recorded, 'best_effort', 'google.generate-content.request.v2').body()['contents'] as { role: string; parts: Record<string, unknown>[] }[];
    const model = contents.find((content) => content.role === 'model');
    assert.deepEqual(model?.parts[0], { text: thought, thought: true });
    assert.equal(JSON.stringify(contents).split(JSON.stringify(thought)).length, 2, 'the thought is sent once');
  });

  it('still refuses a summary that says something its reasoning text does not', () => {
    const input = recorded.input.map((item, index) => index === reasoningIndex ? { ...item, summary: [{ type: 'summary_text', text: 'A summary of other work.' }] } : item);
    for (const policy of ['strict', 'best_effort'] as const) {
      const { body } = encode({ ...recorded, input }, policy, 'google.generate-content.request.v2');
      assert.throws(body, (error: unknown) => error instanceof FidelityError
        && error.issues.some((issue) => issue.code === 'provider.fidelity.google.reasoning_summary_replay' && issue.path === `$.input[${reasoningIndex}].summary`), policy);
    }
  });
});

it('streams Gemini function argument bytes exactly once through the Messages projector', () => {
  const decoder = createGeminiStreamDecoder(context());
  const events = [...decoder.decode(raw({ promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 })), ...decoder.finish()];
  const projector = createAnthropicPublicStreamProjector({ model: 'gemini-2.5-flash' });
  // Engine owns cross-dialect termination; this codec check covers content lifecycle.
  const frames = events.filter((packet) => packet.event.type !== 'response.completed').flatMap((event) => projector.project(event));
  const wire = frames.map((frame) => JSON.stringify(frame)).join('\n');
  assert.match(wire, /input_json_delta/);
  const added = events.find((packet) => packet.event.type === 'response.output_item.added' && packet.event.item.type === 'function_call')?.event;
  assert.ok(added?.type === 'response.output_item.added' && added.item.type === 'function_call');
  assert.equal(added.item.arguments, '');
  const deltas = events.flatMap((packet) => packet.event.type === 'response.function_call_arguments.delta' ? [packet.event.delta ?? ''] : []);
  assert.equal(deltas.join(''), '{"route":"google"}');
});

describe('Gemini canonical usage semantics', () => {
  it('preserves a prompt-level safety block without fabricating a candidate', () => {
    const result = decodeGeminiResponse({
      responseId: 'native-blocked', modelVersion: 'gemini-3.1-pro-preview', candidates: [],
      promptFeedback: { blockReason: 'SAFETY', safetyRatings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', probability: 'HIGH' }] },
    }, context());
    assert.deepEqual(result.responses, []);
    assert.deepEqual(result.coordinates, []);
    assert.equal(result.invocation?.providerInvocationId, 'native-blocked');
    assert.deepEqual(result.extensions, { 'google.gemini': { promptFeedback: { blockReason: 'SAFETY', safetyRatings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', probability: 'HIGH' }] } } });
    assert.throws(() => decodeGeminiResponse({ candidates: [], promptFeedback: {} }, context()), /blockReason/);
    assert.throws(() => decodeGeminiResponse({ candidates: [] }, context()), /no candidates/);
  });

  it('rejects every malformed present usageMetadata container across result shapes and SSE', () => {
    const malformed = ['not-an-object', []] as const;
    for (const usageMetadata of malformed) {
      assert.throws(() => decodeGeminiResponse({
        candidates: [{ content: { parts: [{ text: 'one' }] }, finishReason: 'STOP' }], usageMetadata,
      }, context()), /usageMetadata must be an object when present/);
      assert.throws(() => decodeGeminiResponse({
        candidates: [
          { content: { parts: [{ text: 'one' }] }, finishReason: 'STOP' },
          { content: { parts: [{ text: 'two' }] }, finishReason: 'STOP' },
        ], usageMetadata,
      }, context()), /usageMetadata must be an object when present/);
      assert.throws(() => decodeGeminiResponse({
        candidates: [], promptFeedback: { blockReason: 'SAFETY' }, usageMetadata,
      }, context()), /usageMetadata must be an object when present/);
      const decoder = createGeminiStreamDecoder(context());
      assert.throws(() => decoder.decode({ usageMetadata }), /usageMetadata must be an object when present/);
    }
  });


  it('preserves the complete native usage snapshot and model status without changing canonical usage', () => {
    const usageMetadata = {
      promptTokenCount: 100, toolUsePromptTokenCount: 8, cachedContentTokenCount: 4,
      candidatesTokenCount: 35, thoughtsTokenCount: 96, totalTokenCount: 239,
      cacheTokensDetails: [{ modality: 'TEXT', tokenCount: 4 }], candidatesTokensDetails: [{ modality: 'TEXT', tokenCount: 35 }],
      promptTokensDetails: [{ modality: 'TEXT', tokenCount: 100 }], toolUsePromptTokensDetails: [{ modality: 'TEXT', tokenCount: 8 }], trafficType: 'ON_DEMAND', serviceTier: 'standard',
    };
    const modelStatus = { modelStage: 'GA', message: 'available', retirementTime: '2030-01-01T00:00:00Z' };
    const wire = { modelVersion: 'gemini-2.5-flash', candidates: [{ index: 0, content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], usageMetadata, modelStatus };
    const buffered = decodeGeminiResponse(wire, context());
    assert.deepEqual(buffered.responses[0]?.usage, { inputTokens: 108, outputTokens: 131, totalTokens: 239, inputTokensDetails: { cachedTokens: 4, toolUseTokens: 8 }, outputTokensDetails: { reasoningTokens: 96, answerTokens: 35 } });
    assert.deepEqual(buffered.responses[0]?.extensions?.['google.gemini']?.usageMetadata, usageMetadata);
    assert.deepEqual(buffered.responses[0]?.extensions?.['google.gemini']?.modelStatus, modelStatus);
    assert.throws(() => decodeGeminiResponse({ ...wire, usageMetadata: { ...usageMetadata, serviceTier: '' } }, context()), /serviceTier/);
    const counted = decodeGeminiResponse({ ...wire, usageMetadata: { ...usageMetadata, futureField: 'unexpected' } }, context()).responses[0]!;
    assert.deepEqual(counted.usage, buffered.responses[0]?.usage);
    assert.deepEqual(counted.extensions?.['google.gemini']?.usageMetadata, usageMetadata);
    const stream = createGeminiStreamDecoder(context());
    stream.decode(wire);
    const terminal = stream.finish().find((entry) => entry.event.type === 'response.completed')?.event;
    assert.equal(terminal?.type, 'response.completed');
    if (terminal?.type === 'response.completed') assert.deepEqual(terminal.response.extensions?.['google.gemini']?.usageMetadata, usageMetadata);
  });

  it('rejects malformed candidate presence and mixed populated parts', () => {
    assert.throws(() => decodeGeminiResponse({ candidates: 'bad' }, context()), /candidates/);
    assert.throws(() => decodeGeminiResponse({ candidates: [{ content: { parts: [{ text: 'x', executableCode: { code: 'x' } }] }, finishReason: 'STOP' }] }, context()), /mixed/);
    const stream = createGeminiStreamDecoder(context());
    assert.throws(() => stream.decode({ candidates: 'bad' }), /candidates/);
    assert.throws(() => stream.decode({ candidates: [{ content: { parts: [{ functionCall: { name: 'f' }, toolCall: {} }] } }] }), /mixed/);
  });

  it('keeps a real zero-candidate prompt block distinct from a zero-frame stream', () => {
    const decoder = createGeminiStreamDecoder(context());
    decoder.decode({
      responseId: 'native-blocked', modelVersion: 'gemini-3.1-pro-preview', candidates: [],
      promptFeedback: { blockReason: 'SAFETY', safetyRatings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', probability: 'HIGH' }] },
    });
    const terminal = decoder.finish();
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0]?.event.type, 'invocation.completed');
    if (terminal[0]?.event.type !== 'invocation.completed') return;
    assert.deepEqual(terminal[0].event.result.extensions, {
      'google.gemini': { promptFeedback: { blockReason: 'SAFETY', safetyRatings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', probability: 'HIGH' }] } },
    });
  });

  it('replays reviewed candidate metadata from buffered and streamed provider frames', () => {
    const metadata = {
      citationMetadata: { citationSources: [{ startIndex: 0, endIndex: 5, uri: 'https://example.invalid/source' }] },
      finishMessage: 'grounded',
      groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.invalid' } }] },
      urlContextMetadata: { urlMetadata: [{ urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' }] },
      avgLogprobs: -0.2,
      logprobsResult: { chosenCandidates: [{ token: 'hello' }] },
      tokenCount: 5,
    };
    const buffered = decodeGeminiResponse({ candidates: [{
      index: 0, content: { parts: [{ text: 'hello' }] }, finishReason: 'STOP', ...metadata,
    }] }, context());
    assert.deepEqual(buffered.responses[0]?.extensions?.['google.gemini'], metadata);

    const decoder = createGeminiStreamDecoder(context());
    decoder.decode({ modelVersion: 'gemini-2.5-flash', candidates: [{ index: 0, content: { parts: [{ text: 'hello' }] }, ...metadata }] });
    decoder.decode({ modelVersion: 'gemini-2.5-flash', candidates: [{ index: 0, content: { parts: [] }, finishReason: 'STOP' }] });
    const terminal = decoder.finish().find((entry) => entry.event.type === 'response.completed')?.event;
    assert.equal(terminal?.type, 'response.completed');
    if (terminal?.type !== 'response.completed') return;
    assert.deepEqual(terminal.response.extensions?.['google.gemini'], {
      ...metadata,
      modelVersion: 'gemini-2.5-flash',
    });
  });

  it('derives serialization from its fresh analysis rather than a stale egress decision', () => {
    const request = {
      model: 'gemini-2.5-flash', input: 'use a tool', parallelToolCalls: false,
      tools: [{ type: 'function' as const, name: 'inspect', parameters: { type: 'object' } }],
    };
    const empty = analyzeGeminiRequest({ model: request.model, input: request.input }, GEMINI_PROFILE, 'best_effort');
    const wire = encodeGeminiRequest(request, providerEgressContext(GEMINI_PROFILE, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent', undefined, fidelityDecision(GEMINI_PROFILE, empty, 'best_effort')));
    assert.match(JSON.stringify(wire['systemInstruction']), /Call at most one function/);
  });



  it('maps a budget-only canonical reasoning request to native thinkingBudget', () => {
    const request = { model: 'gemini-2.5-flash', input: 'hello', reasoning: { budgetTokens: 512 } } as const;
    const report = analyzeGeminiRequest(request);
    assert.equal(report.fidelity, 'native');
    const wire = encodeGeminiRequest(request, providerEgressContext(GEMINI_PROFILE, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent', undefined, fidelityDecision(GEMINI_PROFILE, report)));
    assert.deepEqual(wire['generationConfig'], { thinkingConfig: { thinkingBudget: 512, includeThoughts: true } });
  });

  it('v2 discloses a request for encrypted reasoning rather than refusing it; v1 still degrades it', () => {
    const request = { model: 'gemini-3.8-flash', input: 'hello', include: ['reasoning.encrypted_content'] as const };
    const v2 = analyzeGeminiRequest(request, GEMINI_PROFILE, 'strict', { requestContract: 'google.generate-content.request.v2' });
    assert.equal(v2.fidelity, 'native');
    assert.deepEqual(v2.issues.map((issue) => [issue.code, issue.path, issue.fidelity]), [
      ['provider.google.reasoning_state_in_thought_signatures', '$.include', 'native'],
    ]);
    const v1 = analyzeGeminiRequest(request, GEMINI_PROFILE, 'strict');
    assert.ok(v1.issues.some((issue) => issue.code === 'provider.degradation.google.reasoning_encrypted_content_omitted'), JSON.stringify(v1.issues));
  });




  it('refuses the penalties and logprobs a model refuses before calling it, in either fidelity mode', () => {
    const options = { refusedControls: ['penalties', 'logprobs'] as const };
    const refused = (request: Parameters<typeof analyzeGeminiRequest>[0], policy: 'strict' | 'best_effort') => {
      const analysis = analyzeGeminiRequest(request, GEMINI_PROFILE, policy, options);
      return analysis.fidelity === 'unsupported'
        ? analysis.issues.filter((issue) => issue.code === 'provider.google.generation_control_refused').map((issue) => issue.path)
        : [];
    };
    for (const policy of ['strict', 'best_effort'] as const) {
      assert.deepEqual(refused({ model: 'gemini', input: 'hi', presencePenalty: 0.5, frequencyPenalty: 0.5 }, policy), ['$.presencePenalty', '$.frequencyPenalty']);
      assert.deepEqual(refused({ model: 'gemini', input: 'hi', logprobs: { enabled: true, topLogprobs: 2 } }, policy), ['$.logprobs']);
    }
    const bestEffort = providerEgressContext(GEMINI_PROFILE, 'https://example.invalid', undefined, fidelityDecision(GEMINI_PROFILE, analyzeGeminiRequest({ model: 'gemini', input: 'hi' }), 'best_effort'));
    assert.throws(
      () => encodeGeminiRequest({ model: 'gemini', input: 'hi', presencePenalty: 0.5 }, bestEffort, options),
      (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.path === '$.presencePenalty'),
    );
    // A penalty of zero asks for nothing, so the request goes without it.
    const none = { model: 'gemini', input: 'hi', presencePenalty: 0, frequencyPenalty: 0 };
    assert.deepEqual(refused(none, 'strict'), []);
    assert.deepEqual(encodeGeminiRequest(none, bestEffort, options), encodeGeminiRequest({ model: 'gemini', input: 'hi' }, bestEffort, options));
    // Turning logprobs off asks for nothing the model refuses.
    const off = analyzeGeminiRequest({ model: 'gemini', input: 'hi', logprobs: { enabled: false } }, GEMINI_PROFILE, 'strict', options);
    assert.equal(off.issues.some((issue) => issue.code === 'provider.google.generation_control_refused'), false);
    // A model that refuses only penalties keeps logprobs.
    const penaltiesOnly = analyzeGeminiRequest({ model: 'gemini', input: 'hi', logprobs: { enabled: true } }, GEMINI_PROFILE, 'strict', { refusedControls: ['penalties'] });
    assert.equal(penaltiesOnly.issues.some((issue) => issue.code === 'provider.google.generation_control_refused'), false);
  });

  it('sends penalties and logprobs to a model the catalogue does not review as refusing them', () => {
    const request = { model: 'gemini-unreviewed', input: 'hi', presencePenalty: 0.5, frequencyPenalty: -0.25, logprobs: { enabled: true, topLogprobs: 2 } };
    assert.deepEqual(geminiRefusedControls('gemini-unreviewed'), []);
    const report = analyzeGeminiRequest(request);
    assert.equal(report.fidelity, 'native');
    const wire = encodeGeminiRequest(request, providerEgressContext(GEMINI_PROFILE, 'https://example.invalid', undefined, fidelityDecision(GEMINI_PROFILE, report)));
    assert.deepEqual(wire['generationConfig'], { presencePenalty: 0.5, frequencyPenalty: -0.25, responseLogprobs: true, logprobs: 2 });
  });

  it('reads each reviewed model\'s refused controls from its generated catalogue record', () => {
    assert.ok(REVIEWED_GEMINI_REFUSED_CONTROLS.size > 0);
    for (const [model, controls] of REVIEWED_GEMINI_REFUSED_CONTROLS) {
      assert.deepEqual(geminiRefusedControls(model), controls, model);
      const analysis = analyzeGeminiRequest({ model, input: 'hi', presencePenalty: 0.5, logprobs: { enabled: true } });
      const paths = analysis.issues.filter((issue) => issue.code === 'provider.google.generation_control_refused').map((issue) => issue.path);
      assert.deepEqual(paths, [...(controls.includes('penalties') ? ['$.presencePenalty'] : []), ...(controls.includes('logprobs') ? ['$.logprobs'] : [])], model);
    }
  });




  it('preserves valid partial native usage across multi-candidate, prompt-block, and streamed terminals', () => {
    const usageMetadata = { totalTokenCount: 15 };
    const multi = decodeGeminiResponse({ candidates: [
      { content: { parts: [{ text: 'one' }] }, finishReason: 'STOP' },
      { content: { parts: [{ text: 'two' }] }, finishReason: 'STOP' },
    ], usageMetadata }, context());
    assert.equal(multi.invocation?.usage, undefined);
    assert.deepEqual(multi.extensions?.['google.gemini']?.usageMetadata, usageMetadata);
    const blocked = decodeGeminiResponse({ candidates: [], promptFeedback: { blockReason: 'SAFETY' }, usageMetadata }, context());
    assert.equal(blocked.invocation?.usage, undefined);
    assert.deepEqual(blocked.extensions?.['google.gemini']?.usageMetadata, usageMetadata);
    const decoder = createGeminiStreamDecoder(context());
    decoder.decode({ modelVersion: 'gemini-2.5-flash', candidates: [{ content: { parts: [{ text: 'one' }] }, finishReason: 'STOP' }], usageMetadata });
    const terminal = decoder.finish().find((entry) => entry.event.type === 'response.completed')?.event;
    assert.equal(terminal?.type, 'response.completed');
    if (terminal?.type === 'response.completed') {
      assert.equal(terminal.response.usage, undefined);
      assert.deepEqual(terminal.response.extensions?.['google.gemini']?.usageMetadata, usageMetadata);
    }
  });

  it('merges streaming native usage fieldwise and invalidates stale totals', () => {
    const decoder = createGeminiStreamDecoder(context());
    decoder.decode({ modelVersion: 'gemini-2.5-flash', candidates: [{ content: { parts: [{ text: 'one' }] } }], usageMetadata: {
      promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15,
      cacheTokensDetails: [{ modality: 'TEXT', tokenCount: 1 }], trafficType: 'ON_DEMAND',
    } });
    decoder.decode({ modelVersion: 'gemini-2.5-flash', candidates: [{ content: { parts: [] }, finishReason: 'STOP' }], usageMetadata: {
      thoughtsTokenCount: 3, candidatesTokensDetails: [{ modality: 'TEXT', tokenCount: 5 }],
    } });
    const terminal = decoder.finish().find((entry) => entry.event.type === 'response.completed')?.event;
    assert.equal(terminal?.type, 'response.completed');
    if (terminal?.type === 'response.completed') {
      assert.deepEqual(terminal.response.usage, { inputTokens: 10, outputTokens: 8, totalTokens: 18, outputTokensDetails: { reasoningTokens: 3, answerTokens: 5 } });
      assert.deepEqual(terminal.response.extensions?.['google.gemini']?.usageMetadata, {
        promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 3,
        cacheTokensDetails: [{ modality: 'TEXT', tokenCount: 1 }],
        candidatesTokensDetails: [{ modality: 'TEXT', tokenCount: 5 }], trafficType: 'ON_DEMAND',
      });
    }

    const repeated = createGeminiStreamDecoder(context());
    repeated.decode({ modelVersion: 'gemini-2.5-flash', candidates: [{ content: { parts: [{ text: 'one' }] } }], usageMetadata: {
      promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15, trafficType: 'ON_DEMAND',
    } });
    repeated.decode({ modelVersion: 'gemini-2.5-flash', candidates: [{ content: { parts: [] }, finishReason: 'STOP' }], usageMetadata: {
      promptTokenCount: 10, candidatesTokenCount: 5, trafficType: 'BATCH',
    } });
    const repeatedTerminal = repeated.finish().find((entry) => entry.event.type === 'response.completed')?.event;
    assert.equal(repeatedTerminal?.type, 'response.completed');
    if (repeatedTerminal?.type === 'response.completed') {
      assert.deepEqual(repeatedTerminal.response.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 });
      assert.deepEqual(repeatedTerminal.response.extensions?.['google.gemini']?.usageMetadata, {
        promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15, trafficType: 'BATCH',
      });
    }

    const indeterminate = createGeminiStreamDecoder(context());
    indeterminate.decode({ modelVersion: 'gemini-2.5-flash', candidates: [{ content: { parts: [{ text: 'one' }] } }], usageMetadata: { promptTokenCount: 10, totalTokenCount: 15 } });
    indeterminate.decode({ modelVersion: 'gemini-2.5-flash', candidates: [{ content: { parts: [] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 11 } });
    const indeterminateTerminal = indeterminate.finish().find((entry) => entry.event.type === 'response.completed')?.event;
    assert.equal(indeterminateTerminal?.type, 'response.completed');
    if (indeterminateTerminal?.type === 'response.completed') {
      assert.equal(indeterminateTerminal.response.usage, undefined);
      assert.deepEqual(indeterminateTerminal.response.extensions?.['google.gemini']?.usageMetadata, { promptTokenCount: 11 });
    }
  });


  it('replaces cumulative stream snapshots instead of double counting repeated metadata', () => {
    const decoder = createGeminiStreamDecoder(context());
    decoder.decode({
      responseId: 'gemini-native',
      modelVersion: 'gemini-2.5-flash',
      candidates: [{ index: 0, content: { parts: [{ text: 'working', thought: true }] } }],
      usageMetadata: { promptTokenCount: 108, candidatesTokenCount: 10, thoughtsTokenCount: 20, totalTokenCount: 138 },
    });
    decoder.decode({
      responseId: 'gemini-native',
      modelVersion: 'gemini-2.5-flash',
      candidates: [{ index: 0, content: { parts: [] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 108, candidatesTokenCount: 35, thoughtsTokenCount: 96, totalTokenCount: 239 },
    });
    decoder.decode({
      responseId: 'gemini-native',
      modelVersion: 'gemini-2.5-flash',
      candidates: [],
      usageMetadata: { promptTokenCount: 108, candidatesTokenCount: 35, thoughtsTokenCount: 96, totalTokenCount: 239 },
    });

    const terminal = decoder.finish().at(-1)?.event;
    assert.equal(terminal?.type, 'response.completed');
    if (terminal?.type !== 'response.completed') return;
    assert.deepEqual(terminal.response.usage, {
      inputTokens: 108,
      outputTokens: 131,
      totalTokens: 239,
      outputTokensDetails: { reasoningTokens: 96, answerTokens: 35 },
    });
    assert.deepEqual(encodeCanonicalResponsesResponse({
      responses: [terminal.response],
      coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    }, ingress)['usage'], {
      input_tokens: 108,
      output_tokens: 131,
      total_tokens: 239,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 96 },
    });
  });

  it('rejects an inconsistent cumulative stream snapshot immediately', () => {
    const decoder = createGeminiStreamDecoder(context());
    assert.throws(() => decoder.decode({
      responseId: 'gemini-native',
      modelVersion: 'gemini-2.5-flash',
      candidates: [],
      usageMetadata: { promptTokenCount: 108, candidatesTokenCount: 35, thoughtsTokenCount: 96, totalTokenCount: 143 },
    }), /\$\.usageMetadata\.totalTokenCount is below known Gemini token counts/);
  });
});

describe('cross-dialect Claude Code conventions', () => {
  // The public decoder admits these as canonical fields; this is the target
  // half of the contract — each becomes an approved, reported drop rather
  // than a refusal once the caller's Group selects best effort.
  const CASES = [
    { name: 'request metadata', request: { metadata: { user_id: 'user_abc' } }, code: 'provider.degradation.google.request_metadata_omitted', path: '$.metadata' },
    { name: 'context management', request: { contextManagement: [{ type: 'clear_thinking_20251015', keep: 'all' }] }, code: 'provider.degradation.google.context_management_noop', path: '$.contextManagement' },
    { name: 'adaptive reasoning', request: { reasoning: { mode: 'adaptive' as const } }, code: 'provider.degradation.google.reasoning_control_omitted', path: '$.reasoning.mode' },
  ];
  for (const testCase of CASES) {
    it(`reports ${testCase.name} under best effort and refuses it under strict`, () => {
      const request = { model: 'gemini-3.5-flash', input: 'hi', ...testCase.request };
      const strict = analyzeGeminiRequest(request, GEMINI_PROFILE, 'strict');
      assert.equal(strict.fidelity, 'unsupported');
      assert.ok(strict.issues.some((issue) => issue.path === testCase.path && issue.code === testCase.code));
      assert.equal(strict.degradations.length, 0);
      const best = analyzeGeminiRequest(request, GEMINI_PROFILE, 'best_effort');
      assert.notEqual(best.fidelity, 'unsupported');
      assert.deepEqual(best.degradations.map((entry) => entry.code), [testCase.code]);
      assert.equal(best.degradations[0]?.path, testCase.path);
    });
  }

  it('publishes no content for the signature-only empty text part that closes a Gemini step', () => {
    const parts = [
      { functionCall: { id: 'native-call-1', name: 'lookup', args: { turn: 1 } }, thoughtSignature: 'tool-signature-1' },
      { text: '', thoughtSignature: 'text-signature-1' },
    ];
    const buffered = decodeGeminiResponse({
      responseId: 'native-tool-response', modelVersion: 'gemini-3.5-flash',
      candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
    }, context());
    assert.deepEqual(buffered.responses[0]?.output.map((item) => item.type), ['function_call']);
    const decoder = createGeminiStreamDecoder(context());
    const events = [
      ...decoder.decode({ responseId: 'native-tool-response', modelVersion: 'gemini-3.5-flash', candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }] }),
      ...decoder.finish(),
    ];
    const streamed = events.flatMap((packet) => packet.event.type === 'response.output_item.added' ? [packet.event.item.type] : []);
    assert.deepEqual(streamed, ['function_call']);
    const projector = createAnthropicPublicStreamProjector({ model: 'gemini-3.5-flash' });
    const wire = events
      .filter((packet) => packet.event.type !== 'response.completed')
      .flatMap((event) => projector.project(event))
      .join('\n');
    assert.doesNotMatch(wire, /"type":"text"/u);
  });

  it('never streams a thought part as visible Messages text, whatever the chunk boundaries', () => {
    const frame = (parts: unknown[], finishReason?: string) => ({
      responseId: 'native-thought-response', modelVersion: 'gemini-3.5-flash',
      candidates: [{ index: 0, content: { role: 'model', parts }, ...(finishReason === undefined ? {} : { finishReason }) }],
    });
    const shapes: Record<string, unknown[]> = {
      'thought after an open text part': [frame([{ text: 'Answer ' }]), frame([{ text: 'REASONING', thought: true }]), frame([{ text: 'done' }], 'STOP')],
      'signature-only part before a thought': [frame([{ text: '', thoughtSignature: 'c2lnbmF0dXJl' }]), frame([{ text: 'REASONING', thought: true }]), frame([{ text: 'done' }], 'STOP')],
      'thought split across chunks': [frame([{ text: 'REASON', thought: true }]), frame([{ text: 'ING', thought: true, thoughtSignature: 'c2lnbmF0dXJl' }]), frame([{ text: 'done' }], 'STOP')],
      'thought and text in one chunk': [frame([{ text: 'REASONING', thought: true }, { text: 'done' }], 'STOP')],
    };
    for (const [label, frames] of Object.entries(shapes)) {
      const decoder = createGeminiStreamDecoder(context());
      const events = [...frames.flatMap((wire) => [...decoder.decode(wire)]), ...decoder.finish()];
      const projector = createAnthropicPublicStreamProjector({ model: 'gemini-3.5-flash' });
      const visible = events
        .filter((packet) => packet.event.type !== 'response.completed')
        .flatMap((event) => projector.project(event))
        .flatMap((frame) => [...frame.matchAll(/"type":"text_delta","text":"([^"]*)"/gu)].map((match) => match[1]))
        .join('');
      assert.doesNotMatch(visible, /REASON|ING/u, label);
      assert.match(visible, /done$/u, label);
    }
  });

  it('streams unmarked Gemini text unchanged, even when it opens with a thought line', () => {
    const frame = (text: string, finishReason?: string) => ({
      responseId: 'native-unmarked-response', modelVersion: 'gemini-3.5-flash',
      candidates: [{ index: 0, content: { role: 'model', parts: [{ text }] }, ...(finishReason === undefined ? {} : { finishReason }) }],
    });
    const texts = ['thought', '\nThe base filename is `beta.txt`.', 'beta.txt', ''];
    const decoder = createGeminiStreamDecoder(context());
    const events = [...texts.flatMap((text, index) => [...decoder.decode(frame(text, index === texts.length - 1 ? 'STOP' : undefined))]), ...decoder.finish()];
    const projector = createAnthropicPublicStreamProjector({ model: 'gemini-3.5-flash' });
    const frames = events.filter((packet) => packet.event.type !== 'response.completed').flatMap((event) => projector.project(event));
    const visible = frames
      .flatMap((wire) => [...wire.matchAll(/"type":"text_delta","text":("(?:[^"\\]|\\.)*")/gu)].map((match) => JSON.parse(match[1]!) as string))
      .join('');
    assert.equal(visible, texts.join(''));
    assert.doesNotMatch(frames.join('\n'), /"type":"thinking"/u);
  });

  it('keeps a Gemini text step whole when its trailing signature carrier is dropped', () => {
    const parts = [{ text: 'OK' }, { text: '', thoughtSignature: 'text-signature-1' }];
    const buffered = decodeGeminiResponse({
      responseId: 'native-text-response', modelVersion: 'gemini-3.5-flash',
      candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
    }, context());
    const output = buffered.responses[0]?.output ?? [];
    assert.equal(output.length, 1);
    assert.equal(output[0]?.type === 'message' && Array.isArray(output[0].content) && output[0].content[0]?.type === 'output_text'
      ? output[0].content[0].text
      : undefined, 'OK');
  });

  it('reads an answer cut off at the output limit, and leaves out its continuation token', () => {
    // Thinking spent a 64-token budget: one empty text part and an opaque resume token.
    const cutOff = { responseId: 'native-cut-off-response', modelVersion: 'gemini-3.5-flash',
      candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'MAX_TOKENS', continuationToken: 'b3BhcXVl' }] };
    const buffered = decodeGeminiResponse(cutOff, context()).responses[0]!;
    assert.equal(buffered.status, 'incomplete');
    assert.equal(JSON.stringify(buffered).includes('b3BhcXVl'), false);
    const decoder = createGeminiStreamDecoder(context());
    const events = [...decoder.decode(cutOff), ...decoder.finish()];
    assert.equal(events.at(-1)?.event.type, 'response.incomplete');
    assert.equal(JSON.stringify(events).includes('b3BhcXVl'), false);
    assert.throws(() => decodeGeminiResponse({ ...cutOff, candidates: [{ ...cutOff.candidates[0]!, continuationToken: 7 }] }, context()),
      /continuationToken must be a string/);
  });

  it('refuses a named thinking budget in both fidelity policies', () => {
    for (const policy of ['strict', 'best_effort'] as const) {
      const report = analyzeGeminiRequest(
        { model: 'gemini-3.5-flash', input: 'hi', reasoning: { mode: 'manual', budgetTokens: 1024 } },
        GEMINI_PROFILE,
        policy,
      );
      assert.equal(report.fidelity, 'unsupported', policy);
      assert.ok(report.issues.some((issue) => issue.path === '$.reasoning.mode'), policy);
    }
  });
});

// A captured Gemini reply (HTTP 200) for a stop sequence that matched the very
// first tokens: the candidate carries no `parts` and no `role` at all.
const EMPTY_CANDIDATE_WIRE = {
  responseId: 'gemini-native',
  modelVersion: 'gemini-3.5-flash',
  candidates: [{ content: {}, finishReason: 'STOP', index: 0 }],
  usageMetadata: { promptTokenCount: 14, thoughtsTokenCount: 193, totalTokenCount: 207 },
};

describe('Gemini empty terminal candidates', () => {

  it('still rejects a response that carries no candidates at all', () => {
    assert.throws(() => decodeGeminiResponse({ ...EMPTY_CANDIDATE_WIRE, candidates: [] }, context()), /no candidates/);
    assert.throws(() => decodeGeminiResponse({ responseId: 'gemini-native', modelVersion: 'gemini-3.5-flash' }, context()), /no candidates/);
  });

  it('rejects a candidate whose content or parts is the wrong shape on both paths', () => {
    const malformed = [
      { content: 'lost text', finishReason: 'STOP', index: 0 },
      { content: [{ text: 'lost text' }], finishReason: 'STOP', index: 0 },
      { content: null, finishReason: 'STOP', index: 0 },
      { content: { parts: { text: 'lost text' } }, finishReason: 'STOP', index: 0 },
      { content: { role: 'model', parts: null }, finishReason: 'STOP', index: 0 },
    ];
    for (const candidate of malformed) {
      const wire = { ...EMPTY_CANDIDATE_WIRE, candidates: [candidate] };
      const label = JSON.stringify(candidate);
      assert.throws(() => decodeGeminiResponse(wire, context()), /expected (object|array)/, label);
      assert.throws(() => createGeminiStreamDecoder(context()).decode(wire), /expected (object|array)/, label);
    }
  });



  it('streams a candidate without parts as an empty terminal turn', () => {
    const decoder = createGeminiStreamDecoder(context());
    const events = [...decoder.decode(EMPTY_CANDIDATE_WIRE), ...decoder.finish()];
    assert.deepEqual(events.map((packet) => packet.event.type), ['response.created', 'response.completed']);
    const terminal = events.at(-1)?.event;
    assert.ok(terminal?.type === 'response.completed');
    assert.deepEqual(terminal.response.output, []);
    assert.deepEqual(terminal.response.termination, { reason: 'stop', nativeReason: 'STOP' });
  });

  it('refuses a stream cut short after a null finish reason', () => {
    const decoder = createGeminiStreamDecoder(context());
    decoder.decode({ ...EMPTY_CANDIDATE_WIRE, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'half' }] }, finishReason: null }] });
    assert.throws(() => decoder.finish(), /before every candidate had a finish reason/);
  });
});

describe('Gemini malformed parts', () => {
  const wire = (parts: unknown[], finishReason?: string) => ({
    ...EMPTY_CANDIDATE_WIRE,
    candidates: [{ index: 0, content: { role: 'model', parts }, ...(finishReason === undefined ? {} : { finishReason }) }],
  });
  const call = (fields: Record<string, unknown>) => ({ functionCall: { name: 'weather', args: {}, ...fields } });

  it('refuses on both paths a part the decoder could only carry by dropping or guessing', () => {
    for (const parts of [
      ...['', 7, null, {}].map((id) => [call({ id })]),
      [call({ id: 'same' }), call({ id: 'same' })],
      [call({ name: '' })],
      [{ functionCall: { args: {} } }],
      [call({ args: [] })],
      [call({ args: 'city=Paris' })],
      [call({ willContinue: true })],
      [{ ...call({ id: 'fc_1' }), thoughtSignature: '' }],
      [{ text: 'a', thought: 'yes' }],
      ...['', 7, null].map((thoughtSignature) => [{ text: 'a', thoughtSignature }]),
    ]) {
      const label = JSON.stringify(parts);
      assert.throws(() => decodeGeminiResponse(wire(parts, 'STOP'), context()), TypeError, label);
      assert.throws(() => createGeminiStreamDecoder(context()).decode(wire(parts, 'STOP')), TypeError, label);
    }
  });

  it('refuses an id a streamed turn already used, and keeps an unnamed call beside named ones', () => {
    const decoder = createGeminiStreamDecoder(context());
    decoder.decode(wire([call({ id: 'same' })]));
    assert.throws(() => decoder.decode(wire([call({ id: 'same' })], 'STOP')), /repeats a function call id/);
    const result = decodeGeminiResponse(wire([call({ id: 'fc_1' }), call({}), call({ id: 'fc_2' })], 'STOP'), context());
    const calls = result.responses[0]!.output.flatMap((item) => item.type === 'function_call' ? [item.callIdSource] : []);
    assert.deepEqual(calls, ['provider', 'router', 'provider']);
  });

  it('refuses streamed content after its candidate finished, but not a content-free carrier', () => {
    const late = createGeminiStreamDecoder(context());
    late.decode(wire([{ text: 'done' }], 'STOP'));
    assert.throws(() => late.decode(wire([{ text: 'late' }])), /continued after its finish reason/);
    const carrier = createGeminiStreamDecoder(context());
    carrier.decode(wire([{ text: 'done' }], 'STOP'));
    carrier.decode(wire([{ text: '', thoughtSignature: 'c2ln' }]));
    assert.equal(carrier.finish().at(-1)?.event.type, 'response.completed');
  });
});

describe('Gemini finish reasons', () => {
  const wire = (finishReason: string) => ({
    ...EMPTY_CANDIDATE_WIRE,
    candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'partial' }] }, finishReason }],
  });
  const expected: Record<string, { reason: string; status: string; event: string; chat: string }> = {
    IMAGE_SAFETY: { reason: 'content_filter', status: 'incomplete', event: 'response.incomplete', chat: 'content_filter' },
    IMAGE_PROHIBITED_CONTENT: { reason: 'content_filter', status: 'incomplete', event: 'response.incomplete', chat: 'content_filter' },
    IMAGE_RECITATION: { reason: 'content_filter', status: 'incomplete', event: 'response.incomplete', chat: 'content_filter' },
    LANGUAGE: { reason: 'content_filter', status: 'incomplete', event: 'response.incomplete', chat: 'content_filter' },
    OTHER: { reason: 'error', status: 'failed', event: 'response.failed', chat: 'error' },
    MISSING_THOUGHT_SIGNATURE: { reason: 'error', status: 'failed', event: 'response.failed', chat: 'error' },
    MALFORMED_RESPONSE: { reason: 'error', status: 'failed', event: 'response.failed', chat: 'error' },
    UNEXPECTED_TOOL_CALL: { reason: 'error', status: 'failed', event: 'response.failed', chat: 'error' },
    TOO_MANY_TOOL_CALLS: { reason: 'error', status: 'failed', event: 'response.failed', chat: 'error' },
    NO_IMAGE: { reason: 'error', status: 'failed', event: 'response.failed', chat: 'error' },
    IMAGE_OTHER: { reason: 'error', status: 'failed', event: 'response.failed', chat: 'error' },
    FINISH_REASON_UNSPECIFIED: { reason: 'error', status: 'failed', event: 'response.failed', chat: 'error' },
    ESCALATION: { reason: 'error', status: 'failed', event: 'response.failed', chat: 'error' },
  };

  it('never reports a filtered or failed Gemini turn as a stop, on either path', () => {
    for (const [nativeReason, want] of Object.entries(expected)) {
      const buffered = decodeGeminiResponse(wire(nativeReason), context());
      const response = buffered.responses[0];
      assert.ok(response, nativeReason);
      assert.deepEqual(response.termination, { reason: want.reason, nativeReason }, nativeReason);
      assert.equal(response.status, want.status, nativeReason);
      assert.equal(encodeChatSdkResponse(buffered).finishReason, want.chat, nativeReason);

      const decoder = createGeminiStreamDecoder(context());
      const terminal = [...decoder.decode(wire(nativeReason)), ...decoder.finish()].at(-1)?.event;
      assert.equal(terminal?.type, want.event, nativeReason);
      assert.ok(terminal !== undefined && 'response' in terminal);
      assert.deepEqual(terminal.response.termination, response.termination, nativeReason);
    }
  });

});

describe('Gemini function response ids', () => {
  const signed = [{ type: 'google.thought_signature', signature: 'c2ln', encoding: 'base64' }] as const;
  const responses = (input: Parameters<typeof analyzeGeminiRequest>[0]['input']) => {
    const request = { model: 'gemini-3.8-flash', input };
    const report = analyzeGeminiRequest(request, GEMINI_PROFILE, 'strict');
    assert.equal(report.fidelity === 'unsupported', false, JSON.stringify(report.issues));
    const wire = encodeGeminiRequest(request, providerEgressContext(GEMINI_PROFILE, 'https://example.invalid', undefined, fidelityDecision(GEMINI_PROFILE, report, 'strict')));
    return (wire['contents'] as { role: string; parts: { functionResponse?: unknown }[] }[])
      .filter((content) => content.role === 'user')
      .flatMap((content) => content.parts.flatMap((part) => part.functionResponse === undefined ? [] : [part.functionResponse]));
  };

  it('answers each call Gemini named by its id, so parallel calls to one function stay matched', () => {
    assert.deepEqual(responses([
      { type: 'message', role: 'user', content: 'weather in two cities' },
      { type: 'function_call', assistantMessageId: 'msg_1', callId: 'fc_paris', callIdSource: 'provider', name: 'weather', arguments: '{"city":"Paris"}', providerState: signed },
      { type: 'function_call', assistantMessageId: 'msg_1', callId: 'fc_rome', callIdSource: 'provider', name: 'weather', arguments: '{"city":"Rome"}' },
      { type: 'function_call_output', callId: 'fc_rome', output: '18C' },
      { type: 'function_call_output', callId: 'fc_paris', output: '22C' },
    ]), [
      { id: 'fc_rome', name: 'weather', response: { result: '18C' } },
      { id: 'fc_paris', name: 'weather', response: { result: '22C' } },
    ]);
  });

  it('sends no id for a call the router named, and keeps a Gemini client choosing to omit it', () => {
    assert.deepEqual(responses([
      { type: 'message', role: 'user', content: 'weather' },
      { type: 'function_call', assistantMessageId: 'msg_1', callId: 'call_router', callIdSource: 'router', name: 'weather', arguments: '{}', providerState: signed },
      { type: 'function_call', assistantMessageId: 'msg_1', callId: 'fc_native', callIdSource: 'provider', name: 'weather', arguments: '{}' },
      { type: 'function_call_output', callId: 'call_router', output: 'a' },
      { type: 'function_call_output', callId: 'fc_native', output: 'b', extensions: { 'google.gemini': { functionResponseIdPresent: false } } },
    ]), [
      { name: 'weather', response: { result: 'a' } },
      { name: 'weather', response: { result: 'b' } },
    ]);
  });
});

describe('Gemini custom tools', () => {
  const patch = '*** Begin Patch\n+"x" \\ ✓\n*** End Patch\n';
  const customContext = (): ProviderIngressContext => ({ ...context(), customToolNames: new Set(['apply_patch']) });
  const call = (args: unknown) => ({
    responseId: 'gemini-native', modelVersion: 'gemini-3.8-flash',
    candidates: [{ index: 0, content: { role: 'model', parts: [{ functionCall: { name: 'apply_patch', args }, thoughtSignature: 'c2ln' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  });
  // Only the compiled request contract carries a custom tool.
  const v2 = { requestContract: 'google.generate-content.request.v2' } as const;
  const egress = (request: Parameters<typeof analyzeGeminiRequest>[0], policy: 'strict' | 'best_effort') => {
    const report = analyzeGeminiRequest(request, GEMINI_PROFILE, policy, v2);
    return { report, wire: () => encodeGeminiRequest(request, providerEgressContext(GEMINI_PROFILE, 'https://example.invalid', undefined, fidelityDecision(GEMINI_PROFILE, report, policy)), v2) };
  };



  it('streams a declared custom tool call as its input, once', () => {
    const decoder = createGeminiStreamDecoder(customContext());
    const events = [...decoder.decode(call({ input: patch })), ...decoder.finish()].map(({ event }) => event);
    const deltas = events.flatMap((event) => event.type === 'response.custom_tool_call_input.delta' ? [event.delta] : []);
    assert.deepEqual(deltas, [patch]);
    const done = events.find((event) => event.type === 'response.output_item.done');
    assert.ok(done !== undefined && 'item' in done);
    assert.equal(done.item.type, 'custom_tool_call');
    assert.equal(done.item.type === 'custom_tool_call' ? done.item.input : undefined, patch);
    const completed = events.find((event) => event.type === 'response.completed');
    assert.equal(completed?.type === 'response.completed' ? completed.response.termination?.reason : undefined, 'tool_calls');
  });

  it('refuses a custom tool call whose args are not a single string', () => {
    for (const args of [{ input: 3 }, { input: patch, extra: true }, {}]) {
      assert.throws(() => decodeGeminiResponse(call(args), customContext()), /custom tool apply_patch call args are not a single string/u, JSON.stringify(args));
      assert.throws(() => createGeminiStreamDecoder(customContext()).decode(call(args)), /not a single string/u, JSON.stringify(args));
    }
  });

  it('replays a custom tool turn behind the placeholder at best effort, and refuses it under strict', () => {
    const request = {
      model: 'gemini-3.8-flash',
      tools: [{ type: 'custom' as const, name: 'apply_patch' }],
      input: [
        { type: 'message' as const, role: 'user' as const, content: 'patch it' },
        { type: 'custom_tool_call' as const, assistantMessageId: 'msg_1', callId: 'call_1', callIdSource: 'router' as const, name: 'apply_patch', input: patch },
        { type: 'custom_tool_call_output' as const, callId: 'call_1', output: 'Done' },
      ],
    };
    const bestEffort = egress(request, 'best_effort');
    const substituted = bestEffort.report.degradations?.find((entry) => entry.code === 'provider.degradation.google.thought_signature_substituted');
    assert.match(substituted?.reason ?? '', /custom tool call's signature is dropped/u, JSON.stringify(bestEffort.report));
    assert.doesNotMatch(substituted?.reason ?? '', /nobody still holds/u);
    assert.deepEqual(bestEffort.wire()['contents'], [
      { role: 'user', parts: [{ text: 'patch it' }] },
      { role: 'model', parts: [{ functionCall: { name: 'apply_patch', args: { input: patch } }, thoughtSignature: btoa('skip_thought_signature_validator') }] },
      { role: 'user', parts: [{ functionResponse: { name: 'apply_patch', response: { result: 'Done' } } }] },
    ]);
    const strict = egress(request, 'strict').report;
    assert.ok(strict.issues.some((issue) => issue.code === 'provider.fidelity.google.thought_signature_replay' && issue.path === '$.input[1]'), JSON.stringify(strict.issues));
    const { report } = egress({ ...request, input: request.input.slice(0, 1), instructions: request.input.slice(1) }, 'best_effort');
    assert.deepEqual(report.degradations?.map((entry) => entry.code), bestEffort.report.degradations?.map((entry) => entry.code));
  });

  it('refuses each tool that repeats a custom tool\'s name, and sends two functions that share one', () => {
    const fn = (name: string) => ({ type: 'function' as const, name, parameters: { type: 'object', properties: {} } });
    const custom = (name: string) => ({ type: 'custom' as const, name });
    const report = (...tools: readonly (ReturnType<typeof fn> | ReturnType<typeof custom>)[]) =>
      egress({ model: 'gemini-3.8-flash', input: 'patch it', tools }, 'best_effort').report;
    for (const [tools, indexes] of [
      [[fn('apply_patch'), custom('apply_patch')], [1]],
      [[custom('apply_patch'), fn('apply_patch')], [1]],
      [[custom('apply_patch'), fn('shell'), fn('shell'), fn('apply_patch'), custom('apply_patch')], [3, 4]],
    ] as const) assert.deepEqual(report(...tools).issues, indexes.map((index) => ({ path: `$.tools[${index}].name`, feature: 'tool name declared twice', fidelity: 'unsupported' })));
    assert.deepEqual(report(fn('shell'), fn('shell')).issues, []);
    assert.deepEqual(report(fn('shell'), fn('shell'), custom('apply_patch')).issues, []);
  });

  it('refuses a custom tool and a custom tool choice under v1 at both fidelities, and an earlier custom call under strict', () => {
    const request = {
      model: 'gemini-3.8-flash',
      tools: [{ type: 'custom' as const, name: 'apply_patch' }],
      toolChoice: { type: 'custom' as const, name: 'apply_patch' },
      input: [
        { type: 'message' as const, role: 'user' as const, content: 'patch it' },
        { type: 'custom_tool_call' as const, assistantMessageId: 'msg_1', callId: 'call_1', callIdSource: 'router' as const, name: 'apply_patch', input: patch },
        { type: 'custom_tool_call_output' as const, callId: 'call_1', output: 'Done' },
      ],
    };
    for (const policy of ['strict', 'best_effort'] as const) {
      const report = analyzeGeminiRequest(request, GEMINI_PROFILE, policy);
      assert.equal(report.fidelity, 'unsupported', policy);
      const paths = report.issues.map((issue) => issue.path);
      // Best effort sends an earlier call as text, but never leaves out a tool the caller offers.
      for (const path of ['$.tools[0]', ...(policy === 'strict' ? ['$.input[1]'] : [])]) assert.ok(paths.includes(path), `${policy} ${path}: ${JSON.stringify(paths)}`);
      assert.ok(report.issues.some((issue) => issue.code === 'provider.fidelity.google.function_tool_required'), policy);
      assert.ok(!report.degradations?.some((entry) => entry.code === 'provider.degradation.google.thought_signature_substituted'), policy);
    }
  });

});
