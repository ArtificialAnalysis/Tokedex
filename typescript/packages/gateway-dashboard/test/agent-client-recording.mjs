// Replay the native recording for the wire and model the gateway actually
// chose. Bind the scripted tool arguments and final text to this local turn.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { retargetResponsesCall } from '../../../integration/endpoint/mock/template.ts';
import { loadFixture, rewriteToolCall, serveFixture, synthesizeStream } from '../../llm-replay/dist/index.js';

const root = fileURLToPath(new URL('../../../integration/endpoint/mock/fixtures/', import.meta.url));
const routes = {
  responses: { provider: 'openai', wire: 'responses' },
  messages: { provider: 'anthropic', wire: 'messages' },
  google: { provider: 'google', wire: 'generate-content' },
  chat: { provider: 'deepinfra', wire: 'chat-completions' },
};

export const proofHosts = Object.fromEntries(Object.entries(routes).map(([api, route]) => [api, route.provider]));

const recordings = new Map();

export async function recordedProofReply(api, request, call, text, headers = {}) {
  const { wire } = routes[api];
  const provider = headers['x-replay-provider'] ?? routes[api].provider;
  const model = headers['x-replay-model'] ?? request.model;
  const key = call ? 'agent-tool' : 'agent-post-tool';
  const id = [provider, wire, key].join('/');
  if (!recordings.has(id)) recordings.set(id, loadFixture({ provider, wire, key }, root));
  const fixture = await recordings.get(id);
  assert.ok(fixture, `missing ${provider}/${wire}/${key}`);
  const served = serveFixture({ fixture, requestedModel: model, requestChars: JSON.stringify(request).length, requestBody: request });
  assert.ok(served && !served.fallbackFrom && !served.mismatch, `no faithful ${key} recording for ${model}`);
  const { body } = served;
  if (api === 'responses' && call?.name === 'functions.exec') {
    assert.ok(retargetResponsesCall(body, request, [], { command: call.arguments.cmd }), 'the client declared the recorded code-mode grammar');
  } else if (call) rewriteToolCall(wire, body, call.name, call.arguments);
  else if (api === 'google') body.candidates[0].content.parts.find(part => typeof part.text === 'string' && !part.thought).text = text;
  else if (api === 'chat') body.choices[0].message.content = text;
  else if (api === 'messages') body.content.find(block => block.type === 'text').text = text;
  else body.output.find(item => item.type === 'message').content.find(part => part.type === 'output_text').text = text;
  return { body, stream: synthesizeStream(wire, body) };
}
