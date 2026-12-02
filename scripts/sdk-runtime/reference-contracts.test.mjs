import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'vitest';
import { chat, createRouter, respond } from '../../typescript/packages/core/dist/index.js';
import * as ir from '../../typescript/packages/core/dist/ir/index.js';
import { anthropic } from '../../typescript/packages/providers/anthropic/dist/index.js';
import { openai } from '../../typescript/packages/providers/openai/dist/index.js';
import { openAiCompatible } from '../../typescript/packages/providers/openai-compatible/dist/index.js';
import { prepareDocumentParts } from '../../typescript/packages/core/dist/provider-utils/index.js';
import { encodeCanonicalResponsesResponse } from '../../typescript/packages/codecs/dist/responses/index.js';

test('secret registries reject foreign references when handles collide', () => {
  const first = ir.createInvocationSecretRegistry(() => 'collision');
  const second = ir.createInvocationSecretRegistry(() => 'collision');
  const foreign = first.store('first synthetic secret');
  second.store('second synthetic secret');
  assert.throws(() => second.resolve(foreign));
  first.dispose();
  second.dispose();
});

test('output text deltas reject refusal carriers', () => {
  const accumulator = new ir.CanonicalStreamAccumulator();
  accumulator.apply({ type: 'response.created', responseId: 'fixture-response', sequenceNumber: 0, response: {
    id: 'fixture-response', object: 'response', provider: 'fixture', model: 'fixture-model', createdAt: 1, status: 'in_progress',
    output: [{ type: 'message', id: 'fixture-message', assistantMessageId: 'fixture-turn', role: 'assistant', content: [{ type: 'refusal', refusal: 'refused' }] }],
  } });
  assert.throws(() => accumulator.apply({ type: 'response.output_text.delta', responseId: 'fixture-response', sequenceNumber: 1, outputIndex: 0, itemId: 'fixture-message', contentIndex: 0, delta: 'wrong carrier' }), ir.CanonicalValidationError);
});

test('document preparation rejects PDF MIME without a PDF byte signature', async () => {
  await assert.rejects(prepareDocumentParts({ model: 'fixture-model', input: [{ type: 'message', role: 'user', content: [{ type: 'input_file', source: { type: 'url', url: 'https://documents.example.test/fixture.pdf' } }] }] }, {
    fetchDocument: async () => new Response('definitely not PDF bytes', { headers: { 'content-type': 'application/pdf' } }),
  }), (error) => error.data?.kind === 'DocumentInput' && error.data.reason === 'unsupported-type');
});

test('compaction trigger payload cannot replace its admitted item discriminant', async () => {
  const requests = [];
  const provider = openai({ apiKey: 'obvious-fixture-key', fetch: async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: 'response-fixture', model: 'fixture-model', status: 'completed', output: [] }), { headers: { 'content-type': 'application/json' } });
  } });
  const router = createRouter({ routes: [{ provider, model: 'fixture-model' }] });
  await assert.rejects(respond(router, { model: 'caller', input: [{ type: 'compaction_trigger', payload: { type: 'item_reference', id: 'unreviewed-native-reference' } }] }), (error) => error instanceof ir.FidelityError && error.phase === 'request');
  assert.equal(requests.length, 0);
  for (const fidelityPolicy of ['strict', 'best_effort']) {
    const context = { dialect: 'openai.responses', clientProfile: 'generic', endpoint: '/v1/responses', transport: 'json', fidelityPolicy };
    const response = { id: 'response-fixture', object: 'response', provider: 'openai', model: 'fixture-model', createdAt: 1, status: 'completed', output: [], instructions: [{ type: 'compaction_trigger', id: 'canonical-id', payload: { trigger: 'auto' } }] };
    const result = { invocation: { id: 'fixture-invocation' }, responses: [response], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
    assert.deepEqual(encodeCanonicalResponsesResponse(result, context).instructions, [{ type: 'compaction_trigger', id: 'canonical-id', trigger: 'auto' }]);
    const conflicting = { ...result, responses: [{ ...response, instructions: [{ type: 'compaction_trigger', id: 'canonical-id', payload: { trigger: 'auto', id: 'payload-id' } }] }] };
    assert.throws(() => encodeCanonicalResponsesResponse(conflicting, context), (error) => error instanceof ir.FidelityError && error.phase === 'response' && error.issues.some((issue) => issue.path === '$.instructions[0].payload.id'));
  }
});

test('Anthropic Chat admits reviewed manual thinking instead of unsupported adaptive thinking', async () => {
  const facts = JSON.parse(await readFile(new URL('../../typescript/catalogue/sdk-runtime/provider-facts.v1.json', import.meta.url), 'utf8'));
  const [model] = facts.anthropic.messagesWire.find(([, profile]) => profile.thinkingBlock === 'accepted' && profile.outputEffort !== 'accepted' && profile.adaptiveThinking !== 'accepted');
  const requests = [];
  const provider = anthropic({ apiKey: 'obvious-fixture-key', fetch: async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: 'fixture', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'ready' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }), { headers: { 'content-type': 'application/json' } });
  } });
  await chat(createRouter({ routes: [{ provider, model }] }), { model: 'caller', messages: [{ role: 'user', content: 'hello' }], reasoning: { mode: 'adaptive', effort: 'low' }, maxOutputTokens: 4096 });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].thinking, { type: 'enabled', budget_tokens: 1024 });
});

test('compatible Chat reports an explicit transport deadline as Network Timeout', async () => {
  let dispatches = 0;
  const provider = openAiCompatible({ name: 'fixture-host', baseUrl: 'https://fixture.example', apiKey: 'obvious-fixture-key', fetch: async () => {
    dispatches++;
    throw new DOMException('fixture deadline', 'TimeoutError');
  } });
  await assert.rejects(provider.chat({ model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }] }, { signal: new AbortController().signal }),
    (error) => error.data?.kind === 'Network' && error.data.subkind === 'Timeout');
  assert.equal(dispatches, 1);
});
