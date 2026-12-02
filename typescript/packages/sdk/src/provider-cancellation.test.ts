import { anthropic } from '@tokedex/anthropic';
import { extractRouterErrorData, type ProviderClient } from '@tokedex/core';
import { google } from '@tokedex/google';
import { openai } from '@tokedex/openai';
import { openAiCompatible, xai } from '@tokedex/openai-compatible';
import assert from 'node:assert/strict';
import { test } from 'vitest';

const factories: ReadonlyArray<readonly [string, (apiKey: () => Promise<string>, fetch: typeof globalThis.fetch) => ProviderClient]> = [
  ['compatible Chat', (apiKey, fetch) => openAiCompatible({ baseUrl: 'https://fixture.example/v1', apiKey, fetch })],
  ['OpenAI Chat', (apiKey, fetch) => openai({ apiKey, fetch })],
  ['OpenAI Responses', (apiKey, fetch) => openai({ api: 'responses', apiKey, fetch })],
  ['Messages', (apiKey, fetch) => anthropic({ apiKey, fetch, maxOutputTokens: 128 })],
  ['GenerateContent', (apiKey, fetch) => google({ apiKey, fetch })],
  ['xAI Responses', (apiKey, fetch) => xai({ api: 'responses', apiKey, fetch })],
];

for (const [name, factory] of factories) for (const streamed of [false, true]) {
  for (const pending of [false, true]) test(`${name} ${streamed ? 'stream' : 'invoke'} cancels ${pending ? 'pending credentials' : 'before credentials'} without transport`, async () => {
    let calls = 0;
    let reads = 0;
    let start!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { start = resolve; });
    const held = new Promise<string>((resolve) => { release = () => resolve('synthetic-key'); });
    const provider = factory(async () => { reads++; start(); return held; }, async () => { calls++; throw new Error('unexpected transport'); });
    const controller = new AbortController();
    if (!pending) controller.abort('opaque caller reason');
    const context = { signal: controller.signal, fidelity: { policy: 'strict' as const, fidelity: 'native' as const, providerProfileId: provider.profile!.id, degradations: [] } };
    const request = { model: 'fixture-model', input: 'hello', maxOutputTokens: 128 };
    const call = streamed ? (async () => { for await (const _event of provider.streamEvents!({ ...request, stream: true }, context)) { /* drain */ } })() : provider.invoke!(request, context);
    if (pending) { await entered; controller.abort('opaque caller reason'); }
    // Releasing caller work is cleanup only. The public call must already have
    // observed cancellation and must never transmit its late credential.
    let released = false;
    const timer = setTimeout(() => { released = true; release(); }, 500);
    try {
      await assert.rejects(call, (error: unknown) => { const data = extractRouterErrorData(error); assert.ok(data?.kind === 'Network'); assert.equal(data.subkind, 'Abort'); return true; });
      assert.equal(released, false, 'cancellation must not wait for credentials to finish');
      assert.equal(reads, pending ? 1 : 0);
      assert.equal(calls, 0);
      release();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(calls, 0);
    } finally { clearTimeout(timer); release(); }
  });
}
