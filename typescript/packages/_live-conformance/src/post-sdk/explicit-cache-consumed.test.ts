import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createRouter, respond, streamResponse } from '@tokedex/core';
import type { CanonicalResponse, CanonicalResponseRequest } from '@tokedex/core/ir';
import { compileCatalogueAdapterBindings, createCompiledRoute } from '@tokedex/engine';
import { testStaticAuthentication } from '../../../engine/src/catalogue/compiled-authentication.fixtures.js';

import { testArtifact, testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';

test('consumed core preserves explicit cache and all_turns reasoning through buffered and streamed tool replay', async () => {
  assert.match(import.meta.resolve('@tokedex/core'), /\/core\/dist\/index\.js$/u);
  const registries = testCatalogueRegistries(testCatalogue());
  const bindings = compileCatalogueAdapterBindings(
    testArtifact('compiled.v1.json') as never,
    registries.adapters,
    { validate: validateCompiledProviderConfiguration },
    registries.behaviors,
  );
  const selected = bindings.flatMap((binding) => binding.deployment.operations
    .filter((operation) => ['behavior.openai.responses.explicit-cache-breakpoints.v1', 'behavior.openai.responses.reasoning-context.v1']
      .every((id) => operation.effectiveBehaviorBindings.some((entry) => entry.behaviorContractId === id)))
    .map((operation) => ({ binding, operation })));
  assert.ok(selected[0], 'the test catalogue needs an explicit-cache Responses operation with reasoning context');
  const { binding, operation } = selected[0]!;
  const model = binding.deployment.upstreamModelId;
  let credentials = 0;
  let fetches = 0;
  const call = { type: 'function_call', id: 'fc_cache', call_id: 'call_cache', name: 'fixture_read', arguments: '{}' };
  const output = { type: 'message', id: 'msg_cache', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] };
  const response = (items: unknown[]) => ({ id: 'resp_cache', object: 'response', model, created_at: 1, status: 'completed', output: items, usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } });
  const route = createCompiledRoute(binding, {
    operationId: operation.operationId,
    authentication: testStaticAuthentication(() => () => { credentials += 1; return 'synthetic-cache-key'; }),
    fetchImpl: async (_url, init) => {
      fetches += 1;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      assert.deepEqual(body.prompt_cache_options, { mode: 'explicit', ttl: '30m' });
      assert.deepEqual(body.reasoning, { effort: 'medium', context: 'all_turns' });
      const input = body.input as Record<string, unknown>[];
      const wireMessage = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Read the fixture.', prompt_cache_breakpoint: { mode: 'explicit' } }] };
      assert.deepEqual(input[0], wireMessage);
      if (fetches === 1) {
        assert.deepEqual(input, [wireMessage]);
        return Response.json(response([call]));
      }
      assert.equal(fetches, 2);
      assert.deepEqual(input.slice(1), [call, { type: 'function_call_output', call_id: 'call_cache', output: [{ type: 'input_text', text: 'fixture result', prompt_cache_breakpoint: { mode: 'explicit' } }] }]);
      const events = [
        { type: 'response.created', response: { ...response([]), status: 'in_progress' } },
        { type: 'response.output_item.added', output_index: 0, item: { ...output, content: [] } },
        { type: 'response.output_text.delta', item_id: output.id, output_index: 0, content_index: 0, delta: 'done', logprobs: [] },
        { type: 'response.output_item.done', output_index: 0, item: output },
        { type: 'response.completed', response: response([output]) },
      ];
      return new Response(events.map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const router = createRouter({ routes: [route], retries: { maxAttempts: 1 } });
  const message = { type: 'message' as const, role: 'user' as const, content: [{ type: 'input_text' as const, text: 'Read the fixture.', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' as const } }] };
  const tools = [{ type: 'function' as const, name: 'fixture_read', parameters: { type: 'object', properties: {} } }];
  const request = { model, input: [message], tools, promptCache: { mode: 'explicit', ttl: '30m' }, reasoning: { effort: 'medium', context: 'all_turns' } as const } satisfies CanonicalResponseRequest;
  assert.equal(credentials, 0);
  const [first] = (await respond(router, request)).responses;
  assert.ok(first);
  assert.deepEqual({ credentials, fetches }, { credentials: 1, fetches: 1 });
  let completed: CanonicalResponse | undefined;
  const deltas: string[] = [];
  for await (const { event } of streamResponse(router, { ...request, stream: true, input: [message, ...first.output, { type: 'function_call_output', callId: 'call_cache', output: [{ type: 'input_text', text: 'fixture result', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' } }] }] })) {
    if (event.type === 'response.output_text.delta') {
      assert.equal(typeof event.delta, 'string');
      deltas.push(event.delta!);
    }
    if (event.type === 'response.completed') completed = event.response;
  }
  assert.deepEqual(deltas, ['done']);
  const completedItem = completed?.output[0];
  assert.ok(completedItem?.type === 'message');
  assert.ok(typeof completedItem.assistantMessageId === 'string' && completedItem.assistantMessageId.length > 0);
  assert.deepEqual(completed?.output, [{ type: 'message', id: 'msg_cache', assistantMessageId: completedItem.assistantMessageId, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] }]);
  assert.deepEqual({ credentials, fetches }, { credentials: 2, fetches: 2 });
  await assert.rejects(respond(router, { ...request, promptCache: { mode: 'explicit', ttl: '5m' } }));
  assert.deepEqual({ credentials, fetches }, { credentials: 2, fetches: 2 });
});
