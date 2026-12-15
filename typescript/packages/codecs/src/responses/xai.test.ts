import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import {
  assertModelInvocationResult,
  assertModelStreamEvent,
  CanonicalStreamAccumulator,
  createInvocationSecretRegistry,
  isCandidateModelStreamEvent,
  fidelityDecision,
  fidelityReport,
  FidelityError,
  providerEgressContext,
  type CanonicalResponseRequest,
  type CanonicalStreamEvent,
  type FidelityPolicy,
  type IngressRequestContext,
  type InputContentPart,
  type InputItem,
  type JsonObject,
  type OutputItem,
} from '@tokedex/core/ir';
import { decodeCanonicalResponsesRequest, encodeCanonicalResponsesResponse } from './public-canonical.js';
import { XAI_DOCUMENT_TOOL_ANSWER, xaiDocumentToolResponse, xaiDocumentToolStream } from './xai-document-tool.fixtures.js';
import {
  analyzeXaiResponsesRequest,
  createXaiResponsesStreamDecoder,
  decodeXaiResponsesResponse,
  encodeXaiResponsesRequest,
  XAI_RESPONSES_PROFILE,
  xaiCustomToolNames,
  type XaiIngressContext,
} from './xai.js';

const BLOB = 'xai-encrypted-reasoning-fixture';

function egress(policy: FidelityPolicy) {
  return providerEgressContext(
    XAI_RESPONSES_PROFILE,
    'https://api.x.ai/v1/responses',
    undefined,
    fidelityDecision(XAI_RESPONSES_PROFILE, fidelityReport([], policy)),
  );
}

function ingress(reasoningStateRequested = true): XaiIngressContext {
  return { profile: XAI_RESPONSES_PROFILE, requestModel: 'grok-4.6', reasoningStateRequested, publicResponseIdFor: () => 'resp_public' };
}

const publicIngress: IngressRequestContext = {
  dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'best_effort', apiVersion: '2026-08-01',
};

function decodePublic(body: unknown): CanonicalResponseRequest {
  const sensitiveValues = createInvocationSecretRegistry(() => 'xai-test');
  try {
    return decodeCanonicalResponsesRequest(body, { request: publicIngress, sensitiveValues }).value.request;
  } finally {
    sensitiveValues.dispose();
  }
}

const call: InputItem = { type: 'function_call', assistantMessageId: 'am_1', callId: 'call_1', callIdSource: 'provider', name: 'calculator', arguments: '{}' };
const output: InputItem = { type: 'function_call_output', callId: 'call_1', output: '42' };

function toolTurn(reasoning: InputItem, extra: Partial<CanonicalResponseRequest> = {}): CanonicalResponseRequest {
  return { model: 'grok-4.6', input: [{ type: 'message', role: 'user', content: 'compute' }, reasoning, call, output], ...extra };
}

function wireInput(body: Readonly<Record<string, unknown>>): Array<Record<string, unknown>> {
  return body['input'] as Array<Record<string, unknown>>;
}

const XAI_RESPONSE = {
  id: '87bf51b4-f7eb-990f-b1f7-07f0ca80c3e0',
  object: 'response',
  created_at: 1,
  completed_at: 2,
  model: 'grok-4.6',
  status: 'completed',
  output: [
    { id: 'rs_87bf51b4', type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: 'compare the three' }], encrypted_content: BLOB },
    { id: 'fc_87bf51b4_0', type: 'function_call', status: 'completed', call_id: 'call-87bf51b4-0', name: 'calculator', arguments: '{"expression":"2**19"}' },
  ],
  usage: {
    input_tokens: 802, input_tokens_details: { cached_tokens: 768 }, output_tokens: 557, output_tokens_details: { reasoning_tokens: 541 }, total_tokens: 1359,
    num_sources_used: 0, num_server_side_tools_used: 0, cost_in_usd_ticks: 37940000,
  },
};

