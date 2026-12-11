import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  CanonicalStreamAccumulator,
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
  BEDROCK_CONVERSE_PROFILE,
  analyzeConverseRequest,
  createConverseStreamDecoder,
  decodeConverseResponse,
  encodeConverseRequest,
  type ConverseWire,
} from './index.js';

// Every body here is invented: no recorded provider bytes, no real model id.
const MODEL = 'fixture-converse-model';
const POLICIES: readonly FidelityPolicy[] = ['strict', 'best_effort'];

const egress = (policy: FidelityPolicy = 'strict') => providerEgressContext(BEDROCK_CONVERSE_PROFILE, 'https://bedrock-runtime.example.invalid', undefined, fidelityDecision(BEDROCK_CONVERSE_PROFILE, fidelityReport(), policy));
const encode = (request: CanonicalResponseRequest, wire: ConverseWire = {}, policy: FidelityPolicy = 'strict') => encodeConverseRequest(request, egress(policy), wire) as Record<string, unknown>;
const ingress = (): ProviderIngressContext => ({ profile: BEDROCK_CONVERSE_PROFILE, requestModel: MODEL, publicResponseIdFor: () => 'resp_fixture' });
const request = (input: CanonicalResponseRequest['input'], rest: Partial<CanonicalResponseRequest> = {}): CanonicalResponseRequest => ({ model: MODEL, input, ...rest });
const tool = { type: 'function', name: 'lookup', description: 'Find a fixture', parameters: { type: 'object', properties: { q: { type: 'string' } } } } as const;

// Refused at both fidelities, with the issue at `path`.
function refused(value: CanonicalResponseRequest, path: string, wire: ConverseWire = {}): void {
  for (const policy of POLICIES) {
    const report = analyzeConverseRequest(value, BEDROCK_CONVERSE_PROFILE, policy, wire);
    assert.equal(report.fidelity, 'unsupported', `${policy} ${path}`);
    assert.ok(report.issues.some((issue) => issue.path === path && issue.reason !== undefined), `${policy}: ${JSON.stringify(report.issues)}`);
    assert.deepEqual(report.degradations, []);
    assert.throws(() => encode(value, wire, policy), (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.path === path));
  }
}

const BUFFERED = {
  output: { message: { role: 'assistant', content: [
    { reasoningContent: { reasoningText: { text: 'Think about the fixture.', signature: 'fixture-signature-1' } } },
    { reasoningContent: { redactedContent: 'cmVkYWN0ZWQtZml4dHVyZQ==' } },
    { text: 'Looking it up.' },
    { toolUse: { toolUseId: 'tooluse_fixture_1', name: 'lookup', input: { q: 'fixture' } } },
  ] } },
  stopReason: 'tool_use',
  usage: { inputTokens: 10, outputTokens: 20, totalTokens: 37, cacheReadInputTokens: 4, cacheWriteInputTokens: 3 },
  metrics: { latencyMs: 5 },
};

