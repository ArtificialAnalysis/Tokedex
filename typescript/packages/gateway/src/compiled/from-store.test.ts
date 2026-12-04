import { compileFixtureProviderConfiguration, fixtureCapabilityAuthority, validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { serve } from '@hono/node-server';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import type { StoreState } from '../config/store-state.js';
import { createEngine, type CompiledBindingIdentity, type CompiledEnginePorts, type CompiledServingReceipt } from '@tokedex/engine';
import { testEnv } from '../test-env.fixtures.js';
import { createAccessAuthorityHolder } from '../access/authority-holder.js';
import { limitsHarness, userManagementOver, upstreamAnswer, OWNER } from '../limits/limits.fixtures.js';
import { DEFAULT_WORKSPACE_ID } from '../auth/access-types.js';
import { narrowProviderKeyPools } from '../config/provider-key-pools.js';
import { EMPTY_LIMITS } from '../limits/snapshot.js';
import { createCompiledGatewayApp } from './app.js';
import { createCompiledGatewayDepsFromStore, reviewedCredentialNamesOf } from './from-store.js';
import { compiledAnthropicMessagesBinding, compiledGoogleGenerateContentBinding, compiledOpenAiChatBinding } from './standard-bindings.js';
import { testCatalogueGatewayAuthority } from './app.fixtures.js';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { sealArtifact } from '@tokedex/provider-configuration/artifact-digests';
import { testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { createCompiledQualificationDepsFromStore } from './from-store.js';
import { createAdmittedAdminConfiguration, initializeAdminState, resolveAdminState } from './admin-lifecycle.js';
import { defaultTestAuthority } from './installed-authority.fixtures.js';
import { qualifiedOperatorFixtureState } from './operator/qualification.fixtures.js';
import { operatorDeclarationRevision, startOperatorQualification } from './operator/qualification-state.js';
import { narrowOperatorDeclaration, type OperatorModelDeclaration } from './operator/declarations.js';
import { createPricer, takePriceSnapshot } from '../pricing/pricer.js';
import { costCall } from '../pricing/price-usage.js';
import { createObservabilityRecorder } from '../observability/observability-recorder.js';
import type { GatewayUserManagement } from '../limits/port.js';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { lifecycleFixtures, lifecycleCredentials } from '../../../engine/src/serving/stream-lifecycle.fixtures.js';
import type { RequestLogEntry } from '../logging/logger.js';
import type { SourceRecord } from '../observability/request-context.js';
import type { OtelExportPayload } from '../observability/otel.js';

const ENV = testEnv({ OPENAI_API_KEY: 'ambient-key', GEMINI_API_KEY: 'ambient-gemini-key' });

for (const unsigned of [false, true]) it(`attributes a first failed buffered Responses attempt, unsigned=${unsigned}`, async () => {
  const installed = defaultTestAuthority();
  const model = lifecycleFixtures(installed.authority.input as CompiledProviderConfiguration).nativeResponses;
  assert.ok(model);
  let management: GatewayUserManagement | undefined;
  const harness = await limitsHarness({ installed, given: (own) => { management = own; return own; } });
  const caller = await harness.key();
  const logs: RequestLogEntry[] = [];
  const audits: SourceRecord[] = [];
  const spans: OtelExportPayload[] = [];
  const recorder = createObservabilityRecorder({ otelDrains: [{ export: (payload) => { spans.push(payload); } }] });
  const env: Record<string, string> = { ...ENV, ...lifecycleCredentials(model), FIXTURE_FIRST: 'synthetic-first' };
  let calls = 0;
  const gateway = createCompiledGatewayApp({ ...createCompiledGatewayDepsFromStore({
    state: state(), authority: installed.authority, userManagement: management!, baseEnv: env,
    providerKeyPools: narrowProviderKeyPools({ slots: model.credentials.map((slot, index) => ({ slot, entries: [{
      id: `first-${index}`, label: 'First', enabled: true, availability: 'global', healthGeneration: 0,
      secret: { environment: 'FIXTURE_FIRST' },
    }] })), workspaces: [{ id: OWNER }] }),
    fetchImpl: async () => {
      calls++;
      return Response.json({ id: 'synthetic-response', object: 'response', created_at: 1, model: model.model,
        status: 'failed', output: [], error: { code: 'server_error', message: 'synthetic failure' },
        usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } });
    }, logger: (entry) => logs.push(entry), observability: recorder, observabilityEnabled: true, traceByDefault: true,
  }), audit: (entry) => audits.push(entry) });
  try {
    const refused = await gateway.app.request('/v1/responses', { method: 'POST',
      headers: { authorization: 'Bearer synthetic-invalid-caller', 'content-type': 'application/json' },
      body: JSON.stringify({ model: model.model, input: 'hi' }),
    });
    assert.equal(refused.status, 401);
    await refused.text();
    assert.equal(calls, 0);
    assert.ok(logs.every((entry) => entry.providerKeyAttempts === undefined));
    assert.equal(audits.length, 0);
    await harness.ledger.flush();
    assert.deepEqual(await harness.settlements(), []);
    logs.length = 0;
    if (unsigned) delete env['FIXTURE_FIRST'];
    const response = await gateway.app.request('/v1/responses', { method: 'POST',
      headers: { authorization: `Bearer ${caller.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: model.model, input: 'hi' }),
    });
    const body = await response.json() as { status?: string; usage?: { input_tokens: number; output_tokens: number } };
    if (unsigned) assert.notEqual(response.status, 200);
    else {
      assert.equal(body.status, 'failed');
      assert.deepEqual([body.usage?.input_tokens, body.usage?.output_tokens], [5, 2]);
    }
    assert.equal(calls, unsigned ? 0 : 1);
    const attempts = logs[0]?.providerKeyAttempts;
    assert.deepEqual(attempts?.map((entry) => [entry.attempt, entry.providerKey?.id, entry.outcome]),
      [[1, unsigned ? undefined : 'first-0', 'failed']]);
    assert.equal(audits.length, 1);
    assert.deepEqual(audits[0]?.providerKeyAttempts, attempts);
    const attributes = spans.flatMap((payload) => payload.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans.flatMap((span) => span.attributes))));
    assert.deepEqual(JSON.parse(attributes.find((attribute) => attribute.key === 'tokedex.provider_key.attempts')?.value.stringValue ?? 'null'), attempts);
    await harness.ledger.flush();
    const settlements = await harness.settlements();
    assert.equal(settlements.length, 1);
    assert.equal(settlements[0]?.providerKey?.id, unsigned ? undefined : 'first-0');
    if (unsigned) assert.equal(settlements[0]?.costNanoUsd, 0);
    else {
      assert.deepEqual([settlements[0]?.usage?.inputTokens, settlements[0]?.usage?.outputTokens], [5, 2]);
      assert.ok(settlements[0]!.costNanoUsd > 0);
    }
  } finally {
    await gateway.runtime.close();
    await harness.runtime.close();
  }
});

for (const stream of [false, true]) for (const unsigned of [false, true]) it(`attributes failed and serving key attempts independently in logs, audits, spend and span attributes, stream=${stream}, unsigned=${unsigned}`, async () => {
  const installed = defaultTestAuthority();
  const model = lifecycleFixtures(installed.authority.input as CompiledProviderConfiguration).fallbackChat;
  assert.ok(model);
  let management: GatewayUserManagement | undefined;
  const harness = await limitsHarness({ installed, given: (own) => { management = own; return own; } });
  const caller = await harness.key();
  const logs: RequestLogEntry[] = [];
  const audits: SourceRecord[] = [];
  const spans: OtelExportPayload[] = [];
  const recorder = createObservabilityRecorder({ otelDrains: [{ export: (payload) => { spans.push(payload); } }] });
  let calls = 0;
  const env: Record<string, string> = { ...ENV, ...lifecycleCredentials(model), FIXTURE_FIRST: 'synthetic-first', FIXTURE_SECOND: 'synthetic-second' };
  const gateway = createCompiledGatewayApp({ ...createCompiledGatewayDepsFromStore({
    state: state(), authority: installed.authority, userManagement: management!,
    baseEnv: env,
    providerKeyPools: narrowProviderKeyPools({ slots: model.credentials.map((slot, index) => ({ slot, entries: ['first', 'second'].map((id) => ({
      id: `${id}-${index}`, label: id, enabled: true, availability: 'global', healthGeneration: 0,
      secret: { environment: id === 'first' ? 'FIXTURE_FIRST' : 'FIXTURE_SECOND' },
    })) })), workspaces: [{ id: OWNER }] }),
    fetchImpl: async (input, init) => {
      calls++;
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      if (headers.get('authorization') === 'Bearer synthetic-first') {
        if (unsigned) delete env['FIXTURE_SECOND'];
        return Response.json({ error: { message: 'synthetic invalid key' } }, { status: 401 });
      }
      if (stream) return new Response(`data: ${JSON.stringify({ id: 'synthetic-response', object: 'chat.completion.chunk', created: 1, model: 'synthetic-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'hello' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: 'synthetic-response', object: 'chat.completion.chunk', created: 1, model: 'synthetic-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
      return upstreamAnswer(input instanceof Request ? input.url : String(input));
    }, logger: (entry) => logs.push(entry), observability: recorder, observabilityEnabled: true, traceByDefault: true,
  }), audit: (entry) => audits.push(entry) });
  try {
    const originalRequest = { model: model.model, task_type: 'general', stream, messages: [{ role: 'user', content: 'hi' }],
      ...(stream ? { stream_options: { include_usage: false } } : {}) };
    const response = await gateway.app.request('/v1/chat/completions', { method: 'POST',
      headers: { authorization: `Bearer ${caller.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(originalRequest),
    });
    const body = await response.text();
    if (unsigned) assert.notEqual(response.status, 200, body);
    else assert.equal(response.status, 200, body);
    assert.equal(calls, unsigned ? 1 : 2);
    const attempts = logs[0]?.providerKeyAttempts;
    assert.deepEqual(attempts?.map((entry) => [entry.attempt, entry.providerKey?.id, entry.providerKey?.origin, entry.outcome]),
      [[1, 'first-0', 'global', 'failed'], unsigned ? [2, undefined, undefined, 'failed'] : [2, 'second-0', 'global', 'completed']]);
    assert.ok(attempts?.every((entry) => entry.providerKey === undefined || model.credentials.includes(entry.providerKey.slot)));
    assert.deepEqual(audits[0]?.providerKeyAttempts, attempts);
    assert.deepEqual(audits[0]?.originalRequest, originalRequest);
    assert.ok(Object.isFrozen(attempts) && attempts?.every((entry) => Object.isFrozen(entry) && (entry.providerKey === undefined || Object.isFrozen(entry.providerKey))));
    await harness.ledger.flush();
    const settlements = await harness.settlements();
    assert.equal(settlements.length, 2, 'inner attempts settle once, never alongside a duplicate outer attempt');
    assert.deepEqual(settlements.map((entry) => entry.providerKey?.id), ['first-0', unsigned ? undefined : 'second-0']);
    assert.equal(settlements[0]?.costNanoUsd, 0, 'a refused credential before output keeps existing zero-cost accounting');
    assert.deepEqual(settlements[0]?.scopes, settlements[1]?.scopes);
    assert.ok(settlements.every((entry) => entry.scopes.some((scope) => scope.kind === 'key' && scope.id === caller.keyId)
      && entry.scopes.some((scope) => scope.kind === 'workspace' && scope.id === OWNER)));
    if (!unsigned) assert.deepEqual([settlements[1]?.usage?.inputTokens, settlements[1]?.usage?.outputTokens], [5, 2]);
    const attributes = spans.flatMap((payload) => payload.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans.flatMap((span) => span.attributes))));
    const attribution = attributes.find((attribute) => attribute.key === 'tokedex.provider_key.attempts');
    assert.deepEqual(JSON.parse(attribution?.value.stringValue ?? 'null'), attempts);
    assert.ok(!JSON.stringify([logs, audits, spans, settlements]).includes('synthetic-first'));
    assert.ok(!JSON.stringify([logs, audits, spans, settlements]).includes('synthetic-second'));
    assert.ok(!JSON.stringify([...response.headers]).includes('provider_key'));
    assert.ok(!JSON.stringify([...response.headers]).includes('first-0') && !JSON.stringify([...response.headers]).includes('second-0'));
  } finally {
    await gateway.runtime.close();
    await harness.runtime.close();
  }
});

it('does not apply pool workspace declarations to an unpooled slot or an empty manifest', () => {
  const installed = defaultTestAuthority();
  const deployments = (installed.authority.input as CompiledProviderConfiguration).deployments;
  const pooled = deployments[0]!;
  const unpooled = deployments.find((deployment) => deployment.credentialResolverRef.reference !== pooled.credentialResolverRef.reference)!;
  assert.ok(unpooled);
  for (const slots of [[], [{ slot: pooled.credentialResolverRef.reference, entries: [{
    id: 'one', label: 'One', enabled: true, availability: 'global', healthGeneration: 0, secret: { environment: 'FIXTURE_POOL' },
  }] }]]) {
    const deps = createCompiledGatewayDepsFromStore({ state: state(), authority: installed.authority,
      baseEnv: { ...ENV, FIXTURE_POOL: 'synthetic-pool', [unpooled.credentialResolverRef.reference]: 'synthetic-unpooled' },
      providerKeyPools: narrowProviderKeyPools({ slots, workspaces: [{ id: DEFAULT_WORKSPACE_ID }] }),
    });
    for (const scope of [undefined, OWNER]) {
      const listing = deps.compiled.ports.authentication.candidates!({ tenantId: installed.authority.tenantId, deployment: unpooled }, scope);
      assert.equal(listing.pooled, false);
      assert.equal(listing.candidates.length, 1);
      assert.equal(listing.candidates[0]!.enabled, true);
    }
  }
});

it('enforces authenticated workspace pools over HTTP without consulting retained custody', async () => {
  const installed = defaultTestAuthority();
  let management: GatewayUserManagement | undefined;
  const harness = await limitsHarness({ installed, given: (own) => { management = own; return own; } });
  const key = await harness.key();
  const defaultKey = await harness.key({ owner: { kind: 'service', userId: null, workspaceId: DEFAULT_WORKSPACE_ID } });
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  const group = compiled.deploymentGroups.find((candidate) => candidate.publicModelId === harness.model.model)!;
  assert.ok(group);
  const deployment = compiled.deployments.find((candidate) => group.deploymentIds.includes(candidate.deploymentId))!;
  const slot = deployment.credentialResolverRef.reference;
  const stored = stateWithSealedBinding(slot);
  const before = structuredClone(stored);
  let sealedReads = 0;
  try {
    for (const fallback of ['none', 'global', 'reject', 'undeclared', 'unpooled'] as const) {
      const calls: string[] = [];
      const providerKeyPools = narrowProviderKeyPools({
        slots: [{ slot, entries: [
          ...(fallback === 'undeclared' ? [] : [{ id: 'own-disabled', label: 'Own', enabled: false, availability: [OWNER], healthGeneration: 1, secret: { environment: 'FIXTURE_OWN' } }]),
          { id: 'default-own', label: 'Default', enabled: true, availability: [DEFAULT_WORKSPACE_ID], healthGeneration: 1, secret: { environment: 'FIXTURE_DEFAULT' } },
          { id: 'global', label: 'Global', enabled: true, availability: 'global', healthGeneration: 1, secret: { environment: 'FIXTURE_GLOBAL' } },
        ] }], workspaces: [...(fallback === 'undeclared' ? [] : [{ id: OWNER, providerKeyFallback: fallback === 'none' ? 'none' : 'global' }]), { id: DEFAULT_WORKSPACE_ID }],
      });
      const gateway = createCompiledGatewayApp(createCompiledGatewayDepsFromStore({
        state: stored, authority: installed.authority,
        ...(fallback === 'unpooled' ? {} : { providerKeyPools }), userManagement: management!,
        baseEnv: { ...ENV, [slot]: 'synthetic-ambient', FIXTURE_OWN: 'synthetic-disabled', FIXTURE_DEFAULT: 'synthetic-default', FIXTURE_GLOBAL: 'synthetic-global' },
        resolveSealedKey: () => { sealedReads++; return 'synthetic-sealed'; }, isSealedKeyReady: () => true,
        fetchImpl: async (input, init) => {
          const sent = JSON.stringify([...new Headers(input instanceof Request ? input.headers : init?.headers)]);
          calls.push(sent);
          if (fallback === 'reject' && sent.includes('synthetic-global')) return Response.json({ error: { message: 'synthetic refusal' } }, { status: 401 });
          return upstreamAnswer(input instanceof Request ? input.url : String(input));
        }, observabilityEnabled: false, logger: () => {},
      }));
      let server: ReturnType<typeof serve> | undefined;
      try {
        const port = await new Promise<number>((resolve) => { server = serve({ fetch: gateway.app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => resolve(info.port)); });
        const list = async (token: string) => {
          const response = await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { authorization: `Bearer ${token}` } });
          assert.equal(response.status, 200);
          const { data } = await response.json() as { data: { id: string }[] };
          return data.some((row) => row.id === harness.model.model);
        };
        assert.equal(await list(key.token), fallback !== 'none' && fallback !== 'undeclared', fallback);
        assert.equal(await list(defaultKey.token), true, fallback);
        assert.equal(calls.length, 0);
        assert.equal(sealedReads, 0);
        let lastBody = '';
        const call = async (token: string) => {
          const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model: harness.model.model, messages: [{ role: 'user', content: 'hi' }] }),
          });
          lastBody = await response.text();
          return response.status;
        };
        assert.equal(await call('synthetic-unknown-client'), 401);
        assert.equal(calls.length, 0, 'authentication refuses before provider dispatch');
        const status = await call(key.token);
        if (fallback === 'none' || fallback === 'undeclared') { assert.notEqual(status, 200); assert.deepEqual(calls, []); }
        else if (fallback === 'reject') {
          assert.notEqual(status, 200);
          assert.ok(calls.length > 0);
          assert.ok(calls.every((sent) => sent.includes('synthetic-global') && !sent.includes('synthetic-sealed') && !sent.includes('synthetic-ambient')));
        } else {
          assert.equal(status, 200, lastBody); assert.equal(calls.length, 1);
          assert.ok(calls[0]!.includes(fallback === 'unpooled' ? 'synthetic-sealed' : 'synthetic-global'));
        }
        calls.length = 0;
        const defaultStatus = await call(defaultKey.token);
        assert.equal(defaultStatus, 200, lastBody);
        assert.equal(calls.length, 1);
        assert.ok(calls[0]!.includes(fallback === 'unpooled' ? 'synthetic-sealed' : 'synthetic-default'));
        assert.equal(sealedReads, fallback === 'unpooled' ? 2 : 0);
        assert.deepEqual(stored, before);
      } finally {
        if (server !== undefined) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
        await gateway.runtime.close();
      }
    }
  } finally { await harness.runtime.close(); }
});

it('lists a pooled model and router only to workspaces with a ready deployment', async () => {
  const installed = defaultTestAuthority();
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  const singleProviderRouter = compiled.modelGroups?.find((router) => router.modelGroupId === 'aa-openai-fast');
  const alternateRouter = compiled.modelGroups?.find((router) => router.modelGroupId === 'aa-fast');
  assert.ok(singleProviderRouter && alternateRouter);
  const chatDialect = 'openai.chat-completions';
  const candidates = singleProviderRouter.clientDialects.find((entry) => entry.clientDialectId === chatDialect)?.candidates;
  const model = compiled.deploymentGroups.find((group) => group.addressable !== false && group.discovery.listed
    && candidates?.some((entry) => entry.groupId === group.groupId));
  assert.ok(model);
  const deployment = compiled.deployments.find((entry) => model.deploymentIds.includes(entry.deploymentId));
  assert.ok(deployment);
  const slot = deployment.credentialResolverRef.reference;
  let management: GatewayUserManagement | undefined;
  const harness = await limitsHarness({ installed, given: (own) => { management = own; return own; } });
  const caller = await harness.key();
  const owner = await harness.key({ owner: { kind: 'service', userId: null, workspaceId: DEFAULT_WORKSPACE_ID } });
  const providerKeyPools = narrowProviderKeyPools({
    slots: [{ slot, entries: [{ id: 'private', label: 'Private', enabled: true, availability: [DEFAULT_WORKSPACE_ID], healthGeneration: 0,
      secret: { environment: 'FIXTURE_PRIVATE' } }] }],
    workspaces: [{ id: OWNER }, { id: DEFAULT_WORKSPACE_ID }],
  });
  const addresses = [model.publicModelId, singleProviderRouter.publicModelId, alternateRouter.publicModelId];
  try {
    for (const alternateProvider of [false, true]) {
      const calls: string[] = [];
      const gateway = createCompiledGatewayApp(createCompiledGatewayDepsFromStore({
        state: state(), authority: installed.authority, userManagement: management!, providerKeyPools,
        baseEnv: testEnv({ FIXTURE_PRIVATE: 'synthetic-private', ...(alternateProvider ? { GEMINI_API_KEY: 'synthetic-alternate' } : {}) }),
        fetchImpl: async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
          calls.push(headers.get('authorization') ?? headers.get('x-goog-api-key') ?? '');
          if (!url.endsWith('/responses')) return upstreamAnswer(url);
          return Response.json({ id: 'resp_pool', object: 'response', created_at: 1, model: 'synthetic-model', status: 'completed',
            output: [{ id: 'msg_pool', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hi', annotations: [] }] }],
            usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } });
        }, observabilityEnabled: false, logger: () => {},
      }));
      try {
        const list = async (token: string) => {
          const response = await gateway.app.request('/v1/models', { headers: { authorization: `Bearer ${token}` } });
          assert.equal(response.status, 200);
          const { data } = await response.json() as { data: { id: string; client_dialect_id: string }[] };
          return data.filter((row) => row.client_dialect_id === chatDialect).map((row) => row.id);
        };
        const visible = await list(caller.token);
        assert.deepEqual(addresses.filter((id) => visible.includes(id)), alternateProvider ? [alternateRouter.publicModelId] : []);
        const ownerVisible = await list(owner.token);
        assert.deepEqual(addresses.filter((id) => ownerVisible.includes(id)), addresses);
        const detail = (token: string, id: string) => gateway.app.request(`/v1/models/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${token}` } });
        for (const id of addresses.slice(0, 2)) {
          assert.equal((await detail(caller.token, id)).status, 404, id);
          assert.equal((await detail(owner.token, id)).status, 200, id);
        }
        assert.equal(calls.length, 0, 'discovery does not dispatch or sign an upstream request');
        const call = (token: string, id: string) => gateway.app.request('/v1/chat/completions', { method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: id, messages: [{ role: 'user', content: 'hi' }] }) });
        for (const id of addresses.slice(0, 2)) {
          assert.equal((await call(caller.token, id)).status, 404, id);
          const response = await call(owner.token, id);
          assert.equal(response.status, 200, await response.text());
        }
        const alternate = await call(caller.token, alternateRouter.publicModelId);
        assert.equal(alternate.status, alternateProvider ? 200 : 404, await alternate.text());
        assert.deepEqual(calls, ['Bearer synthetic-private', 'Bearer synthetic-private', ...(alternateProvider ? ['synthetic-alternate'] : [])]);
      } finally { await gateway.runtime.close(); }
    }
  } finally { await harness.runtime.close(); }
});

it('preserves engine selection and refuses ambiguous receipts with the configured pool resolver', async () => {
  const installed = defaultTestAuthority();
  const input = installed.authority.input as CompiledProviderConfiguration;
  const group = input.deploymentGroups.find((candidate) => candidate.operation.clientDialectId === 'openai.chat-completions'
    && candidate.deploymentIds.length === 1 && input.deployments.some((deployment) => candidate.deploymentIds.includes(deployment.deploymentId)
      && deployment.operations.every((operation) => operation.providerDialectId === 'openai.chat-completions')
      && Object.keys(deployment.slots ?? {}).length === 0))!;
  assert.ok(group);
  const deployment = input.deployments.find((candidate) => group.deploymentIds.includes(candidate.deploymentId))!;
  const slot = deployment.credentialResolverRef.reference;
  const address = { tenantId: input.tenantId, clientDialectId: group.operation.clientDialectId, publicModelId: group.publicModelId };
  for (const strategy of ['single', 'fill-first', 'rotate', 'disabled-second'] as const) {
    const sent: string[] = [];
    const providerKeyPools = narrowProviderKeyPools({ slots: [{ slot, strategy: strategy === 'rotate' ? 'rotate' : 'fill-first',
      entries: (strategy === 'single' ? ['first'] : ['first', 'second']).map((id) => ({
        id, label: id, enabled: strategy !== 'disabled-second' || id !== 'second', availability: 'global', healthGeneration: 1,
        secret: { environment: id === 'first' ? 'FIXTURE_FIRST' : 'FIXTURE_SECOND' },
      })),
    }], workspaces: [{ id: DEFAULT_WORKSPACE_ID }] });
    const deps = createCompiledGatewayDepsFromStore({ state: state(), authority: installed.authority, providerKeyPools,
      baseEnv: { ...ENV, FIXTURE_FIRST: 'synthetic-first', FIXTURE_SECOND: 'synthetic-second' },
      fetchImpl: async (url, init) => {
        sent.push(new Headers(init?.headers).get('authorization') ?? '');
        return upstreamAnswer(String(url));
      },
    });
    const engine = createEngine({ mode: 'compiled', compiled: deps.compiled });
    const request = { model: group.publicModelId, input: 'hello' };
    let receipt: CompiledServingReceipt | undefined;
    const context = { ownerKey: 'synthetic-owner', credentialScope: DEFAULT_WORKSPACE_ID,
      onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } };
    await assert.rejects(engine.respond(address, request, { ownerKey: context.ownerKey }), /declared workspace/u);
    assert.deepEqual(sent, [], 'owner and health consumer never supply workspace identity');
    await engine.respond(address, request, context);
    await engine.respond(address, request, context);
    assert.deepEqual(sent, ['Bearer synthetic-first', strategy === 'rotate' ? 'Bearer synthetic-second' : 'Bearer synthetic-first']);
    assert.ok(receipt);
    assert.deepEqual(receipt.providerKey, { id: strategy === 'rotate' ? 'second' : 'first', slot, origin: 'global' });
    const pinned = { ...context, requiredServingReceipt: receipt };
    if (strategy === 'single') {
      await engine.respond(address, request, pinned);
      assert.equal(sent.length, 3, 'a single global entry preserves the single-key receipt path');
    } else {
      await assert.rejects(engine.respond(address, request, pinned), /continuation target deployment is unavailable/u);
      assert.equal(sent.length, 2, 'even a disabled second entry makes the slot ambiguous');
    }
  }
});

describe('stored operator deployment prices', () => {
  const installed = defaultTestAuthority();
  const declaration = (publicModelId: string, price?: OperatorModelDeclaration['price']): OperatorModelDeclaration => ({
    publicModelId, upstreamModelId: 'shared-synthetic-upstream', protocol: 'openai.chat-completions',
    baseUrl: 'https://endpoint.fixture.invalid', listed: true, ...(price === undefined ? {} : { price }),
  });
  const saved = (models: readonly unknown[]): StoreState => {
    const baseline = initializeAdminState(state(), installed);
    return { ...baseline, ...createAdmittedAdminConfiguration(installed, baseline.adminConfiguration!.aliases, models) };
  };
  const options = (next: StoreState) => ({ state: next, baseEnv: ENV, authority: resolveAdminState(next, installed), operatorModels: { policy: { allowPrivateNetworkOrigins: false } } });


  it('charges a custom model\'s own cache rates for cache reads and writes, and refuses a rate a declared price does not take', async () => {
    const cached = declaration('cached-endpoint', { input: '3', output: '15', cachedInput: '0.3', cacheWrite: '3.75' });
    const next = qualifiedOperatorFixtureState(saved([cached]), installed, ENV);
    const deps = createCompiledGatewayDepsFromStore(options(next));
    const app = createCompiledGatewayApp(deps);
    try {
      const [id] = [...deps.operator!.authority!.deployments!.keys()];
      assert.deepEqual(deps.deploymentPrices!.get(id!)!.input, { input: '3', output: '15', cachedInput: '0.3', cacheWrite: '3.75' });
      const row = app.runtime.deployments().find((entry) => entry.deploymentId === id)!;
      const pricer = createPricer(takePriceSnapshot({ deploymentPrices: app.runtime.deploymentPrices(), catalogue: app.runtime.cataloguePrices() }));
      // 200 uncached at $3, 600 read at $0.30, 200 written at $3.75 and 10 out at $15, per million tokens.
      const priced = costCall({ key: row, at: 1, usage: { inputTokens: 1_000, cachedInputTokens: 600, cacheCreationInputTokens: 200, outputTokens: 10 } }, pricer);
      assert.equal(priced.costNanoUsd, 600_000 + 180_000 + 750_000 + 150_000);
    } finally { await app.runtime.close(); }
    const narrowed = narrowOperatorDeclaration({ ...cached, price: { input: '3', output: '15', cacheWriteLong: '6' } });
    assert.deepEqual(typeof narrowed === 'string' ? narrowed : narrowed.price, { input: '3', output: '15', cacheWriteLong: '6' });
    assert.match(String(narrowOperatorDeclaration({ ...cached, price: { input: '3', output: '15', reasoningOutput: '1' } })), /optional cachedInput, cacheWrite and cacheWriteLong/);
    assert.match(String(narrowOperatorDeclaration({ ...cached, price: { input: '3', output: '15', cachedInput: 0.3 } })), /decimal USD per million token rates/);
  });


  it('replaces revisions and removes old prices without admitting pending, stale, absent-price or malformed entries', async () => {
    const original = declaration('stable-endpoint', { input: '2', output: '9' });
    const qualified = qualifiedOperatorFixtureState(saved([original, declaration('peer', { free: true })]), installed, ENV);
    const enabled = qualified.adminConfiguration!.customModels! as readonly OperatorModelDeclaration[];
    const builds = [
      qualified,
      saved([{ ...enabled[0]!, price: { input: '11', output: '5' } }, enabled[1], declaration('pending', { free: true }), declaration('absent-price'), { publicModelId: 'broken' }]),
      qualifiedOperatorFixtureState(saved([{ ...original, upstreamModelId: 'repointed-upstream', price: { input: '11', output: '5' } }, enabled[1]]), installed, ENV),
      saved([enabled[1]]),
    ].map((next) => createCompiledGatewayApp(createCompiledGatewayDepsFromStore(options(next))));
    try {
      const [before, stale, replaced, removed] = builds;
      const previous = before!.runtime.deployments().find((entry) => entry.model === original.upstreamModelId && before!.runtime.deploymentPrices()?.get(entry.deploymentId)?.input.input === '2')!;
      assert.ok(previous);
      assert.equal(stale!.runtime.deploymentPrices()?.size, 1);
      assert.equal(stale!.runtime.deploymentPrices()?.has(previous.deploymentId), false);
      assert.equal(stale!.runtime.deployments().filter((entry) => entry.provider === previous.provider).length, 1);
      assert.deepEqual(replaced!.runtime.deploymentPrices()?.get(previous.deploymentId)?.input, { input: '11', output: '5' });
      assert.notEqual(replaced!.runtime.deploymentPrices()?.get(previous.deploymentId)?.version, before!.runtime.deploymentPrices()?.get(previous.deploymentId)?.version);
      assert.equal(replaced!.runtime.deployments().find((entry) => entry.deploymentId === previous.deploymentId)?.model, 'repointed-upstream');
      assert.equal(removed!.runtime.deploymentPrices()?.has(previous.deploymentId), false);
      assert.deepEqual(before!.runtime.deploymentPrices()?.get(previous.deploymentId)?.input, { input: '2', output: '9' }, 'a later revision cannot mutate a held snapshot');
    } finally { await Promise.all(builds.map((app) => app.runtime.close())); }
  });

  it('prices only the exact private testing claim without publishing its candidate in the ordinary inventory', async () => {
    const model = declaration('private-candidate', { input: '2', output: '9' });
    const runId = '10000000-0000-4000-8000-000000000001';
    const revision = operatorDeclarationRevision(model);
    const testing = startOperatorQualification(model, { runId, revision, credentialBinding: 'none', capNanoUsd: 1_000_000 });
    const peer = qualifiedOperatorFixtureState(saved([declaration('live-peer', { free: true })]), installed, ENV).adminConfiguration!.customModels![0];
    const next = saved([testing, peer, declaration('other-pending', { free: true })]);
    const ordinary = createCompiledGatewayApp(createCompiledGatewayDepsFromStore(options(next)));
    const holder = createAccessAuthorityHolder({ storeId: 's', revision: 0, keys: new Map(), workspaces: null, limits: EMPTY_LIMITS });
    const userManagement = await userManagementOver(holder, () => 1);
    const candidateDeps = await createCompiledQualificationDepsFromStore({ ...options(next), userManagement }, { publicModelId: model.publicModelId, runId, revision });
    const candidate = createCompiledGatewayApp(candidateDeps);
    try {
      assert.equal(ordinary.runtime.deploymentPrices()?.size, 1);
      assert.deepEqual(ordinary.runtime.unreviewedInventory().map((entry) => entry.publicModelId), ['live-peer']);
      assert.equal(candidate.runtime.deploymentPrices()?.size, 1);
      assert.deepEqual(candidate.runtime.unreviewedInventory().map((entry) => entry.publicModelId), ['private-candidate']);
      const deployment = candidate.runtime.deployments().find((entry) => entry.model === model.upstreamModelId)!;
      assert.equal(candidate.runtime.deploymentPrices()?.get(deployment.deploymentId)?.version, revision);
      await assert.rejects(createCompiledQualificationDepsFromStore({ ...options(next), userManagement }, { publicModelId: model.publicModelId, runId: '20000000-0000-4000-8000-000000000002', revision }), /no longer admitted/);
      assert.deepEqual(ordinary.runtime.unreviewedInventory().map((entry) => entry.publicModelId), ['live-peer']);
    } finally { await Promise.all([ordinary.runtime.close(), candidate.runtime.close()]); }
  });
});

function state(): StoreState {
  return {
    config: {

      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) },
    },
  };
}

function stateWithSealedBinding(name: string): StoreState {
  return { ...state(), sealedKeys: { [name]: {} as never } };
}

function identity(reference: string, providerId = 'openai'): CompiledBindingIdentity {
  // Resolver composition receives a complete identity only from an admitted
  // Engine. This narrow stand-in needs solely the sealed reference it reads.
  return {
    tenantId: 'production',
    deployment: {
      deploymentId: 'deployment', providerId, providerApiId: 'api', providerApiOrigin: 'https://api.openai.com',
      providerTenantId: 'tenant', modelId: 'model', upstreamModelId: 'private-model', trustedImplementationId: 'openai.direct',
      credentialResolverRef: { kind: 'environment', reference }, limits: { maxNativeAttempts: 1 }, operations: [],
    },
  } as unknown as CompiledBindingIdentity;
}

async function authorization(ports: CompiledEnginePorts, binding: CompiledBindingIdentity): Promise<string | null> {
  const authorize = ports.authentication.resolve(binding, { authProfileId: 'openai.bearer' } as never);
  const headers = await authorize({ method: 'POST', url: 'https://fixture.invalid', headers: {}, body: '{}' }, {
    signal: new AbortController().signal, registerSensitiveValues: () => {},
  });
  return new Headers(headers).get('authorization');
}

// A stand-in admitted authority that binds exactly these credential names.
function standIn(...references: string[]) {
  return {
    tenantId: 'production',
    input: { deployments: references.map((reference) => ({ credentialResolverRef: { kind: 'environment', reference } })) } as never,
    composition: {} as never,
    bindings: [],
  };
}

const PEM_BEGIN = '-----BEGIN PRIVATE KEY-----';
const PEM_END = '-----END PRIVATE KEY-----';
const OAUTH_OPERATION = { authProfileId: 'fixture.service-account', authProfile: {
  type: 'oauth2-jwt-bearer', header: 'authorization', credentialFormat: 'service-account-json.v1', tokenEndpoint: 'https://oauth2.fixture.invalid/token',
  scope: 'https://scope.fixture.invalid/auth/fixture', assertionLifetimeSeconds: 3600, refreshSkewSeconds: 300, exchangeTimeoutSeconds: 30,
} } as const;

// Service-account JSON around a key generated for this run.
async function serviceAccountMaterial(): Promise<string> {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign']);
  const pem = `${PEM_BEGIN}\n${Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64')}\n${PEM_END}\n`;
  return JSON.stringify({ type: 'service_account', client_email: 'robot@fixture.invalid', private_key_id: 'fixture-key-id', private_key: pem, token_uri: 'https://elsewhere.fixture.invalid/token' });
}

function authority() {
  return testCatalogueGatewayAuthority([compiledOpenAiChatBinding(), compiledAnthropicMessagesBinding(), compiledGoogleGenerateContentBinding()]);
}

it('resolves only reviewed environment slot names and never credential or gateway-reserved references', () => {
  const binding = identity('FIXTURE_KEY');
  binding.deployment.slotResolverRefs = { resource: { kind: 'environment', reference: 'FIXTURE_RESOURCE' } };
  let reads = 0;
  const baseEnv = { ...ENV, get FIXTURE_RESOURCE() { reads++; return 'account-east'; },
    get FIXTURE_KEY(): never { throw new Error('a slot must not read a credential'); },
    get TOKEDEX_MASTER_KEY(): never { throw new Error('a slot must not read gateway configuration'); } };
  const deps = createCompiledGatewayDepsFromStore({ state: state(), baseEnv,
    authority: { ...standIn('FIXTURE_KEY'), input: { deployments: [binding.deployment] } },
  });
  assert.equal(reads, 0);
  const resolver = deps.compiled.ports.slotResolver!;
  assert.equal(resolver.resolve(binding, { kind: 'environment', reference: 'FIXTURE_RESOURCE' }), 'account-east');
  for (const reference of ['FIXTURE_KEY', 'UNREVIEWED_RESOURCE', 'TOKEDEX_MASTER_KEY']) {
    assert.equal(resolver.resolve(binding, { kind: 'environment', reference }), undefined);
  }
  assert.equal(reads, 1);
  // A sealed slot, as the first-run wizard stores it, is read from custody before the ambient environment.
  const sealed = createCompiledGatewayDepsFromStore({ state: stateWithSealedBinding('FIXTURE_RESOURCE'), baseEnv,
    authority: { ...standIn('FIXTURE_KEY'), input: { deployments: [binding.deployment] } },
    resolveSealedKey: (_state, name) => (name === 'FIXTURE_RESOURCE' ? 'account-sealed' : assert.fail(name)), isSealedKeyReady: () => true });
  assert.equal(sealed.compiled.ports.slotResolver!.resolve(binding, { kind: 'environment', reference: 'FIXTURE_RESOURCE' }), 'account-sealed');
  assert.equal(reads, 1);
});

for (const templated of [false, true]) for (const streaming of [false, true]) for (const source of ['override', 'upstream', 'body-only', 'explicit-segments'] as const) {
  describe(`gateway effective endpoint readiness: ${templated ? 'template' : 'literal'}/${streaming ? 'stream-only' : 'buffered'}/${source}`, () => {
    const catalogue = testCatalogue();
    for (const value of ['.', '..', 'safe-model', 'safe/model', '%2e']) it(value, async () => {
      const { revision: _catalogueRevision, contentDigest: _catalogueDigest, ...catalogueBody } = structuredClone(catalogue.catalogue);
      const { revision: _tenantRevision, contentDigest: _tenantDigest, ...tenant } = structuredClone(catalogue.tenantConfiguration);
      const group = tenant.deploymentGroups.find((entry) => entry.deploymentIds.length === 1
        && entry.clientDialectId === 'openai.chat-completions' && catalogue.compiled.deployments.some((deployment) =>
          deployment.deploymentId === entry.deploymentIds[0] && deployment.trustedImplementationId === 'xai.openai-compatible'))!;
      assert.ok(group);
      const original = catalogue.compiled.deployments.find((entry) => entry.deploymentId === group.deploymentIds[0])!;
      const api = catalogueBody.providerApis.find((entry) => entry.providerApiId === original.providerApiId)!;
      if (templated) api.origin = 'https://{resource}.fixture.invalid';
      const path = source === 'body-only' ? '/invoke' : '/models/{model}/invoke';
      api.nativeTransport = { basePath: '/native/v1', requestPath: streaming ? '/invoke' : path,
        ...(streaming ? { streamPath: path } : {}) };
      if (templated) api.slots = { resource: { kind: 'host-label', pattern: '^[a-z]+$' } };
      const endpoint = catalogueBody.endpoints.find((entry) => entry.endpointId === original.endpointId)!;
      delete endpoint.modelPathSegments;
      if (source === 'explicit-segments') endpoint.modelPathSegments = ['safe-segment'];
      if (source === 'upstream') endpoint.upstreamModelId = value;
      tenant.providerTenants = tenant.providerTenants.filter((entry) => entry.providerTenantId === original.providerTenantId);
      const account = tenant.providerTenants[0]!;
      account.enabledEndpointIds = [original.endpointId];
      if (templated) account.credentialResolverRef = { kind: 'environment', reference: 'FIXTURE_NATIVE_KEY' };
      if (source !== 'upstream') account.modelOverrides = { [original.modelId]: value };
      if (templated) account.slotResolverRefs = { resource: { kind: 'environment', reference: 'FIXTURE_RESOURCE' } };
      tenant.deployments = tenant.deployments.filter((entry) => entry.deploymentId === original.deploymentId);
      tenant.deploymentGroups = [group];
      group.routing.fallbackRules = [];
      delete tenant.modelGroups;
      const input = compileFixtureProviderConfiguration({ catalogue: sealArtifact(catalogueBody.schemaVersion, catalogueBody),
        tenantConfiguration: sealArtifact(tenant.schemaVersion, tenant), adapterRegistry: catalogue.registries.adapter,
        behaviorContractRegistry: catalogue.registries.behaviorContract, projectionContractRegistry: catalogue.registries.projectionContract,
        routingStrategyRegistry: catalogue.registries.routingStrategy });
      const registries = testCatalogueRegistries(catalogue, input.deployments);
      const behaviors = fixtureCapabilityAuthority(input);
      const counts = { ready: 0, read: 0, resolve: 0, authorize: 0, fetch: 0 };
      const deps = createCompiledGatewayDepsFromStore({ state: state(),
        baseEnv: Object.defineProperty({ FIXTURE_RESOURCE: 'resource' }, account.credentialResolverRef.reference,
          { get() { counts.read++; return 'synthetic-key'; } }),
        authority: { tenantId: input.tenantId, input, bindings: [compiledOpenAiChatBinding()], composition: {
          ...registries, behaviors, validator: { validate: (candidate) => validateCompiledProviderConfiguration(candidate, behaviors) },
        } },
        fetchImpl: async (url, init) => {
          counts.fetch++;
          const expectedPath = source === 'body-only' ? '/invoke'
            : `/models/${source === 'explicit-segments' ? 'safe-segment' : encodeURIComponent(value)}/invoke`;
          assert.equal(String(url), `${templated ? 'https://resource.fixture.invalid' : api.origin}/native/v1${expectedPath}`);
          assert.equal(String(url), new Request(String(url)).url);
          assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer synthetic-key');
          assert.equal((JSON.parse(String(init?.body)) as { model: string }).model, value);
          const result = { id: 'fixture-completion', object: 'chat.completion', created: 1, model: value,
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hello' } }] };
          return new Response(streaming ? `data: ${JSON.stringify({ ...result, object: 'chat.completion.chunk',
            choices: [{ index: 0, finish_reason: 'stop', delta: { role: 'assistant', content: 'Hello' } }] })}\n\ndata: [DONE]\n\n` : JSON.stringify(result),
          { headers: { 'content-type': streaming ? 'text/event-stream' : 'application/json' } });
        },
      });
      const authentication = deps.compiled.ports.authentication;
      const engine = createEngine({ mode: 'compiled', compiled: { ...deps.compiled, ports: { ...deps.compiled.ports,
        authentication: {
          isReady: (identity) => { counts.ready++; return authentication.isReady(identity); },
          resolve: (identity, operation) => {
            counts.resolve++;
            const authorize = authentication.resolve(identity, operation);
            return (request, context) => { counts.authorize++; return authorize(request, context); };
          },
        },
      } } });
      const address = { tenantId: input.tenantId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId };
      const execute = async () => {
        const request = { model: group.publicModelId, input: 'Hi' };
        const context = { ownerKey: 'fixture-owner' };
        if (streaming) for await (const _event of engine.stream(address, { ...request, stream: true }, context)) void _event;
        else await engine.respond(address, request, context);
      };
      if ((source === 'override' || source === 'upstream') && (value === '.' || value === '..')) {
        await assert.rejects(execute);
        assert.deepEqual(counts, { ready: 0, read: 0, resolve: 0, authorize: 0, fetch: 0 }, value);
      } else {
        await execute();
        assert.ok(counts.ready > 0);
        assert.ok(counts.read > 0);
        assert.equal(counts.resolve, 1);
        assert.equal(counts.authorize, 1);
        assert.equal(counts.fetch, 1);
      }
    });
  });
}

it('gateway readiness refuses an admitted slot naming an unused trusted credential without reading its getter', async () => {
  const catalogue = testCatalogue();
  for (const reference of ['FIXTURE_RESOURCE', 'OPENAI_API_KEY']) {
    const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(catalogue.compiled);
    const group = body.deploymentGroups.find((entry) => entry.clientDialectId === 'openai.chat-completions'
      && entry.deploymentIds.length === 1 && body.deployments.some((deployment) =>
        deployment.deploymentId === entry.deploymentIds[0] && deployment.trustedImplementationId === 'xai.openai-compatible'))!;
    assert.ok(group);
    const deployment = body.deployments.find((entry) => entry.deploymentId === group.deploymentIds[0])!;
    const { revision: _catalogueRevision, contentDigest: _catalogueDigest, ...source } = structuredClone(catalogue.catalogue);
    const api = source.providerApis.find((entry) => entry.providerApiId === deployment.providerApiId)!;
    api.origin = 'https://{resource}.fixture.invalid';
    api.slots = { resource: { kind: 'host-label', pattern: '^[a-z]+$' } };
    const { revision: _tenantRevision, contentDigest: _tenantDigest, ...tenant } = structuredClone(catalogue.tenantConfiguration);
    tenant.providerTenants = tenant.providerTenants.filter((entry) => entry.providerTenantId === deployment.providerTenantId);
    tenant.providerTenants[0]!.enabledEndpointIds = [deployment.endpointId];
    tenant.providerTenants[0]!.slotResolverRefs = { resource: { kind: 'environment', reference } };
    tenant.providerTenants[0]!.credentialResolverRef = { kind: 'environment', reference: 'FIXTURE_SLOT_KEY' };
    tenant.deployments = tenant.deployments.filter((entry) => entry.deploymentId === deployment.deploymentId);
    tenant.deploymentGroups = tenant.deploymentGroups.filter((entry) => entry.groupId === group.groupId);
    tenant.deploymentGroups[0]!.routing.fallbackRules = [];
    delete tenant.modelGroups;
    const input = compileFixtureProviderConfiguration({ catalogue: sealArtifact(source.schemaVersion, source),
      tenantConfiguration: sealArtifact(tenant.schemaVersion, tenant), adapterRegistry: catalogue.registries.adapter,
      behaviorContractRegistry: catalogue.registries.behaviorContract, projectionContractRegistry: catalogue.registries.projectionContract,
      routingStrategyRegistry: catalogue.registries.routingStrategy });
    const registries = testCatalogueRegistries(catalogue, input.deployments);
    assert.doesNotThrow(() => validateCompiledProviderConfiguration(input, registries.behaviors));
    assert.ok(!input.deployments.some((entry) => entry.credentialResolverRef.reference === 'OPENAI_API_KEY'));
    assert.equal(input.deployments[0]!.slotResolverRefs!['resource']!.reference, reference, 'the reserved name is an admitted slot member');
    let reservedReads = 0;
    let slotReads = 0;
    let fetches = 0;
    const deps = createCompiledGatewayDepsFromStore({
      state: state(),
      baseEnv: { ...ENV, FIXTURE_SLOT_KEY: 'fixture-key',
        get FIXTURE_RESOURCE() { slotReads++; return 'syntheticresource'; },
        get OPENAI_API_KEY() { reservedReads++; return 'syntheticreserved'; },
      },
      authority: { tenantId: 'production', input, bindings: [compiledOpenAiChatBinding()], composition: {
        ...registries, validator: { validate: (candidate) => validateCompiledProviderConfiguration(candidate, registries.behaviors) },
      } },
      fetchImpl: async () => { fetches++; throw new Error('readiness must not fetch'); },
    });
    const { app } = createCompiledGatewayApp(deps);
    const response = await app.request('/v1/models', { headers: { authorization: 'Bearer master' } });
    assert.equal(response.status, 200, await response.clone().text());
    const listed = await response.json() as { data: { id: string }[] };
    assert.equal(reservedReads, 0, 'the gateway reserved-name guard must run before the environment getter');
    assert.equal(listed.data.some((entry) => entry.id === group.publicModelId), reference === 'FIXTURE_RESOURCE');
    assert.equal(slotReads > 0, reference === 'FIXTURE_RESOURCE');
    assert.equal(fetches, 0);
  }
});

describe('compiled gateway mutable-store composition', () => {

  it('rejects a missing admitted binding without falling back to legacy model configuration', async () => {
    const deps = createCompiledGatewayDepsFromStore({
      state: stateWithSealedBinding('OPENAI_API_KEY'),
      baseEnv: { ...ENV, OPENAI_API_KEY: 'ambient-key-that-must-not-win' },
      authority: standIn('OPENAI_API_KEY'), installed: standIn('OPENAI_API_KEY'),
    });
    await assert.rejects(authorization(deps.compiled.ports, identity('OPENAI_API_KEY')), /Request authorization is unavailable/);
  });

  it('reports only exact currently-ready bindings without resolving a credential', () => {
    let sealedReads = 0;
    const sealed = createCompiledGatewayDepsFromStore({
      state: stateWithSealedBinding('OPENAI_API_KEY'),
      baseEnv: { ...ENV, OPENAI_API_KEY: 'ambient-key-that-must-not-win' },
      authority: standIn('OPENAI_API_KEY'), installed: standIn('OPENAI_API_KEY'),
      resolveSealedKey: () => { sealedReads += 1; return 'sealed'; },
      isSealedKeyReady: () => false,
    });
    assert.equal(sealed.compiled.ports.authentication.isReady(identity('OPENAI_API_KEY')), false, 'an unprimed seal must not fall back to ambient env');
    assert.equal(sealedReads, 0, 'readiness must not resolve a sealed credential');

    const env = createCompiledGatewayDepsFromStore({
      state: state(), baseEnv: { OPENAI_API_KEY: 'ready', EMPTY: '' },
      authority: standIn('OPENAI_API_KEY', 'EMPTY', 'MISSING'), installed: standIn('OPENAI_API_KEY', 'EMPTY', 'MISSING'),
    });
    assert.equal(env.compiled.ports.authentication.isReady(identity('OPENAI_API_KEY')), true);
    assert.equal(env.compiled.ports.authentication.isReady(identity('EMPTY')), false);
    assert.equal(env.compiled.ports.authentication.isReady(identity('MISSING')), false);
  });

  it('accepts a Provider default binding under its declared environment alias, and only that binding', async () => {
    const google = (reference: string) => identity(reference, 'google');
    const over = (baseEnv: Record<string, string>) => createCompiledGatewayDepsFromStore({
      state: state(), baseEnv, authority: standIn('GEMINI_API_KEY', 'OPERATOR_OWN_GOOGLE_KEY'), installed: standIn('GEMINI_API_KEY', 'OPERATOR_OWN_GOOGLE_KEY'),
    }).compiled.ports;

    const primaryOnly = over({ GEMINI_API_KEY: 'primary-key' });
    assert.equal(primaryOnly.authentication.isReady(google('GEMINI_API_KEY')), true);
    assert.equal(await authorization(primaryOnly, google('GEMINI_API_KEY')), 'Bearer primary-key');

    const emptyPrimary = over({ GEMINI_API_KEY: '', GOOGLE_AI_API_KEY: 'alias-key' });
    assert.equal(await authorization(emptyPrimary, google('GEMINI_API_KEY')), 'Bearer alias-key');

    const aliasOnly = over({ GOOGLE_AI_API_KEY: 'alias-key' });
    assert.equal(aliasOnly.authentication.isReady(google('GEMINI_API_KEY')), true, 'an alias-held key must not hide the Group');
    assert.equal(await authorization(aliasOnly, google('GEMINI_API_KEY')), 'Bearer alias-key');

    const both = over({ GEMINI_API_KEY: 'primary-key', GOOGLE_AI_API_KEY: 'alias-key' });
    assert.equal(await authorization(both, google('GEMINI_API_KEY')), 'Bearer primary-key', 'the bound name wins');

    const neither = over({ OPENAI_API_KEY: 'unrelated' });
    assert.equal(neither.authentication.isReady(google('GEMINI_API_KEY')), false);
    await assert.rejects(
      authorization(neither, google('GEMINI_API_KEY')),
      /Request authorization is unavailable/,
    );

    assert.equal(
      over({ GOOGLE_AI_API_KEY: 'alias-key' }).authentication.isReady(google('OPERATOR_OWN_GOOGLE_KEY')),
      false,
      'an operator-chosen binding name is never redirected onto a Provider alias',
    );

    const sealed = createCompiledGatewayDepsFromStore({
      state: stateWithSealedBinding('GEMINI_API_KEY'),
      baseEnv: { GOOGLE_AI_API_KEY: 'alias-key' },
      authority: standIn('GEMINI_API_KEY'), installed: standIn('GEMINI_API_KEY'),
      isSealedKeyReady: () => false,
    });
    assert.equal(
      sealed.compiled.ports.authentication.isReady(google('GEMINI_API_KEY')),
      false,
      'an unprimed seal must not fall back to an ambient alias either',
    );
  });


  it('carries User Management\'s one holder into every candidate, and the gateway refuses a malformed one', async () => {
    const holder = createAccessAuthorityHolder({ storeId: 's', revision: 0, keys: new Map(), workspaces: null, limits: EMPTY_LIMITS });
    const userManagement = await userManagementOver(holder, Date.now);
    const deps = createCompiledGatewayDepsFromStore({ state: state(), baseEnv: ENV, authority: authority(), installed: authority(), userManagement });
    assert.equal(deps.userManagement?.access, holder, 'the gateway input is the holder itself, so a key mutation needs no candidate');
    assert.doesNotThrow(() => createCompiledGatewayApp(deps));
    assert.equal(createCompiledGatewayDepsFromStore({ state: state(), baseEnv: ENV, authority: authority() , installed: authority()}).userManagement, undefined, 'absent without user management');
    assert.throws(() => createCompiledGatewayApp({ ...deps, userManagement: { ...userManagement, access: {} as never } }), /access must implement current\(\)/);
    assert.throws(() => createCompiledGatewayApp({ ...deps, userManagement: { ...userManagement, access: { current: holder.current, usage: {} } as never } }), /usage must implement record\(\)/);
    assert.throws(() => createCompiledGatewayApp({ ...deps, userManagement: null as never }), /userManagement must carry access and limits/);
    assert.throws(() => createCompiledGatewayApp({ ...deps, userManagement: { ...userManagement, limits: {} as never } }), /limits must implement admit/);
  });



  it('reads only the credential names its admitted authority binds, and never a gateway-reserved name', async () => {
    const env = { ...ENV, OPENAI_API_KEY: 'reviewed', AWS_SECRET_ACCESS_KEY: 'process-secret', TOKEDEX_MASTER_KEY: 'master' };
    const ports = createCompiledGatewayDepsFromStore({ state: state(), baseEnv: env, authority: standIn('OPENAI_API_KEY', 'TOKEDEX_MASTER_KEY') , installed: standIn('OPENAI_API_KEY', 'TOKEDEX_MASTER_KEY')}).compiled.ports;
    assert.equal(await authorization(ports, identity('OPENAI_API_KEY')), 'Bearer reviewed');
    for (const name of ['AWS_SECRET_ACCESS_KEY', 'TOKEDEX_MASTER_KEY']) {
      assert.throws(() => ports.authentication.resolve(identity(name), { authProfileId: 'openai.bearer' } as never), /is not a reviewed credential/u, name);
      assert.equal(ports.authentication.isReady(identity(name)), false, name);
    }
    const sealed = createCompiledGatewayDepsFromStore({
      state: stateWithSealedBinding('AWS_SECRET_ACCESS_KEY'), baseEnv: env, authority: standIn('OPENAI_API_KEY'), installed: standIn('OPENAI_API_KEY'),
      resolveSealedKey: () => assert.fail('an unbound name must not reach custody'),
      isSealedKeyReady: () => assert.fail('an unbound name must not reach custody'),
    }).compiled.ports;
    assert.throws(() => sealed.authentication.resolve(identity('AWS_SECRET_ACCESS_KEY'), { authProfileId: 'openai.bearer' } as never), /is not a reviewed credential/u);
    assert.equal(sealed.authentication.isReady(identity('AWS_SECRET_ACCESS_KEY')), false);
  });

  it('installs the service-account token exchange, and refuses an uninstalled kind before any credential lookup', async () => {
    const material = await serviceAccountMaterial();
    const oauth = OAUTH_OPERATION;
    const exchanges: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      exchanges.push(String(input));
      return Response.json({ access_token: 'synthetic-access-token', expires_in: 3600, token_type: 'Bearer' });
    }) as typeof fetch;
    const ports = createCompiledGatewayDepsFromStore({
      state: state(), baseEnv: { FIXTURE_SERVICE_ACCOUNT_JSON: material }, fetchImpl,
      authority: standIn('FIXTURE_SERVICE_ACCOUNT_JSON'), installed: standIn('FIXTURE_SERVICE_ACCOUNT_JSON'),
    }).compiled.ports;
    const bound = identity('FIXTURE_SERVICE_ACCOUNT_JSON', 'fixture');
    (bound.deployment as { operations: unknown[] }).operations = [oauth];
    assert.equal(ports.authentication.isReady(bound), true);
    const headers = await ports.authentication.resolve(bound, oauth as never)({ method: 'POST', url: 'https://fixture.invalid', headers: {}, body: '{}' }, {
      signal: new AbortController().signal, registerSensitiveValues: () => {},
    });
    assert.equal(new Headers(headers).get('authorization'), 'Bearer synthetic-access-token');
    assert.deepEqual(exchanges, ['https://oauth2.fixture.invalid/token']);

    let lookups = 0;
    const unsupported = identity('FIXTURE_SERVICE_ACCOUNT_JSON', 'fixture');
    (unsupported.deployment as { operations: unknown[] }).operations = [{ authProfileId: 'fixture.signed', authProfile: { type: 'request-signing', header: 'authorization' } }];
    Object.defineProperty(unsupported.deployment, 'credentialResolverRef', { get: () => { lookups++; return { kind: 'environment', reference: 'FIXTURE_SERVICE_ACCOUNT_JSON' }; } });
    assert.equal(ports.authentication.isReady(unsupported), false);
    assert.equal(lookups, 0, 'an uninstalled kind is not ready before its credential is looked up');
    const unknownProfile = identity('FIXTURE_SERVICE_ACCOUNT_JSON', 'fixture');
    (unknownProfile.deployment as { operations: unknown[] }).operations = [{ authProfileId: 'fixture.unreviewed' }];
    assert.equal(ports.authentication.isReady(unknownProfile), false);
    const statics = identity('OPENAI_API_KEY');
    (statics.deployment as { operations: unknown[] }).operations = [{ authProfileId: 'openai.bearer' }, { authProfileId: 'fixture.key', authProfile: { type: 'api-key', header: 'x-api-key' } }];
    assert.equal(createCompiledGatewayDepsFromStore({ state: state(), baseEnv: { OPENAI_API_KEY: 'ready' }, authority: standIn('OPENAI_API_KEY'), installed: standIn('OPENAI_API_KEY') })
      .compiled.ports.authentication.isReady(statics), true, 'static bearer and api-key rows stay ready');
  });


  it('signs AWS SigV4 with companion names read as credentials are, and never as slots or operator names', async () => {
    const sigv4 = { authProfileId: 'fixture.sigv4', authProfile: { type: 'aws-sigv4', service: 'fixture-service', accessKeyIdReference: 'FIXTURE_AWS_KEY_ID', sessionTokenReference: 'FIXTURE_AWS_TOKEN' } };
    const authority = { ...standIn(), input: { deployments: [{ providerId: 'fixture', credentialResolverRef: { kind: 'environment', reference: 'FIXTURE_AWS_SECRET' }, operations: [sigv4],
      slotResolverRefs: { region: { kind: 'environment', reference: 'FIXTURE_AWS_KEY_ID' } } }] } as never };
    const baseEnv = { FIXTURE_AWS_SECRET: 'fixture-secret-value', FIXTURE_AWS_KEY_ID: 'AKIDEXAMPLE', FIXTURE_AWS_TOKEN: 'fixture-session-token', AWS_ACCESS_KEY_ID: 'ambient-id' };
    const deps = createCompiledGatewayDepsFromStore({ state: state(), baseEnv, authority, installed: authority, now: () => Date.parse('2026-01-02T03:04:05Z') });
    const ports = deps.compiled.ports;
    const bound = identity('FIXTURE_AWS_SECRET', 'fixture');
    (bound.deployment as { operations: unknown[] }).operations = [sigv4];
    assert.equal(ports.authentication.isReady(bound), true);
    const secrets: string[] = [];
    const signedOrigins: string[] = [];
    const headers = await ports.authentication.resolve(bound, sigv4 as never, (origin) => signedOrigins.push(origin))({ method: 'POST', url: 'https://fixture-service.us-east-1.amazonaws.com/v1/invoke', headers: { 'content-type': 'application/json' }, body: '{}' }, {
      signal: new AbortController().signal, registerSensitiveValues: (...values) => { secrets.push(...values); },
    });
    assert.match(headers['authorization']!, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20260102\/us-east-1\/fixture-service\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/u);
    assert.equal(headers['x-amz-security-token'], 'fixture-session-token');
    assert.ok(secrets.includes('fixture-secret-value') && secrets.includes('fixture-session-token'));
    // A companion is a reviewed credential name: never a slot value, never an operator credential.
    assert.equal(ports.slotResolver?.resolve(bound, { kind: 'environment', reference: 'FIXTURE_AWS_KEY_ID' }), undefined);
    assert.ok(reviewedCredentialNamesOf(authority).has('FIXTURE_AWS_KEY_ID') && reviewedCredentialNamesOf(authority).has('FIXTURE_AWS_TOKEN'));
    // A missing required companion makes the deployment unready; an optional one does not.
    const without = (name: string) => createCompiledGatewayDepsFromStore({ state: state(), baseEnv: { ...baseEnv, [name]: '' }, authority, installed: authority }).compiled.ports.authentication.isReady(bound);
    assert.equal(without('FIXTURE_AWS_KEY_ID'), false);
    assert.equal(without('FIXTURE_AWS_TOKEN'), true);
    // A sealed companion is read from custody, before the ambient environment.
    const sealed = createCompiledGatewayDepsFromStore({ state: stateWithSealedBinding('FIXTURE_AWS_KEY_ID'), baseEnv, authority, installed: authority,
      resolveSealedKey: (_state, name) => (name === 'FIXTURE_AWS_KEY_ID' ? 'AKIDSEALED' : assert.fail(name)), isSealedKeyReady: () => true }).compiled.ports;
    const sealedHeaders = await sealed.authentication.resolve(bound, sigv4 as never, (origin) => signedOrigins.push(origin))({ method: 'POST', url: 'https://fixture-service.us-east-1.amazonaws.com/v1/invoke', headers: {}, body: '{}' }, {
      signal: new AbortController().signal, registerSensitiveValues: () => {},
    });
    assert.match(sealedHeaders['authorization']!, /Credential=AKIDSEALED\//u);
    assert.deepEqual(signedOrigins, ['environment', 'global']);

    // The secret's own reference is never an ambient AWS name, the gateway's KMS identity.
    const ambientAuthority = { ...standIn(), input: { deployments: [{ providerId: 'fixture', credentialResolverRef: { kind: 'environment', reference: 'AWS_SECRET_ACCESS_KEY' }, operations: [sigv4] }] } as never };
    const ambient = createCompiledGatewayDepsFromStore({ state: state(), baseEnv: { ...baseEnv, AWS_SECRET_ACCESS_KEY: 'kms-secret' }, authority: ambientAuthority, installed: ambientAuthority }).compiled.ports;
    const ambientBound = identity('AWS_SECRET_ACCESS_KEY', 'fixture');
    (ambientBound.deployment as { operations: unknown[] }).operations = [sigv4];
    assert.equal(ambient.authentication.isReady(ambientBound), false);
    assert.throws(() => ambient.authentication.resolve(ambientBound, sigv4 as never), /ambient AWS name/u);

    // A key pool holds one secret per entry, so a slot read with companions is refused at composition.
    assert.throws(() => createCompiledGatewayDepsFromStore({ state: state(), baseEnv: { ...baseEnv, POOL_SECRET: 'pooled' }, authority, installed: authority,
      providerKeyPools: narrowProviderKeyPools({ slots: [{ slot: 'FIXTURE_AWS_SECRET', strategy: 'fill-first', entries: [
        { id: 'shared', label: 'Shared', enabled: true, availability: 'global', healthGeneration: 1, secret: { environment: 'POOL_SECRET' } },
      ] }], workspaces: [{ id: 'red' }] }) }), /FIXTURE_AWS_SECRET is read with companion credentials/u);

    // Nor is a signing secret or companion, or a key exchanged for a token, ever an entry of a bearer pool, whatever slot it fills.
    for (const name of ['FIXTURE_AWS_SECRET', 'FIXTURE_AWS_KEY_ID', 'FIXTURE_AWS_TOKEN', 'AWS_BEDROCK_SECRET_ACCESS_KEY', 'AWS_BEDROCK_ACCESS_KEY_ID', 'VERTEX_SERVICE_ACCOUNT_JSON', 'SNOWFLAKE_PRIVATE_KEY', 'SNOWFLAKE_USER']) {
      assert.throws(() => createCompiledGatewayDepsFromStore({ state: state(), baseEnv: { ...baseEnv, [name]: 'pooled' }, authority, installed: authority,
        resolveSealedKey: () => assert.fail('no read before admission'),
        providerKeyPools: narrowProviderKeyPools({ slots: [{ slot: 'OPENAI_API_KEY', strategy: 'fill-first', entries: [
          { id: 'shared', label: 'Shared', enabled: true, availability: 'global', healthGeneration: 1, secret: { environment: name } },
        ] }], workspaces: [{ id: 'red' }] }) }), /belongs to a signing or token-exchange credential/u, name);
    }
  });



  it('passes the gateway continuation limit to the compiled engine as a storage ceiling', () => {
    let now = 10_000;
    const deps = createCompiledGatewayDepsFromStore({
      state: state(), baseEnv: ENV, authority: standIn(), installed: standIn(),
      continuationTtlMs: 123_456,
      now: () => now,
    });
    assert.equal(deps.compiled.ports.continuationStorageTtlMs, 123_456);
    assert.equal(deps.compiled.ports.now?.(), now);
    now += 1;
    assert.equal(deps.compiled.ports.now?.(), now, 'the in-memory continuation store and engine share the injected gateway clock');
  });

  it('constructs the compiled app without making legacy model_list discoverable or reading a provider credential', async () => {
    let sealedReads = 0;
    const deps = createCompiledGatewayDepsFromStore({
      state: state(),
      baseEnv: ENV,
      authority: authority(), installed: authority(),
      resolveSealedKey: () => {
        sealedReads += 1;
        return 'sealed-key';
      },
    });

    const { app } = createCompiledGatewayApp(deps);
    const response = await app.request('/v1/models', { headers: { authorization: 'Bearer master' } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json() as { readonly data: readonly { readonly id: string }[] };
    assert.ok(body.data.length > 0, 'compiled authority must supply its own model discovery');
    assert.ok(!body.data.some((model) => model.id === 'legacy-only'));
    assert.equal(sealedReads, 0, 'compiled discovery must not open a provider credential');
  });

  it('keeps catalogue-owned Google tool custody for 24 hours across Node Chat and Messages, while gateway ceilings only narrow it', async () => {
    const twentyFourHours = 24 * 60 * 60_000;
    const run = async (dialect: 'chat' | 'messages', stream: boolean, gatewayTtlMs: number, advanceMs: number) => {
      let now = 10_000;
      const nativeBodies: Record<string, unknown>[] = [];
      const nativeLeases: number[] = [];
      const nativeBacking = createInMemoryContinuationLeaseStore({ now: () => now });
      const virtual = mintVirtualKey(0, ENV);
      const deps = createCompiledGatewayDepsFromStore({
        state: { ...state(), config: { ...state().config, virtualKeys: [virtual.entry] } },
        baseEnv: ENV, authority: authority(), installed: authority(), continuationTtlMs: gatewayTtlMs, now: () => now,
        continuationStore: {
          resolve: (...args) => nativeBacking.resolve(...args),
          consume: (...args) => nativeBacking.consume(...args),
          put: async (lease) => { nativeLeases.push(lease.expiresAt); await nativeBacking.put(lease); },
        },
        fetchImpl: async (_input, init) => {
          nativeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          const turn = nativeBodies.length;
          const body = {
            responseId: `native-${turn}`, modelVersion: 'fixture-google-thinking-budget',
            candidates: [{ index: 0, content: { role: 'model', parts: [
              { text: `Lookup ${turn}`, thoughtSignature: `private-text-${turn}` },
              { functionCall: { id: `native-call-${turn}`, name: 'lookup', args: { turn } }, thoughtSignature: `private-tool-${turn}` },
            ] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
          };
          if (!stream) return Response.json(body);
          return new Response(`data: ${JSON.stringify(body)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const { app } = createCompiledGatewayApp(deps);
      const path = dialect === 'chat' ? '/v1/chat/completions' : '/v1/messages';
      const messages: Record<string, unknown>[] = [{ role: 'user', content: 'Use lookup' }];
      const request = () => ({
        method: 'POST', headers: { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'fixture/fixture-google-thinking-budget', max_tokens: 128, messages, stream,
          tools: dialect === 'chat'
            ? [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { turn: { type: 'number' } } } } }]
            : [{ name: 'lookup', input_schema: { type: 'object', properties: { turn: { type: 'number' } } } }],
        }),
      });
      for (let turn = 1; turn <= 3; turn += 1) {
        if (turn === 2) now += advanceMs;
        const response = await app.request(path, request());
        const wire = await response.text();
        assert.equal(response.status, 200, wire);
        const decoded = !stream ? JSON.parse(wire) : (() => {
          const values = wire.split('\n').filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]').map((line) => JSON.parse(line.slice(6)));
          if (dialect === 'chat') {
            let content = '';
            const calls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = [];
            for (const value of values) {
              const delta = value.choices?.[0]?.delta;
              content += delta?.content ?? '';
              for (const call of delta?.tool_calls ?? []) {
                const current = calls[call.index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } };
                current.id += call.id ?? ''; current.function.name += call.function?.name ?? ''; current.function.arguments += call.function?.arguments ?? '';
              }
            }
            return { choices: [{ message: { role: 'assistant', content, tool_calls: calls } }] };
          }
          const content: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }> = [];
          const partial = new Map<number, string>();
          for (const value of values) {
            if (value.type === 'content_block_start') content[value.index] = value.content_block;
            if (value.type === 'content_block_delta') {
              const block = content[value.index]!;
              if (value.delta.type === 'text_delta') block.text = (block.text ?? '') + value.delta.text;
              if (value.delta.type === 'input_json_delta') partial.set(value.index, (partial.get(value.index) ?? '') + value.delta.partial_json);
            }
          }
          for (const [index, args] of partial) content[index]!.input = JSON.parse(args);
          return { content };
        })();
        if (dialect === 'chat') {
          const assistant = decoded.choices[0].message;
          assert.match(assistant.tool_calls[0].id, /^tokedex_public_tool_/);
          messages.push(assistant, { role: 'tool', tool_call_id: assistant.tool_calls[0].id, content: `result ${turn}` });
        } else {
          const call = decoded.content.find((part: { type: string }) => part.type === 'tool_use');
          assert.match(call.id, /^tokedex_public_tool_/);
          messages.push({ role: 'assistant', content: decoded.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: `result ${turn}` }] });
        }
      }
      return { app, path, request, nativeBodies, nativeLeases, setNow: (value: number) => { now = value; } };
    };

    for (const dialect of ['chat', 'messages'] as const) for (const stream of [false, true]) {
      const runAtLargerGatewayCeiling = await run(dialect, stream, twentyFourHours + 1, 6 * 60_000);
      const thirdNativeRequest = JSON.stringify(runAtLargerGatewayCeiling.nativeBodies[2]);
      assert.equal(runAtLargerGatewayCeiling.nativeLeases[0], 10_000 + twentyFourHours, `${dialect} ${stream}: native lease cannot exceed catalogue retention`);
      assert.match(thirdNativeRequest, /private-text-1/);
      assert.match(thirdNativeRequest, /private-tool-1/);
      assert.match(thirdNativeRequest, /native-call-1/);
      assert.match(thirdNativeRequest, /result 1/);
      runAtLargerGatewayCeiling.setNow(10_000 + twentyFourHours);
      const expired = await runAtLargerGatewayCeiling.app.request(runAtLargerGatewayCeiling.path, runAtLargerGatewayCeiling.request());
      assert.equal(expired.status, 404, `${dialect} ${stream}: ${await expired.text()}`);
      assert.equal(runAtLargerGatewayCeiling.nativeBodies.length, 3, `${dialect} ${stream}: expiry must reject before provider dispatch`);
    }

    const narrowed = await run('chat', false, 6 * 60_000, 0);
    assert.equal(narrowed.nativeLeases[0], 10_000 + 6 * 60_000, 'the native Core lease uses the same narrowed gateway-effective expiry as public custody');
    narrowed.setNow(10_000 + 6 * 60_000);
    const expired = await narrowed.app.request(narrowed.path, narrowed.request());
    assert.equal(expired.status, 404, await expired.text());
    assert.equal(narrowed.nativeBodies.length, 3, 'a smaller Node storage ceiling narrows the immutable Google replay lease');
  });
});
