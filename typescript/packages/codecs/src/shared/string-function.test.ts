import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createRouter, respond, type ProviderClient } from '@tokedex/core';
import { FidelityError, fidelityDecision, fidelityReport, type CanonicalResponseRequest, type ModelStreamEvent } from '@tokedex/core/ir';
import { analyzeResponsesRequest } from '../responses/provider/analyze-request.js';
import { decodeResponsesResponse } from '../responses/provider/decode-response.js';
import { OPENAI_RESPONSES_PROFILE } from '../responses/provider/profile.js';
import { toolChoiceToWire } from '../responses/wire-common.js';
import { withStringFunctionTools } from './string-function.js';

const note = 'A "quoted" line\nΩ \\ end';
const request: CanonicalResponseRequest = { model: 'fixture', input: 'Save the note', tools: [{ type: 'custom', name: 'save' }] };
const context = { signal: new AbortController().signal, fidelity: fidelityDecision(OPENAI_RESPONSES_PROFILE, fidelityReport([], 'best_effort')) };

function fixture(value = JSON.stringify({ input: note }), namespace?: string) {
  const result = decodeResponsesResponse({
    id: 'provider-response', model: 'fixture', object: 'response', created_at: 1, status: 'completed',
    output: [{ id: 'fc', call_id: 'call', type: 'function_call', status: 'completed', name: 'save', namespace, arguments: value }],
  }, { profile: OPENAI_RESPONSES_PROFILE, publicResponseIdFor: () => 'public' });
  const inputs: CanonicalResponseRequest[] = [];
  const client: ProviderClient = {
    name: 'fixture', capabilities: new Set(), chat: async () => { throw new Error('unused'); },
    async invoke(input) { inputs.push(input); return result; },
    async *streamEvents(input): AsyncGenerator<ModelStreamEvent> {
      inputs.push(input);
      const item = result.responses[0]!.output[0]!;
      assert.ok(item.type === 'function_call');
      const address = { itemId: item.id, outputIndex: 0 };
      const coord = { inputIndex: 0, responseIndex: 0, candidateIndex: 0 };
      yield { ...coord, event: { responseId: 'public', type: 'response.output_item.added', sequenceNumber: 1, outputIndex: 0, item: { ...item, arguments: '' } } };
      yield { ...coord, event: { responseId: 'public', type: 'response.function_call_arguments.delta', sequenceNumber: 2, ...address, delta: value } };
      yield { ...coord, event: { responseId: 'public', type: 'response.function_call_arguments.done', sequenceNumber: 3, ...address, name: item.name, value } };
      yield { ...coord, event: { responseId: 'public', type: 'response.output_item.done', sequenceNumber: 4, outputIndex: 0, item } };
      yield { ...coord, event: { responseId: 'public', type: 'response.completed', sequenceNumber: 5, response: result.responses[0]! } };
      yield { event: { type: 'invocation.completed', sequenceNumber: 6, result } };
    },
  };
  return { client, provider: withStringFunctionTools(client), inputs };
}

test('a translated function preserves the custom call and result through replay', async () => {
  const { provider, inputs } = fixture();
  const result = await provider.invoke!({ ...request, toolChoice: { type: 'custom', name: 'save' } }, context);
  const item = result.responses[0]!.output[0]!;
  assert.ok(item.type === 'custom_tool_call');
  assert.equal(item.callId, 'call');
  assert.equal(item.input, note);
  assert.deepEqual(inputs[0]!.toolChoice, { type: 'function', name: 'save' });
  assert.deepEqual(inputs[0]!.tools, [{ type: 'function', name: 'save', parameters: {
    type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false,
  } }]);
  await provider.invoke!({ ...request, input: [item, { type: 'custom_tool_call_output', callId: item.callId, output: 'receipt' }] }, context);
  const history = inputs[1]!.input;
  assert.ok(Array.isArray(history));
  assert.deepEqual(history.map((i) => [i.type, i.callId]), [['function_call', 'call'], ['function_call_output', 'call']]);
  assert.equal(history[0].arguments, JSON.stringify({ input: note }));
  assert.equal(history[1].output, 'receipt');
});

test('a translated call keeps what made it, for the target to send or refuse', async () => {
  const { provider, inputs } = fixture();
  const caller = { type: 'program', callerId: 'prog_1' };
  await provider.invoke!({ ...request, input: [
    { type: 'custom_tool_call', assistantMessageId: 'turn', callId: 'call', callIdSource: 'provider', name: 'save', input: note, caller },
    { type: 'custom_tool_call_output', callId: 'call', output: 'receipt', caller },
  ] }, context);
  assert.deepEqual(inputs[0]!.input, [
    { type: 'function_call', assistantMessageId: 'turn', callId: 'call', callIdSource: 'provider', name: 'save', arguments: JSON.stringify({ input: note }), caller },
    { type: 'function_call_output', callId: 'call', output: 'receipt', caller },
  ]);
});

