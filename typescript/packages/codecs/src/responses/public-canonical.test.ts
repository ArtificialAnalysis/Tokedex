import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  assertCanonicalResponseRequest,
  createInvocationSecretRegistry,
  FidelityError,
  fidelityDecision,
  fidelityReport,
  normalizeProviderUsage,
  providerEgressContext,
  type CanonicalResponse,
  type CanonicalStreamEvent,
  type IngressRequestContext,
  type InputContentPart,
  type InputItem,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type ProviderIngressContext,
} from '@tokedex/core/ir';
import { analyzeResponsesRequest } from './provider/analyze-request.js';
import { assertCompiledResponsesCacheBreakpoints } from './provider/cache-breakpoints.js';
import { assertCompiledOpenAiResponsesCustomTools, assertCompiledOpenAiResponsesNamespacedCustomTools } from './provider/custom-tools.js';
import { decodeResponsesResponseObject } from './provider/decode-response.js';
import { encodeResponsesRequest } from './provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from './provider/profile.js';
import { canonicalResponsesPublicEgressCodec, canonicalResponsesPublicIngressCodec } from './public/codecs.js';
import { decodeCanonicalResponsesRequest } from './public/decode-request.js';
import { encodeCanonicalResponsesEvent } from './public/encode-event.js';
import { encodeCanonicalResponsesResponse } from './public/encode-response.js';
import { encodeOpenAiChatRequest } from '../openai-chat/provider/encode-request.js';
import { OPENAI_CHAT_PROFILE } from '../openai-chat/provider/profile.js';
import { decodeChatSdkRequest } from '../openai-chat/sdk/decode-request.js';
import { encodeReplayableChatSdkResponse } from '../openai-chat/sdk/encode-response.js';
import { ANTHROPIC_MESSAGES_PROFILE } from '../anthropic/provider/profile.js';
import { decodeAnthropicResponse } from '../anthropic/provider/decode-response.js';

const ingress: IngressRequestContext = {
  dialect: 'openai.responses',
  clientProfile: 'openai-sdk',
  endpoint: '/v1/responses',
  transport: 'json',
  fidelityPolicy: 'strict',
  apiVersion: '2026-08-01',
};

const openAiEgressContext = () => providerEgressContext(
  OPENAI_RESPONSES_PROFILE,
  'https://provider.test/v1/responses',
  undefined,
  fidelityDecision(OPENAI_RESPONSES_PROFILE, fidelityReport()),
);

function decode(body: unknown) {
  const sensitiveValues = createInvocationSecretRegistry(() => 'public-canonical-test');
  try {
    return decodeCanonicalResponsesRequest(body, { request: ingress, sensitiveValues }).value;
  } finally {
    sensitiveValues.dispose();
  }
}

describe('image-generation replay refusal', () => {
  it('refuses raw, public-shaped and malformed calls before item-field validation', () => {
    for (const field of ['input', 'instructions']) for (const item of [
      { type: 'image_generation_call', id: 'ig_fixture', result: 'fixture-image', action: 'generate', quality: 'low' },
      { type: 'image_generation_call', id: 'ig_fixture', result: 'fixture-image' },
      { type: 'image_generation_call', status: 'unexpected' },
    ]) {
      assert.throws(() => decode({ model: 'gpt-5.6-luna', [field]: [item] }), (error: unknown) => {
        assert.ok(error instanceof FidelityError);
        assert.equal(error.phase, 'request');
        assert.equal(error.issues[0]?.path, `$.${field}[0]`);
        assert.equal(error.issues[0]?.code, 'image-generation-replay-unsupported');
        return true;
      });
    }
  });
});

function codexInitialFixture(): Record<string, unknown> {
  const fixture = JSON.parse(readFileSync(
    new URL('../../../../../conformance/fixtures/cli_protocol_turns.json', import.meta.url),
    'utf8',
  )) as { readonly clients: { readonly codex: { readonly initial: Record<string, unknown> } } };
  return fixture.clients.codex.initial;
}

function response(output: CanonicalResponse['output'] = []): CanonicalResponse {
  return {
    id: 'resp_public_123',
    providerResponseId: 'provider_secret_456',
    object: 'response',
    provider: 'openai',
    model: 'gpt-test',
    createdAt: 10,
    completedAt: 11,
    status: 'completed',
    output,
    usage: {
      inputTokens: 12,
      outputTokens: 8,
      totalTokens: 20,
      inputTokensDetails: { cachedTokens: 4 },
      outputTokensDetails: { reasoningTokens: 3 },
    },
    termination: { reason: 'stop', nativeReason: 'completed' },
  };
}

function result(value: CanonicalResponse): ModelInvocationResult {
  return {
    invocation: { id: 'inv_public', providerInvocationId: 'provider_invocation' },
    responses: [value],
    coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
  };
}

describe('Responses request logprobs', () => {
  it('asks for logprobs only for a top_logprobs count or the logprobs include, never for a null count', () => {
    const logprobs = (fields: Record<string, unknown>) => decode({ model: 'fixture', input: 'hi', ...fields }).request.logprobs;
    assert.equal(logprobs({ top_logprobs: null }), undefined);
    assert.deepEqual(logprobs({ top_logprobs: 2 }), { enabled: true, topLogprobs: 2 });
    assert.deepEqual(logprobs({ top_logprobs: null, include: ['message.output_text.logprobs'] }), { enabled: true });
    assert.throws(() => logprobs({ top_logprobs: 'two' }), /top_logprobs: expected a finite number or null/u);
  });
});

