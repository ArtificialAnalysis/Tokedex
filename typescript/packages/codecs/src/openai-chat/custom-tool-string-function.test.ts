import assert from 'node:assert/strict';
import { test } from 'vitest';

import type { CanonicalResponseRequest, OutputItem, ProviderIngressContext } from '@tokedex/core/ir';

import { analyzeOpenAiChatRequest } from './provider/analyze-request.js';
import { createOpenAiChatStreamDecoder } from './provider/stream-decoder.js';
import { decodeOpenAiChatResponse } from './provider/decode-response.js';
import { OPENAI_CHAT_PROFILE } from './provider/profile.js';

const REQUEST: CanonicalResponseRequest = {
  model: 'host-model',
  input: 'Add a file.',
  tools: [{ type: 'custom', name: 'apply_patch', description: 'Apply a patch' }],
};

test('a Chat host carries a custom tool as a string function only when its conventions opt in', () => {
  const refused = analyzeOpenAiChatRequest(REQUEST, undefined, 'strict');
  assert.equal(refused.fidelity, 'unsupported');
  assert.deepEqual(refused.issues.map(({ path }) => path), ['$.tools[0]']);

  const carried = analyzeOpenAiChatRequest(REQUEST, undefined, 'strict', { customToolsAsStringFunctions: true });
  assert.equal(carried.fidelity, 'native');

  // Calls come back told apart by name, so one name may not be declared twice.
  const clash = analyzeOpenAiChatRequest({
    ...REQUEST,
    tools: [{ type: 'function', name: 'apply_patch', parameters: { type: 'object', properties: {} } }, ...REQUEST.tools!],
  }, undefined, 'strict', { customToolsAsStringFunctions: true });
  assert.equal(clash.fidelity, 'unsupported');
  assert.deepEqual(clash.issues.map(({ path }) => path), ['$.tools[1].name']);
});

const PATCH = '*** Begin Patch\n*** Add File: notes.txt\n+ready\n*** End Patch\n';
const ARGUMENTS = JSON.stringify({ input: PATCH });
const CARRIED = { customToolsAsStringFunctions: true };
function ingress(customToolNames: ReadonlySet<string>): ProviderIngressContext {
  let next = 0;
  return { profile: OPENAI_CHAT_PROFILE, requestModel: 'host-model', publicResponseIdFor: () => `resp_${(next += 1)}`, customToolNames };
}
const calls = (output: readonly OutputItem[]) => output.map((item) => item.type === 'custom_tool_call' ? [item.type, item.callId, item.name, item.input]
  : item.type === 'function_call' ? [item.type, item.callId, item.name, item.arguments] : [item.type]);

test('a Chat host\'s function call named after a carried custom tool comes back as that custom tool call, buffered and streamed', () => {
  const completion = {
    id: 'chatcmpl-host', object: 'chat.completion', created: 1, model: 'host-model',
    choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [
      { id: 'call_patch', type: 'function', function: { name: 'apply_patch', arguments: ARGUMENTS } },
      { id: 'call_shell', type: 'function', function: { name: 'shell', arguments: '{"cmd":"ls"}' } },
    ] } }],
  };
  const expected = [['custom_tool_call', 'call_patch', 'apply_patch', PATCH], ['function_call', 'call_shell', 'shell', '{"cmd":"ls"}']];
  assert.deepEqual(calls(decodeOpenAiChatResponse(completion, ingress(new Set(['apply_patch'])), CARRIED).responses[0]!.output), expected);
  // Without the convention the same name is an ordinary function call.
  assert.equal(decodeOpenAiChatResponse(completion, ingress(new Set(['apply_patch']))).responses[0]!.output[0]!.type, 'function_call');

  const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
    id: 'chatcmpl-host', object: 'chat.completion.chunk', created: 1, model: 'host-model', choices: [{ index: 0, delta, finish_reason: finish }],
  });
  const decoder = createOpenAiChatStreamDecoder(ingress(new Set(['apply_patch'])), CARRIED);
  const events = [
    chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_patch', type: 'function', function: { name: 'apply_patch', arguments: ARGUMENTS.slice(0, 9) } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: ARGUMENTS.slice(9) } }] }),
    chunk({}, 'tool_calls'),
  ].flatMap((raw) => decoder.decode(raw)).concat(decoder.finish()).map(({ event }) => event);
  assert.deepEqual(events.flatMap((event) => event.type === 'response.custom_tool_call_input.done' ? [event.value] : []), [PATCH]);
  const completed = events.flatMap((event) => event.type === 'response.completed' ? [event.response] : [])[0]!;
  assert.deepEqual(calls(completed.output), [expected[0]]);
});
