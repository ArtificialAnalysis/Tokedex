import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createRouter, respond, streamResponse, type TokedexRouter } from '@tokedex/core';
import { openai } from '@tokedex/openai';
import { isCandidateModelStreamEvent, type AdditionalToolsItem, type CanonicalResponseRequest, type CanonicalStreamEvent } from '@tokedex/core/ir';

// The public events of one canonical stream.
async function streamedEvents(router: TokedexRouter, request: CanonicalResponseRequest): Promise<CanonicalStreamEvent[]> {
  const events: CanonicalStreamEvent[] = [];
  for await (const wrapped of streamResponse(router, { ...request, stream: true })) {
    assert.ok(isCandidateModelStreamEvent(wrapped));
    events.push(wrapped.event);
  }
  return events;
}

test('consumed core preserves same-native custom grammar, choice, streamed input and replay', async () => {
  assert.match(import.meta.resolve('@tokedex/core'), /\/core\/dist\/index\.js$/u);
  const format = { type: 'grammar', syntax: 'lark', definition: 'start: "hello"' };
  const tool = { type: 'custom' as const, name: 'fixture_custom', format };
  const choice = { type: 'custom' as const, name: tool.name };
  const call = { type: 'custom_tool_call', id: 'ct_fixture', call_id: 'call_fixture', name: tool.name, input: 'hello', status: 'completed' };
  const response = { id: 'resp_fixture', object: 'response', model: 'gpt-5.6-luna', created_at: 1, status: 'completed', output: [call], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } };
  const nativeEvents = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...call, input: '', status: 'in_progress' } },
    { type: 'response.custom_tool_call_input.delta', item_id: call.id, output_index: 0, delta: 'hel' },
    { type: 'response.custom_tool_call_input.delta', item_id: call.id, output_index: 0, delta: 'lo' },
    { type: 'response.custom_tool_call_input.done', item_id: call.id, output_index: 0, input: call.input },
    { type: 'response.output_item.done', output_index: 0, item: call },
    { type: 'response.completed', response },
  ];
  let fetches = 0;
  let replay: unknown;
  const router = createRouter({ routes: [{ model: response.model, provider: openai({ api: 'responses', apiKey: 'synthetic-custom-key', fetch: async (_input, init) => {
    fetches += 1;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    assert.deepEqual(body.tools, [tool]);
    assert.deepEqual(body.tool_choice, choice);
    if (fetches === 1) {
      return new Response(nativeEvents.map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    }
    assert.equal(fetches, 2);
    const input = body.input as Record<string, unknown>[];
    replay = input;
    return Response.json({ ...response, id: 'resp_followup', output: [{ type: 'message', id: 'msg_followup', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] }] });
  } }) }], retries: { maxAttempts: 1 } });
  const streamed = await streamedEvents(router, { model: response.model, input: 'Use the fixture tool.', tools: [tool], toolChoice: choice });
  assert.deepEqual(streamed.filter((event) => event.type === 'response.custom_tool_call_input.delta').map((event) => 'delta' in event ? event.delta : undefined), ['hel', 'lo']);
  const done = streamed.find((event) => event.type === 'response.custom_tool_call_input.done');
  assert.equal(done && 'value' in done ? done.value : undefined, 'hello');
  const terminal = streamed.find((event) => event.type === 'response.completed');
  assert.ok(terminal && 'response' in terminal);
  const output = terminal.response.output;
  assert.equal(output[0]?.type, 'custom_tool_call');
  await respond(router, { model: response.model, input: [...output, { type: 'custom_tool_call_output', callId: call.call_id, output: 'fixture result' }], tools: [tool], toolChoice: choice });
  assert.equal(fetches, 2);
  assert.deepEqual(replay, [call, { type: 'custom_tool_call_output', call_id: call.call_id, output: 'fixture result' }]);
});