test('a raw field on a custom tool is refused by a Responses host and left to any other codec to judge', async () => {
  const tools = [{ type: 'custom', name: 'save', extensions: { 'openai.responses': { fixture_field: 1 } } }] as const;
  const { client, inputs } = fixture();
  await withStringFunctionTools(client).invoke!({ ...request, tools }, context);
  assert.deepEqual(inputs[0]!.tools?.map((tool) => 'extensions' in tool ? tool.extensions : undefined), [tools[0].extensions]);
  await assert.rejects(async () => withStringFunctionTools({ ...client, profile: OPENAI_RESPONSES_PROFILE }).invoke!({ ...request, tools }, context), (error) => (
    error instanceof FidelityError && error.issues[0]?.path === '$.tools[0].extensions.openai.responses.fixture_field'));
  assert.equal(inputs.length, 1);
});

test('custom history in instructions is translated at best effort and refused under strict', async () => {
  const { provider, inputs } = fixture();
  const instructions = [
    { type: 'custom_tool_call' as const, assistantMessageId: 'turn', callId: 'call', callIdSource: 'provider' as const, name: 'save', input: note },
    { type: 'custom_tool_call_output' as const, callId: 'call', output: 'receipt' },
  ];
  await provider.invoke!({ model: 'fixture', input: 'Again', instructions }, context);
  assert.equal(inputs[0]!.input, 'Again');
  assert.deepEqual(inputs[0]!.instructions, [
    { type: 'function_call', assistantMessageId: 'turn', callId: 'call', callIdSource: 'provider', name: 'save', arguments: JSON.stringify({ input: note }) },
    { type: 'function_call_output', callId: 'call', output: 'receipt' },
  ]);
  const strict = { ...context, fidelity: fidelityDecision(OPENAI_RESPONSES_PROFILE, fidelityReport([], 'strict')) };
  await assert.rejects(provider.invoke!({ model: 'fixture', input: 'Again', instructions }, strict), FidelityError);
  assert.equal(inputs.length, 1);
});

test('allowed tools select the translated function alongside ordinary functions without changing the caller', async () => {
  for (const mode of ['required', 'auto'] as const) {
    const { provider, inputs } = fixture();
    const toolChoice = { type: 'allowed_tools', mode, tools: [{ type: 'function', name: 'read' }, { type: 'custom', name: 'save' }] } as const;
    const candidate: CanonicalResponseRequest = {
      ...request, tools: [...request.tools!, { type: 'function', name: 'read', parameters: {} }], toolChoice,
    };
    await provider.invoke!(candidate, context);
    assert.deepEqual(toolChoiceToWire(inputs[0]!.toolChoice!), {
      type: 'allowed_tools', mode, tools: [{ type: 'function', name: 'read' }, { type: 'function', name: 'save' }],
    });
    assert.equal(toolChoice.tools[1].type, 'custom');
    await assert.rejects(provider.invoke!({ ...candidate, toolChoice: {
      ...toolChoice, tools: [{ type: 'custom', name: 'read' }],
    } }, context), FidelityError);
    assert.equal(inputs.length, 1);
  }
});

test('each tool that repeats a custom tool\'s name is refused before the provider is called, and two functions may share one', async () => {
  const fn = (name: string) => ({ type: 'function' as const, name, parameters: {} });
  const custom = { type: 'custom' as const, name: 'save' };
  const { provider, inputs } = fixture();
  for (const [tools, indexes] of [
    [[fn('save'), custom], [1]],
    [[custom, fn('read'), fn('read'), custom, fn('save')], [3, 4]],
  ] as const) {
    const refused = (error: unknown) => {
      assert.ok(error instanceof FidelityError);
      assert.deepEqual(error.issues, indexes.map((index) => ({ path: `$.tools[${index}].name`, feature: 'tool name declared twice', fidelity: 'unsupported' })));
      return true;
    };
    await assert.rejects(provider.invoke!({ ...request, tools }, context), refused);
    await assert.rejects(async () => { for await (const _event of provider.streamEvents!({ ...request, tools }, context)) { /* drain */ } }, refused);
  }
  assert.equal(inputs.length, 0);
  await provider.invoke!({ ...request, tools: [fn('read'), fn('read'), custom] }, context);
  assert.equal(inputs.length, 1);
});

test('a translated stream restores custom events and its terminal response without leaking the wrapper', async () => {
  const { provider } = fixture();
  const events: ModelStreamEvent['event'][] = [];
  for await (const packet of provider.streamEvents!(request, context)) events.push(packet.event);
  assert.deepEqual(events.map((event) => event.type), [
    'response.output_item.added', 'response.custom_tool_call_input.delta', 'response.custom_tool_call_input.done',
    'response.output_item.done', 'response.completed', 'invocation.completed',
  ]);
  assert.ok(events[1]?.type === 'response.custom_tool_call_input.delta' && events[1].delta === note);
  assert.ok(events[2]?.type === 'response.custom_tool_call_input.done' && events[2].value === note);
  assert.ok(events[3]?.type === 'response.output_item.done' && events[3].item.type === 'custom_tool_call');
  assert.ok(events[4]?.type === 'response.completed' && events[5]?.type === 'invocation.completed');
  assert.deepEqual(events[4].response.output, [events[3].item]);
  assert.deepEqual(events[5].result.responses[0]?.output, [events[3].item]);
  assert.equal(JSON.stringify(events).includes('function_call'), false);
});

