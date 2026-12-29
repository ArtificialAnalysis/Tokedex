import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { CanonicalResponse, ModelInvocationResult, ModelStreamEvent, ProviderIngressContext, ProviderProfile } from '@tokedex/core/ir';
import { ANTHROPIC_MESSAGES_PROFILE } from '../anthropic/provider/profile.js';
import { decodeAnthropicResponse } from '../anthropic/provider/decode-response.js';
import { createAnthropicStreamDecoder } from '../anthropic/provider/stream-decoder.js';
import { createAnthropicPublicStreamProjector } from '../anthropic/public-canonical.js';
import { encodeCompiledAnthropicResponse } from '../anthropic/native/encode-response.js';
import { COHERE_PROFILE, createCohereStreamDecoder, decodeCohereResponse } from '../cohere/canonical.js';
import { OPENAI_CHAT_PROFILE } from '../openai-chat/provider/profile.js';
import { decodeOpenAiChatResponse } from '../openai-chat/provider/decode-response.js';
import { createOpenAiChatStreamDecoder } from '../openai-chat/provider/stream-decoder.js';
import { createOpenAiChatPublicStreamProjector, encodeOpenAiChatPublicResponse } from '../openai-chat/public-canonical.js';
import { BEDROCK_CONVERSE_PROFILE, createConverseStreamDecoder, decodeConverseResponse } from '../bedrock-converse/canonical.js';
import { createGoogleGenerateContentPublicStreamProjector, encodeCompiledGoogleGenerateContentResponse } from '../google/compiled-native.js';
import { decodeGeminiResponse } from '../google/provider/decode-response.js';
import { GEMINI_PROFILE } from '../google/provider/profile.js';
import { createGeminiStreamDecoder } from '../google/provider/stream-decoder.js';
import { decodeResponsesResponse } from '../responses/provider/decode-response.js';
import { OPENAI_RESPONSES_PROFILE } from '../responses/provider/profile.js';
import { createResponsesStreamDecoder } from '../responses/provider/stream-decoder.js';
import { encodeCanonicalResponsesEvent } from '../responses/public/encode-event.js';
import { answerReport, unknownEventType } from './answer-report.js';

const MODEL = 'fixture-model';
const context = (profile: ProviderProfile): ProviderIngressContext => ({ profile, publicResponseIdFor: () => 'resp_public', requestModel: MODEL });

/** What the report says to a client of `client` about an answer from `provider`. */
function told(client: string, provider: string, responses: readonly CanonicalResponse[], unknownEvents: readonly string[] = []) {
  return answerReport({
    clientDialectId: client, providerDialectId: provider, responses, unknownEvents,
    usageReported: responses.some((response) => response.usage != null),
  });
}
const codes = (...args: Parameters<typeof told>) => {
  const { losses, notes } = told(...args);
  return [...losses, ...notes].map(({ code }) => code?.split('.').at(-1));
};
const terminalOf = (events: readonly ModelStreamEvent[]): CanonicalResponse => {
  const terminal = events.map((entry) => entry.event).find((event) => event.type === 'response.completed' || event.type === 'response.incomplete');
  assert.ok(terminal !== undefined && 'response' in terminal, JSON.stringify(events.at(-1)));
  return terminal.response;
};
const textOf = (response: CanonicalResponse) => response.output.flatMap((item) => (item.type === 'message' && Array.isArray(item.content) ? item.content : [])).map((part) => (part.type === 'output_text' ? part.text : '')).join('');
const dataOf = (frames: readonly string[]) => frames.map((frame) => /^data: (.*)$/mu.exec(frame)?.[1]).filter((data): data is string => data !== undefined && data !== '[DONE]').map((data) => JSON.parse(data) as Record<string, unknown>);