test('consumed core preserves same-native namespaced custom grammar, choice, streamed input and replay', async () => {
  assert.match(import.meta.resolve('@tokedex/core'), /\/core\/dist\/index\.js$/u);
  const format = { type: 'grammar', syntax: 'lark', definition: 'start: "hello"' };
  const tool = { type: 'custom' as const, name: 'fixture_custom', format };
  const choice = 'auto' as const;
  const children = [tool, { type: 'function', name: 'fixture_wait', description: 'Synthetic function', strict: false, parameters: { type: 'object', properties: {}, additionalProperties: false } }];
  const declaration: AdditionalToolsItem = { type: 'additional_tools', id: 'tools_fixture', role: 'developer', tools: [{ type: 'namespace', config: { name: 'fixture_namespace', description: 'Synthetic namespace', tools: children } }] };
  const wireDeclaration = { type: 'additional_tools', id: 'tools_fixture', role: 'developer', tools: [{ type: 'namespace', name: 'fixture_namespace', description: 'Synthetic namespace', tools: children }] };
  const resultParts = [{ type: 'input_text' as const, text: 'first' }, { type: 'input_text' as const, text: 'second' }, { type: 'input_text' as const, text: 'third' }];
  const call = { type: 'custom_tool_call', id: 'ct_fixture', call_id: 'call_fixture', name: tool.name, namespace: 'fixture_namespace', input: 'hello', status: 'completed' };
  const functionCall = { type: 'function_call', id: 'fc_fixture', call_id: 'function_fixture', name: 'fixture_wait', namespace: 'fixture_namespace', arguments: '{}' };
  const providerFunctionCall = { ...functionCall, status: 'completed' };
  const response = { id: 'resp_fixture', object: 'response', model: 'gpt-5.6-luna', created_at: 1, status: 'completed', output: [call, providerFunctionCall], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } };
  const nativeEvents = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...call, input: '', status: 'in_progress' } },
    { type: 'response.custom_tool_call_input.delta', item_id: call.id, output_index: 0, delta: 'hel' },
    { type: 'response.custom_tool_call_input.delta', item_id: call.id, output_index: 0, delta: 'lo' },
    { type: 'response.custom_tool_call_input.done', item_id: call.id, output_index: 0, input: call.input },
    { type: 'response.output_item.done', output_index: 0, item: call },
    { type: 'response.output_item.added', output_index: 1, item: { ...providerFunctionCall, arguments: '' } },
    { type: 'response.function_call_arguments.delta', item_id: functionCall.id, output_index: 1, delta: '{}' },
    { type: 'response.function_call_arguments.done', item_id: functionCall.id, output_index: 1, arguments: '{}' },
    { type: 'response.output_item.done', output_index: 1, item: providerFunctionCall },
    { type: 'response.completed', response },
  ];
  let fetches = 0;
  let replay: unknown;
  const router = createRouter({ routes: [{ model: response.model, provider: openai({ api: 'responses', apiKey: 'synthetic-custom-key', fetch: async (_input, init) => {
    fetches += 1;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    assert.equal(body.tools, undefined);
    assert.deepEqual((body.input as unknown[])[0], wireDeclaration);
    assert.deepEqual(body.tool_choice, choice);
    if (fetches === 1) {
      return new Response(nativeEvents.map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    }
    assert.equal(fetches, 2);
    const input = body.input as Record<string, unknown>[];
    replay = input;
    return Response.json({ ...response, id: 'resp_followup', output: [{ type: 'message', id: 'msg_followup', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] }] });
  } }) }], retries: { maxAttempts: 1 } });
  const streamed = await streamedEvents(router, { model: response.model, input: [declaration], toolChoice: choice });
  assert.deepEqual(streamed.filter((event) => event.type === 'response.custom_tool_call_input.delta').map((event) => 'delta' in event ? event.delta : undefined), ['hel', 'lo']);
  const done = streamed.find((event) => event.type === 'response.custom_tool_call_input.done');
  assert.equal(done && 'value' in done ? done.value : undefined, 'hello');
  const terminal = streamed.find((event) => event.type === 'response.completed');
  assert.ok(terminal && 'response' in terminal);
  const output = terminal.response.output;
  assert.equal(output[0]?.type, 'custom_tool_call');
  assert.equal(output[1]?.type, 'function_call');
  assert.equal(output[1] && 'namespace' in output[1] ? output[1].namespace : undefined, 'fixture_namespace');
  await respond(router, { model: response.model, input: [declaration, ...output, { type: 'custom_tool_call_output', id: 'result_fixture', callId: call.call_id, output: resultParts }, { type: 'function_call_output', callId: functionCall.call_id, output: 'function result' }], toolChoice: choice });
  assert.equal(fetches, 2);
  assert.deepEqual(replay, [wireDeclaration, call, functionCall, { type: 'custom_tool_call_output', id: 'result_fixture', call_id: call.call_id, output: resultParts }, { type: 'function_call_output', call_id: functionCall.call_id, output: 'function result' }]);
});
