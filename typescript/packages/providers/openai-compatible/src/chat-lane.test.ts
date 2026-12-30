import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { extractRouterErrorData, RouterError, type ChatRequest } from '@tokedex/core';
import { openAiCompatible } from './index.js';

// `chat()` and `stream()` decode the ChatRequest and send it through the same
// canonical encoder as `invoke`; these pin what that decode carries and how a
// request the encoder refuses is typed.

const COMPLETION = {
  id: 'chatcmpl-lane', object: 'chat.completion', created: 1, model: 'host-model',
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};
const BASE: ChatRequest = { model: 'host-model', messages: [{ role: 'user', content: 'Hi' }] };
const ctx = () => ({ signal: new AbortController().signal });

function recording() {
  const bodies: Record<string, unknown>[] = [];
  const client = openAiCompatible({
    baseUrl: 'https://host.example/v1',
    apiKey: 'synthetic-key',
    fetch: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json(COMPLETION);
    },
  });
  return { client, bodies };
}

function refused(subkind: 'UnsupportedRequest' | 'InvalidConfig') {
  return (error: unknown) => error instanceof RouterError && error.data.kind === 'Configuration' && error.data.subkind === subkind;
}

describe('openai-compatible Chat lane', () => {
  for (const streamed of [false, true]) it(`classifies explicit transport timeouts with cancellation precedence (${streamed ? 'stream' : 'buffered'})`, async () => {
    for (const [name, aborted, expected] of [['TimeoutError', false, 'Timeout'], ['TimeoutError', true, 'Abort'], ['AbortError', false, 'Abort'], ['Error', false, 'Other']] as const) {
      const controller = new AbortController();
      const client = openAiCompatible({ baseUrl: 'https://host.example/v1', apiKey: 'synthetic-key', fetch: async () => { if (aborted) controller.abort(); throw new DOMException('opaque fixture failure', name); } });
      const call = streamed ? async () => { for await (const _delta of client.stream!(BASE, { signal: controller.signal })) { /* drain */ } } : () => client.chat(BASE, { signal: controller.signal });
      await assert.rejects(call, (error: unknown) => {
        const data = extractRouterErrorData(error);
        assert.ok(data?.kind === 'Network');
        assert.equal(data.subkind, expected);
        return true;
      });
    }
  });

  for (const pending of ['credential', 'admission'] as const) it(`cancels pending ${pending} without dispatching`, async () => {
    let calls = 0;
    let start!: () => void;
    const entered = new Promise<void>((resolve) => { start = resolve; });
    let release!: () => void;
    const held = new Promise<string>((resolve) => { release = () => resolve('synthetic-key'); });
    const controller = new AbortController();
    const client = openAiCompatible({ baseUrl: 'https://host.example/v1', apiKey: pending === 'credential' ? () => { start(); return held; } : 'synthetic-key', fetch: async () => { calls++; return Response.json(COMPLETION); } });
    const task = client.chat(BASE, { signal: controller.signal, ...(pending === 'admission' ? { admitFidelity: async () => { start(); await held; } } : {}) });
    await entered;
    controller.abort();
    let released = false;
    const timer = setTimeout(() => { released = true; release(); }, 500);
    try {
      await assert.rejects(task, (error: unknown) => { const data = extractRouterErrorData(error); return data?.kind === 'Network' && data.subkind === 'Abort'; });
      assert.equal(released, false, 'cancellation must not wait for caller work to finish');
      assert.equal(calls, 0);
    } finally { clearTimeout(timer); release(); }
  });

  it('classifies stream read deadlines with cancellation precedence', async () => {
    for (const aborted of [false, true]) {
      const controller = new AbortController();
      let calls = 0;
      const client = openAiCompatible({ baseUrl: 'https://host.example/v1', apiKey: 'synthetic-key', fetch: async () => {
        calls++;
        return new Response(new ReadableStream({ pull(stream) { if (aborted) controller.abort(); stream.error(new DOMException('opaque fixture failure', 'TimeoutError')); } }));
      } });
      await assert.rejects(async () => { for await (const _delta of client.stream!(BASE, { signal: controller.signal })) { /* drain */ } }, (error: unknown) => {
        const data = extractRouterErrorData(error);
        assert.ok(data?.kind === 'Network');
        assert.equal(data.subkind, aborted ? 'Abort' : 'Timeout');
        return true;
      });
      assert.equal(calls, 1);
    }
  });




  it("joins a caller's openai options to the host's own namespace, with or without defaults", async () => {
    for (const defaultArgs of [undefined, { x_default: true }]) {
      const bodies: Record<string, unknown>[] = [];
      const client = openAiCompatible({ name: 'synthetic', baseUrl: 'https://host.example/v1', apiKey: 'synthetic-key', ...(defaultArgs === undefined ? {} : { defaultArgs }),
        fetch: async (_input, init) => { bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>); return Response.json(COMPLETION); } });
      await client.chat({ ...BASE, providerOptions: { openai: { user: 'u1' }, synthetic: { provider: { order: ['a'] } } } }, ctx());
      assert.equal(bodies[0]?.['user'], 'u1', JSON.stringify(defaultArgs));
      assert.deepEqual(bodies[0]?.['provider'], { order: ['a'] });
    }
  });

  it("refuses OpenAI's own request options, which a generic host is not known to take", async () => {
    const { client, bodies } = recording();
    for (const openai of [{ safety_identifier: 'u' }, { prediction: { type: 'content', content: 'draft' } }]) {
      await assert.rejects(client.chat({ ...BASE, providerOptions: { openai } }, ctx()), refused('UnsupportedRequest'), JSON.stringify(openai));
    }
    assert.equal(bodies.length, 0);
  });

  it('leaves out a prompt cache hint, which a generic host is not known to take', async () => {
    const { client, bodies } = recording();
    await client.chat({ ...BASE, providerOptions: { openai: { prompt_cache_key: 'k' } } }, ctx());
    assert.equal(bodies.length, 1);
    assert.equal('prompt_cache_key' in bodies[0]!, false);
  });

  it('refuses a request for several choices before dispatch, so a stream never publishes half of one', async () => {
    const { client, bodies } = recording();
    const several = { ...BASE, providerOptions: { openai: { n: 2 } } };
    await assert.rejects(client.chat(several, ctx()), (error: unknown) => refused('UnsupportedRequest')(error) && /several response candidates/.test((error as Error).message));
    assert.ok(client.stream);
    await assert.rejects(client.stream(several, ctx())[Symbol.asyncIterator]().next(), refused('UnsupportedRequest'));
    assert.equal(bodies.length, 0);
    await client.chat({ ...BASE, providerOptions: { openai: { n: 1 } } }, ctx());
    assert.equal(bodies[0]?.['n'], 1);
  });

  it('types a malformed request as invalid configuration, before dispatch', async () => {
    const { client, bodies } = recording();
    await assert.rejects(client.chat({ ...BASE, extra: { openai: 'not an object' as never } }, ctx()), refused('InvalidConfig'));
    assert.equal(bodies.length, 0);
  });
});