describe('Claude answers nobody has described', () => {
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'text', text: 'Hi.' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 } };
  const buffered = (change: object) => decodeAnthropicResponse({ ...message, ...change }, context(ANTHROPIC_MESSAGES_PROFILE));
  const stream = (start: object, delta: object, unknown?: { readonly type: string; readonly note?: string; readonly index?: number }) => {
    const decoder = createAnthropicStreamDecoder(context(ANTHROPIC_MESSAGES_PROFILE));
    return [
      ...(unknown === undefined ? [] : [unknown]),
      { type: 'message_start', message: { ...message, content: [], stop_reason: null, ...start } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi.' } },
      ...(unknown === undefined ? [] : [unknown]),
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 }, ...delta },
      { type: 'message_stop' },
    ].flatMap((event) => decoder.decode(event.type, event));
  };
  const publicStream = (events: readonly ModelStreamEvent[]) => {
    const projector = createAnthropicPublicStreamProjector();
    return dataOf(events.flatMap((event) => projector.project(event)));
  };

  it('serves an unknown stop reason, unchanged to a Messages client and named to every other', () => {
    const whole = buffered({ stop_reason: 'fixture_reason' });
    const events = stream({}, { delta: { stop_reason: 'fixture_reason', stop_sequence: null } });
    for (const response of [whole.responses[0]!, terminalOf(events)]) {
      assert.equal(response.status, 'completed');
      assert.deepEqual(response.termination, { reason: 'unknown', nativeReason: 'fixture_reason' });
      assert.deepEqual(codes('anthropic.messages', 'anthropic.messages', [response]), []);
      const { losses: [loss], notes } = told('openai.chat-completions', 'anthropic.messages', [response]);
      assert.deepEqual(notes, []);
      assert.equal(loss?.code, 'provider.degradation.answer.stop_reason_replaced');
      assert.match(loss.source, /fixture_reason/u);
    }
    assert.equal(encodeCompiledAnthropicResponse(whole, { id: 'msg_public', model: MODEL }).stop_reason, 'fixture_reason');
    assert.deepEqual(publicStream(events).find((event) => event['type'] === 'message_delta')?.['delta'], { stop_reason: 'fixture_reason', stop_sequence: null });
  });

  it('serves an answer without usage as unknown usage, which Messages can only write as zero', () => {
    for (const usage of [undefined, null, {}]) {
      const whole = buffered({ usage });
      const events = stream({ usage }, { usage });
      for (const response of [whole.responses[0]!, terminalOf(events)]) {
        assert.equal(response.usage, undefined);
        for (const client of ['anthropic.messages', 'openai.chat-completions', 'openai.responses']) assert.deepEqual(codes(client, 'anthropic.messages', [response]), ['usage_unknown'], client);
      }
      assert.deepEqual(encodeCompiledAnthropicResponse(whole, { id: 'msg_public', model: MODEL }).usage, { input_tokens: 0, output_tokens: 0 });
      assert.deepEqual(publicStream(events).find((event) => event['type'] === 'message_delta')?.['usage'], { input_tokens: 0, output_tokens: 0 });
    }
  });

  it('never takes the counts a stream starts with for its final usage', () => {
    assert.equal(terminalOf(stream({}, { usage: undefined })).usage, undefined);
  });

  it('refuses half a usage report, buffered and streamed', () => {
    assert.throws(() => buffered({ usage: { input_tokens: 3 } }), TypeError);
    for (const [start, end] of [
      [undefined, { output_tokens: 2 }],
      [{ output_tokens: 1 }, { output_tokens: 2 }],
      [{ input_tokens: 3 }, { input_tokens: 3 }],
      // What the turn had used when it began is not what it used.
      [{ input_tokens: 3, output_tokens: 1 }, { input_tokens: 3 }],
    ]) assert.throws(() => stream({ usage: start }, { usage: end }), TypeError, JSON.stringify([start, end]));
  });

  it('judges the counts of a stream once the last of them is in', () => {
    for (const [start, end] of [
      [{ input_tokens: 3 }, { output_tokens: 2 }],
      [{ input_tokens: 3, output_tokens: null }, { input_tokens: null, output_tokens: 2 }],
      [{ output_tokens: 1 }, { input_tokens: 3, output_tokens: 2 }],
      [{}, { input_tokens: 3, output_tokens: 2 }],
    ]) {
      const { usage } = terminalOf(stream({ usage: start }, { usage: end }));
      assert.deepEqual([usage?.inputTokens, usage?.outputTokens], [3, 2], JSON.stringify([start, end]));
    }
    assert.equal(terminalOf(stream({ usage: { input_tokens: 3 } }, { usage: undefined })).usage, undefined);
    for (const count of [-1, 1.5, '3']) assert.throws(() => stream({ usage: { input_tokens: count } }, {}), TypeError, String(count));
  });

  it('leaves an unknown event out for every client and names it', () => {
    const events = stream({}, {}, { type: 'fixture.event', note: 'x' });
    assert.deepEqual(events.flatMap(({ event }) => unknownEventType(event) ?? []), ['fixture.event', 'fixture.event']);
    assert.deepEqual(publicStream(events).map((event) => event['type']), [
      'message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop',
    ]);
    const opaque = events.find(({ event }) => event.type === 'opaque')!;
    assert.deepEqual(encodeCanonicalResponsesEvent(opaque, { dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'sse', fidelityPolicy: 'best_effort', apiVersion: '2026-08-01' }), []);
    for (const client of ['openai.responses', 'anthropic.messages']) assert.deepEqual(codes(client, 'anthropic.messages', [terminalOf(events)], ['fixture.event', 'fixture.event']), ['unknown_events'], client);
    assert.throws(() => stream({}, {}, { type: 'content_block_fixture', index: 0 }), TypeError);
  });
});