describe('xAI Responses reasoning state', () => {
  it('replays its own state as encrypted_content with a summary array, even an empty one', () => {
    const body = encodeXaiResponsesRequest(toolTurn({
      type: 'reasoning', id: 'rs_1', assistantMessageId: 'am_1', content: [], summary: [],
      providerState: [{ type: 'xai.reasoning', encryptedContent: BLOB }],
    }), egress('strict'));
    const reasoning = wireInput(body)[1];
    assert.equal(reasoning?.['type'], 'reasoning');
    assert.equal(reasoning?.['encrypted_content'], BLOB);
    assert.deepEqual(reasoning?.['summary'], []);
  });

  // A Messages client's echo of unsigned thinking: probe 4 (B-content-only)
  // found xAI accepts exactly this item and does not count it as input.
  it('sends unsigned reasoning text as a content-only item with an empty summary and no id or state', () => {
    for (const policy of ['strict', 'best_effort'] as const) {
      const body = encodeXaiResponsesRequest(toolTurn({
        type: 'reasoning', id: 'reasoning_router_1', idSource: 'router', assistantMessageId: 'am_1',
        content: [{ type: 'reasoning_text', text: 'list the files first' }], summary: [],
      } as InputItem), egress(policy));
      assert.deepEqual(wireInput(body)[1], { type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: 'list the files first' }] }, policy);
    }
  });

  for (const [label, reasoning] of [
    ['an OpenAI encrypted item', { type: 'reasoning', id: 'rs_1', assistantMessageId: 'am_1', content: [], summary: [], encryptedContent: 'openai-blob', providerState: [{ type: 'openai.reasoning', itemId: 'rs_1', encryptedContent: 'openai-blob' }] }],
    ['OpenAI state whose encrypted content is only on the state', { type: 'reasoning', id: 'rs_1', assistantMessageId: 'am_1', content: [], summary: [], providerState: [{ type: 'openai.reasoning', itemId: 'rs_1', encryptedContent: 'openai-blob' }] }],
    ['an OpenAI item reference without encrypted content', { type: 'reasoning', id: 'rs_0a1b2c', assistantMessageId: 'am_1', content: [], summary: [{ type: 'summary_text', text: 'openai-blob' }], providerState: [{ type: 'openai.reasoning', itemId: 'rs_0a1b2c' }] }],
    ['an Anthropic thinking item', { type: 'reasoning', id: 'rs_1', assistantMessageId: 'am_1', content: [], summary: [], providerState: [{ type: 'anthropic.thinking', signature: 'sig' }] }],
    ['an OpenAI compaction item', { type: 'compaction', assistantMessageId: 'am_1', encryptedContent: 'openai-compaction' }],
  ] as const) {
    it(`refuses ${label} under strict and drops it with disclosure under best effort`, () => {
      const request = toolTurn(reasoning as InputItem);
      assert.throws(() => encodeXaiResponsesRequest(request, egress('strict')), (error: unknown) => {
        assert.ok(error instanceof FidelityError);
        assert.equal(error.issues[0]?.code, 'provider.degradation.openai.foreign_reasoning_state_dropped');
        return true;
      });
      const report = analyzeXaiResponsesRequest(request, XAI_RESPONSES_PROFILE, 'best_effort');
      assert.notEqual(report.fidelity, 'unsupported');
      assert.ok(report.degradations.some((entry) => entry.code === 'provider.degradation.openai.foreign_reasoning_state_dropped'));
      const body = encodeXaiResponsesRequest(request, egress('best_effort'));
      assert.deepEqual(wireInput(body).map((item) => item['type']), ['message', 'function_call', 'function_call_output']);
      assert.ok(!JSON.stringify(body).includes('openai-blob') && !JSON.stringify(body).includes('sig') && !JSON.stringify(body).includes('rs_0a1b2c'));
    });
  }




  it('replays its own reasoning returned without encrypted content: xAI response -> public -> replayed request -> xAI wire', () => {
    const [reasoning, functionCall] = XAI_RESPONSE.output;
    const { encrypted_content: _blob, ...plain } = reasoning!;
    const decoded = decodeXaiResponsesResponse({ ...XAI_RESPONSE, output: [plain, functionCall] }, ingress());
    const publicOutput = encodeCanonicalResponsesResponse(decoded, publicIngress)['output'] as Array<Record<string, unknown>>;
    const replay = decodePublic({
      model: 'aa/xai',
      input: [{ role: 'user', content: 'compute' }, ...publicOutput, { type: 'function_call_output', call_id: publicOutput[1]?.['call_id'], output: '524288' }],
    });
    const body = encodeXaiResponsesRequest(replay, egress('strict'));
    assert.deepEqual(wireInput(body).find((item) => item['type'] === 'reasoning'), { type: 'reasoning', summary: [{ type: 'summary_text', text: 'compare the three' }] });
  });


  it('decodes encrypted reasoning as xAI state and never as a raw blob', () => {
    const result = decodeXaiResponsesResponse(XAI_RESPONSE, ingress());
    const reasoning = result.responses[0]?.output[0];
    assert.equal(reasoning?.type, 'reasoning');
    if (reasoning?.type !== 'reasoning') return;
    assert.deepEqual(reasoning.providerState, [{ type: 'xai.reasoning', encryptedContent: BLOB }]);
    assert.equal('encryptedContent' in reasoning, false);
  });

  it('carries the state round trip: xAI response -> public envelope -> replayed request -> xAI wire', () => {
    const decoded = decodeXaiResponsesResponse(XAI_RESPONSE, ingress());
    const publicWire = encodeCanonicalResponsesResponse(decoded, publicIngress);
    const publicOutput = publicWire['output'] as Array<Record<string, unknown>>;
    assert.equal(publicOutput[0]?.['encrypted_content'], `tokedex.xai-reasoning.v1:${BLOB}`);
    assert.equal(publicOutput[0]?.['id'], 'rs_xai_rs_87bf51b4');
    const replay = decodePublic({
      model: 'aa/xai',
      input: [
        { role: 'user', content: 'compute' },
        ...publicOutput,
        { type: 'function_call_output', call_id: publicOutput[1]?.['call_id'], output: '524288' },
      ],
    });
    const body = encodeXaiResponsesRequest(replay, egress('strict'));
    const reasoning = wireInput(body).find((item) => item['type'] === 'reasoning');
    assert.equal(reasoning?.['id'], 'rs_87bf51b4');
    assert.equal(reasoning?.['encrypted_content'], BLOB);
    assert.deepEqual(reasoning?.['summary'], [{ type: 'summary_text', text: 'compare the three' }]);
  });

  it('attaches streamed state to the reasoning item, with no detached replay-state event', () => {
    const decoder = createXaiResponsesStreamDecoder(ingress());
    const started = { ...XAI_RESPONSE, status: 'in_progress', completed_at: null, output: [] };
    const reasoningDone = XAI_RESPONSE.output[0]!;
    const callDone = XAI_RESPONSE.output[1]!;
    const raw = [
      { type: 'response.created', sequence_number: 0, response: started },
      { type: 'response.in_progress', sequence_number: 1, response: started },
      { type: 'response.output_item.added', sequence_number: 2, output_index: 0, item: { id: reasoningDone.id, type: 'reasoning', status: 'in_progress', summary: [] } },
      { type: 'response.reasoning_summary_part.added', sequence_number: 3, output_index: 0, item_id: reasoningDone.id, summary_index: 0, part: { type: 'summary_text', text: '' } },
      { type: 'response.reasoning_summary_text.delta', sequence_number: 4, output_index: 0, item_id: reasoningDone.id, summary_index: 0, delta: 'compare the three' },
      { type: 'response.reasoning_summary_text.done', sequence_number: 5, output_index: 0, item_id: reasoningDone.id, summary_index: 0, text: 'compare the three' },
      { type: 'response.output_item.done', sequence_number: 6, output_index: 0, item: reasoningDone },
      { type: 'response.output_item.added', sequence_number: 7, output_index: 1, item: { ...callDone, status: 'in_progress', arguments: '' } },
      { type: 'response.function_call_arguments.delta', sequence_number: 8, output_index: 1, item_id: callDone.id, delta: callDone.arguments },
      { type: 'response.function_call_arguments.done', sequence_number: 9, output_index: 1, item_id: callDone.id, name: callDone.name, arguments: callDone.arguments },
      { type: 'response.output_item.done', sequence_number: 10, output_index: 1, item: callDone },
      { type: 'response.completed', sequence_number: 11, response: XAI_RESPONSE },
    ];
    const events = [...raw.flatMap((frame) => decoder.decode(frame)), ...decoder.finish()].map((packet) => packet.event);
    assert.equal(events.some((event) => event.type === 'response.provider_replay_state.added'), false);
    const done = events.find((event) => event.type === 'response.output_item.done' && event.item.type === 'reasoning');
    assert.ok(done !== undefined && done.type === 'response.output_item.done' && done.item.type === 'reasoning');
    assert.deepEqual(done.item.providerState, [{ type: 'xai.reasoning', encryptedContent: BLOB }]);
    const completed = events.find((event) => event.type === 'response.completed');
    assert.ok(completed !== undefined && completed.type === 'response.completed');
    const terminalReasoning = completed.response.output[0];
    assert.ok(terminalReasoning?.type === 'reasoning');
    assert.deepEqual(terminalReasoning.providerState, [{ type: 'xai.reasoning', encryptedContent: BLOB }]);
    const reasoningIds = events.flatMap((event) => [
      ...('item' in event && event.item.type === 'reasoning' ? [event.item.id] : []),
      ...('itemId' in event && event.itemId !== callDone.id ? [event.itemId] : []),
    ]);
    assert.ok(reasoningIds.length >= 5, JSON.stringify(reasoningIds));
    assert.deepEqual(new Set([...reasoningIds, terminalReasoning.id]), new Set(['rs_xai_rs_87bf51b4']));
    assert.ok(!JSON.stringify(events).includes(`"encryptedContent":"${BLOB}","`) || events.every((event) => !('item' in event) || event.item.type !== 'reasoning' || !('encryptedContent' in event.item)));
  });

});

