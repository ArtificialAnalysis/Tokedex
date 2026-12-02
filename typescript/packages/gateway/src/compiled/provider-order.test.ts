// The caller's provider order (`x-tokedex-provider-order`) at the gateway: read
// on every API, on token counting and on Batch submission, and handed to the
// Engine, which puts its providers first. It is a preference: it names
// providers to try first, never refuses a provider that does not serve the
// model, and wins over the order an operator saved.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import type { AdminIntent } from './admin-configuration.js';
import { initializeAdminState, resolveAdminState } from './admin-lifecycle.js';
import { createCompiledGatewayApp } from './app.js';
import { compileStoredAuthoring } from './authoring.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { defaultTestAuthority } from './installed-authority.fixtures.js';
import { servesOwnId } from './served-groups.fixtures.js';
import { testProviderEnv } from './test-gateway.fixtures.js';

const ORDER = 'x-tokedex-provider-order';
const installed = defaultTestAuthority();
const compiled = installed.authority.input as CompiledProviderConfiguration;
const env = { ...testProviderEnv(installed), TOKEDEX_VERIFIER_ROOT: 'd'.repeat(64), TOKEDEX_OBSERVABILITY: 'off' };
const caller = mintVirtualKey(0, env);
const providerOf = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment.providerId]));
const providersOf = (deploymentIds: readonly string[]) => [...new Set(deploymentIds.map((id) => providerOf.get(id)!))];

/** A Chat Group, under its own id, that more than one provider serves; by trait. */
const shared = compiled.deploymentGroups.find((group) => servesOwnId(group, 'openai.chat-completions') && providersOf(group.deploymentIds).length >= 2);
/** A model on `clientDialectId` under its own id; by trait. */
const modelOn = (clientDialectId: string) => {
  const group = compiled.deploymentGroups.find((candidate) => servesOwnId(candidate, clientDialectId));
  assert.ok(group, `a model on ${clientDialectId}`);
  return group.publicModelId;
};

function gateway(intent?: AdminIntent) {
  const state = initializeAdminState({
    compiledAuthoring: installed.authoring,
    config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('provider-order-master', env) }, virtualKeys: [caller.entry] },
  }, installed, intent);
  const dispatched: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    dispatched.push(request.url);
    const body = await request.json() as { model?: string };
    return Response.json({
      id: 'chatcmpl-order', object: 'chat.completion', created: 1, model: body.model ?? 'fixture',
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    });
  };
  const { app } = createCompiledGatewayApp(createCompiledGatewayDepsFromStore({
    state, baseEnv: env, authority: resolveAdminState(state, installed), installed: { input: compileStoredAuthoring(installed.authoring) }, fetchImpl, logger: () => undefined,
  }));
  const request = (path: string, body: unknown, headers: Readonly<Record<string, string>> = {}) => app.request(path, {
    method: 'POST',
    // Each API's own credential carrier.
    headers: { ...(path.startsWith('/v1/models/') ? { 'x-goog-api-key': caller.token } : path.startsWith('/v1/messages') ? { 'x-api-key': caller.token } : { authorization: `Bearer ${caller.token}` }),
      'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const chat = async (model: string, headers: Readonly<Record<string, string>> = {}) => {
    const start = dispatched.length;
    const response = await request('/v1/chat/completions', { model, messages: [{ role: 'user', content: 'ping' }] }, headers);
    assert.equal(response.status, 200, await response.clone().text());
    return { provider: response.headers.get('x-tokedex-provider'), dispatches: dispatched.length - start };
  };
  return { request, chat, dispatched };
}

describe('x-tokedex-provider-order at the gateway', () => {
  it('tries the caller\'s providers first, and the catalogue\'s order without one', async () => {
    assert.ok(shared, 'a Chat Group on two or more providers');
    const providers = providersOf(shared.deploymentIds);
    const stranger = [...new Set(providerOf.values())].find((provider) => !providers.includes(provider));
    assert.ok(stranger, 'a provider here that does not serve the model');
    const { chat } = gateway();
    // Each answer comes from the first provider tried, so one dispatch serves it.
    assert.deepEqual(await chat(shared.publicModelId), { provider: providers[0], dispatches: 1 });
    assert.deepEqual(await chat(shared.publicModelId, { [ORDER]: providers.at(-1)! }), { provider: providers.at(-1), dispatches: 1 });
    assert.deepEqual(await chat(shared.publicModelId, { [ORDER]: [...providers].reverse().join(' , ') }), { provider: providers.at(-1), dispatches: 1 });
    // A provider that does not serve the model is passed over, never refused.
    assert.deepEqual(await chat(shared.publicModelId, { [ORDER]: `${stranger}, ${providers.at(-1)!}` }), { provider: providers.at(-1), dispatches: 1 });
  });


  it('refuses a malformed or unknown x-tokedex-provider-order with 400 invalid_request on every API, token counting and Batch create, before any provider call', async () => {
    const { request, dispatched } = gateway();
    const messages = [{ role: 'user', content: 'ping' }];
    const chatModel = modelOn('openai.chat-completions');
    const messagesModel = modelOn('anthropic.messages');
    const googleModel = modelOn('google.generate-content');
    const calls: ReadonlyArray<readonly [string, string, unknown, 'openai' | 'other']> = [
      ['Chat', '/v1/chat/completions', { model: chatModel, messages }, 'openai'],
      ['Responses', '/v1/responses', { model: modelOn('openai.responses'), input: 'ping' }, 'openai'],
      ['Messages', '/v1/messages', { model: messagesModel, max_tokens: 16, messages }, 'other'],
      ['Messages token count', '/v1/messages/count_tokens', { model: messagesModel, messages }, 'other'],
      ['Gemini', `/v1/models/${googleModel}:generateContent`, { contents: [{ role: 'user', parts: [{ text: 'ping' }] }] }, 'other'],
      ['Gemini token count', `/v1/models/${googleModel}:countTokens`, { contents: [{ role: 'user', parts: [{ text: 'ping' }] }] }, 'other'],
      ['Batch create', '/v1/batches', { model: chatModel, operation: 'chat.completions', items: [{ customId: 'item-one', body: { messages } }] }, 'openai'],
    ];
    for (const [label, path, body, envelope] of calls) {
      for (const [value, message] of [['Not An Id', /must be provider ids/u], ['', /must be provider ids/u], ['fixture-nowhere', /names fixture-nowhere, which is not a provider here/u]] as const) {
        const response = await request(path, body, { [ORDER]: value });
        const text = await response.text();
        assert.equal(response.status, 400, `${label} ${JSON.stringify(value)}: ${text}`);
        assert.match(text, message, label);
        assert.match(text, /x-tokedex-provider-order/u, label);
        if (envelope === 'openai') assert.equal((JSON.parse(text) as { error: { param?: string } }).error.param, ORDER, label);
      }
    }
    assert.deepEqual(dispatched, [], 'no provider is called');
  });
});
