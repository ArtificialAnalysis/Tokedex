import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { testStaticAuthentication } from '../../../engine/src/catalogue/compiled-authentication.fixtures.js';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { validateFixtureCompiled } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import { testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { createCompiledGatewayApp } from './app.js';
import { compiledResponsesBinding } from './standard-bindings.js';

type Item = Record<string, unknown>;
const ENV = { TOKEDEX_VERIFIER_ROOT: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' };
const THOUGHT = 'An invented Google thought to retain verbatim';
const user = { role: 'user', content: 'initial question' };
const followup = { role: 'user', content: 'follow-up question' };

function harness() {
  const base = testCatalogue();
  const input = base.compiled;
  const group = input.deploymentGroups.find((entry) => entry.clientDialectId === 'openai.responses'
    && entry.deploymentIds.length === 1
    && input.deployments.some((deployment) => entry.deploymentIds.includes(deployment.deploymentId)
      && deployment.providerId === 'google' && deployment.upstreamModelId === 'fixture-google-thinking-budget'))!;
  assert.ok(group);
  const calls: Item[] = [];
  let authorizations = 0;
  const built = createCompiledGatewayApp({ tenantId: input.tenantId, bindings: [compiledResponsesBinding()], authEnv: ENV,
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
    compiled: { input,
      composition: { ...testCatalogueRegistries(base), validator: { validate: validateFixtureCompiled } },
      ports: { continuationStore: createInMemoryContinuationLeaseStore(),
        authentication: testStaticAuthentication(() => () => { authorizations += 1; return 'fixture-key'; }),
        fetchImpl: async (url, init) => {
          calls.push(JSON.parse(String(init?.body)) as Item);
          const native = { responseId: `native-${calls.length}`, candidates: [{ index: 0,
            content: { role: 'model', parts: [{ text: THOUGHT, thought: true }, { text: 'visible answer' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 } };
          return String(url).includes('streamGenerateContent')
            ? new Response(`data: ${JSON.stringify(native)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
            : Response.json(native);
        } } } });
  return { calls, authorizations: () => authorizations,
    send: (history: readonly unknown[], stream: boolean, policy = 'strict') => built.app.request('/v1/responses', {
      method: 'POST', headers: { authorization: 'Bearer master', 'content-type': 'application/json', 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model: group.publicModelId, input: history, stream }),
    }) };
}

async function output(response: Response): Promise<Item[]> {
  assert.equal(response.status, 200, await response.clone().text());
  if (!response.headers.get('content-type')?.includes('event-stream')) return (await response.json() as { output: Item[] }).output;
  const events = (await response.text()).split('\n\n').flatMap((frame) => {
    const data = frame.split('\n').find((line) => line.startsWith('data: '));
    return data === undefined || data === 'data: [DONE]' ? [] : [JSON.parse(data.slice(6)) as Item];
  });
  assert.ok(!events.some((event) => event.type === 'error' || event.type === 'response.failed'));
  const completed = events.find((event) => event.type === 'response.completed');
  assert.ok(completed, JSON.stringify(events));
  const items = (completed.response as { output: Item[] }).output;
  for (const event of events.filter((entry) => entry.type === 'response.output_item.added' || entry.type === 'response.output_item.done')) {
    assert.equal((event.item as Item).id, items[event.output_index as number]?.id);
  }
  for (const event of events.filter((entry) => entry.item_id !== undefined)) {
    assert.equal(event.item_id, items[event.output_index as number]?.id);
  }
  return items;
}

for (const sourceStream of [false, true]) {
  test(`public Responses replays complete Google output unchanged (${sourceStream ? 'SSE' : 'buffered'})`, async () => {
    const h = harness();
    const items = await output(await h.send([user], sourceStream));
    const reasoning = items.find((item) => item.type === 'reasoning');
    assert.ok(reasoning);
    assert.deepEqual(reasoning.content, [{ type: 'reasoning_text', text: THOUGHT }]);
    for (const stream of [false, true]) {
      const replay = await h.send([user, ...items, followup], stream);
      await output(replay);
      const report = replay.headers.get('x-tokedex-fidelity-v1');
      assert.ok(report === null || (JSON.parse(report) as { degradations: unknown[] }).degradations.length === 0);
      assert.deepEqual(h.calls.at(-1)?.contents, [
        { role: 'user', parts: [{ text: user.content }] },
        { role: 'model', parts: [{ text: THOUGHT, thought: true }, { text: 'visible answer' }] },
        { role: 'user', parts: [{ text: followup.content }] },
      ]);
    }
  });
}

test('public Responses retains foreign id-only and ciphertext safeguards on Google', async () => {
  const h = harness();
  const own = (await output(await h.send([user], false))).find((item) => item.type === 'reasoning')!;
  for (const foreign of [
    { ...own, id: 'rs_foreign_native_item' },
    { ...own, id: 'rs_tokedex_not-a-generated-id' },
    { ...own, id: 'rs_foreign_native_item', encrypted_content: 'opaque-openai-ciphertext' },
    { ...own, encrypted_content: 'opaque-openai-ciphertext' },
    { ...own, encrypted_content: '' },
    { ...own, encrypted_content: 'tokedex.anthropic-thinking.v1:"foreign-signature"' },
  ]) for (const stream of [false, true]) {
    const before = h.calls.length;
    const authBefore = h.authorizations();
    const strict = await h.send([user, foreign, followup], stream);
    assert.equal(strict.status, 422, await strict.text());
    assert.equal(h.calls.length, before);
    assert.equal(h.authorizations(), authBefore);
    const dropped = await h.send([user, foreign, followup], stream, 'best_effort');
    await output(dropped);
    const report = JSON.parse(dropped.headers.get('x-tokedex-fidelity-v1')!) as { degradations: Item[] };
    assert.ok(report.degradations.some((entry) => entry.code === 'provider.degradation.google.foreign_reasoning_state_dropped'
      && entry.path === '$.input' && entry.action === 'omit'));
    assert.deepEqual(h.calls.at(-1)?.contents, [
      { role: 'user', parts: [{ text: user.content }] },
      { role: 'user', parts: [{ text: followup.content }] },
    ]);
  }
});