describe('xAI Responses wire differences', () => {
  const base: CanonicalResponseRequest = { model: 'grok-4.6', input: 'hi' };
  const asked: CanonicalResponseRequest = { ...base, include: ['reasoning.encrypted_content'] };

  it('encodes the approved automatic search alongside client tools without forwarding cache controls', () => {
    const request = { ...base, fidelity: 'best_effort', tools: [{ type: 'function', name: 'shell' }, { type: 'web_search' }] } as const;
    const report = analyzeXaiResponsesRequest(request, XAI_RESPONSES_PROFILE, 'best_effort');
    assert.notEqual(report.fidelity, 'unsupported');
    assert.deepEqual(encodeXaiResponsesRequest(request, egress('best_effort'))['tools'], request.tools);
    assert.equal(analyzeXaiResponsesRequest({ ...request, toolChoice: 'required' }, XAI_RESPONSES_PROFILE, 'best_effort').fidelity, 'unsupported');
  });

  // xAI returns encrypted reasoning without the include on some models, so
  // the router always asks and passes it on only when the client did.
  for (const [label, include, sent, disclosed] of [
    ['no include', undefined, ['reasoning.encrypted_content'], true],
    ['a logprobs include', ['message.output_text.logprobs'], ['message.output_text.logprobs', 'reasoning.encrypted_content'], true],
    ['the encrypted reasoning include', ['reasoning.encrypted_content'], ['reasoning.encrypted_content'], false],
  ] as const) {
    it(`always asks xAI for encrypted reasoning, given ${label}, under every policy`, () => {
      const request = { ...base, ...(include === undefined ? {} : { include: [...include] }) } as CanonicalResponseRequest;
      for (const policy of ['strict', 'best_effort'] as const) {
        const report = analyzeXaiResponsesRequest(request, XAI_RESPONSES_PROFILE, policy);
        assert.notEqual(report.fidelity, 'unsupported', policy);
        assert.equal(report.issues.some((issue) => issue.code === 'provider.xai.reasoning_state_withheld' && issue.fidelity === 'native'), disclosed, policy);
        assert.deepEqual(encodeXaiResponsesRequest(request, egress(policy))['include'], sent, policy);
      }
    });
  }

  for (const [label, change, path] of [
    ['a function and a custom tool of one name', { tools: [{ type: 'function', name: 'shell' }, { type: 'custom', name: 'shell' }] }, '$.tools[1].name'],
    ['a namespace tool', { tools: [{ type: 'namespace', name: 'clock', description: 'c', tools: [] }] }, '$.tools[0]'],
    ['a hosted web search', { tools: [{ type: 'web_search' }] }, '$.tools[0]'],
    ['an allowed_tools choice', { toolChoice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', name: 'f' }] } }, '$.toolChoice'],
    ['a background response', { background: true }, '$.background'],
    ['previous response chaining', { previousResponseId: 'resp_1' }, '$.previousResponseId'],
    ['a hosted-tool include', { include: ['web_search_call.results'] }, '$.include[0]'],
    ['a raw background', { extensions: { 'openai.responses': { background: true } } }, '$.extensions.openai.responses.background'],
    ['raw custom tools', { extensions: { 'openai.responses': { tools: [{ type: 'custom', name: 'shell' }] } } }, '$.extensions.openai.responses.tools'],
    ['a raw include', { extensions: { 'openai.responses': { include: ['web_search_call.results'] } } }, '$.extensions.openai.responses.include'],
    ['a raw service tier', { extensions: { 'openai.responses': { service_tier: 'flex' } } }, '$.extensions.openai.responses.service_tier'],
    ['a raw reasoning context', { reasoning: { effort: 'low', extensions: { 'openai.responses': { context: 'all_turns' } } } }, '$.reasoning.extensions.openai.responses.context'],
  ] as const) {
    it(`refuses ${label} under every policy`, () => {
      for (const policy of ['strict', 'best_effort'] as const) {
        const report = analyzeXaiResponsesRequest({ ...base, ...change } as CanonicalResponseRequest, XAI_RESPONSES_PROFILE, policy);
        assert.equal(report.fidelity, 'unsupported', policy);
        assert.ok(report.issues.some((issue) => issue.path === path && issue.fidelity === 'unsupported'), `${policy} ${JSON.stringify(report.issues)}`);
      }
    });
  }

  for (const [label, change, code, wireKey] of [
    ['metadata', { metadata: { a: 'b' } }, 'provider.degradation.xai.metadata_omitted', 'metadata'],
    ['a concise summary', { reasoning: { effort: 'low', summary: 'concise' } }, 'provider.degradation.xai.reasoning_summary_detailed', 'reasoning.summary'],
    ['no summary', { reasoning: { effort: 'low', summary: null } }, 'provider.degradation.xai.reasoning_summary_detailed', 'reasoning.summary'],
    ['raw metadata', { extensions: { 'openai.responses': { metadata: { a: 'b' } } } }, 'provider.degradation.xai.metadata_omitted', 'metadata'],
    ['prompt cache retention', { promptCache: { key: 'k', retention: '24h' } }, 'provider.degradation.xai.prompt_cache_options_omitted', 'prompt_cache_retention'],
    ['raw prompt cache options', { extensions: { 'openai.responses': { prompt_cache_options: { mode: 'explicit', ttl: '30m' } } } }, 'provider.degradation.xai.prompt_cache_options_omitted', 'prompt_cache_options'],
  ] as const) {
    it(`refuses ${label} under strict, and omits it with disclosure under best effort`, () => {
      const request = { ...base, ...change } as CanonicalResponseRequest;
      const strict = analyzeXaiResponsesRequest(request, XAI_RESPONSES_PROFILE, 'strict');
      assert.equal(strict.fidelity, 'unsupported');
      assert.ok(strict.issues.some((issue) => issue.code === code));
      const lenient = analyzeXaiResponsesRequest(request, XAI_RESPONSES_PROFILE, 'best_effort');
      assert.notEqual(lenient.fidelity, 'unsupported', JSON.stringify(lenient.issues));
      assert.ok(lenient.degradations.some((entry) => entry.code === code));
      const body = encodeXaiResponsesRequest(request, egress('best_effort'));
      const [key, nested] = wireKey.split('.');
      const value = body[key!];
      if (nested === undefined) assert.equal(value, undefined, wireKey);
      else assert.equal((value as Record<string, unknown> | undefined)?.[nested], undefined, wireKey);
    });
  }

  it('maps effort none exactly under strict and sends it as it came', () => {
    const request = { ...base, reasoning: { effort: 'none' } } as CanonicalResponseRequest;
    const report = analyzeXaiResponsesRequest(request, XAI_RESPONSES_PROFILE, 'strict');
    assert.notEqual(report.fidelity, 'unsupported', JSON.stringify(report.issues));
    assert.equal((encodeXaiResponsesRequest(request, egress('strict')).reasoning as { effort?: unknown } | undefined)?.effort, 'none');
  });

  // xAI accepts each of these and ignores it, so it is sent as it came with a
  // native disclosure; store alone is rewritten to false.
  for (const [label, change, code, wireKey, sent] of [
    ['max output tokens', { maxOutputTokens: 64 }, 'provider.xai.max_output_tokens_not_enforced', 'max_output_tokens', 64],
    ['raw max output tokens', { extensions: { 'openai.responses': { max_output_tokens: 64 } } }, 'provider.xai.max_output_tokens_not_enforced', 'max_output_tokens', 64],
    ['text verbosity', { text: { verbosity: 'low' } }, 'provider.xai.text_verbosity_ignored', 'text.verbosity', 'low'],
    ['raw text verbosity', { text: { extensions: { 'openai.responses': { verbosity: 'low' } } } }, 'provider.xai.text_verbosity_ignored', 'text.verbosity', 'low'],
    ['automatic truncation', { truncation: 'auto' }, 'provider.xai.truncation_ignored', 'truncation', 'auto'],
    ['a safety identifier', { providerOptions: { openai: { safetyIdentifier: 'user-1' } } }, 'provider.xai.safety_identifier_ignored', 'safety_identifier', 'user-1'],
    ['max tool calls', { maxToolCalls: 1 }, 'provider.xai.max_tool_calls_ignored', 'max_tool_calls', 1],
    ['logprobs', { logprobs: { enabled: true, topLogprobs: 2 } }, 'provider.xai.logprobs_ignored', 'top_logprobs', 2],
    ['the flex tier', { serviceTier: 'flex' }, 'provider.xai.service_tier_ignored', 'service_tier', 'flex'],
    ['the auto tier', { serviceTier: 'auto' }, 'provider.xai.service_tier_ignored', 'service_tier', 'auto'],
    ['stored responses', { store: true }, 'provider.xai.store_sent_false', 'store', false],
    ['raw stored responses', { extensions: { 'openai.responses': { store: true } } }, 'provider.xai.store_sent_false', 'store', false],
    ['stream obfuscation', { stream: true, streamOptions: { includeObfuscation: true } }, 'provider.xai.stream_obfuscation_ignored', 'stream_options.include_obfuscation', true],
  ] as const) {
    it(`sends ${label} with a native disclosure under every policy`, () => {
      const request = { ...base, ...change } as CanonicalResponseRequest;
      for (const policy of ['strict', 'best_effort'] as const) {
        const report = analyzeXaiResponsesRequest(request, XAI_RESPONSES_PROFILE, policy);
        assert.equal(report.fidelity, 'native', `${policy} ${JSON.stringify(report.issues)}`);
        assert.ok(report.issues.some((issue) => issue.code === code && issue.fidelity === 'native' && issue.providerProfileId === 'xai-responses'), policy);
        const body = encodeXaiResponsesRequest(request, egress(policy));
        const [key, nested] = wireKey.split('.');
        const value = body[key!];
        assert.deepEqual(nested === undefined ? value : (value as Record<string, unknown> | undefined)?.[nested], sent, wireKey);
      }
    });
  }

  it('sends a request to leave obfuscation out, which xAI does anyway, without a disclosure', () => {
    const request = { ...asked, stream: true, streamOptions: { includeObfuscation: false } } as CanonicalResponseRequest;
    assert.deepEqual(analyzeXaiResponsesRequest(request, XAI_RESPONSES_PROFILE, 'strict').issues, []);
    assert.deepEqual(encodeXaiResponsesRequest(request, egress('strict'))['stream_options'], { include_obfuscation: false });
  });

  it('keeps a priority tier, which xAI serves as asked, without a disclosure', () => {
    const report = analyzeXaiResponsesRequest({ ...asked, serviceTier: 'priority' }, XAI_RESPONSES_PROFILE, 'strict');
    assert.deepEqual(report.issues, []);
    assert.equal(encodeXaiResponsesRequest({ ...asked, serviceTier: 'priority' }, egress('strict'))['service_tier'], 'priority');
  });

  // xAI refuses tool_choice auto and the parallel switch with no tools declared,
  // empty or absent, and accepts an empty list without them.
  it('leaves out an auto choice and the parallel switch when no tools are declared, keeping an empty list and the tool history, without a disclosure', () => {
    // The shape of Codex's compaction request: earlier tool calls in history,
    // an empty tool list, tool_choice auto and the parallel switch.
    const request: CanonicalResponseRequest = {
      ...toolTurn({ type: 'reasoning', id: 'rs_1', assistantMessageId: 'am_1', content: [], summary: [], providerState: [{ type: 'xai.reasoning', encryptedContent: BLOB }] }),
      include: ['reasoning.encrypted_content'],
      tools: [],
      toolChoice: 'auto',
      parallelToolCalls: false,
    };
    for (const policy of ['strict', 'best_effort'] as const) {
      assert.deepEqual(analyzeXaiResponsesRequest(request, XAI_RESPONSES_PROFILE, policy).issues, [], policy);
      const body = encodeXaiResponsesRequest(request, egress(policy));
      assert.deepEqual(body['tools'], [], policy);
      assert.equal('tool_choice' in body, false, policy);
      assert.equal('parallel_tool_calls' in body, false, policy);
      assert.deepEqual(wireInput(body).map((item) => item['type']), ['message', 'reasoning', 'function_call', 'function_call_output'], policy);
      const { tools: _tools, ...absent } = request;
      const withoutList = encodeXaiResponsesRequest(absent, egress(policy));
      assert.equal('tools' in withoutList, false, policy);
      assert.equal('tool_choice' in withoutList, false, policy);
      assert.equal('parallel_tool_calls' in withoutList, false, policy);
    }
  });

  it('keeps a declared tool list, its choice and its parallel switch', () => {
    const body = encodeXaiResponsesRequest({ ...asked, tools: [{ type: 'function', name: 'shell', parameters: { type: 'object' } }], toolChoice: 'auto', parallelToolCalls: false }, egress('strict'));
    assert.equal((body['tools'] as unknown[]).length, 1);
    assert.equal(body['tool_choice'], 'auto');
    assert.equal(body['parallel_tool_calls'], false);
  });

  it('forwards any choice but auto beside an empty list, for xAI to judge', () => {
    for (const toolChoice of ['none', 'required'] as const) {
      const body = encodeXaiResponsesRequest({ ...asked, tools: [], toolChoice }, egress('best_effort'));
      assert.deepEqual(body['tools'], [], toolChoice);
      assert.equal(body['tool_choice'], toolChoice);
    }
  });

  it('never sends raw metadata beside typed metadata, and keeps an unrelated raw field', () => {
    const body = encodeXaiResponsesRequest({
      ...base, metadata: { a: 'b' }, extensions: { 'openai.responses': { metadata: { c: 'd' }, user: 'u-1' } },
    }, egress('best_effort'));
    assert.equal('metadata' in body, false);
    assert.equal(body['user'], 'u-1');
  });



});

describe('xAI Responses custom tools', () => {
  const patch = '*** Begin Patch\n*** End Patch';
  const custom = { type: 'custom', name: 'apply_patch', description: 'Edit files.', format: { type: 'text' } } as const;
  const request: CanonicalResponseRequest = {
    model: 'grok-4.6',
    tools: [custom, { type: 'function', name: 'calculator' }],
    toolChoice: { type: 'custom', name: 'apply_patch' },
    input: [
      { type: 'message', role: 'user', content: 'patch it' },
      { type: 'custom_tool_call', assistantMessageId: 'am_1', callId: 'call_patch', callIdSource: 'provider', name: 'apply_patch', input: patch },
      { type: 'custom_tool_call_output', callId: 'call_patch', output: 'Done.' },
    ],
  };
  const context = (): XaiIngressContext => ({ ...ingress(), customToolNames: xaiCustomToolNames(request) });
  it('tells the model a custom grammar in the string function\'s description at best effort, as Chat does, and refuses it under strict', () => {
    for (const syntax of ['lark', 'regex'] as const) {
      const format = { type: 'grammar', syntax, definition: 'fixture' } as const;
      const constrained: CanonicalResponseRequest = { ...request, tools: [{ ...custom, format }] };
      const strict = analyzeXaiResponsesRequest(constrained, XAI_RESPONSES_PROFILE, 'strict');
      assert.ok(strict.issues.some((issue) => issue.path === '$.tools[0].format' && issue.fidelity === 'unsupported'));
      assert.throws(() => encodeXaiResponsesRequest(constrained, egress('strict')), (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues.some((issue) => issue.path === '$.tools[0].format'));
      assert.ok(!analyzeXaiResponsesRequest(constrained, XAI_RESPONSES_PROFILE, 'best_effort').issues.some((issue) => issue.path === '$.tools[0].format'));
      const [tool] = encodeXaiResponsesRequest(constrained, egress('best_effort'))['tools'] as { type: string; parameters: { properties: { input: unknown } } }[];
      assert.equal(tool?.type, 'function');
      assert.deepEqual(tool?.parameters.properties.input, { type: 'string', description: `Input constrained by the caller's custom format: ${JSON.stringify(format)}` });
    }
  });
  const response = {
    ...XAI_RESPONSE,
    output: [XAI_RESPONSE.output[0]!, { id: 'fc_87bf51b4_0', type: 'function_call', status: 'completed', call_id: 'call_2', name: 'apply_patch', arguments: JSON.stringify({ input: patch }) }],
  };



  it('streams the custom call whole once its arguments are complete, with no function-argument events', () => {
    const decoder = createXaiResponsesStreamDecoder(context());
    const callDone = response.output[1]!;
    const callArguments = JSON.stringify({ input: patch });
    const started = { ...response, status: 'in_progress', completed_at: null, output: [] };
    const raw = [
      { type: 'response.created', sequence_number: 0, response: started },
      { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...callDone, status: 'in_progress', arguments: '' } },
      { type: 'response.function_call_arguments.delta', sequence_number: 2, output_index: 0, item_id: callDone.id, delta: callArguments.slice(0, 5) },
      { type: 'response.function_call_arguments.delta', sequence_number: 3, output_index: 0, item_id: callDone.id, delta: callArguments.slice(5) },
      { type: 'response.function_call_arguments.done', sequence_number: 4, output_index: 0, item_id: callDone.id, name: callDone.name, arguments: callArguments },
      { type: 'response.output_item.done', sequence_number: 5, output_index: 0, item: callDone },
      { type: 'response.completed', sequence_number: 6, response: { ...response, output: [callDone] } },
    ];
    const packets = [...raw.flatMap((frame) => decoder.decode(frame)), ...decoder.finish()];
    const accumulator = new CanonicalStreamAccumulator();
    for (const packet of packets) if (isCandidateModelStreamEvent(packet)) accumulator.apply(packet.event);
    const events = packets.map((packet) => packet.event);
    assert.deepEqual(events.map((event) => event.type).filter((type) => type.includes('function_call') || type.includes('custom_tool')), [
      'response.custom_tool_call_input.delta', 'response.custom_tool_call_input.done',
    ]);
    const added = events.find((event) => event.type === 'response.output_item.added');
    assert.ok(added?.type === 'response.output_item.added' && added.item.type === 'custom_tool_call' && added.item.input === '');
    const inputDone = events.find((event) => event.type === 'response.custom_tool_call_input.done');
    assert.ok(inputDone?.type === 'response.custom_tool_call_input.done' && inputDone.value === patch);
    const done = events.find((event) => event.type === 'response.output_item.done');
    assert.ok(done?.type === 'response.output_item.done' && done.item.type === 'custom_tool_call' && done.item.input === patch);
    const completed = events.find((event) => event.type === 'response.completed');
    assert.ok(completed?.type === 'response.completed' && completed.response.output[0]?.type === 'custom_tool_call');
  });

});

// xAI reads an attached file with a tool it runs itself (pdf_browse) and
// returns that call mid-output, then gives the reasoning after it the same id
// as the reasoning before it. The router sends every caller custom tool to
// xAI as a function, so a custom tool call on xAI's wire is always xAI's own.
describe('xAI Responses document tool, which xAI runs itself', () => {
  const model = ingress().requestModel!;
  const wireOutput = xaiDocumentToolResponse(model)['output'] as Array<Record<string, unknown>>;
  const [firstReasoning, documentCall, toolOutput, secondReasoning, message] = wireOutput as [
    Record<string, unknown>, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>,
  ];
  const nativeReasoningId = firstReasoning['id'] as string;
  const segments = [`rs_xai_${nativeReasoningId}`, `rs_xai_${nativeReasoningId}_seg2`];
  const encrypted = ['xai-encrypted-reasoning-1', 'xai-encrypted-reasoning-2'];
  const reported = { id: documentCall['id'], callId: documentCall['call_id'], name: 'pdf_browse', input: documentCall['input'], status: 'completed' };
  // What the tool read, which a buffered response carries as a reasoning item named after the call.
  const toolOutputText = (toolOutput['content'] as Array<{ readonly text: string }>).map((part) => part.text).join('');
  // The client's context for a request that declares no custom tools.
  const context = (customToolNames: ReadonlySet<string> = new Set()): XaiIngressContext => ({ ...ingress(), customToolNames });
  const xaiState = (encryptedContent: string) => [{ type: 'xai.reasoning', encryptedContent }];

  function answer(output: readonly OutputItem[]): string {
    return output.flatMap((item) => item.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)
      ? item.content.flatMap((part) => part.type === 'output_text' ? [part.text] : [])
      : []).join('');
  }

  function address(event: CanonicalStreamEvent): { readonly index: number; readonly id: string } | undefined {
    if (!('outputIndex' in event)) return undefined;
    if ('item' in event) return { index: event.outputIndex, id: event.item.id };
    return 'itemId' in event ? { index: event.outputIndex, id: event.itemId } : undefined;
  }

  function streamed() {
    const decoder = createXaiResponsesStreamDecoder(context());
    const packets = [...xaiDocumentToolStream(model).flatMap((frame) => decoder.decode(frame)), ...decoder.finish()];
    return { packets, events: packets.filter(isCandidateModelStreamEvent).map((packet) => packet.event) };
  }


  it('streams without its call: every event valid, indexes and sequence numbers contiguous, each item event addressed to its terminal item', () => {
    const { packets, events } = streamed();
    for (const packet of packets) assertModelStreamEvent(packet);
    const completed = events.at(-1);
    assert.ok(completed?.type === 'response.completed', completed?.type);
    const terminal = completed.response;
    assert.deepEqual(terminal.output.map((item) => item.id), [...segments, message['id']]);
    assert.deepEqual(terminal.output.map((item) => item.type === 'reasoning' ? item.providerState : item.type), [xaiState(encrypted[0]!), xaiState(encrypted[1]!), 'message']);
    assert.equal(terminal.termination?.reason, 'stop');

    // Only the terminal response's xAI metadata names the call.
    const { ['xai.responses']: metadata, ...otherExtensions } = terminal.extensions ?? {};
    assert.deepEqual(metadata?.['serverSideToolCalls'], [reported]);
    const visible = JSON.stringify([...events.slice(0, -1), { ...terminal, extensions: otherExtensions }]);
    for (const hidden of [documentCall['id'] as string, documentCall['call_id'] as string, 'pdf_browse', 'custom_tool_call']) assert.ok(!visible.includes(hidden), hidden);

    assert.deepEqual(events.map((event) => event.sequenceNumber), events.map((_event, index) => index));
    const addressed = events.flatMap((event) => address(event) ?? []);
    assert.deepEqual([...new Set(addressed.map(({ index }) => index))], [0, 1, 2]);
    for (const { index, id } of addressed) assert.equal(id, terminal.output[index]?.id, `output[${index}]`);

    // The items the events build are the terminal response's, which is the
    // buffered decode of xAI's own terminal response.
    const accumulator = new CanonicalStreamAccumulator();
    for (const event of events.slice(0, -1)) accumulator.apply(event);
    const built = accumulator.current()!.output;
    accumulator.apply(completed);
    assert.deepEqual(built, terminal.output);
    const wireTerminal = xaiDocumentToolStream(model).find((frame) => frame['type'] === 'response.completed')!['response'];
    const buffered = decodeXaiResponsesResponse(wireTerminal, context()).responses[0]!;
    const view = (output: readonly OutputItem[]) => output.map((item) => [item.type, item.id, item.type === 'reasoning' ? item.providerState : undefined]);
    assert.deepEqual(view(accumulator.value().output), view(buffered.output));
    assert.equal(answer(accumulator.value().output), XAI_DOCUMENT_TOOL_ANSWER);
    assert.equal(answer(buffered.output), XAI_DOCUMENT_TOOL_ANSWER);
    assert.deepEqual(buffered.extensions?.['xai.responses']?.['serverSideToolCalls'], [reported]);
  });

  // xAI's wire events for a reasoning item with a summary, a call of xAI's own, and the answer.
  function wireReasoning(index: number, summary: string, state: string): Array<Record<string, unknown>> {
    const id = nativeReasoningId;
    return [
      { type: 'response.output_item.added', output_index: index, item: { id, type: 'reasoning', status: 'in_progress', summary: [] } },
      { type: 'response.reasoning_summary_part.added', output_index: index, item_id: id, summary_index: 0, part: { type: 'summary_text', text: '' } },
      { type: 'response.reasoning_summary_text.delta', output_index: index, item_id: id, summary_index: 0, delta: summary },
      { type: 'response.reasoning_summary_text.done', output_index: index, item_id: id, summary_index: 0, text: summary },
      { type: 'response.reasoning_summary_part.done', output_index: index, item_id: id, summary_index: 0, part: { type: 'summary_text', text: summary } },
      { type: 'response.output_item.done', output_index: index, item: { id, type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: summary }], encrypted_content: state } },
    ];
  }
  function wireCall(index: number, ordinal: number, announced: boolean): Array<Record<string, unknown>> {
    const call: Record<string, unknown> = { ...documentCall, id: `${documentCall['id'] as string}${ordinal}`, call_id: `${documentCall['call_id'] as string}${ordinal}` };
    return [
      ...(announced ? [{ type: 'response.output_item.added', output_index: index, item: { ...call, status: 'in_progress', input: '' } }] : []),
      { type: 'response.custom_tool_call_input.delta', output_index: index, item_id: call['id'], delta: call['input'] },
      { type: 'response.custom_tool_call_input.done', output_index: index, item_id: call['id'], input: call['input'] },
      { type: 'response.output_item.done', output_index: index, item: call },
    ];
  }

  it('streams each later reasoning segment\'s own summary to that segment, past several of xAI\'s calls, announced or not', () => {
    const states = ['state-a', 'state-b', 'state-c'];
    const frames = [
      ...wireReasoning(0, 'a', states[0]!), ...wireCall(1, 1, true),
      ...wireReasoning(2, 'b', states[1]!), ...wireCall(3, 2, false),
      ...wireReasoning(4, 'c', states[2]!),
    ];
    const done = frames.filter((frame) => frame['type'] === 'response.output_item.done').map((frame) => frame['item'] as Record<string, unknown>);
    const answered = [...done, message];
    const wire = [
      { type: 'response.created', response: { ...xaiDocumentToolResponse(model), status: 'in_progress', output: [] } },
      ...frames,
      { type: 'response.output_item.added', output_index: 5, item: { ...message, status: 'in_progress', content: [] } },
      { type: 'response.output_item.done', output_index: 5, item: message },
      { type: 'response.completed', response: { ...xaiDocumentToolResponse(model), output: answered } },
    ].map((frame, sequence) => ({ ...frame, sequence_number: sequence }));
    const decoder = createXaiResponsesStreamDecoder(context());
    const packets = [...wire.flatMap((frame) => decoder.decode(frame)), ...decoder.finish()];
    for (const packet of packets) assertModelStreamEvent(packet);
    const events = packets.filter(isCandidateModelStreamEvent).map((packet) => packet.event);
    const completed = events.at(-1);
    assert.ok(completed?.type === 'response.completed', completed?.type);
    const ids = [...segments, `rs_xai_${nativeReasoningId}_seg3`, message['id']];
    assert.deepEqual(completed.response.output.map((item) => item.id), ids);
    assert.ok(!JSON.stringify(events.slice(0, -1)).includes('pdf_browse'));
    for (const event of events) {
      const at = address(event);
      if (at !== undefined) assert.equal(at.id, ids[at.index], `${event.type} at ${at.index}`);
    }
    const accumulator = new CanonicalStreamAccumulator();
    for (const event of events.slice(0, -1)) accumulator.apply(event);
    assert.deepEqual(
      accumulator.current()!.output.map((item) => item.type === 'reasoning' ? [item.id, item.summary.map((part) => part.text), item.providerState] : item.id),
      [...states.map((state, index) => [ids[index], [['a', 'b', 'c'][index]], xaiState(state)]), message['id']],
    );
    assert.deepEqual((completed.response.extensions?.['xai.responses']?.['serverSideToolCalls'] as JsonObject[]).map((call) => call['id']), [1, 2].map((ordinal) => `${documentCall['id'] as string}${ordinal}`));
  });

  it('keeps a caller\'s own call beside xAI\'s, so the response still ends on a tool call', () => {
    const patch = '*** Begin Patch\n*** End Patch';
    for (const [label, names, call, expected] of [
      ['a function call', new Set<string>(),
        { id: 'fc_0d0c_0', type: 'function_call', status: 'completed', call_id: 'call_caller', name: 'calculator', arguments: '{"expression":"2**19"}' },
        { type: 'function_call', name: 'calculator', payload: '{"expression":"2**19"}' }],
      ['a custom tool call, sent to xAI as a function', new Set(['apply_patch']),
        { id: 'fc_0d0c_0', type: 'function_call', status: 'completed', call_id: 'call_caller', name: 'apply_patch', arguments: JSON.stringify({ input: patch }) },
        { type: 'custom_tool_call', name: 'apply_patch', payload: patch }],
    ] as const) {
      const raw = { ...xaiDocumentToolResponse(model), output: [firstReasoning, documentCall, secondReasoning, call] };
      const result = decodeXaiResponsesResponse(raw, context(names));
      assertModelInvocationResult(result);
      const response = result.responses[0]!;
      assert.deepEqual(response.output.map((item) => item.id), [...segments, 'fc_0d0c_0'], label);
      const callerCall = response.output[2];
      assert.deepEqual(
        callerCall?.type === 'function_call' ? [callerCall.type, callerCall.name, callerCall.callId, callerCall.arguments]
          : callerCall?.type === 'custom_tool_call' ? [callerCall.type, callerCall.name, callerCall.callId, callerCall.input] : callerCall,
        [expected.type, expected.name, 'call_caller', expected.payload],
        label,
      );
      assert.ok(!JSON.stringify(response.output).includes('pdf_browse'), label);
      assert.equal(response.termination?.reason, 'tool_calls', label);
      assert.deepEqual(response.extensions?.['xai.responses']?.['serverSideToolCalls'], [reported], label);
    }
  });

  it('replays each reasoning segment to xAI under xAI\'s own id with its own encrypted state, in order', () => {
    const decoded = decodeXaiResponsesResponse(xaiDocumentToolResponse(model), context());
    const terminal = streamed().events.at(-1);
    assert.ok(terminal?.type === 'response.completed');
    const user = (content: string): InputItem => ({ type: 'message', role: 'user', content });
    // The router keeps history as the input and then the response's output.
    const histories: Array<readonly [string, readonly InputItem[]]> = [
      ['buffered', [user('read it'), ...decoded.responses[0]!.output, user('and the next page?')]],
      ['streamed', [user('read it'), ...terminal.response.output, user('and the next page?')]],
    ];
    // A client replays the public output, which carries the same ids.
    const publicOutput = encodeCanonicalResponsesResponse(decoded, publicIngress)['output'] as Array<Record<string, unknown>>;
    const replayed = decodePublic({ model: 'aa/xai', input: [{ role: 'user', content: 'read it' }, ...publicOutput, { role: 'user', content: 'and the next page?' }] }).input;
    assert.ok(Array.isArray(replayed));
    histories.push(['public envelope', replayed]);
    for (const [label, history] of histories) {
      assert.deepEqual(history.flatMap((item) => item.type === 'reasoning' && item.providerState?.[0]?.type === 'xai.reasoning' ? [item.id] : []), segments, label);
      const body = encodeXaiResponsesRequest({ model, include: ['reasoning.encrypted_content'], input: history }, egress('strict'));
      const sent = wireInput(body);
      assert.deepEqual(
        sent.flatMap((item) => item['type'] === 'reasoning' && item['encrypted_content'] !== undefined ? [[item['id'], item['encrypted_content']]] : []),
        [[nativeReasoningId, encrypted[0]], [nativeReasoningId, encrypted[1]]],
        label,
      );
      assert.ok(sent.every((item) => item['id'] === undefined || !/^rs_xai_|_seg[0-9]+$/u.test(item['id'] as string)), `${label} ${JSON.stringify(sent.map((item) => item['id']))}`);
      assert.ok(sent.every((item) => item['type'] !== 'function_call' && item['type'] !== 'custom_tool_call'), label);
      assert.ok(!JSON.stringify(body).includes('pdf_browse'), label);
    }
  });

  it('tells a request carrying a document that xAI may read it with its own tool, at the document\'s path, without refusing strict', () => {
    const code = 'provider.xai.document_tool_calls_reported';
    const pdf: InputContentPart = { type: 'input_file', filename: 'report.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: 'JVBERi0xLjQ=' } };
    const image: InputContentPart = { type: 'input_file', filename: 'chart.png', source: { type: 'base64', mediaType: 'image/png', data: 'iVBORw0KGgo=' } };
    const request = (...files: InputContentPart[]): CanonicalResponseRequest => ({
      model, include: ['reasoning.encrypted_content'],
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What is the document code?' }, ...files] }],
    });
    for (const policy of ['strict', 'best_effort'] as const) {
      const document = analyzeXaiResponsesRequest(request(image, pdf), XAI_RESPONSES_PROFILE, policy);
      assert.notEqual(document.fidelity, 'unsupported', `${policy} ${JSON.stringify(document.issues)}`);
      assert.deepEqual(
        document.issues.filter((issue) => issue.code === code).map((issue) => [issue.path, issue.fidelity, issue.providerProfileId]),
        [['$.input[0].content[2]', 'native', 'xai-responses']],
        policy,
      );
      const pictured = analyzeXaiResponsesRequest(request(image), XAI_RESPONSES_PROFILE, policy);
      assert.equal(pictured.issues.some((issue) => issue.code === code), false, policy);
      assert.doesNotThrow(() => encodeXaiResponsesRequest(request(image, pdf), egress(policy)), policy);
    }
  });
});