describe('Responses request boundary fidelity', () => {
  it('reports compiled cache refusals as request phase while accepting the admitted placement', () => {
    const policy = { mode: 'explicit', ttl: '30m', placements: ['message.input_text'], maxBreakpoints: 4 } as const;
    const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'stable', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' } }] }] as const;
    assertCompiledResponsesCacheBreakpoints({ model: 'fixture', input, promptCache: { mode: 'explicit', ttl: '30m' } }, policy);
    for (const request of [
      { model: 'fixture', input, promptCache: { mode: 'explicit', ttl: '1h' } },
      { model: 'fixture', input, extensions: { 'openai.responses': { prompt_cache_options: { mode: 'explicit' } } } },
      { model: 'fixture', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'stable', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint', ttl: '1h' } }] }] },
    ] as const) assert.throws(() => assertCompiledResponsesCacheBreakpoints(request, policy), (error: unknown) => error instanceof FidelityError && error.phase === 'request');
  });

  it('refuses a compaction payload discriminant before provider encoding under either policy', () => {
    for (const policy of ['strict', 'best_effort'] as const) {
      const context = providerEgressContext(OPENAI_RESPONSES_PROFILE, 'https://provider.test/v1/responses', undefined, fidelityDecision(OPENAI_RESPONSES_PROFILE, fidelityReport([], policy), policy));
      const valid = { model: 'fixture', input: [{ type: 'compaction_trigger', payload: { trigger: 'auto' } }] } as const;
      assert.deepEqual(encodeResponsesRequest(valid, context).input, [{ type: 'compaction_trigger', trigger: 'auto' }]);
      const raw = { ...valid, input: [{ ...valid.input[0], extensions: { 'openai.responses': { fixture_field: 1 } } }] };
      assert.deepEqual(encodeResponsesRequest(raw, context).input, [{ type: 'compaction_trigger', trigger: 'auto', fixture_field: 1 }]);
      for (const type of ['item_reference', 'compaction_trigger']) assert.throws(
        () => encodeResponsesRequest({ model: 'fixture', input: [{ type: 'compaction_trigger', payload: { type, id: 'unadmitted' } }] }, context),
        (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues.some((issue) => issue.path === '$.input[0].payload.type'),
      );
    }
  });

  it('protects compaction discriminants when projecting response instructions', () => {
    const valid = { ...response(), instructions: [{ type: 'compaction_trigger', id: 'trigger_1', payload: { trigger: 'auto' } }] } as const;
    const encoded = encodeCanonicalResponsesResponse(result(valid), ingress);
    assert.deepEqual(encoded.instructions, [{ type: 'compaction_trigger', id: 'trigger_1', trigger: 'auto' }]);
    const poisoned = { ...valid, instructions: [{ type: 'compaction_trigger', payload: { type: 'item_reference', id: 'unadmitted' } }] } as const;
    assert.throws(() => encodeCanonicalResponsesResponse(result(poisoned), ingress), (error: unknown) => error instanceof FidelityError && error.phase === 'response' && error.issues.some((issue) => issue.path === '$.instructions[0].payload.type'));
  });

  it('refuses compaction payload identifiers without replacing canonical response instruction identity', () => {
    const decoded = decode({ model: 'fixture', input: 'hello', instructions: [{ type: 'compaction_trigger', id: 'trigger_1', trigger: 'auto' }] });
    assert.deepEqual(decoded.request.instructions, [{ type: 'compaction_trigger', id: 'trigger_1', payload: { trigger: 'auto' } }]);
    for (const fidelityPolicy of ['strict', 'best_effort'] as const) {
      const context = { ...ingress, fidelityPolicy };
      const valid: CanonicalResponse = { ...response(), instructions: decoded.request.instructions };
      assert.deepEqual(encodeCanonicalResponsesResponse(result(valid), context).instructions, [{ type: 'compaction_trigger', id: 'trigger_1', trigger: 'auto' }]);
      const withoutId = { ...response(), instructions: [{ type: 'compaction_trigger', payload: { trigger: 'auto' } }] } as const;
      assert.deepEqual(encodeCanonicalResponsesResponse(result(withoutId), context).instructions, [{ type: 'compaction_trigger', trigger: 'auto' }]);
      for (const item of [
        { type: 'compaction_trigger', id: 'trigger_1', payload: { trigger: 'auto', id: 'payload_id' } },
        { type: 'compaction_trigger', id: 'trigger_1', payload: { trigger: 'auto', id: 'trigger_1' } },
        { type: 'compaction_trigger', payload: { trigger: 'auto', id: 'payload_id' } },
      ] as const) {
        assert.throws(() => encodeCanonicalResponsesResponse(result({ ...response(), instructions: [item] }), context), (error: unknown) => {
          assert.ok(error instanceof FidelityError);
          assert.equal(error.phase, 'response');
          assert.deepEqual(error.issues, [{ path: '$.instructions[0].payload.id', feature: 'compaction payload cannot replace its item id', fidelity: 'unsupported' }]);
          return true;
        });
      }
    }
  });
});

function productionReasoningResponse(): CanonicalResponse {
  return {
    ...response([
      {
        type: 'reasoning',
        id: 'rs_usage',
        assistantMessageId: 'group_usage',
        status: 'completed',
        content: [],
        summary: [{ type: 'summary_text', text: 'Used the requested tool.' }],
      },
      {
        type: 'function_call',
        id: 'fc_usage',
        assistantMessageId: 'group_usage',
        status: 'completed',
        callId: 'call_usage',
        callIdSource: 'provider',
        name: 'lookup',
        arguments: '{"query":"status"}',
      },
    ]),
    reasoning: { effort: 'low', summary: 'auto' },
    tools: [{
      type: 'function',
      name: 'lookup',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      strict: true,
    }],
    toolChoice: { type: 'function', name: 'lookup' },
    parallelToolCalls: false,
    usage: normalizeProviderUsage({
      inputTokens: 12,
      outputTokens: 8,
      totalTokens: 20,
      reasoningTokens: 3,
    }, OPENAI_RESPONSES_PROFILE),
    termination: { reason: 'tool_calls' },
  };
}

describe('canonical Responses public ingress', () => {
  it('decodes the reviewed function replay carrier into typed state for capability admission', () => {
    const call = { type: 'function_call', id: 'fc_signed', call_id: 'call_signed', name: 'weather', arguments: '{}' };
    const decoded = decode({ model: 'model', input: [{ ...call, extra_content: { google: { thought_signature: 'U0lHTkVE' } } }] });
    assert.ok(Array.isArray(decoded.request.input));
    const item = (decoded.request.input as readonly InputItem[])[0];
    assert.ok(item?.type === 'function_call');
    assert.deepEqual(item.providerState, [{ type: 'google.thought_signature', signature: 'U0lHTkVE', encoding: 'base64' }]);
    assert.equal(item.extensions, undefined);
    for (const extra_content of [null, {}, { google: {} }, { google: { thought_signature: '' } }, { google: { thought_signature: 'sig', unknown: true } }, { google: { thought_signature: 'sig' }, unknown: true }]) {
      assert.throws(() => decode({ model: 'model', input: [{ ...call, extra_content }] }), FidelityError);
    }
  });




  it('opens a new assistant group for each compact assistant message so replayed history reaches Chat', () => {
    // The shape an OpenAI SDK agent loop replays: typed tool items from the
    // prior output, and compact `{ role, content }` messages for text turns.
    const invocation = decode({
      model: 'gpt-test',
      input: [
        { role: 'user', content: 'Book a flight.' },
        { type: 'function_call', call_id: 'call_1', name: 'search', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'two flights' },
        { role: 'assistant', content: 'Which one?' },
        { role: 'user', content: 'The first.' },
        { role: 'assistant', content: 'Booked.' },
        { role: 'user', content: 'Thanks.' },
      ],
    });
    const input = Array.isArray(invocation.request.input) ? invocation.request.input : [];
    const groups = input.map((item) => ('assistantMessageId' in item ? item.assistantMessageId : undefined));
    const assistantGroups = groups.filter((group) => group !== undefined);
    assert.equal(assistantGroups.length, 3);
    assert.equal(new Set(assistantGroups).size, 3);

    const chat = encodeOpenAiChatRequest(invocation.request, providerEgressContext(
      OPENAI_CHAT_PROFILE,
      'https://provider.test/v1/chat/completions',
      undefined,
      fidelityDecision(OPENAI_CHAT_PROFILE, fidelityReport()),
    ));
    assert.deepEqual(chat['messages'], [
      { role: 'user', content: 'Book a flight.' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'two flights' },
      { role: 'assistant', content: 'Which one?' },
      { role: 'user', content: 'The first.' },
      { role: 'assistant', content: 'Booked.' },
      { role: 'user', content: 'Thanks.' },
    ]);
  });


  it('round-trips explicit per-text prompt-cache breakpoints without promoting them to request controls', () => {
    const invocation = decode({
      model: 'gpt-test',
      input: [
        {
          type: 'message', role: 'user', content: [{
            type: 'input_text', text: 'cached prompt', prompt_cache_breakpoint: { mode: 'explicit' },
          }],
        },
        {
          type: 'function_call_output', id: 'fco_1', call_id: 'call_1', output: [{
            type: 'input_text', text: 'cached result', prompt_cache_breakpoint: { mode: 'explicit' },
          }],
        },
      ],
    });
    assert.deepEqual(invocation.request.input, [
      {
        type: 'message', role: 'user', content: [{
          type: 'input_text', text: 'cached prompt', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' },
        }],
      },
      {
        type: 'function_call_output', id: 'fco_1', callId: 'call_1', output: [{
          type: 'input_text', text: 'cached result', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' },
        }],
      },
    ]);
    assert.throws(
      () => encodeResponsesRequest(invocation.request, openAiEgressContext()),
      (error: unknown) => error instanceof FidelityError,
    );

    const functionOutput = (part: InputContentPart) => encodeCanonicalResponsesResponse(result(response([{
      type: 'function_call_output', id: 'fco_1', callId: 'call_1', output: [part],
    }])), ingress);
    assert.deepEqual(functionOutput({ type: 'input_text', text: 'cached result', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' } })['output'], [
      {
        type: 'function_call_output', id: 'fco_1', call_id: 'call_1', output: [{
          type: 'input_text', text: 'cached result', prompt_cache_breakpoint: { mode: 'explicit' },
        }],
      },
    ]);

    for (const marker of [null, { mode: 'automatic' }, { mode: 'explicit', ttl: '30m' }, { mode: 'explicit', unreviewed: true }]) {
      assert.throws(() => decode({
        model: 'gpt-test', input: [{
          type: 'message', role: 'user', content: [{
            type: 'input_text', text: 'cached prompt', prompt_cache_breakpoint: marker,
          }],
        }],
      }));
    }
    for (const part of [
      { type: 'input_text', text: 'cached result', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint', ttl: '30m' } },
      { type: 'input_text', text: 'cached result', extensions: { 'openai.responses': { prompt_cache_breakpoint: { mode: 'explicit' } } } },
      { type: 'input_text', text: 'cached result', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' }, extensions: { 'openai.responses': { prompt_cache_breakpoint: { mode: 'explicit' } } } },
    ] as const) {
      assert.throws(() => functionOutput(part), (error: unknown) => error instanceof FidelityError);
    }
  });

  it('types image breakpoints at ingress and preserves them in public function-output encoding', () => {
    const image = { type: 'input_image', image_url: 'https://image.test/cache.png', prompt_cache_breakpoint: { mode: 'explicit' } };
    const invocation = decode({ model: 'gpt-test', input: [{ type: 'message', role: 'user', content: [image] }] });
    const input = invocation.request.input;
    assert.ok(Array.isArray(input) && input[0]?.type === 'message' && Array.isArray(input[0].content));
    const part = input[0].content[0];
    assert.ok(part?.type === 'input_image');
    assert.deepEqual(part.promptCacheBreakpoint, { type: 'prompt_cache_breakpoint' });
    assert.equal(part.extensions, undefined);
    assert.throws(() => encodeResponsesRequest(invocation.request, openAiEgressContext()), FidelityError);
    const wire = encodeCanonicalResponsesResponse(result(response([{ type: 'function_call_output', id: 'fco_1', callId: 'call_1', output: [part] }])), ingress);
    assert.deepEqual(wire['output'], [{ type: 'function_call_output', id: 'fco_1', call_id: 'call_1', output: [image] }]);
    for (const marker of [null, { mode: 'automatic' }, { mode: 'explicit', ttl: '30m' }]) {
      assert.throws(() => decode({ model: 'gpt-test', input: [{ type: 'message', role: 'user', content: [{ ...image, prompt_cache_breakpoint: marker }] }] }));
    }
  });

  it('preserves JSON Schema and unknown same-dialect extension keys exactly', () => {
    const parameters = {
      type: 'object',
      properties: {
        snake_case_name: {
          type: 'object',
          'x_nested-key': { keep_MixedCase: true },
        },
      },
      required: ['snake_case_name'],
    };
    const invocation = decode({
      model: 'gpt-test',
      input: 'hello',
      tools: [{
        type: 'function',
        name: 'inspect',
        parameters,
        output_schema: { type: 'object', properties: { result_value: { type: 'string' } } },
      }],
      x_future_control: { snake_case_key: { Mixed_Key: 'unchanged' } },
    });

    const tool = invocation.request.tools?.[0];
    assert.equal(tool?.type, 'function');
    if (tool?.type !== 'function') throw new Error('expected function tool');
    assert.deepEqual(tool.parameters, parameters);
    assert.deepEqual(tool.outputSchema, { type: 'object', properties: { result_value: { type: 'string' } } });
    assert.deepEqual(invocation.request.extensions?.['openai.responses'], {
      x_future_control: { snake_case_key: { Mixed_Key: 'unchanged' } },
    });
  });




  it('round-trips the shared Codex namespace fixture through sync and stream provider requests', () => {
    const fixture = codexInitialFixture();
    const expectedTools = fixture['tools'];

    for (const stream of [false, true]) {
      const body = { ...fixture, stream };
      assert.equal(canonicalResponsesPublicIngressCodec.analyze(body, ingress).fidelity, 'native');
      const invocation = decode(body);
      const namespace = invocation.request.tools?.[1];
      assert.equal(namespace?.type, 'namespace');
      if (namespace?.type !== 'namespace') throw new Error('expected namespace tool');
      assert.deepEqual(namespace.config, {
        name: 'multi_agent_v1',
        description: 'Tools for sub-agents.',
        tools: [{
          type: 'function',
          name: 'spawn_agent',
          description: 'Spawn an agent.',
          parameters: { type: 'object', properties: {} },
        }],
      });

      const wire = encodeResponsesRequest(
        invocation.request,
        openAiEgressContext(),
      );
      assert.deepEqual(wire['tools'], expectedTools);
      assert.equal(wire['stream'], stream ? true : undefined);
    }
  });

  it('normalizes configured hosted-tool carriers and preserves their top-level extensions', () => {
    const invocation = decode({
      model: 'gpt-test',
      input: 'hello',
      tools: [
        {
          type: 'namespace',
          config: {
            name: 'legacy_namespace',
            description: 'config carrier',
            tools: [{ type: 'function', name: 'inside_config', parameters: { type: 'object' } }],
          },
          x_namespace_extension: { Mixed_Key: 'exact' },
        },
        {
          type: 'tool_search',
          name: 'search_tools',
          description: 'top-level carrier',
          tools: [{ type: 'function', name: 'search_result', parameters: { type: 'object' } }],
          x_search_extension: { snake_case_key: true },
        },
        {
          type: 'deferred',
          name: 'deferred_tools',
          tools: [{ type: 'function', name: 'later', parameters: { type: 'object' } }],
        },
      ],
    });

    assert.deepEqual(invocation.request.tools?.map((tool) => tool.type), ['namespace', 'tool_search', 'deferred']);
    const wire = encodeResponsesRequest(
      invocation.request,
      openAiEgressContext(),
    );
    assert.deepEqual(wire['tools'], [
      {
        type: 'namespace',
        name: 'legacy_namespace',
        description: 'config carrier',
        tools: [{ type: 'function', name: 'inside_config', parameters: { type: 'object' } }],
        x_namespace_extension: { Mixed_Key: 'exact' },
      },
      {
        type: 'tool_search',
        name: 'search_tools',
        description: 'top-level carrier',
        tools: [{ type: 'function', name: 'search_result', parameters: { type: 'object' } }],
        x_search_extension: { snake_case_key: true },
      },
      {
        type: 'deferred',
        name: 'deferred_tools',
        tools: [{ type: 'function', name: 'later', parameters: { type: 'object' } }],
      },
    ]);
  });

  it('preserves opaque item payload keys and never synthesizes foreign replay state', () => {
    const wire = {
      type: 'future_native_item',
      id: 'native_item_1',
      snake_case_payload: { Mixed_Key: 1 },
    };
    const invocation = decode({ model: 'gpt-test', input: [wire] });
    const item = Array.isArray(invocation.request.input) ? invocation.request.input[0] : undefined;
    assert.equal(item?.type, 'opaque');
    if (item?.type !== 'opaque') throw new Error('expected opaque item');
    assert.deepEqual(item.data, wire);
    assert.equal('providerState' in item, false);

    const reasoning = decode({
      model: 'gpt-test',
      input: [{ type: 'reasoning', id: 'rs_1', content: [], summary: [], encrypted_content: 'enc' }],
    });
    const reasoningItem = Array.isArray(reasoning.request.input) ? reasoning.request.input[0] : undefined;
    assert.deepEqual(reasoningItem?.type === 'reasoning' ? reasoningItem.providerState : undefined, [
      { type: 'openai.reasoning', itemId: 'rs_1', encryptedContent: 'enc' },
    ]);
  });


  it('analyze reports malformed requests that decode rejects without retaining secrets', () => {
    const malformed = { model: 'gpt-test', input: 'hi', text: { format: { type: 'json_schema', name: 'x', schema: [] } } };
    const report = canonicalResponsesPublicIngressCodec.analyze(malformed, ingress);
    assert.equal(report.fidelity, 'unsupported');
    assert.throws(() => decode(malformed));
  });

  it('rejects non-scalar and invalid typed item enums without coercion', () => {
    const cases: readonly {
      readonly name: string;
      readonly item: Record<string, unknown>;
      readonly path: string;
    }[] = [
      {
        name: 'user message status array',
        item: { type: 'message', role: 'user', status: ['completed'], content: 'hello' },
        path: '$.input[0].status',
      },
      {
        name: 'assistant message status object',
        item: { type: 'message', role: 'assistant', status: { value: 'completed' }, content: 'hello' },
        path: '$.input[0].status',
      },
      {
        name: 'message status outside the pinned enum',
        item: { type: 'message', role: 'user', status: 'searching', content: 'hello' },
        path: '$.input[0].status',
      },
      {
        name: 'assistant phase array',
        item: { type: 'message', role: 'assistant', phase: ['commentary'], content: 'hello' },
        path: '$.input[0].phase',
      },
      {
        name: 'phase on a non-assistant message',
        item: { type: 'message', role: 'user', phase: 'commentary', content: 'hello' },
        path: '$.input[0].phase',
      },
      {
        name: 'message role array',
        item: { type: 'message', role: ['user'], content: 'hello' },
        path: '$.input[0].role',
      },
      {
        name: 'reasoning status array',
        item: { type: 'reasoning', id: 'rs_1', status: ['completed'], content: [], summary: [] },
        path: '$.input[0].status',
      },
      {
        name: 'function-call status object',
        item: { type: 'function_call', call_id: 'call_1', name: 'inspect', arguments: '{}', status: { value: 'completed' } },
        path: '$.input[0].status',
      },
      {
        name: 'hosted-call status array',
        item: { type: 'file_search_call', status: ['searching'] },
        path: '$.input[0].status',
      },
      {
        name: 'item reference lifecycle status',
        item: { type: 'item_reference', id: 'item_1', status: 'searching' },
        path: '$.input[0].status',
      },
      {
        name: 'input image detail array',
        item: { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://example.test/image.png', detail: ['high'] }] },
        path: '$.input[0].content[0].detail',
      },
      {
        name: 'input file detail object',
        item: { type: 'message', role: 'user', content: [{ type: 'input_file', file_id: 'file_1', detail: { value: 'high' } }] },
        path: '$.input[0].content[0].detail',
      },
    ];

    for (const testCase of cases) {
      const body = { model: 'gpt-test', input: [testCase.item] };
      const report = canonicalResponsesPublicIngressCodec.analyze(body, ingress);
      assert.equal(report.fidelity, 'unsupported', testCase.name);
      assert.equal(report.issues[0]?.path, testCase.path, testCase.name);
      assert.throws(
        () => decode(body),
        (error: unknown) => error instanceof Error && error.message.startsWith(`${testCase.path}:`),
        testCase.name,
      );
    }
  });

  it('preserves valid non-assistant status and unknown fields as exact same-dialect extensions', () => {
    const invocation = decode({
      model: 'gpt-test',
      input: [{
        type: 'message',
        role: 'user',
        status: 'completed',
        content: 'hello',
        x_future_enum: ['snake_case_value', { Mixed_Key: true }],
      }],
    });
    const item = Array.isArray(invocation.request.input) ? invocation.request.input[0] : undefined;
    assert.deepEqual(item?.extensions?.['openai.responses'], {
      status: 'completed',
      x_future_enum: ['snake_case_value', { Mixed_Key: true }],
    });

    const wire = encodeResponsesRequest(
      invocation.request,
      openAiEgressContext(),
    );
    assert.deepEqual((wire['input'] as readonly unknown[])[0], {
      type: 'message',
      role: 'user',
      content: 'hello',
      status: 'completed',
      x_future_enum: ['snake_case_value', { Mixed_Key: true }],
    });
  });
});

describe('canonical Responses public egress', () => {
  it('round-trips Anthropic signed thinking through opaque encrypted_content', () => {
    const canonical = response([{
      type: 'reasoning',
      id: 'rs_anthropic',
      assistantMessageId: 'msg_anthropic',
      status: 'completed',
      content: [{ type: 'reasoning_text', text: 'brief thought' }],
      summary: [{ type: 'summary_text', text: 'brief thought' }],
      providerState: [{ type: 'anthropic.thinking', signature: 'sig:opaque/value' }],
    }]);
    const wire = encodeCanonicalResponsesResponse(result(canonical), ingress);
    const item = (wire['output'] as Array<Record<string, unknown>>)[0];
    assert.equal(item?.['encrypted_content'], 'tokedex.anthropic-thinking.v1:sig:opaque/value');

    const replay = decode({ model: 'aa/anthropic', input: [item] });
    const replayItem = Array.isArray(replay.request.input) ? replay.request.input[0] : undefined;
    assert.equal(replayItem?.type, 'reasoning');
    if (replayItem?.type !== 'reasoning') throw new Error('expected reasoning replay item');
    assert.deepEqual(replayItem.providerState, [{ type: 'anthropic.thinking', signature: 'sig:opaque/value' }]);
    assert.equal(replayItem.encryptedContent, undefined);
  });


  describe('the no-replay-state marker', () => {
    const ROUTER_ID = `rs_tokedex_${'a'.repeat(32)}`;
    const MARKER = 'tokedex.no-replay-state.v1:';
    const stateless = (id = ROUTER_ID) => response([{
      type: 'reasoning', id, assistantMessageId: 'msg_thought', status: 'completed',
      content: [{ type: 'reasoning_text', text: 'a visible thought' }], summary: [],
    }]);
    const reasoningOut = (wire: Record<string, unknown>) => (wire['output'] as Array<Record<string, unknown>>)[0];

    it('marks a stateless router reasoning item only when encrypted reasoning was requested', () => {
      const asked = reasoningOut(encodeCanonicalResponsesResponse(result(stateless()), ingress, { encryptedReasoningRequested: true }));
      assert.equal(asked?.['encrypted_content'], MARKER);
      assert.deepEqual(asked?.['content'], [{ type: 'reasoning_text', text: 'a visible thought' }]);
      const notAsked = reasoningOut(encodeCanonicalResponsesResponse(result(stateless()), ingress));
      assert.equal(notAsked?.['encrypted_content'], undefined);
      const providerId = reasoningOut(encodeCanonicalResponsesResponse(result(stateless('rs_provider')), ingress, { encryptedReasoningRequested: true }));
      assert.equal(providerId?.['encrypted_content'], undefined);
    });

    it('recovers visible unsigned Messages thinking when the client keeps only the carrier or its summary', () => {
      const options = { encryptedReasoningRequested: true, providerDialectId: 'anthropic.messages' };
      const item = reasoningOut(encodeCanonicalResponsesResponse(result(stateless()), ingress, options))!;
      const carrier = item['encrypted_content'];
      assert.match(String(carrier), /^tokedex\.unsigned-thinking\.v1:/u);
      const event: CanonicalStreamEvent = { type: 'response.output_item.done', responseId: 'resp_1', sequenceNumber: 1,
        outputIndex: 0, item: stateless().output[0]! };
      const [frame] = encodeCanonicalResponsesEvent({ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event },
        { ...ingress, transport: 'sse' }, options);
      assert.deepEqual(frame?.['item'], item);
      for (const echo of [item, { summary: [{ type: 'summary_text', text: '' }] },
        { id: ROUTER_ID, summary: [{ type: 'summary_text', text: 'a visible thought' }] }]) {
        const replay = decode({ model: 'aa/any', store: false, include: ['reasoning.encrypted_content'],
          input: [{ type: 'reasoning', encrypted_content: carrier, ...echo }] });
        const thought = Array.isArray(replay.request.input) ? replay.request.input[0] : undefined;
        assert.equal(thought?.type, 'reasoning');
        assert.equal(thought.id, ROUTER_ID);
        assert.equal(thought.providerState, undefined);
        assert.equal(thought.encryptedContent, undefined);
        assert.deepEqual(thought.summary, []);
        assert.deepEqual(thought.content, [{ type: 'reasoning_text', text: 'a visible thought' }]);
      }
    });

    it('rejects altered unsigned thinking echoes and malformed carriers', () => {
      const options = { encryptedReasoningRequested: true, providerDialectId: 'anthropic.messages' };
      const item = reasoningOut(encodeCanonicalResponsesResponse(result(stateless()), ingress, options))!;
      for (const change of [
        { id: 'rs_provider' }, { id: `rs_tokedex_${'b'.repeat(32)}` },
        { summary: [{ type: 'summary_text', text: 'different' }] }, { content: [{ type: 'reasoning_text', text: 'different' }] },
        { encrypted_content: 'tokedex.unsigned-thinking.v1:wrong' }, { encrypted_content: 'tokedex.unsigned-thinking.v2:' },
      ]) assert.throws(() => decode({ model: 'aa/any', input: [{ ...item, ...change }] }), /invalid unsigned thinking echo/);
      assert.equal(reasoningOut(encodeCanonicalResponsesResponse(result(stateless()), ingress,
        { providerDialectId: 'anthropic.messages' }))?.['encrypted_content'], undefined);
    });

    it('never replaces real replay state with the marker', () => {
      const signed = response([{
        type: 'reasoning', id: ROUTER_ID, assistantMessageId: 'msg_thought', status: 'completed',
        content: [{ type: 'reasoning_text', text: 'a visible thought' }], summary: [],
        providerState: [{ type: 'anthropic.thinking', signature: 'sig' }],
      }]);
      const item = reasoningOut(encodeCanonicalResponsesResponse(result(signed), ingress, { encryptedReasoningRequested: true, providerDialectId: 'anthropic.messages' }));
      assert.equal(item?.['encrypted_content'], 'tokedex.anthropic-thinking.v1:sig');
    });

    it('marks a streamed stateless reasoning item too', () => {
      const event = {
        type: 'response.output_item.done', responseId: 'resp_1', sequenceNumber: 1, outputIndex: 0,
        item: stateless().output[0]!,
      } as CanonicalStreamEvent;
      const [frame] = encodeCanonicalResponsesEvent(
        { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event },
        { ...ingress, transport: 'sse' },
        { encryptedReasoningRequested: true },
      );
      assert.equal(((frame as Record<string, unknown>)['item'] as Record<string, unknown>)['encrypted_content'], MARKER);
    });

    it('drops the marker on the way back, so nothing is forwarded upstream', () => {
      const item = reasoningOut(encodeCanonicalResponsesResponse(result(stateless()), ingress, { encryptedReasoningRequested: true }));
      const replay = decode({ model: 'aa/any', store: false, include: ['reasoning.encrypted_content'], input: [item] });
      const replayItem = Array.isArray(replay.request.input) ? replay.request.input[0] : undefined;
      if (replayItem?.type !== 'reasoning') throw new Error('expected reasoning replay item');
      assert.equal(replayItem.encryptedContent, undefined);
      assert.equal(replayItem.providerState, undefined);
      assert.deepEqual(replayItem.content, [{ type: 'reasoning_text', text: 'a visible thought' }]);
    });

    it('refuses a malformed marker and a marker on an item the router did not issue', () => {
      assert.throws(
        () => decode({ model: 'aa/any', input: [{ type: 'reasoning', id: ROUTER_ID, summary: [], encrypted_content: `${MARKER}payload` }] }),
        /malformed no-replay-state marker/,
      );
      assert.throws(
        () => decode({ model: 'aa/any', input: [{ type: 'reasoning', id: ROUTER_ID, summary: [], encrypted_content: 'tokedex.no-replay-state.v2:' }] }),
        /malformed no-replay-state marker/,
      );
      assert.throws(
        () => decode({ model: 'aa/any', input: [{ type: 'reasoning', id: 'rs_provider', summary: [], encrypted_content: MARKER }] }),
        /reasoning item the router did not issue/,
      );
    });

    it('round-trips provider bytes that look like a router envelope exactly, by escape', () => {
      for (const id of ['rs_provider_fixture', ROUTER_ID]) for (const carried of [MARKER, 'tokedex.bedrock-reasoning.v1:provider-bytes', 'tokedex.unsigned-thinking.v1:provider-bytes']) {
        const label = `${id} ${carried}`;
        const owned = response([{
          type: 'reasoning', id, idSource: 'provider', assistantMessageId: 'msg_thought', status: 'completed',
          content: [], summary: [], encryptedContent: carried,
          providerState: [{ type: 'openai.reasoning', itemId: id, encryptedContent: carried }],
        }]);
        const item = reasoningOut(encodeCanonicalResponsesResponse(result(owned), ingress, { encryptedReasoningRequested: true }));
        assert.equal(item?.['encrypted_content'], `tokedex.opaque-encrypted-content.v1:${JSON.stringify(carried)}`, label);
        const replay = decode({ model: 'aa/openai', store: false, include: ['reasoning.encrypted_content'], input: [item] });
        const replayItem = Array.isArray(replay.request.input) ? replay.request.input[0] : undefined;
        if (replayItem?.type !== 'reasoning') throw new Error('expected reasoning replay item');
        assert.equal(replayItem.id, id, label);
        assert.equal(replayItem.encryptedContent, carried, label);
        assert.deepEqual(replayItem.providerState, [{ type: 'openai.reasoning', itemId: id, encryptedContent: carried }], label);
      }
    });
  });

  it('round-trips xAI encrypted reasoning through its own envelope, never as a plain blob', () => {
    const canonical = response([{
      type: 'reasoning',
      id: 'rs_xai',
      assistantMessageId: 'msg_xai',
      status: 'completed',
      content: [],
      summary: [{ type: 'summary_text', text: 'compared the options' }],
      providerState: [{ type: 'xai.reasoning', encryptedContent: 'xai-blob/opaque=' }],
    }]);
    const wire = encodeCanonicalResponsesResponse(result(canonical), ingress);
    const item = (wire['output'] as Array<Record<string, unknown>>)[0];
    assert.equal(item?.['encrypted_content'], 'tokedex.xai-reasoning.v1:xai-blob/opaque=');

    const replay = decode({ model: 'aa/xai', input: [item] });
    const replayItem = Array.isArray(replay.request.input) ? replay.request.input[0] : undefined;
    if (replayItem?.type !== 'reasoning') throw new Error('expected reasoning replay item');
    assert.deepEqual(replayItem.providerState, [{ type: 'xai.reasoning', encryptedContent: 'xai-blob/opaque=' }]);
    assert.equal(replayItem.encryptedContent, undefined);
  });

  it('reads an un-enveloped encrypted_content as OpenAI state and refuses an empty xAI envelope', () => {
    const plain = decode({ model: 'aa/xai', input: [{ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'openai-blob' }] });
    const plainItem = Array.isArray(plain.request.input) ? plain.request.input[0] : undefined;
    if (plainItem?.type !== 'reasoning') throw new Error('expected reasoning replay item');
    assert.equal(plainItem.providerState?.[0]?.type, 'openai.reasoning');

    assert.throws(
      () => decode({ model: 'aa/xai', input: [{ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'tokedex.xai-reasoning.v1:' }] }),
      /empty xAI reasoning envelope/,
    );
  });

  it('refuses to publish xAI state beside a raw encrypted blob', () => {
    const canonical = response([{
      type: 'reasoning',
      id: 'rs_xai',
      assistantMessageId: 'msg_xai',
      status: 'completed',
      content: [],
      summary: [],
      encryptedContent: 'xai-blob',
      providerState: [{ type: 'xai.reasoning', encryptedContent: 'xai-blob' }],
    }]);
    assert.throws(() => encodeCanonicalResponsesResponse(result(canonical), ingress), FidelityError);
  });

  it('refuses MiniMax signed thinking echoed through the replayable Chat SDK carrier at both fidelities', () => {
    const native = decodeAnthropicResponse({
      id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture-source',
      content: [{ type: 'thinking', thinking: 'private source thought', signature: 'fixture-source-signature' }, { type: 'text', text: 'visible answer' }],
      stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    }, { profile: ANTHROPIC_MESSAGES_PROFILE, publicResponseIdFor: () => 'resp_fixture' }, 'minimax');
    const chat = encodeReplayableChatSdkResponse(native);
    assert.ok(chat.assistant);
    const request = decodeChatSdkRequest({ model: 'fixture-target', messages: [{ role: 'user', content: 'question' }, chat.assistant, { role: 'user', content: 'continue' }] });
    assertCanonicalResponseRequest(request);
    assert.ok(Array.isArray(request.input));
    assert.deepEqual(request.input.find((item) => item.type === 'reasoning')?.providerState, [{ type: 'minimax.thinking', signature: 'fixture-source-signature' }]);
    for (const policy of ['strict', 'best_effort'] as const) {
      const report = analyzeResponsesRequest(request, OPENAI_RESPONSES_PROFILE, policy);
      assert.equal(report.fidelity, 'unsupported', JSON.stringify(report));
      assert.ok(report.issues.some((issue) => issue.code === 'provider.fidelity.openai.foreign_reasoning_state' && issue.path === '$.input[1].providerState'));
      assert.deepEqual(report.degradations, []);
      const context = providerEgressContext(OPENAI_RESPONSES_PROFILE, 'https://provider.test/v1/responses', undefined, fidelityDecision(OPENAI_RESPONSES_PROFILE, fidelityReport(), policy));
      assert.throws(() => encodeResponsesRequest(request, context), (error: unknown) => error instanceof FidelityError
        && error.issues.some((issue) => issue.code === 'provider.fidelity.openai.foreign_reasoning_state' && issue.path === '$.input[1].providerState'));
    }
  });



  for (const [label, item] of [
    ['a bare item reference', { type: 'item_reference', id: 'rs_xai_origin' }],
    ['a reasoning item with no state', { type: 'reasoning', id: 'rs_xai_origin', assistantMessageId: 'am_1', content: [], summary: [{ type: 'summary_text', text: 'plan' }] }],
  ] as const) {
    it(`never forwards an xAI reasoning id to OpenAI in ${label}`, () => {
      for (const policy of ['strict', 'best_effort'] as const) {
        const context = providerEgressContext(
          OPENAI_RESPONSES_PROFILE,
          'https://provider.test/v1/responses',
          undefined,
          fidelityDecision(OPENAI_RESPONSES_PROFILE, fidelityReport([], policy)),
        );
        assert.throws(() => encodeResponsesRequest({ model: 'gpt-5.6-luna', input: [item] }, context), (error: unknown) => {
          assert.ok(error instanceof FidelityError);
          assert.equal(error.issues[0]?.code, 'provider.fidelity.openai.foreign_reasoning_state');
          return true;
        });
      }
    });
  }

  it('preserves ordered reasoning, summaries, encrypted content, refusal, annotations, and public IDs', () => {
    const canonical = response([
      {
        type: 'reasoning',
        id: 'rs_public',
        assistantMessageId: 'msg_group',
        status: 'completed',
        content: [{ type: 'reasoning_text', text: 'raw thought' }],
        summary: [{ type: 'summary_text', text: 'safe summary' }],
        encryptedContent: 'encrypted-state',
        providerState: [{ type: 'openai.reasoning', itemId: 'rs_public', encryptedContent: 'encrypted-state' }],
      },
      {
        type: 'message',
        id: 'msg_public',
        assistantMessageId: 'msg_group',
        role: 'assistant',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: 'answer',
            annotations: [{ type: 'provider_citation', dialect: 'openai.responses', citation: { snake_case_key: { Mixed_Key: 2 } } }],
          },
          { type: 'refusal', refusal: 'not this part' },
        ],
      },
      {
        type: 'opaque',
        id: 'opaque_public',
        assistantMessageId: 'msg_group',
        dialect: 'openai.responses',
        nativeType: 'future.output_item',
        data: { snake_case_payload: { Mixed_Key: 'exact' } },
      },
    ]);
    const wire = encodeCanonicalResponsesResponse(result(canonical), ingress);

    assert.equal(wire['id'], 'resp_public_123');
    assert.equal(JSON.stringify(wire).includes('provider_secret_456'), false);
    assert.equal(JSON.stringify(wire).includes('provider_invocation'), false);
    const output = wire['output'] as readonly Record<string, unknown>[];
    assert.deepEqual(output[0], {
      type: 'reasoning',
      id: 'rs_public',
      status: 'completed',
      content: [{ type: 'reasoning_text', text: 'raw thought' }],
      summary: [{ type: 'summary_text', text: 'safe summary' }],
      encrypted_content: 'encrypted-state',
    });
    assert.deepEqual((output[1]?.['content'] as readonly Record<string, unknown>[])[0]?.['annotations'], [
      { snake_case_key: { Mixed_Key: 2 } },
    ]);
    assert.deepEqual(output[2], {
      type: 'future.output_item',
      id: 'opaque_public',
      snake_case_payload: { Mixed_Key: 'exact' },
    });
  });

  it('round-trips response extensions without changing key spelling', () => {
    const canonical = {
      ...response(),
      extensions: { 'openai.responses': { x_snake_extension: { Nested_Key: 'same' } } },
    };
    assert.deepEqual(encodeCanonicalResponsesResponse(result(canonical), ingress)['x_snake_extension'], { Nested_Key: 'same' });
  });


  it('emits the exact Responses usage detail schema and rejects details without a carrier', () => {
    const wire = encodeCanonicalResponsesResponse(result(response()), ingress);
    assert.deepEqual(wire['usage'], {
      input_tokens: 12,
      output_tokens: 8,
      total_tokens: 20,
      input_tokens_details: { cached_tokens: 4, cache_write_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 3 },
    });
    const invalid = result({
      ...response(),
      usage: {
        inputTokens: 12,
        outputTokens: 8,
        totalTokens: 20,
        outputTokensDetails: { reasoningTokens: 3, acceptedPredictionTokens: 1 },
      },
    });
    assert.throws(() => encodeCanonicalResponsesResponse(invalid, ingress), FidelityError);
    assert.equal(canonicalResponsesPublicEgressCodec.analyzeResponse(invalid, ingress).fidelity, 'unsupported');

    const invalidInput = result({
      ...response(),
      usage: {
        inputTokens: 12,
        outputTokens: 8,
        totalTokens: 20,
        inputTokensDetails: { toolUseTokens: 1 },
      },
    });
    assert.throws(() => encodeCanonicalResponsesResponse(invalidInput, ingress), (error: unknown) => error instanceof FidelityError
      && error.issues[0]?.path === '$.usage.inputTokensDetails.toolUseTokens');

    const routineZeroDetails = result({
      ...response(),
      usage: {
        inputTokens: 12,
        outputTokens: 8,
        totalTokens: 20,
        inputTokensDetails: { toolUseTokens: 0 },
        outputTokensDetails: { acceptedPredictionTokens: 0, rejectedPredictionTokens: 0 },
      },
    });
    assert.deepEqual(encodeCanonicalResponsesResponse(routineZeroDetails, ingress)['usage'], {
      input_tokens: 12,
      output_tokens: 8,
      total_tokens: 20,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    });
  });


  it('losslessly projects normalized answer tokens through sync and streaming terminal usage', () => {
    const canonical = productionReasoningResponse();
    assert.deepEqual(canonical.usage?.outputTokensDetails, { reasoningTokens: 3, answerTokens: 5 });

    const sync = encodeCanonicalResponsesResponse(result(canonical), ingress);
    assert.deepEqual((sync['usage'] as Record<string, unknown>)['output_tokens_details'], {
      reasoning_tokens: 3,
    });
    assert.equal(canonicalResponsesPublicEgressCodec.analyzeResponse(result(canonical), ingress).fidelity, 'native');

    const [terminal] = encodeCanonicalResponsesEvent({
      responseIndex: 0,
      inputIndex: 0,
      candidateIndex: 0,
      event: {
        type: 'response.completed',
        sequenceNumber: 10,
        responseId: canonical.id,
        response: canonical,
      },
    }, ingress);
    assert.deepEqual(terminal?.['response'], sync);
  });


  it('rejects inconsistent or non-derivable answer tokens identically for analysis, sync, and stream', () => {
    const cases = [
      { reasoningTokens: 3, answerTokens: 4 },
      { answerTokens: 7 },
    ] as const;
    for (const outputTokensDetails of cases) {
      const canonical = {
        ...response(),
        usage: {
          inputTokens: 12,
          outputTokens: 8,
          totalTokens: 20,
          outputTokensDetails,
        },
      };
      const invocation = result(canonical);
      const issue = canonicalResponsesPublicEgressCodec.analyzeResponse(invocation, ingress).issues[0];
      assert.equal(issue?.path, '$.usage.outputTokensDetails.answerTokens');
      assert.throws(() => encodeCanonicalResponsesResponse(invocation, ingress), (error: unknown) => error instanceof FidelityError
        && error.issues[0]?.path === issue?.path);
      assert.throws(() => encodeCanonicalResponsesEvent({
        responseIndex: 0,
        inputIndex: 0,
        candidateIndex: 0,
        event: {
          type: 'response.completed',
          sequenceNumber: 10,
          responseId: canonical.id,
          response: canonical,
        },
      }, ingress), (error: unknown) => error instanceof FidelityError
        && error.issues[0]?.path === issue?.path);
    }
  });

  it('preserves incomplete and failed response semantics without flattening details', () => {
    const incomplete = {
      ...response(),
      status: 'incomplete' as const,
      incompleteDetails: { reason: 'content_filter', provider_detail_key: { Mixed_Key: true } },
      termination: { reason: 'content_filter' as const, nativeReason: 'content_filter' },
    };
    const incompleteWire = encodeCanonicalResponsesResponse(result(incomplete), ingress);
    assert.equal(incompleteWire['status'], 'incomplete');
    assert.deepEqual(incompleteWire['incomplete_details'], {
      reason: 'content_filter',
      provider_detail_key: { Mixed_Key: true },
    });

    const failed = {
      ...response(),
      status: 'failed' as const,
      error: { code: 'provider_error', message: 'failed', param: null },
      termination: { reason: 'error' as const, nativeReason: 'failed' },
    };
    assert.deepEqual(encodeCanonicalResponsesResponse(result(failed), ingress)['error'], {
      code: 'provider_error', message: 'failed', param: null,
    });
  });

  it('analyzeResponse covers deterministic encoder rejections', () => {
    const invalid = result(response([{
      type: 'message',
      id: 'msg_1',
      assistantMessageId: 'group_1',
      role: 'assistant',
      content: [{ type: 'output_media', modality: 'image', source: { type: 'url', url: 'https://example.test/a.png' } }],
    }]));
    const report = canonicalResponsesPublicEgressCodec.analyzeResponse(invalid, ingress);
    assert.equal(report.fidelity, 'unsupported');
    assert.throws(() => canonicalResponsesPublicEgressCodec.encodeResponse(invalid, ingress));
  });

  it('buffers exactly one non-empty Google function replay signature and rejects every other carrier', () => {
    const functionCall = (providerState: unknown) => result(response([{
      type: 'function_call' as const,
      id: 'fc_google',
      assistantMessageId: 'am_google',
      status: 'completed' as const,
      callId: 'call_google',
      callIdSource: 'provider' as const,
      name: 'weather',
      arguments: '{}',
      providerState,
    }] as unknown as CanonicalResponse['output']));
    const wire = encodeCanonicalResponsesResponse(functionCall([
      { type: 'google.thought_signature', signature: 'U0lHTkVE', encoding: 'base64' },
    ]), ingress);
    assert.deepEqual(((wire as unknown as Record<string, unknown>).output as readonly Record<string, unknown>[])[0]?.extra_content, {
      google: { thought_signature: 'U0lHTkVE' },
    });
    for (const state of [
      [],
      [{ type: 'google.thought_signature', signature: '', encoding: 'base64' }],
      [{ type: 'anthropic.thinking', signature: 'x' }],
      [
        { type: 'google.thought_signature', signature: 'A', encoding: 'base64' },
        { type: 'google.thought_signature', signature: 'B', encoding: 'base64' },
      ],
      'malformed',
    ]) {
      assert.throws(() => encodeCanonicalResponsesResponse(functionCall(state), ingress));
    }
  });
});

describe('canonical Responses public streaming egress', () => {
  it('carries exactly one non-empty Google function replay signature and rejects every other carrier', () => {
    const event = (providerState: unknown) => ({
      responseIndex: 0, inputIndex: 0, candidateIndex: 0,
      event: { type: 'response.output_item.done' as const, sequenceNumber: 1, responseId: 'resp_google', outputIndex: 0,
        item: { type: 'function_call' as const, id: 'fc_google', assistantMessageId: 'am_google', status: 'completed' as const, callId: 'call_google', callIdSource: 'provider' as const, name: 'weather', arguments: '{}', providerState } },
    });
    const wire = encodeCanonicalResponsesEvent(event([{ type: 'google.thought_signature', signature: 'U0lHTkVE', encoding: 'base64' }]) as unknown as ModelStreamEvent, ingress)[0] as Record<string, unknown>;
    assert.deepEqual((wire.item as Record<string, unknown>).extra_content, { google: { thought_signature: 'U0lHTkVE' } });
    for (const state of [[], [{ type: 'google.thought_signature', signature: '', encoding: 'base64' }], [{ type: 'anthropic.thinking', signature: 'x' }], [{ type: 'google.thought_signature', signature: 'A', encoding: 'base64' }, { type: 'google.thought_signature', signature: 'B', encoding: 'base64' }], 'malformed']) {
      assert.throws(() => encodeCanonicalResponsesEvent(event(state) as unknown as ModelStreamEvent, ingress));
    }
  });
  it('rejects an invocation-level terminal that Responses cannot represent', () => {
    const invocationTerminal: ModelStreamEvent = {
      event: { type: 'invocation.completed', sequenceNumber: 0, result: { invocation: { id: 'blocked' }, responses: [], coordinates: [], extensions: { 'google.gemini': { promptFeedback: { blockReason: 'SAFETY' } } } } },
    };
    assert.throws(() => encodeCanonicalResponsesEvent(invocationTerminal, ingress), FidelityError);
  });

  it('emits a terminal response snapshot identical to synchronous egress', () => {
    const canonical = response([{
      type: 'reasoning',
      id: 'rs_1',
      assistantMessageId: 'group_1',
      content: [{ type: 'reasoning_text', text: 'raw' }],
      summary: [{ type: 'summary_text', text: 'summary' }],
      encryptedContent: 'encrypted',
      providerState: [{ type: 'openai.reasoning', itemId: 'rs_1', encryptedContent: 'encrypted' }],
    }]);
    const sync = encodeCanonicalResponsesResponse(result(canonical), ingress);
    const [terminal] = encodeCanonicalResponsesEvent({
      responseIndex: 0,
      inputIndex: 0,
      candidateIndex: 0,
      event: { type: 'response.completed', sequenceNumber: 12, responseId: canonical.id, response: canonical },
    }, ingress);
    assert.deepEqual(terminal?.['response'], sync);
  });

  it('keeps concurrent stream mappings isolated without codec-global state', async () => {
    const encode = async (responseId: string, itemId: string, sequenceNumber: number) => {
      await Promise.resolve();
      return encodeCanonicalResponsesEvent({
        responseIndex: 0,
        inputIndex: 0,
        candidateIndex: 0,
        event: {
          type: 'response.output_text.delta',
          sequenceNumber,
          responseId,
          itemId,
          outputIndex: 0,
          contentIndex: 0,
          delta: responseId,
        },
      }, ingress)[0];
    };
    const [first, second] = await Promise.all([
      encode('resp_A', 'item_A', 1),
      encode('resp_B', 'item_B', 99),
    ]);
    assert.deepEqual(first, { type: 'response.output_text.delta', sequence_number: 1, item_id: 'item_A', output_index: 0, content_index: 0, delta: 'resp_A', logprobs: [] });
    assert.deepEqual(second, { type: 'response.output_text.delta', sequence_number: 99, item_id: 'item_B', output_index: 0, content_index: 0, delta: 'resp_B', logprobs: [] });
  });


  it('keeps a translated search id without exposing its internal origin in buffered or streamed Responses', () => {
    const search = { type: 'web_search_call', id: 'ws_public', status: 'completed', action: { type: 'search', query: 'topic' } } as const;
    const item = { ...search, idSource: 'router', assistantMessageId: 'turn' } as const;
    const canonical = response([item]);
    assert.deepEqual(encodeCanonicalResponsesResponse(result(canonical), ingress).output, [search]);
    const [wire] = encodeCanonicalResponsesEvent({
      responseIndex: 0, inputIndex: 0, candidateIndex: 0,
      event: { type: 'response.output_item.done', sequenceNumber: 1, responseId: canonical.id, outputIndex: 0, item },
    }, ingress);
    assert.deepEqual(wire?.item, search);
  });

  it('emits schema-aligned SSE fields for lifecycle, item, content, delta, tool, hosted, and terminal events', () => {
    const canonical = response();
    const cases: readonly [CanonicalStreamEvent, readonly string[]][] = [
      [{ type: 'response.created', sequenceNumber: 0, responseId: canonical.id, response: { ...canonical, status: 'in_progress' } }, ['type', 'sequence_number', 'response']],
      [{ type: 'response.output_item.added', sequenceNumber: 1, responseId: canonical.id, outputIndex: 0, item: { type: 'message', id: 'msg_1', assistantMessageId: 'group_1', role: 'assistant', content: [] } }, ['type', 'sequence_number', 'output_index', 'item']],
      [{ type: 'response.content_part.added', sequenceNumber: 2, responseId: canonical.id, itemId: 'msg_1', outputIndex: 0, contentIndex: 0, part: { type: 'output_text', text: '', annotations: [] } }, ['type', 'sequence_number', 'item_id', 'output_index', 'content_index', 'part']],
      [{ type: 'response.output_text.delta', sequenceNumber: 3, responseId: canonical.id, itemId: 'msg_1', outputIndex: 0, contentIndex: 0, delta: 'a' }, ['type', 'sequence_number', 'item_id', 'output_index', 'content_index', 'delta', 'logprobs']],
      [{ type: 'response.reasoning_summary_text.delta', sequenceNumber: 4, responseId: canonical.id, itemId: 'rs_1', outputIndex: 1, contentIndex: 0, summaryIndex: 0, delta: 's' }, ['type', 'sequence_number', 'item_id', 'output_index', 'summary_index', 'delta']],
      [{ type: 'response.function_call_arguments.delta', sequenceNumber: 5, responseId: canonical.id, itemId: 'call_1', outputIndex: 2, delta: '{}'}, ['type', 'sequence_number', 'item_id', 'output_index', 'delta']],
      [{ type: 'response.function_call_arguments.done', sequenceNumber: 6, responseId: canonical.id, itemId: 'call_1', outputIndex: 2, name: 'lookup', value: '{}'}, ['type', 'sequence_number', 'item_id', 'output_index', 'name', 'arguments']],
      [{ type: 'response.hosted_tool.progress', sequenceNumber: 7, responseId: canonical.id, itemId: 'search_1', outputIndex: 3, family: 'web_search_call', nativeEventType: 'response.web_search_call.searching', payload: { custom_key: true } }, ['custom_key', 'type', 'sequence_number', 'item_id', 'output_index']],
      [{ type: 'response.audio.delta', sequenceNumber: 8, responseId: canonical.id, itemId: 'audio_1', outputIndex: 4, contentIndex: 0, delta: 'data' }, ['type', 'sequence_number', 'response_id', 'delta']],
      [{ type: 'response.audio.transcript.done', sequenceNumber: 9, responseId: canonical.id, itemId: 'audio_1', outputIndex: 4, contentIndex: 0, transcript: 'done' }, ['type', 'sequence_number', 'response_id']],
      [{ type: 'error', sequenceNumber: 10, responseId: canonical.id, error: { code: 'bad_request', message: 'bad', param: null } }, ['type', 'sequence_number', 'code', 'message', 'param']],
      [{ type: 'response.completed', sequenceNumber: 11, responseId: canonical.id, response: canonical }, ['type', 'sequence_number', 'response']],
    ];
    for (const [event, expectedKeys] of cases) {
      const [wire] = encodeCanonicalResponsesEvent({ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event }, ingress);
      assert.deepEqual(Object.keys(wire ?? {}), expectedKeys, event.type);
    }
    const [textDone] = encodeCanonicalResponsesEvent({
      responseIndex: 0,
      inputIndex: 0,
      candidateIndex: 0,
      event: { type: 'response.output_text.done', sequenceNumber: 12, responseId: canonical.id, itemId: 'msg_1', outputIndex: 0, contentIndex: 0, text: 'done' },
    }, ingress);
    assert.deepEqual(textDone?.['logprobs'], []);
    assert.throws(() => encodeCanonicalResponsesEvent({
      responseIndex: 0,
      inputIndex: 0,
      candidateIndex: 0,
      event: { type: 'response.output_text.done', sequenceNumber: 13, responseId: canonical.id, itemId: 'msg_1', outputIndex: 0, contentIndex: 0 },
    }, ingress), /text/);
  });

  it('preserves opaque and hosted payload keys exactly with native coordinates', () => {
    const opaque: ModelStreamEvent = {
      responseIndex: 0,
      inputIndex: 0,
      candidateIndex: 0,
      event: {
        type: 'opaque',
        sequenceNumber: 7,
        responseId: 'resp_public_123',
        dialect: 'openai.responses',
        nativeType: 'response.future.delta',
        data: { snake_case_payload: { Mixed_Key: 3 } },
      },
    };
    assert.deepEqual(encodeCanonicalResponsesEvent(opaque, ingress), [{
      type: 'response.future.delta',
      sequence_number: 7,
      snake_case_payload: { Mixed_Key: 3 },
    }]);

    const hosted: ModelStreamEvent = {
      responseIndex: 0,
      inputIndex: 0,
      candidateIndex: 0,
      event: {
        type: 'response.hosted_tool.progress',
        sequenceNumber: 8,
        responseId: 'resp_public_123',
        itemId: 'item_1',
        outputIndex: 2,
        family: 'web_search_call',
        nativeEventType: 'response.web_search_call.searching',
        payload: { snake_case_payload: { Mixed_Key: 4 } },
      },
    };
    assert.deepEqual(encodeCanonicalResponsesEvent(hosted, ingress), [{
      type: 'response.web_search_call.searching',
      sequence_number: 8,
      item_id: 'item_1',
      output_index: 2,
      snake_case_payload: { Mixed_Key: 4 },
    }]);
  });

  it('preserves same-native custom grammar, replay status, choice, and ordered calls', () => {
    const request = {
      model: 'gpt-5.6-luna',
      input: [
        { type: 'message', role: 'user', content: 'run it' },
        { type: 'custom_tool_call', id: 'call-item', assistantMessageId: 'msg_1', callId: 'call_1', callIdSource: 'provider', name: 'shell', input: 'echo ready', status: 'completed' },
        { type: 'custom_tool_call_output', id: 'output-item', callId: 'call_1', output: 'ready', status: 'completed' },
      ],
      tools: [
        { type: 'custom', name: 'shell', format: { type: 'text' } },
        { type: 'custom', name: 'lark', format: { type: 'grammar', syntax: 'lark', definition: 'start: WORD' } },
        { type: 'custom', name: 'regex', format: { type: 'grammar', syntax: 'regex', definition: '[a-z]+' } },
      ],
      toolChoice: { type: 'custom', name: 'shell' },
    } as const;
    assert.doesNotThrow(() => assertCompiledOpenAiResponsesCustomTools(request, true));
    const wire = encodeResponsesRequest(request, openAiEgressContext());
    assert.deepEqual(wire['tools'], request.tools);
    assert.deepEqual(wire['tool_choice'], { type: 'custom', name: 'shell' });
    assert.deepEqual(wire['input'], [
      { type: 'message', role: 'user', content: 'run it' },
      { type: 'custom_tool_call', id: 'call-item', status: 'completed', call_id: 'call_1', name: 'shell', input: 'echo ready' },
      { type: 'custom_tool_call_output', id: 'output-item', status: 'completed', call_id: 'call_1', output: 'ready' },
    ]);
  });

  it('preserves the bounded Codex namespaced custom declaration and replay form', () => {
    const request = {
      model: 'gpt-5.6-luna',
      input: [
        {
          type: 'additional_tools', id: 'tools_fixture', role: 'developer', tools: [{
            type: 'namespace', config: {
              name: 'fixture_namespace', description: 'fixture tools', tools: [
                { type: 'custom', name: 'exec', description: 'execute', format: { type: 'grammar', syntax: 'lark', definition: 'start: WORD' } },
                { type: 'function', name: 'wait', description: 'wait', strict: false, parameters: { type: 'object', additionalProperties: false } },
                { type: 'function', name: 'request_user_input', description: 'ask', strict: false, parameters: { type: 'object', additionalProperties: false } },
              ],
            },
          }],
        },
        { type: 'custom_tool_call', id: 'call-item', assistantMessageId: 'msg_1', callId: 'call_1', callIdSource: 'provider', name: 'exec', namespace: 'fixture_namespace', input: 'WORD', status: 'completed' },
        { type: 'custom_tool_call_output', id: 'output-item', callId: 'call_1', output: [{ type: 'input_text', text: 'one' }, { type: 'input_text', text: 'two' }, { type: 'input_text', text: 'three' }] },
        { type: 'function_call', id: 'function-item', assistantMessageId: 'msg_2', callId: 'call_2', callIdSource: 'provider', name: 'wait', namespace: 'fixture_namespace', arguments: '{}' },
        { type: 'function_call_output', id: 'function-output-item', callId: 'call_2', name: 'wait', namespace: 'fixture_namespace', output: 'done' },
      ],
      toolChoice: 'auto',
    } as const;
    assert.doesNotThrow(() => assertCompiledOpenAiResponsesNamespacedCustomTools(request, true));
    assert.deepEqual(encodeResponsesRequest(request, openAiEgressContext())['input'], [
      {
        type: 'additional_tools', id: 'tools_fixture', role: 'developer', tools: [{
          type: 'namespace', name: 'fixture_namespace', description: 'fixture tools', tools: [
            { type: 'custom', name: 'exec', description: 'execute', format: { type: 'grammar', syntax: 'lark', definition: 'start: WORD' } },
            { type: 'function', name: 'wait', description: 'wait', strict: false, parameters: { type: 'object', additionalProperties: false } },
            { type: 'function', name: 'request_user_input', description: 'ask', strict: false, parameters: { type: 'object', additionalProperties: false } },
          ],
        }],
      },
      { type: 'custom_tool_call', id: 'call-item', status: 'completed', call_id: 'call_1', name: 'exec', namespace: 'fixture_namespace', input: 'WORD' },
      { type: 'custom_tool_call_output', id: 'output-item', call_id: 'call_1', output: [{ type: 'input_text', text: 'one' }, { type: 'input_text', text: 'two' }, { type: 'input_text', text: 'three' }] },
      { type: 'function_call', id: 'function-item', call_id: 'call_2', name: 'wait', namespace: 'fixture_namespace', arguments: '{}' },
      { type: 'function_call_output', id: 'function-output-item', call_id: 'call_2', name: 'wait', namespace: 'fixture_namespace', output: 'done' },
    ]);
  });


  it('keeps a Codex-provided id on an additional_tools declaration', () => {
    const request = decode({
      model: 'gpt-5.6-luna',
      input: [
        { type: 'message', role: 'user', content: 'run it' },
        {
          type: 'additional_tools', id: 'codex_tools_1', role: 'developer', tools: [{
            type: 'namespace', name: 'fixture_namespace', description: 'fixture tools', tools: [
              { type: 'function', name: 'wait', description: 'wait', strict: false, parameters: { type: 'object', additionalProperties: false } },
            ],
          }],
        },
      ],
    }).request;
    const declaration = (request.input as readonly InputItem[])[1] as Extract<InputItem, { type: 'additional_tools' }>;
    assert.equal(declaration.id, 'codex_tools_1');
    assert.doesNotThrow(() => assertCompiledOpenAiResponsesNamespacedCustomTools(request, true));
    const wire = encodeResponsesRequest(request, openAiEgressContext())['input'] as readonly Record<string, unknown>[];
    assert.equal(wire[1]!['id'], 'codex_tools_1');
  });

  it('keeps native function replay controls scoped to an explicit namespace', () => {
    const request = {
      model: 'gpt-5.6-luna',
      input: [
        { type: 'function_call', id: 'ordinary-call', assistantMessageId: 'msg_1', callId: 'call_ordinary', callIdSource: 'provider', name: 'wait', arguments: '{}', status: 'completed' },
        { type: 'function_call_output', id: 'ordinary-output', callId: 'call_ordinary', name: 'wait', output: 'done', status: 'completed' },
        { type: 'function_call', id: 'namespaced-call', assistantMessageId: 'msg_2', callId: 'call_namespaced', callIdSource: 'provider', name: 'wait', namespace: 'functions', arguments: '{}', status: 'completed' },
        { type: 'function_call_output', id: 'namespaced-output', callId: 'call_namespaced', namespace: 'functions', output: 'done', status: 'completed' },
      ],
    } as const;
    assert.deepEqual(encodeResponsesRequest(request, openAiEgressContext())['input'], [
      { type: 'function_call', id: 'ordinary-call', call_id: 'call_ordinary', name: 'wait', arguments: '{}' },
      { type: 'function_call_output', id: 'ordinary-output', call_id: 'call_ordinary', output: 'done' },
      { type: 'function_call', id: 'namespaced-call', call_id: 'call_namespaced', name: 'wait', namespace: 'functions', arguments: '{}' },
      { type: 'function_call_output', id: 'namespaced-output', call_id: 'call_namespaced', namespace: 'functions', output: 'done' },
    ]);

    const stream = encodeCanonicalResponsesEvent({
      responseIndex: 0, inputIndex: 0, candidateIndex: 0,
      event: {
        type: 'response.output_item.done', sequenceNumber: 1, responseId: 'resp_1', outputIndex: 0,
        item: request.input[2],
      },
    }, ingress)[0] as Record<string, unknown>;
    assert.deepEqual(stream['item'], {
      type: 'function_call', id: 'namespaced-call', status: 'completed', call_id: 'call_namespaced', name: 'wait', namespace: 'functions', arguments: '{}',
    });
    const providerIngress: ProviderIngressContext = {
      profile: OPENAI_RESPONSES_PROFILE,
      publicResponseIdFor: () => 'resp_public',
    };
    const providerResult = decodeResponsesResponseObject({
      id: 'resp_provider', object: 'response', model: 'gpt-5.6-luna', created_at: 1, status: 'completed',
      output: [
        { type: 'function_call', id: 'provider-call', status: 'completed', call_id: 'call_provider', name: 'wait', namespace: 'functions', arguments: '{}' },
        { type: 'function_call_output', id: 'provider-output', status: 'completed', call_id: 'call_provider', name: 'wait', namespace: 'functions', output: 'done' },
      ],
    }, providerIngress);
    const replay = { model: 'gpt-5.6-luna', input: providerResult.output } as const;
    assert.doesNotThrow(() => assertCompiledOpenAiResponsesNamespacedCustomTools(replay, true));
    assert.deepEqual(encodeResponsesRequest(replay, openAiEgressContext())['input'], [
      { type: 'function_call', id: 'provider-call', call_id: 'call_provider', name: 'wait', namespace: 'functions', arguments: '{}' },
      { type: 'function_call_output', id: 'provider-output', call_id: 'call_provider', name: 'wait', namespace: 'functions', output: 'done' },
    ]);
    assert.throws(
      () => assertCompiledOpenAiResponsesNamespacedCustomTools({
        model: 'gpt-5.6-luna', input: [{ ...request.input[2], status: 'unknown' }] as unknown as CanonicalResponse['output'],
      }, true),
      (error: unknown) => error instanceof FidelityError,
    );
  });

  it('rejects ambiguous and over-depth namespaced declarations before egress', () => {
    const namespace = (name: string, tools: readonly unknown[]) => ({
      type: 'namespace', config: { name, description: 'fixture tools', tools },
    });
    const custom = (name: string) => ({ type: 'custom', name, format: { type: 'grammar', syntax: 'lark', definition: 'start: WORD' } });
    const declaration = (id: string, tools: readonly unknown[]) => ({ type: 'additional_tools', id, role: 'developer', tools });
    let deep: unknown = custom('exec');
    for (let index = 0; index < 8; index += 1) deep = namespace(`nested_${index}`, [deep]);
    for (const request of [
      { model: 'gpt-5.6-luna', input: [declaration('duplicate', [namespace('one', [custom('exec')])]), declaration('duplicate', [namespace('two', [custom('exec')])])] },
      { model: 'gpt-5.6-luna', input: [declaration('tools_fixture', [namespace(7 as never, [custom('exec')])])] },
      { model: 'gpt-5.6-luna', input: [declaration('tools_fixture', [namespace('functions', [custom('exec'), custom('exec')])])] },
      { model: 'gpt-5.6-luna', input: [declaration('tools_fixture', [deep])] },
    ]) {
      assert.throws(
        () => assertCompiledOpenAiResponsesNamespacedCustomTools(request as never, true),
        (error: unknown) => error instanceof FidelityError,
      );
    }
  });

  it('admits a namespace declared more than once, across additional tools items or within one', () => {
    const namespace = (name: string, tools: readonly unknown[]) => ({
      type: 'namespace', config: { name, description: 'fixture tools', tools },
    });
    const custom = (name: string) => ({ type: 'custom', name, format: { type: 'grammar', syntax: 'lark', definition: 'start: WORD' } });
    const declaration = (id: string, tools: readonly unknown[]) => ({ type: 'additional_tools', id, role: 'developer', tools });
    // Codex sends a second declaration when its tool set changes mid-conversation.
    const request = {
      model: 'gpt-5.6-luna',
      input: [
        declaration('tools_first', [namespace('functions', [custom('exec'), custom('wait')]), namespace('clock', [custom('sleep')])]),
        declaration('tools_second', [namespace('functions', [custom('exec')])]),
      ],
    };
    assert.doesNotThrow(() => assertCompiledOpenAiResponsesNamespacedCustomTools(request as never, true));
    const repeatedInOne = {
      model: 'gpt-5.6-luna',
      input: [declaration('tools_first', [namespace('functions', [custom('exec')]), namespace('functions', [custom('exec'), custom('wait')])])],
    };
    assert.doesNotThrow(() => assertCompiledOpenAiResponsesNamespacedCustomTools(repeatedInOne as never, true));
  });

  it('rejects unqualified custom controls and cross-native custom projections', () => {
    const invalid = {
      model: 'gpt-5.6-luna', input: 'hello',
      tools: [{ type: 'custom', name: 'shell', format: { type: 'grammar', syntax: 'lark', definition: 'start: WORD', future: true } }],
    } as const;
    assert.throws(
      () => assertCompiledOpenAiResponsesCustomTools(invalid, true),
      (error: unknown) => error instanceof FidelityError && error.issues[0]?.path === '$.tools[0].format.future',
    );
    const custom = { model: 'gpt-5.6-luna', input: 'hello', tools: [{ type: 'custom', name: 'shell' }] } as const;
    assert.throws(
      () => assertCompiledOpenAiResponsesCustomTools(custom, false),
      (error: unknown) => error instanceof FidelityError && error.issues[0]?.path === '$.tools',
    );
  });


  it('admits a router-issued custom call ID only for approved best-effort translation', () => {
    const request = {
      model: 'fixture', fidelity: 'best_effort',
      input: [{ type: 'custom_tool_call', assistantMessageId: 'msg_1', callId: 'call_1', callIdSource: 'router', name: 'shell', input: 'echo ready' }],
    } as const;
    assert.doesNotThrow(() => assertCompiledOpenAiResponsesCustomTools(request, true, false));
    const invalidReplay = (error: unknown) => error instanceof FidelityError && error.issues[0]?.path === '$.input[0]';
    assert.throws(() => assertCompiledOpenAiResponsesCustomTools(request, true), invalidReplay);
    assert.throws(() => assertCompiledOpenAiResponsesCustomTools({ ...request, fidelity: 'strict' }, true, false), invalidReplay);
    assert.throws(
      () => assertCompiledOpenAiResponsesCustomTools(request, false, false),
      (error: unknown) => error instanceof FidelityError && error.issues[0]?.path === '$.tools',
    );
  });

  it('holds an earlier custom call to one rule in `instructions` and in `input`', () => {
    const call = { type: 'custom_tool_call', assistantMessageId: 'msg_1', callId: 'call_1', callIdSource: 'provider', name: 'shell', input: 'date' } as const;
    const extended = { ...call, extensions: { 'openai.responses': { future: true } } } as const;
    for (const [place, request] of [['input', (item: InputItem) => ({ model: 'fixture', input: [item] })], ['instructions', (item: InputItem) => ({ model: 'fixture', input: 'hello', instructions: [item] })]] as const) {
      assert.doesNotThrow(() => assertCompiledOpenAiResponsesCustomTools(request(call), true));
      // The provider's codec sends an unknown field, leaves it out or refuses it.
      assert.doesNotThrow(() => assertCompiledOpenAiResponsesCustomTools(request(extended), true));
      assert.throws(() => assertCompiledOpenAiResponsesCustomTools(request(call), false), (error: unknown) => error instanceof FidelityError && error.issues[0]?.path === '$.tools', place);
    }
  });

  it('refuses a custom output file name that Responses cannot send beside a URL', () => {
    const request = {
      model: 'gpt-5.6-luna',
      input: [{ type: 'custom_tool_call_output', callId: 'call_1', output: [{ type: 'input_file', filename: 'report.pdf', source: { type: 'url', url: 'https://files.test/report.pdf' } }] }],
    } as const;
    assert.throws(
      () => assertCompiledOpenAiResponsesCustomTools(request, true),
      (error: unknown) => error instanceof FidelityError && error.issues[0]?.path === '$.input[0].output[0].filename',
    );
    // An approximating target that keeps the name as a title admits it.
    assert.doesNotThrow(() => assertCompiledOpenAiResponsesCustomTools(request, true, false));
  });

  it('sends a field it does not know on a custom tool result as the caller wrote it', () => {
    const decodedOutput = decode({
      model: 'gpt-5.6-luna',
      input: [{ type: 'custom_tool_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: 'ok', future: true }] }],
    }).request;
    assert.doesNotThrow(() => assertCompiledOpenAiResponsesCustomTools(decodedOutput, true));
    assert.deepEqual(encodeResponsesRequest(decodedOutput, openAiEgressContext())['input'], [{ type: 'custom_tool_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: 'ok', future: true }] }]);
  });

  it('rejects detached same-dialect and foreign replay state instead of dropping it', () => {
    const base = {
      responseIndex: 0,
      inputIndex: 0,
      candidateIndex: 0,
      event: {
        type: 'response.provider_replay_state.added' as const,
        sequenceNumber: 3,
        responseId: 'resp_public_123',
        itemId: 'rs_1',
        outputIndex: 0,
      },
    };
    const detached = (error: unknown): boolean => error instanceof FidelityError
      && error.issues[0]?.reason?.includes('detached replay-state') === true;
    assert.throws(() => encodeCanonicalResponsesEvent({
      ...base,
      event: { ...base.event, state: { type: 'openai.reasoning', itemId: 'rs_1', encryptedContent: 'enc' } },
    }, ingress), detached);
    assert.throws(() => encodeCanonicalResponsesEvent({
      ...base,
      event: { ...base.event, state: { type: 'google.thought_signature', signature: 'sig', encoding: 'base64' } },
    }, ingress), detached);
  });
});

describe('Responses item ids across a model switch', () => {
  it('sends OpenAI the ids it issued and none the router minted for another provider', () => {
    const routerCall = 'call_d06a420b280b4993883a0b13ec783f16';
    const routerMessage = 'msg_35aaf2e30a1b4601a9cee810e2bc85c0';
    const openAiCall = 'fc_0412c0d6e3b41f3a00693a1f2c66c88190a0a7b1d1a9f0b2c1';
    const { request } = decode({
      model: 'fixture-model',
      input: [
        { type: 'message', role: 'user', content: 'Weather in Canberra?' },
        { type: 'function_call', id: routerCall, call_id: 'toolu_fixture', name: 'get_weather', arguments: '{}' },
        { type: 'function_call_output', call_id: 'toolu_fixture', output: '22C' },
        { type: 'reasoning', id: 'rs_tokedex_0123456789abcdef0123456789abcdef', summary: [{ type: 'summary_text', text: 'It is warm.' }] },
        { type: 'message', id: routerMessage, role: 'assistant', content: [{ type: 'output_text', text: 'Sunny.', annotations: [] }] },
        { type: 'reasoning', id: 'rs_0412c0d6e3b41f3a', summary: [] },
        { type: 'function_call', id: openAiCall, call_id: 'call_fixture', name: 'get_weather', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_fixture', output: '23C' },
      ],
    });
    const sent = encodeResponsesRequest(request, openAiEgressContext()).input as readonly Record<string, unknown>[];
    assert.deepEqual(sent.map((item) => item['id']), [undefined, undefined, undefined, undefined, undefined, 'rs_0412c0d6e3b41f3a', openAiCall, undefined]);
  });

  it('keeps a namespaced tool round trip admissible when its ids are the router\'s', () => {
    const { request } = decode({
      model: 'fixture-model',
      input: [
        { type: 'message', role: 'user', content: 'Wait a moment.' },
        { type: 'function_call', id: 'call_d06a420b280b4993883a0b13ec783f16', call_id: 'call_namespaced', name: 'wait', namespace: 'functions', arguments: '{}' },
        { type: 'function_call_output', id: 'item_35aaf2e30a1b4601a9cee810e2bc85c0', call_id: 'call_namespaced', output: 'done' },
      ],
    });
    assert.doesNotThrow(() => assertCompiledOpenAiResponsesNamespacedCustomTools(request, true));
  });
});