test('a namespaced function stays a function when a top-level custom tool shares its name', async () => {
  const args = JSON.stringify({ input: note });
  const { provider } = fixture(args, 'files');
  const candidate: CanonicalResponseRequest = { ...request, tools: [...request.tools!, {
    type: 'namespace', config: { name: 'files', tools: [{ type: 'function', name: 'save', parameters: {} }] },
  }] };
  const result = await provider.invoke!(candidate, context);
  const item = result.responses[0]!.output[0]!;
  const events: ModelStreamEvent['event'][] = [];
  for await (const packet of provider.streamEvents!(candidate, context)) events.push(packet.event);
  assert.ok(item.type === 'function_call');
  assert.equal(item.namespace, 'files');
  assert.equal(item.arguments, args);
  assert.ok(events[0]?.type === 'response.output_item.added' && events[0].item.type === 'function_call');
  assert.equal(events[0].item.namespace, 'files');
  assert.ok(events[1]?.type === 'response.function_call_arguments.delta' && events[1].delta === args);
  assert.ok(events[2]?.type === 'response.function_call_arguments.done' && events[2].value === args);
  assert.ok(events[3]?.type === 'response.output_item.done' && events[4]?.type === 'response.completed' && events[5]?.type === 'invocation.completed');
  assert.deepEqual(events[3].item, item);
  assert.deepEqual(events[4].response.output, [item]);
  assert.deepEqual(events[5].result, result);
});

test('strict, grammar, ambiguous names and unrepresentable replay metadata fail before dispatch', async () => {
  const { provider, inputs } = fixture();
  await assert.rejects(provider.invoke!(request, { ...context, fidelity: fidelityDecision(OPENAI_RESPONSES_PROFILE, fidelityReport([], 'strict')) }), FidelityError);
  const cases: CanonicalResponseRequest[] = [
    { ...request, tools: [{ type: 'custom', name: 'save', format: { type: 'grammar' } }] },
    { ...request, tools: [...request.tools!, { type: 'function', name: 'save', parameters: {} }] },
    { ...request, input: [{ type: 'custom_tool_call', assistantMessageId: 'turn', callId: 'call', callIdSource: 'provider', name: 'save', namespace: 'files', input: 'ok' }] },
  ];
  for (const candidate of cases) await assert.rejects(provider.invoke!(candidate, context), FidelityError);
  assert.deepEqual(inputs, []);
  await assert.rejects(fixture('{"input":"x","extra":true}').provider.invoke!(request, context), /single string/u);
  const ordinary: CanonicalResponseRequest = { model: 'fixture', input: 'hi', tools: [{ type: 'function', name: 'save', parameters: {} }] };
  assert.equal((await provider.invoke!(ordinary, context)).responses[0]!.output[0]!.type, 'function_call');
  assert.equal(inputs[0], ordinary);
});

test('a custom grammar skips a translated candidate and reaches a native candidate intact', async () => {
  const candidate: CanonicalResponseRequest = {
    ...request, tools: [{ type: 'custom', name: 'save', format: { type: 'grammar', syntax: 'regex', definition: '[a-z]+' } }],
  };
  const inputs: CanonicalResponseRequest[] = [];
  const native: ProviderClient = {
    name: 'fixture', capabilities: new Set(), chat: async () => { throw new Error('unused'); },
    analyzeRequest: (input, policy) => analyzeResponsesRequest(input, OPENAI_RESPONSES_PROFILE, policy),
    async invoke(input) {
      inputs.push(input);
      return decodeResponsesResponse({
        id: 'provider-response', model: input.model, object: 'response', created_at: 1, status: 'completed', output: [],
      }, { profile: OPENAI_RESPONSES_PROFILE, publicResponseIdFor: () => 'public' });
    },
  };
  const translated = withStringFunctionTools(native);
  const router = createRouter({ routes: [{ provider: translated, model: 'translated' }, { provider: native, model: 'native' }] });
  await respond(router, candidate, { fidelity: 'best_effort' });
  assert.deepEqual(inputs, [{ ...candidate, model: 'native' }]);
  const analysis = translated.analyzeRequest!(candidate, 'best_effort');
  assert.equal(analysis.fidelity, 'unsupported');
  assert.equal(analysis.policy, 'best_effort');
  assert.deepEqual(analysis.issues, [{ path: '$.tools[0].format', feature: 'custom tool grammar', fidelity: 'unsupported' }]);
  await assert.rejects(translated.invoke!(candidate, context), FidelityError);
  assert.equal(inputs.length, 1);
});