describe('Converse answers nobody has described', () => {
  it('serves missing usage as unknown and reports an unknown event', () => {
    const whole = decodeConverseResponse({ output: { message: { role: 'assistant', content: [{ text: 'Hi.' }] } }, stopReason: 'fixture_reason', usage: null }, context(BEDROCK_CONVERSE_PROFILE));
    const decoder = createConverseStreamDecoder(context(BEDROCK_CONVERSE_PROFILE));
    const events = [
      ...([
        ['fixtureEvent', {}],
        ['messageStart', { role: 'assistant' }],
        ['contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Hi.' } }],
        ['contentBlockStop', { contentBlockIndex: 0 }],
        ['messageStop', { stopReason: 'fixture_reason' }],
        ['metadata', { metrics: { latencyMs: 1 } }],
      ] as const).flatMap(([type, payload]) => decoder.decode(type, payload)),
      ...decoder.finish(),
    ];
    assert.deepEqual(events.flatMap(({ event }) => unknownEventType(event) ?? []), ['fixtureEvent']);
    for (const response of [whole.responses[0]!, terminalOf(events)]) {
      assert.equal(response.usage, undefined);
      assert.deepEqual(codes('openai.chat-completions', 'bedrock.converse', [response]), ['stop_reason_replaced', 'usage_unknown']);
    }
  });
});

describe('Chat answers nobody has described', () => {
  const chunk = (delta: object, finish: string | null = null) => ({ id: 'native', object: 'chat.completion.chunk', created: 1, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] });
  const streamed = (frames: readonly object[]) => {
    const decoder = createOpenAiChatStreamDecoder(context(OPENAI_CHAT_PROFILE));
    return [...frames.flatMap((frame) => decoder.decode(frame)), ...decoder.finish()];
  };

  it('leaves an unknown event out for every client and names it', () => {
    const early = { type: 'fixture.start', note: 'x' };
    const late = { object: 'fixture.progress', percent: 50 };
    const events = streamed([early, chunk({ role: 'assistant', content: 'Hi.' }), late, chunk({}, 'stop'), { id: 'native', object: 'chat.completion.chunk', usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }]);
    assert.deepEqual(events.flatMap(({ event }) => unknownEventType(event) ?? []), ['fixture.start', 'fixture.progress']);
    const projector = createOpenAiChatPublicStreamProjector({ id: 'c', created: 1, model: MODEL });
    const frames = dataOf(events.flatMap((event) => projector.project(event)));
    assert.deepEqual(frames.filter((frame) => frame['choices'] === undefined), []);
    for (const client of ['anthropic.messages', 'openai.chat-completions']) assert.deepEqual(codes(client, 'openai.chat-completions', [terminalOf(events)], ['fixture.start']), ['unknown_events'], client);
  });

  it('refuses an unknown event that carries content', () => {
    assert.throws(() => streamed([chunk({ role: 'assistant' }), { type: 'fixture.text.delta', delta: 'Hi.' }]), /fixture\.text\.delta/u);
  });
});

