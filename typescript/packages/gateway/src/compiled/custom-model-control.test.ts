// Custom-model control: the admin API's custom models, and on the suite's
// shared gateway (custom-model-control.fixtures.ts) publication that survives a
// client disconnect or an out-of-sync store. custom-model-control-qualification.test.ts
// runs the qualification cases against a shared gateway of its own.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'vitest';
import { initializeAdminState } from './admin-lifecycle.js';
import { qualifiedOperatorFixtureState } from './operator/qualification.fixtures.js';
import { describeSharedGateway, ENV, POLICY, installed, request, emptyState, gateway } from './custom-model-control.fixtures.js';

describeSharedGateway('publication');

test('the admin API adds, lists and removes a custom model, refusing a bad one whole with every problem', async () => {
  let calls = 0;
  const upstream = createServer((incoming, response) => {
    calls += 1;
    incoming.resume();
    incoming.on('end', () => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'qwen', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const port = (upstream.address() as AddressInfo).port;
  const { app, controller, persisted } = gateway(emptyState(), POLICY);
  const chat = () => controller.fetch(request('/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'my-qwen', messages: [{ role: 'user', content: 'Hi' }] }) }));
  try {
    const refused = await app.fetch(request('/compiled/custom-models', {
      method: 'POST',
      body: JSON.stringify({ publicModelId: 'aa/mine', baseUrl: 'http://169.254.169.254', upstreamModelId: 'x', protocol: 'openai.chat-completions', credential: { environment: 'OPENAI_API_KEY' }, price: { free: true } }),
    }));
    assert.equal(refused.status, 400);
    const body = (await refused.json()) as { error: { code: string; problems: { code: string }[] } };
    assert.equal(body.error.code, 'invalid_custom_models');
    assert.deepEqual(body.error.problems.map((problem) => problem.code), ['reserved_public_model_id']);
    assert.equal(persisted.length, 0, 'nothing is saved');

    const candidate = { publicModelId: 'my-qwen', baseUrl: `http://vllm.test:${port}`, upstreamModelId: 'qwen', protocol: 'openai.chat-completions', credential: { environment: 'AA_OPERATOR_KEY_VLLM' } };
    const register = (declaration: typeof candidate & { price?: unknown }) =>
      app.fetch(request('/compiled/custom-models', { method: 'POST', body: JSON.stringify(declaration) }));
    const missingPrice = await register(candidate);
    assert.equal(missingPrice.status, 400);
    assert.match(await missingPrice.text(), /price is required for a new custom model/u);
    for (const price of [null, { input: '1' }, { input: '0', output: '0' }]) {
      assert.equal((await register({ ...candidate, price })).status, 400);
    }
    assert.equal(persisted.length, 0, 'a missing or invalid price saves nothing');

    const added = await register({ ...candidate, price: { input: '1', output: '2' } });
    assert.equal(added.status, 201, await added.clone().text());
    assert.equal(persisted.length, 1);
    assert.equal((await chat()).status, 404, 'saving a pending declaration never serves it');
    assert.equal(calls, 0);
    const catalogue = controller.catalogue?.();
    assert.ok(catalogue);
    assert.equal(catalogue.models.some((model) => model.id === 'my-qwen'), false, 'pending candidates are absent from discovery');
    assert.equal(catalogue.accepts('my-qwen'), false, 'normal keys cannot opt into pending candidates');

    const listed = (await (await app.fetch(request('/compiled/custom-models'))).json()) as { customModels: { publicModelId: string; revision: string }[] };
    assert.deepEqual(listed.customModels.map((model) => model.publicModelId), ['my-qwen']);

    const revision = listed.customModels[0]!.revision;
    const declaration = { publicModelId: 'my-qwen', baseUrl: `http://vllm.test:${port}`, upstreamModelId: 'edited-custom', protocol: 'openai.chat-completions', price: { free: true } };
    const edit = (body: unknown) => app.fetch(request('/compiled/custom-models/my-qwen', { method: 'PUT', body: JSON.stringify(body) }));
    for (const body of [{ declaration }, { revision, declaration, qualification: { status: 'enabled' } }, { revision, declaration: { ...declaration, qualification: { status: 'enabled' } } }]) {
      assert.equal((await edit(body)).status, 400);
      assert.equal(persisted.length, 1, 'invalid edits never persist or publish');
    }
    const edited = await edit({ revision, declaration });
    assert.equal(edited.status, 200, await edited.clone().text());
    const editedView = await edited.json() as { revision: string; qualification: { status: string }; price: { free: true } };
    assert.notEqual(editedView.revision, revision);
    assert.deepEqual(editedView.price, { free: true });
    assert.equal(editedView.qualification.status, 'pending');
    const stale = await edit({ revision, declaration });
    assert.equal(stale.status, 400, 'a stale editor cannot overwrite a later revision');
    assert.match(await stale.text(), /custom model declaration changed; reload before editing/);
    assert.equal(persisted.length, 2);
    assert.equal((await chat()).status, 404);
    assert.equal(calls, 0, 'saving or editing never probes or temporarily publishes the candidate');

    const removed = await app.fetch(request('/compiled/custom-models/my-qwen', { method: 'DELETE' }));
    assert.equal(removed.status, 200);
    assert.equal((await chat()).status, 404);
    assert.equal(calls, 0);
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});


test('malformed stored entries remain redacted and removable without disabling or dispatching for them', async () => {
  let calls = 0;
  const upstream = createServer((incoming, response) => {
    incoming.resume();
    incoming.on('end', () => {
      calls++;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ id: 'synthetic', object: 'chat.completion', created: 1, model: 'invented-upstream',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'valid peer' } }],
        usage: { prompt_tokens: 113, completion_tokens: 17, total_tokens: 130 } }));
    });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const port = (upstream.address() as AddressInfo).port;
  const peer = { publicModelId: 'valid-peer', upstreamModelId: 'invented-upstream', baseUrl: `http://vllm.test:${port}`, protocol: 'openai.chat-completions', listed: true };
  const legacy = { publicModelId: 'legacy-peer', upstreamModelId: 'invented-upstream', baseUrl: `http://vllm.test:${port}/private-base-sentinel`, credential: { environment: 'AA_OPERATOR_KEY_INLINE_SECRET_SENTINEL' } };
  const stored = initializeAdminState(emptyState(), installed, undefined, [null,
    { publicModelId: 'broken-peer', baseUrl: 'https://example.com/private-base-sentinel', credential: { value: 'inline-secret-sentinel' }, 'secret-field-sentinel': true,
      problem: { message: 'raw-message-sentinel', declarationReason: 'raw-reason-sentinel' } }, legacy, peer]);
  const { app, controller } = gateway(qualifiedOperatorFixtureState(stored, installed, ENV), POLICY);
  try {
    const listed = await app.fetch(request('/compiled/custom-models'));
    const text = await listed.text();
    const privateFields = /inline-secret-sentinel|INLINE_SECRET_SENTINEL|private-base-sentinel|secret-field-sentinel|raw-message-sentinel|raw-reason-sentinel/;
    assert.doesNotMatch(text, privateFields);
    const status = await controller.fetch(request('/v1/compiled/custom-models'));
    assert.equal(status.status, 200);
    assert.doesNotMatch(await status.text(), privateFields, 'invalid property names never enter serving diagnostics either');
    const body = JSON.parse(text) as { customModels: { entryIndex: number; entryRevision: string; problem?: { code: string; message: string; declarationReason: string } }[] };
    for (const publicModelId of ['broken-peer', 'legacy-peer']) {
      const refused = await app.fetch(request(`/compiled/custom-models/${publicModelId}`, { method: 'PUT',
        body: JSON.stringify({ revision: 'stale-revision', declaration: { ...peer, publicModelId } }) }));
      assert.equal(refused.status, 400);
      const message = await refused.text();
      assert.match(message, /remove it, then declare it again with a protocol/);
      assert.match(message, publicModelId === 'legacy-peer' ? /protocol must name Chat Completions, Responses or Messages/ : /unknown fields are not accepted/);
      assert.doesNotMatch(message, /reload before editing/);
      assert.doesNotMatch(message, privateFields);
    }
    assert.deepEqual(body.customModels.slice(0, 3).map((entry) => entry.problem), [
      'declaration must be an object', 'unknown fields are not accepted in a custom model declaration', 'protocol must name Chat Completions, Responses or Messages',
    ].map((declarationReason) => ({ code: 'invalid_declaration', declarationReason,
      message: `stored declaration is invalid: ${declarationReason}; remove it, then declare it again with a protocol` })));
    const chat = async (model: string) => controller.fetch(request('/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }] }) }));
    assert.equal((await chat('broken-peer')).status, 404);
    assert.equal((await chat('legacy-peer')).status, 404);
    assert.equal(calls, 0);
    assert.equal((await chat('valid-peer')).status, 200);
    assert.equal(calls, 1);
    const remove = (index: number, revision: string) => app.fetch(request(`/compiled/custom-model-entries/${index}`, { method: 'DELETE', body: JSON.stringify({ revision }) }));
    assert.equal((await remove(0, 'stale-revision')).status, 400);
    assert.equal((await remove(0, body.customModels[0]!.entryRevision)).status, 200);
    assert.equal((await remove(0, body.customModels[0]!.entryRevision)).status, 400, 'an old index never removes a different entry');
    assert.equal((await chat('valid-peer')).status, 200);
    assert.equal(calls, 2);
  } finally {
    await controller.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
