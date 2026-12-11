import assert from 'node:assert/strict';
import { test } from 'vitest';
import plugin from './opencode-shell-action/index.js';

const shell = { type: 'function', function: { name: 'shell', parameters: { type: 'object' } } };
const user = { role: 'user', content: 'Run the command.' };
const chat = { messages: [user], tools: [shell], stream: true };
const named = { type: 'function', function: { name: 'shell' } };
let onRequest;
await plugin.setup({ session: { hook(name, handler) {
  assert.equal(name, 'http.request');
  onRequest = handler;
} } });

async function send(body, { path = 'chat/completions', method = 'POST', ...session } = {}) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  const hasBody = method !== 'GET';
  const headers = { 'content-type': 'application/json', 'x-tokedex-tags': 'agent:opencode' };
  if (hasBody) headers['content-length'] = String(Buffer.byteLength(data));
  const request = new Request('http://localhost/v1/' + path, { method, headers, body: hasBody ? data : undefined });
  const event = { kind: 'primary', agent: 'tokedex-shell-action', ...session, request };
  await onRequest(event);
  return { request, actual: event.request };
}

test('selects shell on the user turn and returns the original execution result for a final answer', async () => {
  const assistant = { role: 'assistant', tool_calls: [{ id: 'call1', ...named }] };
  const result = { role: 'tool', tool_call_id: 'call1', content: 'value from the shell' };
  const history = [user, assistant, result];
  for (const [messages, choice] of [[[user], named], [history, 'none'], [[...history, user], named]]) {
    for (const optional of [{}, { tool_choice: 'auto' }]) {
      const body = { ...chat, ...optional, messages };
      const { actual, request } = await send(body);
      assert.deepEqual(await actual.json(), { ...body, tool_choice: choice });
      assert.equal(actual.url, request.url);
      assert.equal(actual.headers.get('x-tokedex-tags'), 'agent:opencode');
      assert.equal(actual.headers.has('content-length'), false);
    }
  }
});

test('leaves other agents, background requests, endpoints and tool choices untouched', async () => {
  for (const [body, options] of [
    [chat, { agent: 'build' }], [chat, { kind: 'title' }],
    [chat, { path: 'responses' }], [chat, { method: 'GET' }],
    [{ ...chat, tools: [] }], [{ ...chat, tools: [shell, shell] }],
    [{ ...chat, tools: [{ type: 'function', function: { name: 'read' } }] }],
    [{ ...chat, tool_choice: 'required' }], [{ ...chat, tool_choice: named }],
    [{ ...chat, messages: [{ role: 'assistant' }] }], ['invalid JSON'],
  ]) {
    const { actual, request } = await send(body, options);
    assert.equal(actual, request);
  }
});