it('tells no client to run a tool it is not given', () => {
  const chat = (finish: string) => decodeOpenAiChatResponse({ id: 'native', object: 'chat.completion', created: 1, model: MODEL, choices: [{ index: 0, message: { role: 'assistant', content: 'Hi.' }, finish_reason: finish }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }, context(OPENAI_CHAT_PROFILE));
  const answers = [
    ['openai.chat-completions', chat('tool_calls')],
    ['openai.chat-completions', chat('function_call')],
    ['bedrock.converse', decodeConverseResponse({ output: { message: { role: 'assistant', content: [{ text: 'Hi.' }] } }, stopReason: 'tool_use', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } }, context(BEDROCK_CONVERSE_PROFILE))],
    ['cohere.chat', decodeCohereResponse({ id: 'native', message: { role: 'assistant', content: [{ type: 'text', text: 'Hi.' }] }, finish_reason: 'TOOL_CALL', usage: { tokens: { input_tokens: 3, output_tokens: 2 } } }, context(COHERE_PROFILE))],
  ] as const;
  for (const [provider, whole] of answers) {
    // The engine leaves the provider's own word out for a client of another API.
    const shown = { ...whole, responses: whole.responses.map((response) => ({ ...response, termination: { reason: response.termination!.reason } })) };
    assert.equal(encodeCompiledAnthropicResponse(shown, { id: 'msg_public', model: MODEL }).stop_reason, 'end_turn', provider);
    assert.equal(encodeOpenAiChatPublicResponse(shown, { id: 'c', created: 1, model: MODEL }).choices[0]?.finish_reason, 'stop', provider);
    for (const client of ['anthropic.messages', 'openai.chat-completions']) assert.deepEqual(codes(client, provider, whole.responses), ['stop_reason_replaced'], `${client} on ${provider}`);
  }
});

describe('Cohere answers nobody has described', () => {
  it('leaves an unknown event out of the answer and reports it', () => {
    const decoder = createCohereStreamDecoder(context(COHERE_PROFILE));
    const events = [
      ...([
        { type: 'fixture-event' },
        { type: 'message-start', id: 'native', delta: { message: { role: 'assistant' } } },
        { type: 'content-start', index: 0, delta: { message: { content: { type: 'text', text: '' } } } },
        { type: 'content-delta', index: 0, delta: { message: { content: { text: 'Hi.' } } } },
        { type: 'fixture-event', note: 'x' },
        { type: 'content-end', index: 0 },
        { type: 'message-end', delta: { finish_reason: 'COMPLETE' } },
      ] satisfies readonly Record<string, unknown>[]).flatMap((event) => decoder.decode(event)),
      ...decoder.finish(),
    ];
    const response = terminalOf(events);
    assert.deepEqual(textOf(response), 'Hi.');
    assert.deepEqual(events.flatMap(({ event }) => unknownEventType(event) ?? []), ['fixture-event', 'fixture-event']);
    assert.deepEqual(codes('openai.chat-completions', 'cohere.chat', [response], ['fixture-event']), ['usage_unknown', 'unknown_events']);
  });
});

