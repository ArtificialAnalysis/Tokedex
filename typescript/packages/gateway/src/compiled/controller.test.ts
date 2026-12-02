import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createInMemoryContinuationLeaseStore, type ContinuationLeaseStore } from '@tokedex/core/ir';
import type { ReservableResponseContinuationStore, StoredResponseContinuation } from '@tokedex/engine';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import type { StoreState } from '../config/store-state.js';
import { assembleGatedRoot, DEFAULT_CONTROL_PREFIX, DEFAULT_OBSERVABILITY_PREFIX } from '../control-plane/assemble.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { masterKeyGate } from '../control-plane/master-gated.fixtures.js';
import { createControlPlaneApp } from '../control-plane/router.js';
import { createDashboardApp } from '../dashboard/serve.js';
import { createDisabledObservabilityReadApp } from '../observability/read-api/router.js';
import { loadDashboardAssets } from '../runtime/dashboard.js';
import { testEnv } from '../test-env.fixtures.js';
import { createCompiledGatewayController } from './controller.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { compiledOpenAiChatBinding, compiledResponsesBinding } from './standard-bindings.js';
import { testCatalogueGatewayAuthority } from './app.fixtures.js';

const ENV = testEnv({ OPENAI_API_KEY: 'ambient-key' });

function state(master = 'master'): StoreState {
  return {
    config: {

      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(master, ENV) },
    },
  };
}

function authority() {
  return testCatalogueGatewayAuthority([compiledOpenAiChatBinding(), compiledResponsesBinding()]);
}

function controller(initial = state()) {
  const sealedAuthority = authority();
  return createCompiledGatewayController(initial, {
    createDeps: (next) => createCompiledGatewayDepsFromStore({ state: next, baseEnv: ENV, authority: sealedAuthority , installed: sealedAuthority}),
  });
}

function modelsRequest(key: string): Request {
  return new Request('http://gateway.test/v1/models', { headers: { authorization: `Bearer ${key}` } });
}

function responseRequest(body: unknown, key = 'master'): Request {
  return new Request('http://gateway.test/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** A credential write for a provider no request here uses. */
function credentialRequest(): RequestInit {
  return { method: 'PUT', headers: { authorization: 'Bearer master', 'content-type': 'application/json' }, body: JSON.stringify({ value: 'synthetic-unused-value' }) };
}

describe('compiled gateway controller', () => {
  it('publishes an auth snapshot only at activate after the candidate is prepared', async () => {
    const built = controller();
    const candidate = state('rotated-master');
    const prepared = built.prepare(candidate);

    assert.equal((await built.fetch(modelsRequest('master'))).status, 200, 'prepared state must not be live before activate');
    built.activate(prepared);
    assert.equal((await built.fetch(modelsRequest('master'))).status, 401, 'activation must retire the old verifier with its old app');
    assert.equal((await built.fetch(modelsRequest('rotated-master'))).status, 200);
    assert.equal(built.state(), candidate);
  });

  it('assembles control, dashboard, observability, and compiled responses while retaining gateway continuation ports across activation', async () => {
    const initial = state();
    const sealedAuthority = authority();
    const continuationStore = createInMemoryContinuationLeaseStore();
    const responseRecords: StoredResponseContinuation[] = [];
    const responseContinuationStore: ReservableResponseContinuationStore = {
      get: async (responseId, ownerKey) => responseRecords.find((record) => record.responseId === responseId && record.ownerKey === ownerKey),
      put: async (record) => { responseRecords.push(record); },
      reserveWrite: async () => ({ commit: async (record) => { responseRecords.push(record); }, release: async () => undefined }),
    };
    const seenLeaseStores: ContinuationLeaseStore[] = [];
    const seenResponseStores: ReservableResponseContinuationStore[] = [];
    const upstreamCalls: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      assert.equal(url, 'https://api.openai.com/v1/responses');
      upstreamCalls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({
        id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-4o-mini', status: 'completed',
        output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hello', annotations: [] }] }],
        usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const built = createCompiledGatewayController(initial, {
      createDeps: (next) => {
        seenLeaseStores.push(continuationStore);
        seenResponseStores.push(responseContinuationStore);
        return createCompiledGatewayDepsFromStore({
          state: next,
          baseEnv: ENV,
          authority: sealedAuthority, installed: sealedAuthority,
          continuationStore,
          responseContinuationStore,
          fetchImpl,
          now: () => 1_000,
        });
      },
    });
    let durable = initial;
    const control = createControlPlaneApp({
      controller: built,
      masterKeyVerifier: initial.config.server.masterKeyVerifier,
      env: ENV,
      custody: testCredentialCustody(),
      persist: (next) => { durable = next; },
    });
    const app = assembleGatedRoot(built, [
      { prefix: DEFAULT_CONTROL_PREFIX, app: control },
      { prefix: '/', app: createDashboardApp(loadDashboardAssets()) },
      { prefix: DEFAULT_OBSERVABILITY_PREFIX, app: createDisabledObservabilityReadApp(initial.config.server.masterKeyVerifier, ENV) },
    ], [{ middleware: masterKeyGate(initial.config.server.masterKeyVerifier, ENV), prefixes: [DEFAULT_CONTROL_PREFIX] }]);

    assert.equal((await app.request('/')).status, 200, 'the existing dashboard must remain mounted');
    assert.equal((await app.request('/observability/v1/status', { headers: { authorization: 'Bearer master' } })).status, 200);
    const first = await app.fetch(responseRequest({ model: 'fixture/fixture-openai-responses-native', input: 'First' }));
    assert.equal(first.status, 200, await first.clone().text());
    const firstBody = await first.json() as { id: string };

    const written = await app.request('/control/keys/ANTHROPIC_API_KEY', credentialRequest());
    assert.equal(written.status, 200, await written.clone().text());
    assert.equal(built.state(), durable, 'control-plane activation must publish exactly the durable state');

    const replay = await app.fetch(responseRequest({ model: 'fixture/fixture-openai-responses-native', input: 'Second', previous_response_id: firstBody.id }));
    assert.equal(replay.status, 200, await replay.clone().text());
    assert.equal(upstreamCalls[1]?.previous_response_id, 'resp_1');
    assert.equal(responseRecords.length, 2, 'the response continuation store must survive the control-plane activation');
    assert.ok(seenLeaseStores.length >= 2);
    assert.ok(seenLeaseStores.every((store) => store === continuationStore));
    assert.ok(seenResponseStores.every((store) => store === responseContinuationStore));
  });


});
