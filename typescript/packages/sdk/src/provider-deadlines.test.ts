import { anthropic } from '@tokedex/anthropic';
import { extractRouterErrorData, type ProviderClient } from '@tokedex/core';
import { fidelityDecision, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { google } from '@tokedex/google';
import { openai } from '@tokedex/openai';
import { xai } from '@tokedex/openai-compatible';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { REVIEWED_ANTHROPIC_MESSAGES_WIRE } from '../../codecs/src/anthropic/reviewed-anthropic-facts.generated.js';

const families = ['openai-chat', 'openai-responses', 'anthropic', 'google', 'xai-responses'] as const;
type Family = typeof families[number];
const request: CanonicalResponseRequest = { model: 'fixture-model', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }], maxOutputTokens: 128 };
const frame = (data: unknown) => `${typeof data === 'object' && data !== null && 'type' in data && typeof data.type === 'string' ? `event: ${data.type}\n` : ''}data: ${JSON.stringify(data)}\n\n`;
const nativeResponse = (family: Family) => family === 'openai-chat'
  ? { id: 'native', model: request.model, choices: [{ index: 0, message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }] }
  : family === 'anthropic'
    ? { id: 'native', type: 'message', role: 'assistant', model: request.model, content: [], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } }
    : family === 'google'
      ? { responseId: 'native', modelVersion: request.model, candidates: [{ index: 0, content: { role: 'model', parts: [] }, finishReason: 'STOP' }] }
      : { object: 'response', id: 'native', model: request.model, created_at: 1, status: 'completed', output: [] };
function firstText(family: Family): string {
  if (family === 'openai-chat') return frame({ id: 'native', model: request.model, choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] });
  if (family === 'google') return frame({ responseId: 'native', modelVersion: request.model, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'partial' }] } }] });
  if (family === 'anthropic') return [
    { type: 'message_start', message: { ...nativeResponse(family), stop_reason: null } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } },
  ].map(frame).join('');
  const item = { type: 'message', id: 'message', role: 'assistant', status: 'in_progress', content: [] };
  return [
    { type: 'response.created', sequence_number: 0, response: { ...nativeResponse(family), status: 'in_progress' } },
    { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item },
    { type: 'response.content_part.added', sequence_number: 2, output_index: 0, item_id: item.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', sequence_number: 3, output_index: 0, item_id: item.id, content_index: 0, delta: 'partial', logprobs: [] },
  ].map(data => frame({ response_id: 'native', ...data })).join('');
}