describe('Responses answers nobody has described', () => {
  it('reports an unknown event to every client but a Responses one, which reads it whole', () => {
    const response: CanonicalResponse = { id: 'r', object: 'response', provider: 'fixture', model: MODEL, createdAt: 1, status: 'completed', output: [], termination: { reason: 'stop' }, usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } };
    assert.deepEqual(codes('openai.responses', 'openai.responses', [response], ['response.fixture']), []);
    assert.deepEqual(codes('openai.chat-completions', 'openai.responses', [response], ['response.fixture']), ['unknown_events']);
  });

  it('refuses to leave out an unknown event that carries content', () => {
    const event = (nativeType: string): ModelStreamEvent => ({ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'opaque', sequenceNumber: 1, responseId: 'r', dialect: 'openai.responses', nativeType, data: { type: nativeType } } });
    for (const project of [createAnthropicPublicStreamProjector(), createOpenAiChatPublicStreamProjector({ id: 'c', created: 1, model: MODEL })].map((projector) => projector.project.bind(projector))) {
      const response: CanonicalResponse = { id: 'r', object: 'response', provider: 'fixture', model: MODEL, createdAt: 1, status: 'in_progress', output: [] };
      project({ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.created', sequenceNumber: 0, responseId: 'r', response } });
      assert.deepEqual(project(event('response.fixture')), []);
      assert.throws(() => project(event('response.fixture.delta')), /response\.fixture\.delta/u);
    }
  });
});

describe('Gemini answers nobody has described', () => {
  const answer = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hi.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 }, modelVersion: MODEL, responseId: 'native' };
  const withParts = (...parts: readonly object[]) => ({ ...answer, candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }] });
  const streamed = (frames: readonly unknown[]) => {
    const decoder = createGeminiStreamDecoder(context(GEMINI_PROFILE));
    return [...frames.flatMap((frame) => decoder.decode(frame)), ...decoder.finish()];
  };
  const publicParts = (events: readonly ModelStreamEvent[]) => {
    const projector = createGoogleGenerateContentPublicStreamProjector();
    return dataOf(events.flatMap((event) => projector.project(event))).flatMap((frame) => (frame['candidates'] as readonly { content?: { parts?: unknown[] } }[])[0]?.content?.parts ?? []);
  };
  const result = (response: CanonicalResponse): ModelInvocationResult => ({ responses: [response], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] });

  it('streams media to a Gemini client', () => {
    const media = [{ inlineData: { mimeType: 'image/png', data: 'aW1n' } }, { fileData: { mimeType: 'video/mp4', fileUri: 'https://example.test/clip' } }];
    assert.deepEqual(encodeCompiledGoogleGenerateContentResponse(decodeGeminiResponse(withParts(...media), context(GEMINI_PROFILE))), withParts(...media));
    assert.deepEqual(publicParts(streamed([withParts(...media)])), media);
  });

  it('still refuses a part that holds nothing else, and a documented member out of place', () => {
    for (const part of [{ x_part: { added: true } }, { text: 'Hi.', videoMetadata: {} }, { functionCall: { name: 'lookup', args: {}, willContinue: true } }]) {
      assert.throws(() => decodeGeminiResponse(withParts(part), context(GEMINI_PROFILE)), TypeError, JSON.stringify(part));
      assert.throws(() => streamed([withParts(part)]), TypeError, JSON.stringify(part));
    }
  });

  it('serves missing, null and empty usage as unknown, and reports it to every client', () => {
    for (const usageMetadata of [undefined, null, {}]) {
      const wire = { ...answer, usageMetadata };
      const whole = decodeGeminiResponse(wire, context(GEMINI_PROFILE));
      const events = streamed([wire]);
      for (const response of [whole.responses[0]!, terminalOf(events)]) {
        assert.equal(response.usage, undefined);
        assert.ok(codes('google.generate-content', 'google.generate-content', [response]).includes('usage_unknown'));
        assert.equal(encodeCompiledGoogleGenerateContentResponse(result(response)).usageMetadata, undefined);
      }
    }
  });

  it('keeps OTHER for an answer that names no reason', () => {
    const response: CanonicalResponse = { id: 'r', object: 'response', provider: 'fixture', model: MODEL, createdAt: 1, status: 'completed', output: [], termination: { reason: 'unknown' } };
    assert.equal((encodeCompiledGoogleGenerateContentResponse(result(response)).candidates as readonly Record<string, unknown>[])[0]?.['finishReason'], 'OTHER');
  });
});