describe('Converse request encoding', () => {

  it('refuses every control Converse has no carrier for, at both fidelities, with a reason', () => {
    const fields: readonly [Partial<CanonicalResponseRequest>, string][] = [
      [{ seed: 7 }, '$.seed'], [{ topK: 40 }, '$.topK'], [{ frequencyPenalty: 0.5 }, '$.frequencyPenalty'],
      [{ presencePenalty: 0.5 }, '$.presencePenalty'], [{ logprobs: { topLogprobs: 2 } } as never, '$.logprobs'],
      [{ logitBias: { a: 1 } }, '$.logitBias'], [{ store: true }, '$.store'],
      [{ reasoning: { effort: 'low' } }, '$.reasoning'], [{ text: { format: { type: 'json_object' } } }, '$.text.format'],
      [{ candidateCount: 2 }, '$.candidateCount'],
      [{ parallelToolCalls: false }, '$.parallelToolCalls'], [{ include: ['message.output_text.logprobs'] }, '$.include'],
      [{ streamOptions: { includeUsage: false } }, '$.streamOptions.includeUsage'], [{ user: 'u' }, '$.user'],
    ];
    for (const [extra, path] of fields) refused(request('hi', extra), path);
    // Asking for encrypted reasoning asks for nothing: Converse returns its signatures.
    assert.equal(analyzeConverseRequest(request('hi', { include: ['reasoning.encrypted_content'] })).fidelity, 'native');
  });

  it('ignores the request label Codex sends on the Responses dialect and refuses every other wire extension', () => {
    const extended = (extensions: NonNullable<CanonicalResponseRequest['extensions']>) => request('hi', { extensions });
    assert.equal(analyzeConverseRequest(extended({ 'openai.responses': { client_metadata: { session_id: 'fixture' } } })).fidelity, 'native');
    refused(extended({ 'openai.responses': { client_metadata: {}, unknown_field: true } }), '$.extensions');
    refused(extended({ 'fixture.dialect': { client_metadata: {} } }), '$.extensions');
  });

  it('drops a prompt-cache hint at best effort, reported, and refuses it under strict', () => {
    const hinted = request('hi', { promptCache: { key: 'k' } });
    const code = 'provider.degradation.bedrock.prompt_cache_hint_omitted';
    const strict = analyzeConverseRequest(hinted);
    assert.equal(strict.fidelity, 'unsupported');
    assert.deepEqual(strict.issues.map(({ code: reported, path }) => [reported, path]), [[code, '$.promptCache']]);
    assert.throws(() => encode(hinted), FidelityError);
    const dropped = analyzeConverseRequest(hinted, BEDROCK_CONVERSE_PROFILE, 'best_effort');
    assert.deepEqual(dropped.issues, []);
    assert.deepEqual(dropped.degradations.map((entry) => [entry.code, entry.path, entry.action]), [[code, '$.promptCache', 'omit']]);
    assert.deepEqual(encode(hinted, {}, 'best_effort'), encode(request('hi')));
  });

  it('drops what a Messages caller sends for Anthropic alone at best effort, reported, and refuses it under strict', () => {
    const breakpoint = { promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' } } as const;
    const history = (marked: boolean): CanonicalResponseRequest => {
      const mark = marked ? breakpoint : {};
      return request([
        { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'Be brief.', ...mark }] },
        { type: 'message', role: 'user', content: [
          { type: 'input_text', text: 'go', ...mark },
          { type: 'input_image', source: { type: 'base64', mediaType: 'image/png', data: 'iVBORw0K' }, ...mark },
        ] },
        { type: 'function_call', assistantMessageId: 'am_1', callId: 'c1', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
        { type: 'function_call_output', callId: 'c1', output: [{ type: 'input_text', text: 'ok', ...mark }], ...mark },
      ] as InputItem[], { tools: [{ ...tool, ...mark }] });
    };
    const cases: readonly [CanonicalResponseRequest, CanonicalResponseRequest, string, string][] = [
      [request('hi', { providerOptions: { anthropic: { betas: ['fixture-beta'] } } }), request('hi'), 'public_beta_omitted', '$.providerOptions.anthropic.betas'],
      [history(true), history(false), 'cache_control_omitted', '$.promptCacheBreakpoint'],
      [request('hi', { metadata: { user_id: 'fixture' } }), request('hi'), 'request_metadata_omitted', '$.metadata'],
      [request('hi', { contextManagement: [{ type: 'clear_thinking_20251015' }] }), request('hi'), 'context_management_noop', '$.contextManagement'],
    ];
    for (const [sent, bare, name, path] of cases) {
      const code = `provider.degradation.bedrock.${name}`;
      assert.deepEqual(analyzeConverseRequest(sent).issues.map((issue) => [issue.code, issue.path]), [[code, path]]);
      assert.throws(() => encode(sent), FidelityError, name);
      const dropped = analyzeConverseRequest(sent, BEDROCK_CONVERSE_PROFILE, 'best_effort');
      assert.deepEqual([dropped.issues, dropped.degradations.map((entry) => [entry.code, entry.path])], [[], [[code, path]]]);
      assert.deepEqual(encode(sent, {}, 'best_effort'), encode(bare));
    }
    refused(request('hi', { providerOptions: { anthropic: { container: 'fixture' } } }), '$.providerOptions.anthropic');
  });

  it('sends an instruction inside the conversation as text in the user turn beside it at best effort, and refuses it under strict', () => {
    const user = (content: string): InputItem => ({ type: 'message', role: 'user', content });
    const system = (content: string): InputItem => ({ type: 'message', role: 'system', content });
    const assistant = (id: string): InputItem => ({ type: 'message', role: 'assistant', assistantMessageId: id, content: 'ok' });
    const call: InputItem[] = [
      { type: 'function_call', assistantMessageId: 'am_c', callId: 'c1', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', callId: 'c1', output: 'found' },
    ];
    const result = { toolResult: { toolUseId: 'c1', content: [{ text: 'found' }] } };
    const code = 'provider.degradation.bedrock.non_leading_instruction_hoisted';
    const turns = (input: readonly InputItem[]) => {
      const sent = request(input, { tools: [tool] });
      assert.deepEqual(analyzeConverseRequest(sent).issues.map((issue) => [issue.code, issue.path]), [[code, '$.input']]);
      assert.throws(() => encode(sent), FidelityError);
      assert.deepEqual(analyzeConverseRequest(sent, BEDROCK_CONVERSE_PROFILE, 'best_effort').degradations.map((entry) => entry.code), [code]);
      const body = encode(sent, {}, 'best_effort') as { system?: unknown; messages: { role: string; content: unknown[] }[] };
      return { system: body.system, messages: body.messages.map(({ role, content }) => [role, content]) };
    };
    const turn = (role: string, ...texts: string[]) => [role, texts.map((text) => ({ text }))];
    // After the user's last message, as Claude Code sends one.
    assert.deepEqual(turns([system('Lead.'), user('a'), system('Later.')]), { system: [{ text: 'Lead.' }], messages: [turn('user', 'a', 'Later.')] });
    assert.deepEqual(turns([user('a'), system('Later.'), assistant('am_1'), user('b')]), { system: undefined, messages: [turn('user', 'a', 'Later.'), turn('assistant', 'ok'), turn('user', 'b')] });
    assert.deepEqual(turns([user('a'), assistant('am_1'), system('Later.'), user('b')]), { system: undefined, messages: [turn('user', 'a'), turn('assistant', 'ok'), turn('user', 'Later.', 'b')] });
    // Tool results come first in their turn.
    const afterCall = [turn('user', 'a'), ['assistant', [{ toolUse: { toolUseId: 'c1', name: 'lookup', input: {} } }]], ['user', [result, { text: 'Later.' }]]];
    assert.deepEqual(turns([user('a'), call[0]!, system('Later.'), call[1]!]), { system: undefined, messages: afterCall });
    assert.deepEqual(turns([user('a'), ...call, system('Later.')]), { system: undefined, messages: afterCall });
    // A trailing assistant turn is a prefill, which a user turn would end.
    assert.deepEqual(turns([user('a'), assistant('am_1'), system('Later.')]), { system: [{ text: 'Later.' }], messages: [turn('user', 'a'), turn('assistant', 'ok')] });
    // Blank text is not sent: Converse refuses it.
    assert.deepEqual(turns([user('a'), system(' ')]), { system: undefined, messages: [turn('user', 'a')] });
  });

  it('sends no blank assistant text, which Converse refuses, beside a tool call or alone', () => {
    const blank = (content: string): InputItem => ({ type: 'message', role: 'assistant', assistantMessageId: 'am_1', content });
    const call: InputItem[] = [
      { type: 'function_call', assistantMessageId: 'am_1', callId: 'c1', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', callId: 'c1', output: 'found' },
    ];
    const history = (content: readonly InputItem[]) => encode(request([{ type: 'message', role: 'user', content: 'a' }, ...content, ...call], { tools: [tool] }));
    for (const content of ['', ' \n']) assert.deepEqual(history([blank(content)]), history([]));
    assert.notDeepEqual(history([blank('Looking.')]), history([]));
  });

  it('treats a hint or reasoning control with no member set as asking for nothing', () => {
    for (const extra of [{ reasoning: {} }, { reasoning: { effort: null } }, { promptCache: { key: null } }] as never[]) {
      assert.equal(analyzeConverseRequest(request('hi', extra)).fidelity, 'native');
    }
  });

  it('refuses remote and unsupported images, and files', () => {
    refused(request([{ type: 'message', role: 'user', content: [{ type: 'input_image', source: { type: 'url', url: 'https://example.invalid/a.png' } }] }]), '$.input[0].content[0].source');
    refused(request([{ type: 'message', role: 'user', content: [{ type: 'input_image', source: { type: 'base64', mediaType: 'image/tiff', data: 'AAAA' } }] }]), '$.input[0].content[0].source.mediaType');
    refused(request([{ type: 'message', role: 'user', content: [{ type: 'input_file', source: { type: 'base64', mediaType: 'application/pdf', data: 'AAAA' } }] }]), '$.input[0].content[0]');
  });


  it('refuses tool choice none with or without tools, and tool history without tools', () => {
    refused(request('hi', { tools: [tool], toolChoice: 'none' }), '$.toolChoice');
    refused(request('hi', { toolChoice: 'none' }), '$.toolChoice');
    refused(request([
      { type: 'message', role: 'user', content: 'go' },
      { type: 'function_call', assistantMessageId: 'am_1', callId: 'c1', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', callId: 'c1', output: 'ok' },
    ]), '$.tools');
  });

  it('sends a tool result status only for an error, and only where the model takes it', () => {
    const history = (isError: boolean | null | undefined): CanonicalResponseRequest => request([
      { type: 'message', role: 'user', content: 'go' },
      { type: 'function_call', assistantMessageId: 'am_1', callId: 'c1', callIdSource: 'provider', name: 'lookup', arguments: '{"q":"x"}' },
      { type: 'function_call_output', callId: 'c1', output: 'failed', ...(isError === undefined ? {} : { isError }) },
    ], { tools: [tool] });
    const result = (body: Record<string, unknown>) => ((body['messages'] as { content: Record<string, unknown>[] }[])[2]!.content[0]);
    // Absent and null are canonically the same, and false says nothing either.
    for (const isError of [undefined, null, false]) {
      for (const wire of [{}, { toolResultStatus: true }]) assert.deepEqual(result(encode(history(isError), wire)), { toolResult: { toolUseId: 'c1', content: [{ text: 'failed' }] } });
    }
    assert.deepEqual(result(encode(history(true), { toolResultStatus: true })), { toolResult: { toolUseId: 'c1', content: [{ text: 'failed' }], status: 'error' } });
    refused(history(true), '$.input[2].isError');
  });

  it('merges same-role turns, but never assistant turns with signed reasoning', () => {
    const turn = (id: string, signed: boolean): InputItem[] => [
      ...(signed ? [{ type: 'reasoning', assistantMessageId: id, content: [{ type: 'reasoning_text', text: 't' }], summary: [], providerState: [{ type: 'bedrock.reasoning', signature: `sig-${id}` }] } as InputItem] : []),
      { type: 'message', role: 'assistant', assistantMessageId: id, content: `from ${id}` },
    ];
    const unsigned = encode(request([{ type: 'message', role: 'user', content: 'a' }, { type: 'message', role: 'user', content: 'b' }, ...turn('am_1', false), ...turn('am_2', false)]));
    assert.deepEqual(unsigned['messages'], [
      { role: 'user', content: [{ text: 'a' }, { text: 'b' }] },
      { role: 'assistant', content: [{ text: 'from am_1' }, { text: 'from am_2' }] },
    ]);
    refused(request([{ type: 'message', role: 'user', content: 'a' }, ...turn('am_1', true), ...turn('am_2', false)]), '$.input[3]');
  });

  it('refuses reasoning it cannot replay: unsigned, foreign or summarised', () => {
    const reasoning = (extra: Partial<Extract<InputItem, { type: 'reasoning' }>>): CanonicalResponseRequest => request([
      { type: 'message', role: 'user', content: 'a' },
      { type: 'reasoning', assistantMessageId: 'am_1', content: [{ type: 'reasoning_text', text: 't' }], summary: [], ...extra } as InputItem,
      { type: 'message', role: 'user', content: 'b' },
    ]);
    refused(reasoning({}), '$.input[1]');
    refused(reasoning({ providerState: [{ type: 'anthropic.thinking', signature: 'foreign' }] }), '$.input[1].providerState');
    refused(reasoning({ providerState: [{ type: 'bedrock.reasoning', signature: 's' }], summary: [{ type: 'summary_text', text: 'x' }] }), '$.input[1].summary');
  });
});

describe('Converse request refusals from review', () => {
  it('refuses another provider\'s replay state on assistant text instead of sending plain text', () => {
    refused(request([
      { type: 'message', role: 'user', content: 'a' },
      { type: 'message', role: 'assistant', assistantMessageId: 'am_1', content: [{ type: 'output_text', text: 'x', annotations: [], providerState: [{ type: 'google.thought_signature', signature: 'U0lH', encoding: 'base64' }] }] } as InputItem,
      { type: 'message', role: 'user', content: 'b' },
    ]), '$.input[1].content[0].providerState');
  });

  it('refuses a tool input schema whose top level is not an object, and keeps the absent-schema fallback', () => {
    refused(request('hi', { tools: [{ ...tool, parameters: { type: 'array', items: { type: 'string' } } }] }), '$.tools[0].parameters');
    refused(request('hi', { tools: [{ ...tool, parameters: { anyOf: [{ type: 'object' }] } }] }), '$.tools[0].parameters');
    // An explicit null is not an omission.
    refused(request('hi', { tools: [{ type: 'function', name: 'bare', parameters: null }] }), '$.tools[0].parameters');
    const fallback = encode(request('hi', { tools: [{ type: 'function', name: 'bare' }] }))['toolConfig'];
    assert.deepEqual(fallback, { tools: [{ toolSpec: { name: 'bare', inputSchema: { json: { type: 'object', properties: {} } } } }] });
    assert.equal(BEDROCK_CONVERSE_PROFILE.functionInputSchema?.topLevel, 'object');
  });

  it('refuses images in a tool result', () => {
    refused(request([
      { type: 'message', role: 'user', content: 'go' },
      { type: 'function_call', assistantMessageId: 'am_1', callId: 'c1', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', callId: 'c1', output: [{ type: 'input_image', source: { type: 'base64', mediaType: 'image/png', data: 'iVBORw0K' } }] },
    ], { tools: [tool] }), '$.input[2].output[0]');
  });

  it('refuses a named system message in instructions as in input', () => {
    refused(request('hi', { instructions: [{ type: 'message', role: 'system', content: 'Be brief.', name: 'ops' }] }), '$.instructions[0].name');
    refused(request([{ type: 'message', role: 'system', content: 'Be brief.', name: 'ops' }, { type: 'message', role: 'user', content: 'hi' }]), '$.input[0].name');
  });

  it('never resolves an inherited key: an image media type or a stop reason named like an Object member', () => {
    for (const mediaType of ['constructor', '__proto__', 'toString']) {
      refused(request([{ type: 'message', role: 'user', content: [{ type: 'input_image', source: { type: 'base64', mediaType, data: 'AAAA' } }] }]), '$.input[0].content[0].source.mediaType');
    }
    for (const stopReason of ['constructor', '__proto__', 'toString']) {
      const [response] = decodeConverseResponse({ ...BUFFERED, output: { message: { role: 'assistant', content: [{ text: 'x' }] } }, stopReason }, ingress()).responses;
      assert.deepEqual(response?.termination, { reason: 'unknown', nativeReason: stopReason });
    }
  });
});

describe('Converse response decoding', () => {
  it('decodes signed and redacted reasoning, text and a tool use, one item per block, with cache-exclusive usage', () => {
    const [response] = decodeConverseResponse(BUFFERED, ingress()).responses;
    assert.ok(response);
    assert.deepEqual(response.output.map((item) => item.type), ['reasoning', 'reasoning', 'message', 'function_call']);
    assert.deepEqual(response.output[0]?.type === 'reasoning' ? [response.output[0].content, response.output[0].providerState] : undefined, [[{ type: 'reasoning_text', text: 'Think about the fixture.' }], [{ type: 'bedrock.reasoning', signature: 'fixture-signature-1' }]]);
    assert.deepEqual(response.output[1]?.type === 'reasoning' ? response.output[1].providerState : undefined, [{ type: 'bedrock.redacted_reasoning', data: 'cmVkYWN0ZWQtZml4dHVyZQ==' }]);
    assert.equal(response.output[3]?.type === 'function_call' ? response.output[3].arguments : undefined, '{"q":"fixture"}');
    assert.deepEqual(response.termination, { reason: 'tool_calls', nativeReason: 'tool_use' });
    assert.equal(response.usage?.inputTokens, 17);
    assert.equal(response.usage?.inputTokensDetails?.cachedTokens, 4);
    assert.equal(response.usage?.inputTokensDetails?.cacheWriteTokens, 3);
    assert.equal(response.usage?.totalTokens, 37);
  });

  it('maps each stop reason, and a malformed one is an invalid response', () => {
    const decode = (stopReason: string) => decodeConverseResponse({ ...BUFFERED, output: { message: { role: 'assistant', content: [{ text: 'x' }] } }, stopReason }, ingress()).responses[0];
    for (const [native, reason, status] of [
      ['end_turn', 'stop', 'completed'], ['stop_sequence', 'stop', 'completed'], ['tool_use', 'tool_calls', 'completed'],
      ['max_tokens', 'length', 'incomplete'], ['model_context_window_exceeded', 'length', 'incomplete'],
      ['guardrail_intervened', 'content_filter', 'incomplete'], ['content_filtered', 'content_filter', 'incomplete'],
    ] as const) {
      const response = decode(native);
      assert.deepEqual([response?.termination, response?.status], [{ reason, nativeReason: native }, status]);
    }
    for (const native of ['malformed_model_output', 'malformed_tool_use']) assert.throws(() => decode(native), TypeError);
  });

  it('refuses a total that disagrees with the counts, and blocks it does not carry', () => {
    assert.throws(() => decodeConverseResponse({ ...BUFFERED, usage: { ...BUFFERED.usage, totalTokens: 30 } }, ingress()));
    for (const block of [{ image: { format: 'png', source: { bytes: 'AAAA' } } }, { toolUse: { toolUseId: 't', name: 'n', input: {}, type: 'server_tool_use' } }, { text: 'a', citationsContent: {} }, { reasoningContent: { redactedContent: 'not base64!' } }]) {
      assert.throws(() => decodeConverseResponse({ ...BUFFERED, output: { message: { role: 'assistant', content: [block] } } }, ingress()), TypeError, JSON.stringify(block));
    }
  });

  it('reads a client tool use that names its tool_use type, as AWS returns it, and replays it without the type', () => {
    // The shape AWS returned live for a required tool call (invented ids and values).
    const native = {
      output: { message: { role: 'assistant', content: [{ toolUse: { input: { city: 'Paris' }, name: 'lookup', toolUseId: 'tooluse_fixture_typed', type: 'tool_use' } }] } },
      stopReason: 'tool_use',
      usage: { cacheReadInputTokenCount: 0, cacheReadInputTokens: 0, cacheWriteInputTokenCount: 0, cacheWriteInputTokens: 0, inputTokens: 61, outputTokens: 38, serverToolUsage: {}, totalTokens: 99 },
      metrics: { latencyMs: 498 },
    };
    const [response] = decodeConverseResponse(native, ingress()).responses;
    const call = response?.output.find((item) => item.type === 'function_call');
    assert.deepEqual(call && call.type === 'function_call' ? [call.callId, call.name, JSON.parse(call.arguments)] : undefined, ['tooluse_fixture_typed', 'lookup', { city: 'Paris' }]);
    const body = encode(request([
      { type: 'message', role: 'user', content: 'Weather in Paris?' },
      ...(response!.output as readonly OutputItem[] as readonly InputItem[]),
      { type: 'function_call_output', callId: 'tooluse_fixture_typed', output: 'sunny' },
    ], { tools: [tool] })) as { messages: { content: Record<string, unknown>[] }[] };
    assert.deepEqual(body.messages[1]?.content, [{ toolUse: { toolUseId: 'tooluse_fixture_typed', name: 'lookup', input: { city: 'Paris' } } }]);
    for (const type of ['server_tool_use', 'tool', '', null, 1]) {
      const typed = { ...native, output: { message: { role: 'assistant', content: [{ toolUse: { ...native.output.message.content[0]!.toolUse, type } }] } } };
      assert.throws(() => decodeConverseResponse(typed, ingress()), /toolUse\.type: unsupported Converse tool use/u, JSON.stringify(type));
    }
  });

  it('replays a decoded turn with its blocks and boundaries unchanged', () => {
    const [response] = decodeConverseResponse(BUFFERED, ingress()).responses;
    assert.ok(response);
    const body = encode(request([
      { type: 'message', role: 'user', content: 'Find the fixture.' },
      ...(response.output as readonly OutputItem[] as readonly InputItem[]),
      { type: 'function_call_output', callId: 'tooluse_fixture_1', output: 'found' },
    ], { tools: [tool] }));
    assert.deepEqual(body['messages'], [
      { role: 'user', content: [{ text: 'Find the fixture.' }] },
      { role: 'assistant', content: BUFFERED.output.message.content },
      { role: 'user', content: [{ toolResult: { toolUseId: 'tooluse_fixture_1', content: [{ text: 'found' }] } }] },
    ]);
  });
});

describe('Converse stream decoding', () => {
  type Frame = readonly [string, unknown];
  const STREAM: readonly Frame[] = [
    ['messageStart', { role: 'assistant' }],
    ['contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { text: 'Think about ' } } }],
    ['contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { text: 'the fixture.' } } }],
    ['contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { signature: 'fixture-signature-1' } } }],
    ['contentBlockStop', { contentBlockIndex: 0 }],
    ['contentBlockDelta', { contentBlockIndex: 1, delta: { reasoningContent: { redactedContent: 'cmVkYWN0ZWQtZml4dHVyZQ==' } } }],
    ['contentBlockStop', { contentBlockIndex: 1 }],
    ['contentBlockDelta', { contentBlockIndex: 2, delta: { text: 'Looking ' } }],
    ['contentBlockDelta', { contentBlockIndex: 2, delta: { text: 'it up.' } }],
    ['contentBlockStop', { contentBlockIndex: 2 }],
    ['contentBlockStart', { contentBlockIndex: 3, start: { toolUse: { toolUseId: 'tooluse_fixture_1', name: 'lookup' } } }],
    ['contentBlockDelta', { contentBlockIndex: 3, delta: { toolUse: { input: '{"q":' } } }],
    ['contentBlockDelta', { contentBlockIndex: 3, delta: { toolUse: { input: '"fixture"}' } } }],
    ['contentBlockStop', { contentBlockIndex: 3 }],
    ['messageStop', { stopReason: 'tool_use' }],
    ['metadata', { usage: BUFFERED.usage, metrics: { latencyMs: 5 } }],
  ];
  const run = (frames: readonly Frame[]): readonly ModelStreamEvent[] => {
    const decoder = createConverseStreamDecoder(ingress());
    return [...frames.flatMap(([type, payload]) => decoder.decode(type, payload)), ...decoder.finish()];
  };

  it('yields the buffered response from fragmented deltas, signature and redacted block included', () => {
    const events = run(STREAM);
    const accumulator = new CanonicalStreamAccumulator();
    for (const { event } of events) if (event.type !== 'invocation.completed') accumulator.apply(event);
    const streamed = accumulator.current();
    const [buffered] = decodeConverseResponse(BUFFERED, ingress()).responses;
    const shape = (items: readonly OutputItem[]) => items.map(({ id: _id, ...rest }) => ({ ...rest, assistantMessageId: undefined }));
    assert.deepEqual(shape(streamed?.output ?? []), shape(buffered?.output ?? []));
    assert.equal(events.at(-1)?.event.type, 'response.completed');
    assert.deepEqual(streamed?.usage, buffered?.usage);
  });

  it('streams a client tool use whose start names its tool_use type, and refuses any other type', () => {
    const typed = (type: unknown): readonly Frame[] => STREAM.map(([event, payload]) => (event === 'contentBlockStart'
      ? [event, { contentBlockIndex: 3, start: { toolUse: { toolUseId: 'tooluse_fixture_1', name: 'lookup', type } } }] as const : [event, payload] as const));
    const done = run(typed('tool_use')).filter((event) => event.event.type === 'response.output_item.done').at(-1)?.event;
    assert.deepEqual(done?.type === 'response.output_item.done' && done.item.type === 'function_call' ? [done.item.callId, done.item.arguments] : undefined, ['tooluse_fixture_1', '{"q":"fixture"}']);
    for (const type of ['server_tool_use', 'tool', '', null, 1]) assert.throws(() => run(typed(type)), /start\.toolUse\.type: unsupported Converse tool use/u, JSON.stringify(type));
  });



  it('fails a stream whose lifecycle is incomplete or out of order', () => {
    const last = STREAM.length - 1;
    const cases: readonly [string, readonly Frame[]][] = [
      ['ends before metadata', STREAM.slice(0, last)],
      ['ends before messageStop', STREAM.slice(0, last - 1)],
      ['second metadata', [...STREAM, STREAM[last]!]],
      ['event after metadata', [...STREAM, ['contentBlockDelta', { contentBlockIndex: 9, delta: { text: 'x' } }]]],
      ['metadata before messageStop', [...STREAM.slice(0, last - 1), STREAM[last]!]],
      ['second messageStart', [STREAM[0]!, ...STREAM]],
      ['event before messageStart', STREAM.slice(1)],
      ['delta on a stopped block', [...STREAM.slice(0, 5), ['contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { text: 'x' } } }]]],
      ['text on a reasoning block', [...STREAM.slice(0, 2), ['contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'x' } }]]],
      ['reasoning text after its signature', [...STREAM.slice(0, 4), ['contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { text: 'x' } } }]]],
      ['tool input for no tool', [STREAM[0]!, ['contentBlockDelta', { contentBlockIndex: 0, delta: { toolUse: { input: '{}' } } }]]],
      ['image block start', [STREAM[0]!, ['contentBlockStart', { contentBlockIndex: 0, start: { image: { format: 'png' } } }]]],
      ['server tool use start', [STREAM[0]!, ['contentBlockStart', { contentBlockIndex: 0, start: { toolUse: { toolUseId: 't', name: 'n', type: 'server_tool_use' } } }]]],
      ['tool input that is not an object', [STREAM[0]!, STREAM[10]!, ['contentBlockDelta', { contentBlockIndex: 3, delta: { toolUse: { input: '[1]' } } }], STREAM[13]!]],
      ['malformed stop reason', [...STREAM.slice(0, 14), ['messageStop', { stopReason: 'malformed_tool_use' }]]],
      ['messageStop with a block open', [...STREAM.slice(0, 3), STREAM[14]!]],
      ['metadata without metrics', [...STREAM.slice(0, last), ['metadata', { usage: BUFFERED.usage }]]],
      ['metadata with empty metrics', [...STREAM.slice(0, last), ['metadata', { usage: BUFFERED.usage, metrics: {} }]]],
      ['metadata with a non-numeric latency', [...STREAM.slice(0, last), ['metadata', { usage: BUFFERED.usage, metrics: { latencyMs: 'oops' } }]]],
      ['a block opened before an earlier index', [STREAM[0]!, ['contentBlockDelta', { contentBlockIndex: 1, delta: { text: '1' } }]]],
      ['a tool start that skips an index', [STREAM[0]!, ['contentBlockStart', { contentBlockIndex: 1, start: { toolUse: { toolUseId: 't', name: 'n' } } }]]],
      ['a redacted block that skips an index', [STREAM[0]!, ['contentBlockDelta', { contentBlockIndex: 2, delta: { reasoningContent: { redactedContent: 'AAAA' } } }]]],
    ];
    for (const [name, frames] of cases) assert.throws(() => run(frames), TypeError, name);
    // The lifecycle refusals name what is missing, rather than leaving it to a later validation.
    assert.throws(() => run(STREAM.slice(0, last)), /ended before its metadata/);
    assert.throws(() => run(STREAM.slice(0, last - 1)), /ended before messageStop/);
    // Otherwise complete: index 1 finishes before index 0 opens, which would publish the blocks reversed.
    assert.throws(() => run([
      STREAM[0]!,
      ['contentBlockDelta', { contentBlockIndex: 1, delta: { text: '1' } }], ['contentBlockStop', { contentBlockIndex: 1 }],
      ['contentBlockDelta', { contentBlockIndex: 0, delta: { text: '0' } }], ['contentBlockStop', { contentBlockIndex: 0 }],
      ['messageStop', { stopReason: 'end_turn' }], ['metadata', { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, metrics: { latencyMs: 1 } }],
    ]), /block 1 opened before block 0/);
  });
});
