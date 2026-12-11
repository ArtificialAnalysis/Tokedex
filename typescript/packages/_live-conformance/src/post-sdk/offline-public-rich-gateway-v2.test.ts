
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { parsePublicToolCallId } from '@tokedex/engine';
import { assertPublicRichNativeRequestV2, createPublicRichSessionV2, nativeResponseForPublicRichCellV2 } from './offline-public-rich-gateway-v2.js';
import type { PostSdkOfflinePublicRichCellV2 } from './offline-public-rich-inventory-v2.js';

const google = 'https://generativelanguage.googleapis.com/v1beta/models/upstream-model';
const nativeUrls = {
  'openai.chat-completions': ['https://api.openai.com/v1/chat/completions', 'https://api.openai.com/v1/chat/completions'],
  'openai.responses': ['https://api.openai.com/v1/responses', 'https://api.openai.com/v1/responses'],
  'anthropic.messages': ['https://api.anthropic.com/v1/messages', 'https://api.anthropic.com/v1/messages'],
  'google.generate-content': [`${google}:generateContent`, `${google}:streamGenerateContent?alt=sse`],
} as const;
const cell = (clientDialectId: PostSdkOfflinePublicRichCellV2['clientDialectId'], providerDialectId: PostSdkOfflinePublicRichCellV2['providerDialectId'] = 'openai.chat-completions'): PostSdkOfflinePublicRichCellV2 => ({
  id: 'fixture', groupId: 'fixture', deploymentId: 'fixture', operationId: 'fixture', canonicalModelId: 'canonical', publicModelId: 'public-model', upstreamModelId: 'upstream-model', clientDialectId, providerDialectId, projectionContractId: 'fixture', projectionContractVersion: 'v1', behaviorContractIds: [], parameterValues: [], chatConventionIds: [],
  nativeUrl: nativeUrls[providerDialectId][0], nativeStreamUrl: nativeUrls[providerDialectId][1],
});
const publicToolId = 'weather_call_1';
const chatTool = JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: publicToolId, type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' }, extra_content: { google: { thought_signature: 'U0lHTkVE' } } }] } }] });
const responseTool = JSON.stringify({ output: [{ type: 'function_call', id: 'fc_weather_1', call_id: publicToolId, name: 'get_weather', arguments: '{"city":"Paris"}', status: 'completed', extra_content: { google: { thought_signature: 'U0lHTkVE' } } }] });
const messageTool = JSON.stringify({ content: [{ type: 'tool_use', id: publicToolId, name: 'get_weather', input: { city: 'Paris' }, signature: 'U0lHTkVE' }] });
const messageText = JSON.stringify({ content: [{ type: 'text', text: 'Paris is 22C.' }] });
function publicWire(protocol: PostSdkOfflinePublicRichCellV2['clientDialectId'], turn: number, signed = false): string {
  const answer = turn === 2 ? 'Paris is 22C.' : 'Summary: Paris is 22C.';
  if (protocol === 'openai.chat-completions') { const message = turn === 1 ? JSON.parse(chatTool).choices[0].message : { role: 'assistant', content: answer }; if (!signed && turn === 1) delete message.tool_calls[0].extra_content; return JSON.stringify({ id: `chat-${turn}`, object: 'chat.completion', created: 1, choices: [{ finish_reason: turn === 1 ? 'tool_calls' : 'stop', message }], usage: { prompt_tokens: turn, completion_tokens: 1, total_tokens: turn + 1 } }); }
  if (protocol === 'openai.responses') { const output = turn === 1 ? JSON.parse(responseTool).output : [{ type: 'message', id: `msg-${turn}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: answer, annotations: [] }] }]; if (!signed && turn === 1) delete output[0].extra_content; return JSON.stringify({ id: `resp-${turn}`, object: 'response', created_at: 1, status: 'completed', output, usage: { input_tokens: turn, output_tokens: 1, total_tokens: turn + 1 } }); }
  const content = turn === 1 ? JSON.parse(messageTool).content : [{ type: 'text', text: answer }]; if (!signed && turn === 1) delete content[0].signature; return JSON.stringify({ id: `msg-${turn}`, type: 'message', role: 'assistant', stop_reason: turn === 1 ? 'tool_use' : 'end_turn', content, usage: { input_tokens: turn, output_tokens: 1 } });
}
const nativeTools = [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }];
function nativeChat(turn: number, toolChoice?: unknown): Request {
  const messages: unknown[] = [{ role: 'user', content: 'Weather in Paris?' }];
  if (turn > 1) messages.push({ role: 'assistant', content: null, tool_calls: [{ id: 'weather_call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] }, { role: 'tool', tool_call_id: 'weather_call_1', content: '{"tempC":22}' });
  if (turn === 3) messages.push({ role: 'assistant', content: 'Paris is 22C.' }, { role: 'user', content: 'Summarize it' });
  return new Request('https://api.openai.com/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'upstream-model', tools: nativeTools, messages, tool_choice: toolChoice }) });
}

test('rich public builders replay actual tool IDs and opaque public state through all public protocols', async () => {
  for (const protocol of [
    'openai.chat-completions', 'openai.responses', 'anthropic.messages',
  ] as const) {
    const session = createPublicRichSessionV2(cell(protocol));
    const opening = session.nextRequest(undefined, 'fixture-key');
    assert.equal(new Headers(opening.headers).get('authorization'), 'Bearer fixture-key', 'the session sends the key its gateway passes');
    const one = JSON.parse(opening.body) as Record<string, unknown>;
    await session.nativeResponse(nativeChat(1)); const first = publicWire(protocol, 1); assert.equal(session.assertResponse(first), 'continue');
    const two = JSON.parse(session.nextRequest(first, 'fixture-key').body) as Record<string, unknown>;
    await session.nativeResponse(nativeChat(2)); const second = publicWire(protocol, 2); assert.equal(session.assertResponse(second), 'continue');
    const three = JSON.parse(session.nextRequest(second, 'fixture-key').body) as Record<string, unknown>;
    await session.nativeResponse(nativeChat(3)); assert.equal(session.assertResponse(publicWire(protocol, 3)), 'passed');
    session.assertComplete();
    assert.throws(() => session.nextRequest(publicWire(protocol, 3), 'fixture-key'), /public request follows/);
    assert.equal(one.model, 'public-model');
    assert.equal(protocol === 'openai.responses' ? one.input : (one.messages as { content: string }[])[0]?.content, 'Weather in Paris?');
    assert.equal((one.tools as unknown[]).length, 1);
    assert.match(JSON.stringify(two), /weather_call_1/);
    assert.doesNotMatch(JSON.stringify(two), /U0lHTkVE/);
    assert.match(JSON.stringify(three), /Summarize it/);
    assert.match(JSON.stringify(three), /Paris is 22C/);
  }
});

test('a route requiring explicit selection names the weather function, then requests text after the tool result', async () => {
  for (const [dialect, named, none] of [
    ['openai.chat-completions', { type: 'function', function: { name: 'get_weather' } }, 'none'],
    ['anthropic.messages', { type: 'tool', name: 'get_weather' }, { type: 'none' }],
    ['openai.responses', { type: 'function', name: 'get_weather' }, 'none'],
  ] as const) {
    const session = createPublicRichSessionV2({ ...cell(dialect), requiresExplicitToolChoice: true });
    const first = session.nextRequest(undefined, 'fixture-key');
    assert.deepEqual(JSON.parse(first.body).tool_choice, named);
    await session.nativeResponse(nativeChat(1, { type: 'function', function: { name: 'get_weather' } }));
    const reply = publicWire(dialect, 1);
    session.assertResponse(reply);
    assert.deepEqual(JSON.parse(session.nextRequest(reply, 'fixture-key').body).tool_choice, none);
    await session.nativeResponse(nativeChat(2, 'none'));
  }
});

test('a custody gateway must name each call by its own handle, and any other gateway by the provider id', async () => {
  const handle = 'tokedex_public_tool_0b5c1f0e-6a4d-4c1e-9f3a-2d7e8b9c0a11_0';
  const custody = (id: string) => parsePublicToolCallId(id) !== undefined;
  const firstTurn = (protocol: PostSdkOfflinePublicRichCellV2['clientDialectId'], custodyHandle?: typeof custody) => {
    const session = createPublicRichSessionV2(cell(protocol), custodyHandle);
    session.nextRequest(undefined, 'fixture-key');
    return session;
  };
  for (const protocol of ['openai.chat-completions', 'anthropic.messages'] as const) {
    const handled = publicWire(protocol, 1).replace(publicToolId, handle);
    const held = firstTurn(protocol, custody);
    await held.nativeResponse(nativeChat(1));
    assert.equal(held.assertResponse(handled), 'continue');
    assert.match(held.nextRequest(handled, 'fixture-key').body, new RegExp(handle));
    const leaked = firstTurn(protocol, custody);
    await leaked.nativeResponse(nativeChat(1));
    assert.throws(() => leaked.assertResponse(publicWire(protocol, 1)), /weather_call_1 is not a custody handle/);
    const plain = firstTurn(protocol);
    await plain.nativeResponse(nativeChat(1));
    assert.throws(() => plain.assertResponse(handled), /is the provider's own id/);
  }
});

test('rich session rejects a missing tool, correlates tool history, and requires all three turns', async () => {
  const session = createPublicRichSessionV2(cell('openai.chat-completions'));
  session.nextRequest(undefined, 'fixture-key');
  await session.nativeResponse(nativeChat(1)); session.assertResponse(publicWire('openai.chat-completions', 1));
  assert.throws(() => session.nextRequest(JSON.stringify({ choices: [{ message: {} }] }), 'fixture-key'), /exact preceding/);
  assert.throws(() => session.assertComplete(), /terminal public response/);
});

test('native assertions require full ordered third-turn history and preserve tool correlation', async () => {
  const session = createPublicRichSessionV2(cell('openai.chat-completions'));
  session.nextRequest(undefined, 'fixture-key');
  const tools = [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }];
  const second = { model: 'upstream-model', tools, messages: [{ role: 'user', content: 'Weather in Paris?' }, { role: 'assistant', content: null, tool_calls: [{ id: 'weather_call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] }, { role: 'tool', tool_call_id: 'weather_call_1', content: '{"tempC":22}' }] };
  await session.nativeResponse(new Request('https://api.openai.com/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'upstream-model', tools, messages: [{ role: 'user', content: 'Weather in Paris?' }] }) }));
  session.assertResponse(publicWire('openai.chat-completions', 1)); session.nextRequest(publicWire('openai.chat-completions', 1), 'fixture-key');
  await session.nativeResponse(new Request('https://api.openai.com/v1/chat/completions', { method: 'POST', body: JSON.stringify(second) }));
  session.assertResponse(publicWire('openai.chat-completions', 2)); session.nextRequest(publicWire('openai.chat-completions', 2), 'fixture-key');
  await assert.rejects(session.nativeResponse(new Request('https://api.openai.com/v1/chat/completions', { method: 'POST', body: JSON.stringify(second) })), /deep-equal/);
});

test('native assertions expect the messages each bound Chat convention sends', async () => {
  const tools = [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }];
  const history = (callId: string): Record<string, unknown>[] => [{ role: 'user', content: 'Weather in Paris?' }, { role: 'assistant', content: null, tool_calls: [{ id: callId, type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] }, { role: 'tool', tool_call_id: callId, content: '{"tempC":22}' }];
  const native = (messages: readonly Record<string, unknown>[]) => new Request('https://api.openai.com/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'upstream-model', tools, messages }) });
  const plain = history('weather_call_1');
  const llama = 'To call a function, respond with only the function call(s) in the format [func_name1(...), …] and no other text. After you get the results, call more functions or answer the user.';
  const json = 'To call a function, respond with only the function call in the format {"name": function name, "parameters": dictionary of argument name and its value} and no other text. After you get the results, call more functions or answer the user.';
  const cases = [
    ['behavior.chat.kimi-tool-call-ids.v1', history('functions.get_weather:0')],
    ['behavior.chat.tool-call-format-instruction.v1', [{ role: 'developer', content: llama }, ...plain]],
    ['behavior.chat.json-tool-call-format-instruction.v1', [{ role: 'user', content: `${json}\n\nWeather in Paris?` }, ...plain.slice(1)]],
  ] as const;
  const systemRole = { ...cell('openai.chat-completions'), chatConventionIds: ['behavior.chat.tool-call-format-instruction.v1'] as const, chatInstructionRole: 'system' as const };
  await assertPublicRichNativeRequestV2(systemRole, native([{ role: 'system', content: llama }, ...plain]), 2);
  for (const [id, messages] of cases) {
    const bound = { ...cell('openai.chat-completions'), chatConventionIds: [id] };
    const first = messages.slice(0, messages.length - 2);
    await assertPublicRichNativeRequestV2(bound, native(first), 1);
    await assertPublicRichNativeRequestV2(bound, native(messages), 2);
    await assert.rejects(assertPublicRichNativeRequestV2(bound, native(plain), 2), /deep-equal/);
  }
});

test('public response assertions require valid terminal envelopes for all three public protocols', async () => {
  const cases = (['openai.chat-completions', 'openai.responses', 'anthropic.messages'] as const).map((protocol) => [protocol, [publicWire(protocol, 1), publicWire(protocol, 2), publicWire(protocol, 3)]] as const);
  for (const [protocol, wires] of cases) {
    const session = createPublicRichSessionV2(cell(protocol));
    session.nextRequest(undefined, 'fixture-key'); await session.nativeResponse(nativeChat(1)); assert.equal(session.assertResponse(wires[0]), 'continue'); session.nextRequest(wires[0], 'fixture-key'); await session.nativeResponse(nativeChat(2)); assert.equal(session.assertResponse(wires[1]), 'continue'); session.nextRequest(wires[1], 'fixture-key'); await session.nativeResponse(nativeChat(3)); assert.equal(session.assertResponse(wires[2]), 'passed');
  }
  const invalid = createPublicRichSessionV2(cell('openai.responses'));
  invalid.nextRequest(undefined, 'fixture-key'); await invalid.nativeResponse(nativeChat(1)); assert.throws(() => invalid.assertResponse(JSON.stringify({ id: 'r1', status: 'in_progress', output: JSON.parse(responseTool).output })), /response/);
  const invalidFunction = createPublicRichSessionV2(cell('openai.responses'));
  invalidFunction.nextRequest(undefined, 'fixture-key'); await invalidFunction.nativeResponse(nativeChat(1)); const badFunction = JSON.parse(publicWire('openai.responses', 1)); badFunction.output[0].status = 'in_progress'; assert.throws(() => invalidFunction.assertResponse(JSON.stringify(badFunction)), /completed/);
  const corrupted = createPublicRichSessionV2(cell('openai.chat-completions'));
  corrupted.nextRequest(undefined, 'fixture-key'); await corrupted.nativeResponse(nativeChat(1)); assert.throws(() => corrupted.assertResponse(publicWire('openai.chat-completions', 1).replace('weather_call_1', 'corrupt_call')), /weather_call_1/);
  const corruptFinal = createPublicRichSessionV2(cell('openai.chat-completions'));
  corruptFinal.nextRequest(undefined, 'fixture-key'); await corruptFinal.nativeResponse(nativeChat(1)); const first = publicWire('openai.chat-completions', 1); corruptFinal.assertResponse(first); corruptFinal.nextRequest(first, 'fixture-key'); await corruptFinal.nativeResponse(nativeChat(2)); const second = publicWire('openai.chat-completions', 2); corruptFinal.assertResponse(second); corruptFinal.nextRequest(second, 'fixture-key'); await corruptFinal.nativeResponse(nativeChat(3)); assert.throws(() => corruptFinal.assertResponse(publicWire('openai.chat-completions', 3).replace('Summary: Paris is 22C.', 'corrupt')), /Summary/); assert.throws(() => corruptFinal.assertComplete(), /terminal public response/);
  for (const protocol of ['openai.chat-completions', 'openai.responses', 'anthropic.messages'] as const) {
    const signed = createPublicRichSessionV2(cell(protocol, 'google.generate-content'));
    signed.nextRequest(undefined, 'fixture-key');
    await signed.nativeResponse(new Request('https://generativelanguage.googleapis.com/v1beta/models/upstream-model:generateContent', { method: 'POST', body: JSON.stringify({ tools: [{ functionDeclarations: [{ name: 'get_weather', parametersJsonSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }] }], contents: [{ role: 'user', parts: [{ text: 'Weather in Paris?' }] }] }) }));
    const wire = publicWire(protocol, 1, true); assert.equal(signed.assertResponse(wire), 'continue'); assert.doesNotThrow(() => signed.nextRequest(wire, 'fixture-key'));
  }
  const missingGoogleState = createPublicRichSessionV2(cell('openai.chat-completions', 'google.generate-content'));
  missingGoogleState.nextRequest(undefined, 'fixture-key'); await missingGoogleState.nativeResponse(new Request('https://generativelanguage.googleapis.com/v1beta/models/upstream-model:generateContent', { method: 'POST', body: JSON.stringify({ tools: [{ functionDeclarations: [{ name: 'get_weather', parametersJsonSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }] }], contents: [{ role: 'user', parts: [{ text: 'Weather in Paris?' }] }] }) }));
  assert.throws(() => missingGoogleState.assertResponse(publicWire('openai.chat-completions', 1)), /thought signature/);
  assert.throws(() => missingGoogleState.nextRequest(publicWire('openai.chat-completions', 1), 'fixture-key'), /public response/);
  const tamperedGoogleState = createPublicRichSessionV2(cell('openai.responses', 'google.generate-content'));
  tamperedGoogleState.nextRequest(undefined, 'fixture-key'); await tamperedGoogleState.nativeResponse(new Request('https://generativelanguage.googleapis.com/v1beta/models/upstream-model:generateContent', { method: 'POST', body: JSON.stringify({ tools: [{ functionDeclarations: [{ name: 'get_weather', parametersJsonSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }] }], contents: [{ role: 'user', parts: [{ text: 'Weather in Paris?' }] }] }) }));
  assert.throws(() => tamperedGoogleState.assertResponse(publicWire('openai.responses', 1, true).replace('U0lHTkVE', 'TAMPERED')), /thought signature/);
});

test('optional native stream mode emits each protocol tool terminal and asserts its request shape', async () => {
  for (const protocol of ['openai.chat-completions', 'openai.responses', 'anthropic.messages', 'google.generate-content'] as const) {
    const rich = cell('openai.chat-completions', protocol);
    const request = protocol === 'google.generate-content'
      ? new Request('https://generativelanguage.googleapis.com/v1beta/models/upstream-model:streamGenerateContent?alt=sse', { method: 'POST', body: JSON.stringify({ tools: [{ functionDeclarations: [{ name: 'get_weather', parametersJsonSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }] }], contents: [{ role: 'user', parts: [{ text: 'Weather in Paris?' }] }] }) })
      : new Request(protocol === 'anthropic.messages' ? 'https://api.anthropic.com/v1/messages' : protocol === 'openai.responses' ? 'https://api.openai.com/v1/responses' : 'https://api.openai.com/v1/chat/completions', { method: 'POST', body: JSON.stringify(protocol === 'anthropic.messages' ? { model: 'upstream-model', stream: true, tools: [{ name: 'get_weather', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }, cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: [{ type: 'text', text: 'Weather in Paris?' }] }] } : protocol === 'openai.responses' ? { model: 'upstream-model', stream: true, tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }], input: 'Weather in Paris?' } : { model: 'upstream-model', stream: true, tools: nativeTools, messages: [{ role: 'user', content: 'Weather in Paris?' }] }) });
    await assertPublicRichNativeRequestV2(rich, request, 1, {}, true);
    const response = nativeResponseForPublicRichCellV2(rich, 1, true); assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
    const wire = await response.text(); assert.match(wire, /get_weather/); assert.match(wire, /weather_call_1/);
    if (protocol === 'google.generate-content') assert.match(wire, /U0lHTkVE/); else assert.match(wire, /completed|tool_calls|tool_use/);
  }
});

test('sanctioned tool defaults are narrow and reject unknown outer or inner fields', async () => {
  const rich = cell('openai.chat-completions');
  const request = (tools: unknown) => new Request('https://api.openai.com/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'upstream-model', tools, messages: [{ role: 'user', content: 'Weather in Paris?' }] }) });
  const valid = [{ type: 'function', function: { name: 'get_weather', description: '', strict: false, parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }] as const;
  await assertPublicRichNativeRequestV2(rich, request(valid), 1);
  await assert.rejects(assertPublicRichNativeRequestV2(rich, request([{ type: 'function', function: { ...valid[0].function, description: 'unexpected' } }]), 1), /description default/);
  await assert.rejects(assertPublicRichNativeRequestV2(rich, request([{ type: 'function', function: { ...valid[0].function, strict: true } }]), 1), /strict default/);
  await assert.rejects(assertPublicRichNativeRequestV2(rich, request([{ type: 'function', function: { ...valid[0].function, parameters: { ...valid[0].function.parameters, required: [] } } }]), 1), /schema/);
  await assert.rejects(assertPublicRichNativeRequestV2(rich, request([{ ...valid[0], unknown_outer: true }]), 1), /schema/);
  await assert.rejects(assertPublicRichNativeRequestV2(rich, request([{ type: 'function', function: { ...valid[0].function, unknown_inner: true } }]), 1), /schema/);
  const google = cell('openai.chat-completions', 'google.generate-content');
  const googleRequest = (tools: unknown) => new Request('https://generativelanguage.googleapis.com/v1beta/models/upstream-model:generateContent', { method: 'POST', body: JSON.stringify({ tools, contents: [{ role: 'user', parts: [{ text: 'Weather in Paris?' }] }] }) });
  const googleTool = [{ functionDeclarations: [{ name: 'get_weather', description: '', parametersJsonSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }] }] as const;
  await assertPublicRichNativeRequestV2(google, googleRequest(googleTool), 1);
  await assert.rejects(assertPublicRichNativeRequestV2(google, googleRequest([{ ...googleTool[0], strict: false }]), 1), /schema/);
  await assert.rejects(assertPublicRichNativeRequestV2(google, googleRequest([{ ...googleTool[0], unknown_outer: true }]), 1), /schema/);
  await assert.rejects(assertPublicRichNativeRequestV2(google, googleRequest([{ functionDeclarations: [{ ...googleTool[0].functionDeclarations[0], unknown_inner: true }] }]), 1), /schema/);
});

test('router-minted Responses item IDs stay off the wire and are never echoed facts', async () => {
  const rich = cell('anthropic.messages', 'openai.responses');
  const tools = [{ type: 'function', name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }];
  const base = [{ type: 'message', role: 'user', content: 'Weather in Paris?' }, { type: 'function_call', call_id: 'weather_call_1', name: 'get_weather', arguments: '{"city":"Paris"}' }, { type: 'function_call_output', call_id: 'weather_call_1', output: '{"tempC":22}' }] as const;
  const request = (input: unknown) => new Request('https://api.openai.com/v1/responses', { method: 'POST', body: JSON.stringify({ model: 'upstream-model', tools, input }) });
  await assertPublicRichNativeRequestV2(rich, request(base), 2, { responsesItemIdentity: 'router_generated' });
  const third = [...base, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Paris is 22C.', annotations: [] }] }, { type: 'message', role: 'user', content: 'Summarize it' }];
  await assertPublicRichNativeRequestV2(rich, request(third), 3, { responsesItemIdentity: 'router_generated' });
  await assert.rejects(assertPublicRichNativeRequestV2(rich, request([{ ...base[0] }, { ...base[1], call_id: 'corrupt_call' }, base[2]]), 2, { responsesItemIdentity: 'router_generated' }), /deep-equal/);
  await assert.rejects(assertPublicRichNativeRequestV2(rich, request([base[0], { ...base[1], id: 'item_0123456789abcdef0123456789abcdef' }, base[2]]), 2, { responsesItemIdentity: 'router_generated' }), /function item id stays off the wire/);
  await assert.rejects(assertPublicRichNativeRequestV2(rich, request([...base, { type: 'message', id: 'item_fedcba9876543210fedcba9876543210', role: 'assistant', content: [{ type: 'output_text', text: 'Paris is 22C.', annotations: [] }] }, { type: 'message', role: 'user', content: 'Summarize it' }]), 3, { responsesItemIdentity: 'router_generated' }), /assistant item id stays off the wire/);
  await assert.rejects(assertPublicRichNativeRequestV2(rich, request(base), 2, { responsesItemIdentity: 'router_generated', responsesFunctionCall: { id: 'fc', call_id: 'weather_call_1' } }), /cannot use echoed/);
  await assert.rejects(assertPublicRichNativeRequestV2(rich, request(third), 3, { responsesItemIdentity: 'router_generated', responsesAssistantMessage: { id: 'msg' } }), /cannot use echoed/);
});