describe('members nobody has named', () => {
  const extra = { x_new: { added: true } };
  const SAID = { text: 'Hi.' };
  const collect = (decode: (event: Record<string, unknown>) => readonly ModelStreamEvent[], finish: () => readonly ModelStreamEvent[], events: readonly Record<string, unknown>[]) => terminalOf([...events.flatMap(decode), ...finish()]);
  /** Each API's answer, whole and streamed, with a member nobody has named on every object, and where those inside what the model said are. */
  const ANSWERS: Readonly<Record<string, { readonly whole: () => CanonicalResponse; readonly streamed: () => CanonicalResponse; readonly paths: readonly string[] }>> = {
    'openai.chat-completions': {
      whole: () => decodeOpenAiChatResponse({ id: 'native', object: 'chat.completion', created: 1, model: MODEL, ...extra, usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, ...extra },
        choices: [{ index: 0, finish_reason: 'tool_calls', ...extra, message: { role: 'assistant', content: 'Hi.', ...extra, tool_calls: [{ id: 'call_1', type: 'function', ...extra, function: { name: 'lookup', arguments: '{}', ...extra } }] } }] }, context(OPENAI_CHAT_PROFILE)).responses[0]!,
      streamed: () => {
        const decoder = createOpenAiChatStreamDecoder(context(OPENAI_CHAT_PROFILE));
        const chunk = (choice: object) => ({ id: 'native', object: 'chat.completion.chunk', created: 1, model: MODEL, ...extra, choices: [{ index: 0, finish_reason: null, ...extra, ...choice }] });
        return collect((event) => decoder.decode(event), () => decoder.finish(), [
          chunk({ delta: { role: 'assistant', content: 'Hi.', ...extra } }),
          chunk({ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', ...extra, function: { name: 'lookup', arguments: '{}', ...extra } }] } }),
          { ...chunk({ delta: {}, finish_reason: 'tool_calls' }), usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, ...extra } },
        ]);
      },
      paths: ['$.choices[*].message', '$.choices[*].message.tool_calls[*]', '$.choices[*].message.tool_calls[*].function'],
    },
    'anthropic.messages': {
      whole: () => decodeAnthropicResponse({ id: 'msg_1', type: 'message', role: 'assistant', model: MODEL, ...extra, content: [{ type: 'text', ...SAID, ...extra }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2, ...extra } }, context(ANTHROPIC_MESSAGES_PROFILE)).responses[0]!,
      streamed: () => {
        const decoder = createAnthropicStreamDecoder(context(ANTHROPIC_MESSAGES_PROFILE));
        return collect((event) => decoder.decode(String(event['type']), event), () => [], [
          { type: 'message_start', ...extra, message: { id: 'msg_1', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 1, ...extra }, ...extra } },
          { type: 'content_block_start', index: 0, ...extra, content_block: { type: 'text', text: '', ...extra } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', ...SAID, ...extra } },
          { type: 'content_block_stop', index: 0, ...extra },
          { type: 'message_delta', ...extra, delta: { stop_reason: 'end_turn', stop_sequence: null, ...extra }, usage: { output_tokens: 2, ...extra } },
          { type: 'message_stop', ...extra },
        ]);
      },
      paths: ['$.content[*]'],
    },
    'openai.responses': {
      whole: () => decodeResponsesResponse(RESPONSE(), context(OPENAI_RESPONSES_PROFILE)).responses[0]!,
      streamed: () => {
        const decoder = createResponsesStreamDecoder(context(OPENAI_RESPONSES_PROFILE));
        const at = { item_id: 'msg_1', output_index: 0, content_index: 0, ...extra };
        const [item] = RESPONSE().output;
        const events = [
          { type: 'response.created', response: { ...RESPONSE(), status: 'in_progress', output: [] } },
          { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
          { type: 'response.content_part.added', ...at, part: { type: 'output_text', text: '', annotations: [] } },
          { type: 'response.output_text.delta', ...at, delta: 'Hi.', logprobs: [] },
          { type: 'response.output_text.done', ...at, text: 'Hi.', logprobs: [] },
          { type: 'response.content_part.done', ...at, part: item!.content[0] },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: RESPONSE() },
        ].map((event, sequence_number) => ({ ...event, sequence_number }));
        return collect((event) => decoder.decode(event), () => decoder.finish(), events);
      },
      paths: ['$.output[*]', '$.output[*].content[*]'],
    },
    'cohere.chat': {
      whole: () => decodeCohereResponse({ id: 'native', ...extra, message: { role: 'assistant', content: [{ type: 'text', ...SAID, ...extra }], ...extra }, finish_reason: 'COMPLETE', usage: { tokens: { input_tokens: 3, output_tokens: 2, ...extra }, ...extra } }, context(COHERE_PROFILE)).responses[0]!,
      streamed: () => {
        const decoder = createCohereStreamDecoder(context(COHERE_PROFILE));
        return collect((event) => decoder.decode(event), () => decoder.finish(), [
          { type: 'message-start', id: 'native', ...extra, delta: { ...extra, message: { role: 'assistant', ...extra } } },
          { type: 'content-start', index: 0, delta: { message: { content: { type: 'text', text: '', ...extra } } } },
          { type: 'content-delta', index: 0, delta: { message: { content: { ...SAID, ...extra } } } },
          { type: 'content-end', index: 0, ...extra },
          { type: 'message-end', delta: { finish_reason: 'COMPLETE', usage: { tokens: { input_tokens: 3, output_tokens: 2 } }, ...extra } },
        ]);
      },
      paths: ['$.message', '$.message.content[*]'],
    },
    'bedrock.converse': {
      whole: () => decodeConverseResponse({ ...extra, output: { message: { role: 'assistant', ...extra, content: [{ toolUse: { toolUseId: 'call_1', name: 'lookup', input: {}, ...extra } }] } }, stopReason: 'tool_use', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, ...extra } }, context(BEDROCK_CONVERSE_PROFILE)).responses[0]!,
      streamed: () => {
        const decoder = createConverseStreamDecoder(context(BEDROCK_CONVERSE_PROFILE));
        return collect(({ type, ...event }) => decoder.decode(String(type), event), () => decoder.finish(), [
          { type: 'messageStart', role: 'assistant', ...extra },
          { type: 'contentBlockStart', contentBlockIndex: 0, ...extra, start: { toolUse: { toolUseId: 'call_1', name: 'lookup', ...extra } } },
          { type: 'contentBlockDelta', contentBlockIndex: 0, delta: { toolUse: { input: '{}', ...extra } } },
          { type: 'contentBlockStop', contentBlockIndex: 0 },
          { type: 'messageStop', stopReason: 'tool_use', ...extra },
          { type: 'metadata', metrics: { latencyMs: 1, ...extra }, usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, ...extra } },
        ]);
      },
      // A streamed answer has no message to hold one.
      paths: ['$.output.message.content[*].toolUse'],
    },
    'google.generate-content': {
      whole: () => decodeGeminiResponse(GEMINI, context(GEMINI_PROFILE)).responses[0]!,
      streamed: () => {
        const decoder = createGeminiStreamDecoder(context(GEMINI_PROFILE));
        return collect((event) => decoder.decode(event), () => decoder.finish(), [GEMINI]);
      },
      paths: ['$.candidates[*].content', '$.candidates[*].content.parts[*]', '$.candidates[*].content.parts[*].functionCall', '$.candidates[*].content.parts[*].codeExecutionResult'],
    },
  };
  const RESPONSE = () => ({
    id: 'native', object: 'response', created_at: 1, model: MODEL, status: 'completed', ...extra, usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5, ...extra },
    output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', ...extra, content: [{ type: 'output_text', text: 'Hi.', annotations: [], ...extra }] }],
  });
  const GEMINI = {
    ...extra, modelVersion: MODEL, responseId: 'native', modelStatus: { modelStage: 'STABLE', ...extra }, usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5, ...extra },
    candidates: [{ index: 0, finishReason: 'STOP', ...extra, content: { role: 'model', ...extra, parts: [
      { text: 'Hi.', ...extra },
      { functionCall: { name: 'lookup', args: { x_new: 'an argument' }, ...extra } },
      { codeExecutionResult: { outcome: 'OUTCOME_OK', ...extra } },
    ] } }],
  };

  for (const [dialect, { whole, streamed, paths }] of Object.entries(ANSWERS)) {
    it(`${dialect}: names those inside what the model said, and keeps none`, () => {
      for (const [how, response] of [['whole', whole()], ['streamed', streamed()]] as const) {
        const { losses, notes } = told(dialect, dialect, [response]);
        assert.deepEqual(losses, [], how);
        const expected = paths.concat(dialect === 'bedrock.converse' && how === 'whole' ? ['$.output.message'] : []).map((path) => `${path}.x_new`);
        assert.deepEqual(notes.map(({ code, fidelity, relatedPaths }) => ({ code, fidelity, relatedPaths: [...relatedPaths ?? []].sort() })), [{ code: 'provider.answer.unknown_members', fidelity: 'native', relatedPaths: expected.sort() }], how);
        assert.ok(!JSON.stringify(response).includes('"added"'), how);
      }
    });
  }

  it('reports content that no client can be sent as a loss, whole and streamed', () => {
    for (const [name, value] of Object.entries({
      annotations: [{ type: 'url_citation', url_citation: { url: 'https://example.test', title: 'A page', start_index: 0, end_index: 3 } }],
      audio: { id: 'audio_1', data: 'c291bmQ=', transcript: 'Hi.' },
      function_call: { name: 'lookup', arguments: '{}' },
    })) {
      const wire = (choice: object) => ({ id: 'native', object: 'chat.completion', created: 1, model: MODEL, usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }, choices: [{ index: 0, finish_reason: 'stop', ...choice }] });
      const decoder = createOpenAiChatStreamDecoder(context(OPENAI_CHAT_PROFILE));
      for (const response of [
        decodeOpenAiChatResponse(wire({ message: { role: 'assistant', content: 'Hi.', [name]: value } }), context(OPENAI_CHAT_PROFILE)).responses[0]!,
        collect((event) => decoder.decode(event), () => decoder.finish(), [wire({ delta: { role: 'assistant', content: 'Hi.', [name]: value } })]),
      ]) {
        for (const client of ['openai.chat-completions', 'anthropic.messages']) {
          const { losses, notes } = told(client, 'openai.chat-completions', [response]);
          assert.deepEqual([losses.map(({ code, action, relatedPaths }) => ({ code, action, relatedPaths })), notes], [[{ code: 'provider.degradation.answer.content_omitted', action: 'omit', relatedPaths: [`$.choices[*].message.${name}`] }], []], `${name} to ${client}`);
        }
      }
    }
  });

  it('says nothing of a member that is empty', () => {
    for (const x_new of [null, '', [], {}]) {
      const { responses } = decodeAnthropicResponse({ id: 'msg_1', type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'text', text: 'Hi.', x_new }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 } }, context(ANTHROPIC_MESSAGES_PROFILE));
      assert.deepEqual(told('anthropic.messages', 'anthropic.messages', responses).notes, []);
    }
  });
});
