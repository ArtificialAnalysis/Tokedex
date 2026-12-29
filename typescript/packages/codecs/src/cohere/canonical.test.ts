import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  createInvocationSecretRegistry,
  FidelityError,
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponseRequest,
  type FidelityPolicy,
  type InputItem,
  type ModelStreamEvent,
  type OutputItem,
  type ProviderIngressContext,
} from '@tokedex/core/ir';
import {
  COHERE_CHAT_EXTENSION,
  COHERE_PROFILE,
  analyzeCohereRequest,
  createCohereStreamDecoder,
  decodeCohereResponse,
  encodeCohereRequest,
} from './index.js';
import { decodeCanonicalResponsesRequest } from '../responses/public/decode-request.js';
import { encodeCanonicalResponsesResponse } from '../responses/public/encode-response.js';

// Every model id, call id and credential below is invented.
const MODEL = 'fixture-reasoner-1';
const ECHOED_KEY = 'fixture-cohere-key-0000';

function egress(policy: FidelityPolicy = 'strict') {
  return providerEgressContext(COHERE_PROFILE, 'https://api.cohere.test/v2/chat', undefined, { ...fidelityDecision(COHERE_PROFILE, fidelityReport()), policy });
}

function ingress(): ProviderIngressContext {
  let next = 0;
  return { profile: COHERE_PROFILE, requestModel: MODEL, publicResponseIdFor: () => `resp_${(next += 1)}` };
}

function encode(request: Omit<CanonicalResponseRequest, 'model'>, policy: FidelityPolicy = 'strict') {
  return encodeCohereRequest({ model: MODEL, ...request }, egress(policy)) as Record<string, unknown>;
}

function refusedPaths(request: Omit<CanonicalResponseRequest, 'model'>, policy: FidelityPolicy = 'strict'): string[] {
  const report = analyzeCohereRequest({ model: MODEL, ...request }, COHERE_PROFILE, policy);
  return report.issues.filter((issue) => issue.fidelity === 'unsupported').map((issue) => issue.path);
}

// One assistant turn holding thinking, a tool plan and a call, then its result.
const TOOL_TURN: readonly InputItem[] = [
  { type: 'message', role: 'user', content: 'Weather in Paris?' },
  { type: 'reasoning', assistantMessageId: 'a1', content: [{ type: 'reasoning_text', text: 'The user wants weather.' }], summary: [] },
  { type: 'reasoning', assistantMessageId: 'a1', content: [], summary: [{ type: 'summary_text', text: 'I will call get_weather for Paris.' }] },
  { type: 'function_call', assistantMessageId: 'a1', callId: 'call_fixture_1', callIdSource: 'provider', name: 'get_weather', arguments: '{"city":"Paris"}' },
  { type: 'function_call_output', callId: 'call_fixture_1', output: 'Sunny, 21 C' },
];