describe('standalone factory transport deadlines', () => {
  const states = new Map<Family, { dispatches: number; closed?: Promise<unknown> }>();
  let origin = '';
  const server = createServer((incoming, response) => void (async () => {
    for await (const _ of incoming) { /* Consume the complete SDK request. */ }
    const [familyName, phase] = incoming.url!.split('/').slice(1, 3);
    const family = familyName as Family;
    const state = states.get(family)!;
    state.dispatches++;
    state.closed = once(response, 'close');
    if (phase === 'warm') { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(nativeResponse(family))); return; }
    if (phase === 'before') return;
    response.writeHead(200, { 'content-type': phase === 'json-body' ? 'application/json' : 'text/event-stream' });
    response.flushHeaders();
    if (phase === 'json-body') response.write('{');
    if (phase === 'text') response.write(firstText(family));
  })());
  function provider(family: Family, phase: string): ProviderClient {
    const options = { apiKey: 'synthetic-key', baseUrl: `${origin}/${family}/${phase}` };
    if (family === 'openai-chat') return openai({ ...options, api: 'chat_completions' });
    if (family === 'openai-responses') return openai({ ...options, api: 'responses' });
    if (family === 'anthropic') return anthropic(options);
    if (family === 'google') return google(options);
    // xAI's public origin is fixed; only rewrite its URL, retaining actual fetch.
    return xai({ api: 'responses', apiKey: options.apiKey, fetch: (_input, init) => globalThis.fetch(`${options.baseUrl}/v1/responses`, init) });
  }
  function context(client: ProviderClient, signal: AbortSignal) {
    assert.ok(client.profile && client.analyzeRequest);
    return { signal, fidelity: fidelityDecision(client.profile, client.analyzeRequest(request, 'best_effort')) };
  }
  beforeAll(async () => {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert.ok(address && typeof address === 'object');
    origin = `http://127.0.0.1:${address.port}`;
    for (const family of families) {
      states.set(family, { dispatches: 0 });
      const client = provider(family, 'warm'); assert.ok(client.invoke);
      await client.invoke(request, context(client, new AbortController().signal));
    }
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  // Every case waits out a real 500 ms deadline. Each family keeps its own dispatch count, so the families
  // run side by side while one family's cases stay in order.
  for (const family of families) describe.concurrent(family, () => {
    for (const mode of ['deadline', 'caller'] as const) {
      for (const [phase, streaming] of [['before', false], ['before', true], ['json-body', false], ['headers', true], ['text', true]] as const) {
        it.sequential(`${mode}/${phase}/${streaming ? 'stream' : 'buffered'}`, async () => {
          const controller = new AbortController();
          const signal = mode === 'deadline' ? AbortSignal.timeout(500) : controller.signal;
          const timer = mode === 'caller' ? setTimeout(() => controller.abort(), 500) : undefined;
          const state = states.get(family)!; const beforeDispatch = state.dispatches;
          let text = ''; let failure: unknown;
          try {
            const client = provider(family, phase); const ctx = context(client, signal);
            if (streaming) { assert.ok(client.streamEvents); for await (const item of client.streamEvents(request, ctx)) if (item.event.type === 'response.output_text.delta') text += item.event.delta; }
            else { assert.ok(client.invoke); await client.invoke(request, ctx); }
          } catch (error) { failure = error; } finally { clearTimeout(timer); }
          assert.equal(state.dispatches - beforeDispatch, 1, 'one attempt reaches the actual fetch boundary');
          assert.equal(text, phase === 'text' ? 'partial' : '');
          const data = extractRouterErrorData(failure);
          assert.equal(data?.kind, 'Network');
          assert.equal(data.subkind, mode === 'deadline' ? 'Timeout' : 'Abort');
          await state.closed;
        });
      }
    }
  });
});

for (const mode of ['deadline', 'caller'] as const) for (const streaming of [false, true]) {
  it(`Anthropic pending admission ${mode}/${streaming ? 'stream' : 'buffered'}`, async () => {
    let fetches = 0; let admitted = false;
    const client = anthropic({ apiKey: 'synthetic-key', fetch: async () => { fetches++; throw new Error('transport must not run during admission'); } });
    const controller = new AbortController();
    const signal = mode === 'deadline' ? AbortSignal.timeout(500) : controller.signal;
    const timer = mode === 'caller' ? setTimeout(() => controller.abort(), 500) : undefined;
    const keepAlive = setTimeout(() => {}, 1_000); // AbortSignal.timeout does not keep Node alive.
    const ctx = { signal, admitFidelity: async () => { admitted = true; await new Promise<void>(() => {}); } };
    const subject = [...REVIEWED_ANTHROPIC_MESSAGES_WIRE].find(([, wire]) => wire.thinkingBlock === 'accepted' && wire.adaptiveThinking !== 'accepted' && wire.outputEffort !== 'accepted');
    assert.ok(subject, 'reviewed manual-only Messages admission subject');
    const chatRequest = { model: subject[0], messages: [{ role: 'user' as const, content: 'hello' }], maxOutputTokens: 4096, reasoning: { mode: 'adaptive' as const, effort: 'low' as const } };
    try {
      await assert.rejects(async () => {
        if (streaming) { assert.ok(client.stream); for await (const _ of client.stream(chatRequest, ctx)) { /* no dispatch */ } }
        else await client.chat(chatRequest, ctx);
      }, (error: unknown) => {
        assert.equal(admitted, true, 'the actual caller admission hook was entered');
        assert.equal(fetches, 0);
        const data = extractRouterErrorData(error);
        assert.equal(data?.kind, 'Network');
        assert.equal(data.subkind, mode === 'deadline' ? 'Timeout' : 'Abort');
        return true;
      });
    } finally { clearTimeout(timer); clearTimeout(keepAlive); }
  });
}
