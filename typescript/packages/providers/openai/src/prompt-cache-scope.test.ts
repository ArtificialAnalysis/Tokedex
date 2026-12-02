import assert from 'node:assert/strict';
import { test } from 'vitest';
import { ConfigurationError, ProviderError, type CanonicalRequestContext } from '@tokedex/core';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { openai } from './index.js';

for (const api of ['chat_completions', 'responses'] as const) {
  for (const streaming of [false, true]) {
    for (const source of ['canonical', 'defaults', 'pass-through'] as const) {
      test(`OpenAI cache scope: ${api}, stream=${streaming}, ${source}`, async () => {
        const bodies: Record<string, unknown>[] = [];
        const key = 'fixture-client-key';
        const provider = openai({
          apiKey: 'fixture-credential', api,
          ...(source === 'defaults' ? { defaultArgs: { prompt_cache_key: key } } : {}),
          fetch: async (_input, init) => {
            bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
            return Response.json({ error: { message: 'fixture rejection' } }, { status: 400 });
          },
        });
        const send = async (scope?: string, clientKey = key, keyed = true) => {
          const request: CanonicalResponseRequest = {
            model: 'fixture-upstream', input: 'hello',
            ...(keyed && source === 'canonical' ? { promptCache: { key: clientKey } } : {}),
            ...(keyed && source === 'pass-through' ? api === 'responses'
              ? { extensions: { 'openai.responses': { prompt_cache_key: clientKey } } }
              : { providerOptions: { other: { openai: { prompt_cache_key: clientKey } } } } : {}),
          };
          const ctx: CanonicalRequestContext = {
            signal: new AbortController().signal,
            ...(scope === undefined ? {} : { promptCacheScope: scope }),
            fidelity: { policy: 'best_effort', fidelity: 'native', providerProfileId: provider.profile!.id, degradations: [] },
          };
          const dispatch = async () => {
            if (streaming) {
              for await (const _event of provider.streamEvents!(request, ctx)) { /* Drain. */ }
            } else await provider.invoke!(request, ctx);
          };
          await assert.rejects(dispatch(), scope === undefined && (keyed || source === 'defaults') ? ConfigurationError : ProviderError);
          return bodies.at(-1)?.['prompt_cache_key'];
        };
        const first = await send('fixture-owner-one');
        assert.match(String(first), /^[a-f0-9]{64}$/u);
        assert.notEqual(first, key);
        assert.equal(await send('fixture-owner-one'), first);
        assert.notEqual(await send('fixture-owner-two'), first);
        if (source !== 'defaults') {
          assert.notEqual(await send('fixture-owner-one', 'fixture-other-key'), first);
          assert.equal(await send('fixture-owner-one', key, false), undefined);
          assert.equal(await send(undefined, key, false), undefined);
        }
        const count = bodies.length;
        await send();
        assert.equal(bodies.length, count, 'missing scope must refuse before HTTP');
      });
    }
  }
}