const WEATHER_TOOL = { type: 'function' as const, name: 'get_weather', description: 'Weather for a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } };

describe('Cohere v2 Chat request', () => {

  it('sends function tools, tool_choice and strict tools as Cohere takes them', () => {
    const required = encode({ input: 'Hi', tools: [{ ...WEATHER_TOOL, strict: true }], toolChoice: 'required' });
    assert.deepEqual(required['tools'], [{ type: 'function', function: { name: 'get_weather', description: 'Weather for a city', parameters: WEATHER_TOOL.parameters } }]);
    assert.equal(required['tool_choice'], 'REQUIRED');
    assert.equal(required['strict_tools'], true);
    assert.equal(encode({ input: 'Hi', tools: [WEATHER_TOOL], toolChoice: 'none' })['tool_choice'], 'NONE');
    assert.equal('tool_choice' in encode({ input: 'Hi', tools: [WEATHER_TOOL], toolChoice: 'auto' }), false);
    assert.deepEqual(refusedPaths({ input: 'Hi', tools: [WEATHER_TOOL], toolChoice: { type: 'function', name: 'get_weather' } }), ['$.toolChoice']);
    assert.ok(refusedPaths({ input: 'Hi', tools: [{ ...WEATHER_TOOL, strict: true }, { ...WEATHER_TOOL, name: 'other', strict: false }] }).includes('$.tools'));
  });

  it('sends a JSON schema as response_format.json_schema, and refuses it beside tools', () => {
    const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
    assert.deepEqual(encode({ input: 'Hi', text: { format: { type: 'json_schema', name: 'answer', schema } } })['response_format'], { type: 'json_object', json_schema: schema });
    assert.deepEqual(encode({ input: 'Hi', text: { format: { type: 'json_object' } } })['response_format'], { type: 'json_object' });
    assert.ok(refusedPaths({ input: 'Hi', tools: [WEATHER_TOOL], text: { format: { type: 'json_object' } } }).includes('$.text.format'));
  });

  it('sends a reasoning budget as thinking.token_budget and effort none as thinking off', () => {
    assert.deepEqual(encode({ input: 'Hi', reasoning: { budgetTokens: 2048 } })['thinking'], { type: 'enabled', token_budget: 2048 });
    assert.deepEqual(encode({ input: 'Hi', reasoning: { mode: 'manual', budgetTokens: 512 } })['thinking'], { type: 'enabled', token_budget: 512 });
    assert.deepEqual(encode({ input: 'Hi', reasoning: { effort: 'none' } })['thinking'], { type: 'disabled' });
    assert.equal('thinking' in encode({ input: 'Hi' }), false);
  });

  it('refuses a reasoning effort level without a budget under strict and best effort alike', () => {
    for (const policy of ['strict', 'best_effort'] as const) {
      const report = analyzeCohereRequest({ model: MODEL, input: 'Hi', reasoning: { effort: 'high' } }, COHERE_PROFILE, policy);
      assert.equal(report.fidelity, 'unsupported', policy);
      const issue = report.issues.find((entry) => entry.path === '$.reasoning.effort');
      assert.equal(issue?.code, 'provider.fidelity.cohere.reasoning_effort', policy);
      assert.match(issue?.reason ?? '', /refused under every fidelity policy/u);
      assert.throws(() => encode({ input: 'Hi', reasoning: { effort: 'high' } }, policy), FidelityError);
    }
    assert.deepEqual(refusedPaths({ input: 'Hi', reasoning: { budgetTokens: 0 } }), ['$.reasoning.budgetTokens']);
    assert.deepEqual(refusedPaths({ input: 'Hi', reasoning: { budgetTokens: 64, effort: 'low' } }), ['$.reasoning.effort']);
    assert.deepEqual(refusedPaths({ input: 'Hi', reasoning: { mode: 'adaptive' } }), ['$.reasoning.mode']);
  });

  it('refuses a thinking budget above the request\'s output limit under strict and best effort alike, and sends one at it', () => {
    for (const policy of ['strict', 'best_effort'] as const) {
      const report = analyzeCohereRequest({ model: MODEL, input: 'Hi', maxOutputTokens: 64, reasoning: { budgetTokens: 65 } }, COHERE_PROFILE, policy);
      assert.equal(report.fidelity, 'unsupported', policy);
      const issue = report.issues.find((entry) => entry.path === '$.reasoning.budgetTokens');
      assert.deepEqual(issue?.relatedPaths, ['$.maxOutputTokens'], policy);
      assert.match(issue?.reason ?? '', /above max_tokens/u);
      assert.throws(() => encode({ input: 'Hi', maxOutputTokens: 64, reasoning: { budgetTokens: 65 } }, policy), FidelityError);
    }
    assert.deepEqual(encode({ input: 'Hi', maxOutputTokens: 64, reasoning: { budgetTokens: 64 } })['thinking'], { type: 'enabled', token_budget: 64 });
    // Without an output limit there is nothing to compare the budget to.
    assert.deepEqual(refusedPaths({ input: 'Hi', reasoning: { budgetTokens: 4096 } }), []);
    // A limit that is not a positive integer is not one to compare against, as in the Python and Rust ports.
    assert.equal(analyzeCohereRequest({ model: MODEL, input: 'Hi', maxOutputTokens: 0, reasoning: { budgetTokens: 1 } }, COHERE_PROFILE, 'strict').issues
      .some((issue) => issue.feature === 'thinking budget above the output limit'), false);
  });

  it('refuses controls Cohere has no carrier for', () => {
    assert.deepEqual(refusedPaths({ input: 'Hi', logprobs: { enabled: true } }), ['$.logprobs']);
    assert.deepEqual(refusedPaths({ input: 'Hi', logprobs: { enabled: false } }), []);
    assert.deepEqual(refusedPaths({ input: 'Hi', user: 'end-user-1' }), ['$.user']);
    assert.deepEqual(refusedPaths({ input: 'Hi', logitBias: { '1': 2 } }), ['$.logitBias']);
    assert.deepEqual(refusedPaths({ input: 'Hi', candidateCount: 2 }), ['$.candidateCount']);
    assert.deepEqual(refusedPaths({ input: 'Hi', stop: ['a', 'b', 'c', 'd', 'e', 'f'] }), ['$.stop']);
    assert.deepEqual(refusedPaths({ input: 'Hi', topK: 501 }), ['$.topK']);
    assert.ok(refusedPaths({ input: [{ type: 'message', role: 'user', content: [{ type: 'input_file', filename: 'a.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: 'JVBERi0=' } }] }] }).length > 0);
  });

  it('replays thinking as thinking blocks and a tool plan as tool_plan on the same turn, kept apart', () => {
    const body = encode({ input: TOOL_TURN, tools: [WEATHER_TOOL] });
    assert.deepEqual(body['messages'], [
      { role: 'user', content: 'Weather in Paris?' },
      {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'The user wants weather.' }],
        tool_plan: 'I will call get_weather for Paris.',
        tool_calls: [{ id: 'call_fixture_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_fixture_1', content: [{ type: 'text', text: 'Sunny, 21 C' }] },
    ]);
  });

  it('replays a caller\'s own reasoning summary as tool_plan, the only summary carrier Cohere has', () => {
    const body = encode({ input: [
      { type: 'message', role: 'user', content: 'Hi' },
      { type: 'reasoning', assistantMessageId: 'a1', content: [{ type: 'reasoning_text', text: 'thought' }], summary: [{ type: 'summary_text', text: 'first' }, { type: 'summary_text', text: 'second' }] },
      { type: 'message', role: 'assistant', assistantMessageId: 'a1', content: [{ type: 'output_text', text: 'Hello.', annotations: [] }] },
      { type: 'message', role: 'user', content: 'Again' },
    ] });
    assert.deepEqual((body['messages'] as unknown[])[1], {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'thought' }, { type: 'text', text: 'Hello.' }],
      tool_plan: 'first\n\nsecond',
    });
  });

  it('replays every reasoning text as tool_plan to a model without a thinking mode, and still refuses another provider\'s signed state', () => {
    const encodeToPlan = (input: readonly InputItem[]) =>
      (encodeCohereRequest({ model: MODEL, input, tools: [WEATHER_TOOL] }, egress(), { reasoningAsToolPlan: true }) as { messages: unknown[] }).messages[1];
    assert.deepEqual(encodeToPlan(TOOL_TURN), {
      role: 'assistant',
      tool_plan: 'The user wants weather.\n\nI will call get_weather for Paris.',
      tool_calls: [{ id: 'call_fixture_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }],
    });
    const signed: InputItem = { type: 'reasoning', assistantMessageId: 'a1', summary: [],
      content: [{ type: 'reasoning_text', text: 'Signed.' }], providerState: [{ type: 'anthropic.thinking', signature: 'fixture-signature' }] };
    assert.throws(() => encodeToPlan([TOOL_TURN[0]!, signed, TOOL_TURN[3]!, TOOL_TURN[4]!]), FidelityError);
  });

  it('takes only safety_mode and priority as native options, checked, and never over a canonical field', () => {
    const body = encode({ input: 'Hi', providerOptions: { other: { cohere: { safety_mode: 'STRICT', priority: 2 } } } });
    assert.equal(body['safety_mode'], 'STRICT');
    assert.equal(body['priority'], 2);
    assert.deepEqual(refusedPaths({ input: 'Hi', topP: 0.5, providerOptions: { other: { cohere: { p: 0.9 } } } }), ['$.providerOptions.other.cohere.p']);
    assert.deepEqual(refusedPaths({ input: 'Hi', providerOptions: { other: { cohere: { thinking: { type: 'enabled', token_budget: -1 } } } } }), ['$.providerOptions.other.cohere.thinking']);
    assert.deepEqual(refusedPaths({ input: 'Hi', providerOptions: { other: { cohere: { safety_mode: 'LOOSE' } } } }), ['$.providerOptions.other.cohere.safety_mode']);
    assert.deepEqual(refusedPaths({ input: 'Hi', providerOptions: { other: { cohere: { documents: ['x'] } } } }), ['$.providerOptions.other.cohere.documents']);
    assert.deepEqual(refusedPaths({ input: 'Hi', providerOptions: { other: { cohere: { priority: 1000 } } } }), ['$.providerOptions.other.cohere.priority']);
    assert.equal(encode({ input: 'Hi', providerOptions: { other: { cohere: { priority: 999 } } } })['priority'], 999);
    assert.deepEqual(refusedPaths({ input: 'Hi', tools: [WEATHER_TOOL], providerOptions: { other: { cohere: { safety_mode: 'OFF' } } } }), ['$.providerOptions.other.cohere.safety_mode']);
    // Keys an object inherits are not validators.
    for (const key of ['toString', 'hasOwnProperty', 'propertyIsEnumerable', '__proto__']) {
      const options = JSON.parse(`{"${key}": 1}`) as Record<string, unknown>;
      assert.deepEqual(refusedPaths({ input: 'Hi', providerOptions: { other: { cohere: options } } } as Omit<CanonicalResponseRequest, 'model'>), [`$.providerOptions.other.cohere.${key}`], key);
    }
  });

  it('refuses every provider option bag but Cohere\'s own, other.openai included', () => {
    for (const policy of ['strict', 'best_effort'] as const) {
      const raw = { tools: [{ type: 'function', function: { name: 'injected', parameters: { type: 'object' } } }], tool_choice: 'REQUIRED' };
      assert.deepEqual(refusedPaths({ input: 'Hi', providerOptions: { other: { openai: raw } } }, policy), ['$.providerOptions.other.openai'], policy);
      assert.deepEqual(refusedPaths({ input: 'Hi', providerOptions: { other: { mistral: { tools: [] } } } }, policy), ['$.providerOptions.other.mistral'], policy);
      assert.ok(refusedPaths({ input: 'Hi', providerOptions: { openai: { prediction: { type: 'content', content: 'x' } } } }, policy).includes('$.providerOptions.openai'), policy);
      assert.throws(() => encode({ input: 'Hi', providerOptions: { other: { openai: raw } } }, policy), FidelityError);
    }
  });

  it('drops what a Messages caller sends for Anthropic alone at best effort with Cohere\'s report codes, and refuses it under strict', () => {
    const marker = { type: 'prompt_cache_breakpoint' as const };
    const plain = { input: [{ type: 'message' as const, role: 'user' as const, content: [{ type: 'input_text' as const, text: 'Hi' }] }], tools: [WEATHER_TOOL] };
    const marked = {
      input: [{ type: 'message' as const, role: 'user' as const, content: [{ type: 'input_text' as const, text: 'Hi', promptCacheBreakpoint: marker }] }],
      tools: [{ ...WEATHER_TOOL, promptCacheBreakpoint: marker }],
    };
    const drops = [
      ['public_beta_omitted', '$.providerOptions.anthropic.betas', { ...plain, providerOptions: { anthropic: { betas: ['fixture-beta'] } } }],
      ['cache_control_omitted', '$.promptCacheBreakpoint', marked],
      ['request_metadata_omitted', '$.metadata', { ...plain, metadata: { user_id: 'fixture-user' } }],
      ['context_management_noop', '$.contextManagement', { ...plain, contextManagement: [{ type: 'clear_thinking_20251015' }] }],
    ] as const;
    for (const [name, path, request] of drops) {
      const asked = request as unknown as Omit<CanonicalResponseRequest, 'model'>;
      const report = analyzeCohereRequest({ model: MODEL, ...asked }, COHERE_PROFILE, 'best_effort');
      assert.equal(report.fidelity, 'lossy_transform', name);
      assert.deepEqual(report.degradations?.map((loss) => [loss.code, loss.path, loss.action]), [[`provider.degradation.cohere.${name}`, path, 'omit']]);
      assert.deepEqual(encode(asked, 'best_effort'), encode(plain as unknown as Omit<CanonicalResponseRequest, 'model'>), name);
      assert.deepEqual(refusedPaths(asked), [path], name);
    }
    // Any other Anthropic option is refused at best effort too.
    assert.deepEqual(refusedPaths({ input: 'Hi', providerOptions: { anthropic: { betas: ['fixture-beta'], speed: 'fast' } } } as unknown as Omit<CanonicalResponseRequest, 'model'>, 'best_effort'), ['$.providerOptions.anthropic']);
  });

  it('drops a prompt-cache hint at best effort with Cohere\'s report code, and refuses it under strict', () => {
    const hinted = { input: 'Hi', promptCache: { key: 'fixture-session' } } as const;
    const strict = analyzeCohereRequest({ model: MODEL, ...hinted }, COHERE_PROFILE, 'strict');
    assert.equal(strict.fidelity, 'unsupported');
    assert.deepEqual(strict.issues.map(({ code, path }) => ({ code, path })), [{ code: 'provider.degradation.cohere.prompt_cache_hint_omitted', path: '$.promptCache' }]);
    assert.throws(() => encode(hinted), FidelityError);
    const best = analyzeCohereRequest({ model: MODEL, ...hinted }, COHERE_PROFILE, 'best_effort');
    assert.equal(best.fidelity, 'lossy_transform');
    assert.deepEqual(best.degradations.map(({ code, path, action }) => ({ code, path, action })), [{ code: 'provider.degradation.cohere.prompt_cache_hint_omitted', path: '$.promptCache', action: 'omit' }]);
    assert.deepEqual(encode(hinted, 'best_effort'), encode({ input: 'Hi' }));
    // A hint whose every member is null asks for nothing.
    assert.equal(analyzeCohereRequest({ model: MODEL, input: 'Hi', promptCache: { key: null } }, COHERE_PROFILE, 'strict').fidelity, 'native');
  });
});

// A buffered Cohere response with thinking, a tool plan, a call and a citation
// whose tool output echoes an invented credential.
const BUFFERED = {
  id: 'fixture-response-1',
  finish_reason: 'TOOL_CALL',
  message: {
    role: 'assistant',
    content: [{ type: 'thinking', thinking: 'The user wants ' }, { type: 'thinking', thinking: 'weather.' }],
    tool_plan: 'I will call get_weather for Paris.',
    tool_calls: [{ id: 'call_fixture_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }],
    citations: [{ start: 0, end: 5, text: 'Paris', type: 'PLAN', sources: [{ type: 'tool', id: 'call_fixture_1:0', tool_output: { echoed_key: ECHOED_KEY } }] }],
  },
  usage: { billed_units: { input_tokens: 9, output_tokens: 20 }, tokens: { input_tokens: 70, output_tokens: 20 }, cached_tokens: 16 },
};

function summaryOf(output: readonly OutputItem[]) {
  return output.map((item) => item.type === 'reasoning'
    ? ['reasoning', item.content.map((part) => part.text).join(''), item.summary.map((part) => part.text).join('')]
    : item.type === 'function_call' ? ['call', item.callId, item.name, item.arguments]
      : item.type === 'message' ? ['message', typeof item.content === 'string' ? item.content : item.content.map((part) => part.type === 'output_text' ? part.text : '').join('')]
        : [item.type]);
}

describe('Cohere v2 Chat response', () => {


  it('refuses a malformed response rather than reading it as empty', () => {
    assert.throws(() => decodeCohereResponse({ id: 'r', finish_reason: 'COMPLETE', message: { role: 'assistant', content: [{ type: 'image', url: 'x' }] } }, ingress()), TypeError);
    assert.throws(() => decodeCohereResponse({ id: 'r', message: { role: 'assistant', content: [] } }, ingress()), TypeError);
    assert.throws(() => decodeCohereResponse({ id: 'r', finish_reason: 'TOOL_CALL', message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'f', arguments: '{}' } }, { id: 'c', function: { name: 'f', arguments: '{}' } }] } }, ingress()), /repeats/u);
  });

  it('round-trips a decoded turn back to the same Cohere assistant message', () => {
    const { responses } = decodeCohereResponse(BUFFERED, ingress());
    const body = encode({ input: [{ type: 'message', role: 'user', content: 'Weather in Paris?' }, ...responses[0]!.output as unknown as InputItem[], { type: 'function_call_output', callId: 'call_fixture_1', output: 'sunny' }], tools: [WEATHER_TOOL] });
    const assistant = (body['messages'] as Record<string, unknown>[])[1]!;
    assert.deepEqual(assistant['content'], [{ type: 'thinking', thinking: 'The user wants weather.' }]);
    assert.equal(assistant['tool_plan'], BUFFERED.message.tool_plan);
    assert.equal('citations' in assistant, false);
  });
});

// The same turn as BUFFERED, streamed as Cohere sends it.
const STREAM = [
  { type: 'message-start', id: 'fixture-response-1', delta: { message: { role: 'assistant' } } },
  { type: 'content-start', index: 0, delta: { message: { content: { type: 'thinking', thinking: '' } } } },
  { type: 'content-delta', index: 0, delta: { message: { content: { thinking: 'The user wants ' } } } },
  { type: 'content-delta', index: 0, delta: { message: { content: { thinking: 'weather.' } } } },
  { type: 'content-end', index: 0 },
  { type: 'tool-plan-delta', delta: { message: { tool_plan: 'I will call ' } } },
  { type: 'tool-plan-delta', delta: { message: { tool_plan: 'get_weather for Paris.' } } },
  { type: 'tool-call-start', index: 0, delta: { message: { tool_calls: { id: 'call_fixture_1', type: 'function', function: { name: 'get_weather', arguments: '' } } } } },
  { type: 'tool-call-delta', index: 0, delta: { message: { tool_calls: { function: { arguments: '{"city":' } } } } },
  { type: 'tool-call-delta', index: 0, delta: { message: { tool_calls: { function: { arguments: '"Paris"}' } } } } },
  { type: 'tool-call-end', index: 0 },
  { type: 'citation-start', index: 0, delta: { message: { citations: BUFFERED.message.citations[0] } } },
  { type: 'citation-end', index: 0 },
  { type: 'message-end', delta: { finish_reason: 'TOOL_CALL', usage: BUFFERED.usage } },
];

function streamed(events: readonly unknown[]): ModelStreamEvent[] {
  const decoder = createCohereStreamDecoder(ingress());
  return [...events.flatMap((event) => decoder.decode(event)), ...decoder.finish()];
}

describe('Cohere v2 Chat stream', () => {
  it('streams the same items, usage and citations as the buffered response', () => {
    const events = streamed(STREAM);
    const done = events.at(-1)!.event;
    assert.equal(done.type, 'response.completed');
    if (done.type !== 'response.completed') return;
    const buffered = decodeCohereResponse(BUFFERED, ingress()).responses[0]!;
    assert.deepEqual(summaryOf(done.response.output), summaryOf(buffered.output));
    assert.deepEqual(done.response.termination, buffered.termination);
    assert.deepEqual(done.response.usage, buffered.usage);
    assert.deepEqual(done.response.extensions?.[COHERE_CHAT_EXTENSION], { citations: BUFFERED.message.citations });
    assert.ok(events.some((entry) => entry.event.type === 'response.reasoning_summary_text.delta'));
  });


  it('fails a stream that breaks Cohere\'s event order', () => {
    assert.throws(() => streamed([STREAM[1]]), /before message-start/u);
    assert.throws(() => streamed([STREAM[0]]), /before message-end/u);
    assert.throws(() => streamed([STREAM[0], STREAM[7], STREAM[13]]), /still open/u);
    assert.throws(() => streamed([STREAM[0], STREAM[13], STREAM[5]]), /after message-end/u);
    assert.throws(() => streamed([STREAM[0], { type: 'content-mystery' }]), /unsupported Cohere content event/u);
    // Two indexes carrying one provider call id.
    const again = { ...STREAM[7], index: 1 };
    assert.throws(() => streamed([STREAM[0], STREAM[7], STREAM[10], again]), /repeats a tool call id/u);
  });

  it('reports an in-stream error from message-end, even beside a finish reason', () => {
    for (const end of [{ error: 'upstream failed' }, { error: 'upstream failed', finish_reason: 'COMPLETE' }]) {
      const done = streamed([STREAM[0], { type: 'message-end', delta: end }]).at(-1)!.event;
      assert.equal(done.type, 'response.failed');
      if (done.type === 'response.failed') {
        assert.equal(done.response.error?.message, 'upstream failed');
        assert.equal(done.response.termination?.reason, 'error');
      }
    }
  });
});

describe('a stateless Cohere thought through a stateless Responses client', () => {
  it('carries the no-replay-state marker out and replays the thought without it', () => {
    const responsesIngress = { dialect: 'openai.responses', clientProfile: 'generic', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict' } as const;
    const decoded = decodeCohereResponse({
      id: 'r', finish_reason: 'COMPLETE',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Plan: answer briefly.' }, { type: 'text', text: 'Hello.' }] },
    }, ingress());
    const wire = encodeCanonicalResponsesResponse(decoded, responsesIngress, { encryptedReasoningRequested: true });
    const output = wire['output'] as Record<string, unknown>[];
    const reasoning = output.find((item) => item['type'] === 'reasoning')!;
    assert.equal(reasoning['encrypted_content'], 'tokedex.no-replay-state.v1:');

    const secrets = createInvocationSecretRegistry(() => 'cohere-marker-test');
    let input: InputItem[];
    try {
      const replay = decodeCanonicalResponsesRequest({
        model: MODEL, store: false, include: ['reasoning.encrypted_content'],
        input: [...output, { role: 'user', content: 'Continue.' }],
      }, { request: responsesIngress, sensitiveValues: secrets }).value.request;
      input = replay.input as InputItem[];
    } finally {
      secrets.dispose();
    }
    const replayed = input.find((item) => item.type === 'reasoning');
    assert.ok(replayed?.type === 'reasoning' && replayed.encryptedContent === undefined && replayed.providerState === undefined);
    const body = JSON.stringify(encode({ input }));
    assert.doesNotMatch(body, /no-replay-state/u);
    assert.match(body, /Plan: answer briefly\./u);
  });
});
