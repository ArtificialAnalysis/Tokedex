import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { sealArtifact, CatalogueArtifactSchema, TenantConfigurationSchema } from '@tokedex/provider-configuration';
import { productionCatalogue, testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { compileFixtureProviderConfiguration, declareFixtureUpstreams, validateFixtureCompiled } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import { testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { testStaticAuthentication } from '../../../engine/src/catalogue/compiled-authentication.fixtures.js';
import { createCompiledGatewayApp } from './app.js';
import { compiledAnthropicMessagesBinding } from './standard-bindings.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';

const MODELS = { anthropic: 'fixture-origin-amber', minimax: 'fixture-origin-violet' } as const;
type Origin = keyof typeof MODELS;
const DROP = {
  degradationId: 'drop-foreign-reasoning-replay', operationId: 'chat.completions',
  defaultEligible: false,
  when: { semanticFeatureId: 'operational.foreign-reasoning-replay', canonicalPath: '$.input' },
  action: 'omit', semanticClass: 'operational',
  resultContract: { kind: 'reported-degradation', reportCode: 'provider.degradation.anthropic.foreign_reasoning_state_dropped' },
} as const;
const ENV = { TOKEDEX_VERIFIER_ROOT: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' };
type Block = Record<string, unknown>;

function reseal<T extends Parameters<typeof sealArtifact>[1] & { revision: string; contentDigest: string }>(domain: string, value: T) {
  const { revision: _revision, contentDigest: _digest, ...body } = value;
  return sealArtifact(domain, body);
}

// Authored in memory from the independent synthetic inventory, never shipped
// catalogue counts or private generation inputs. Both installed factories run.
function authority(approveDrop: boolean, permissionOnlyNative = false) {
  const base = structuredClone(testCatalogue());
  const endpoint = base.catalogue.endpoints.find((entry) => entry.upstreamModelId === 'fixture-anthropic-manual-budget')!;
  const deployment = base.tenantConfiguration.deployments.find((entry) => entry.endpointId === endpoint.endpointId)!;
  const group = base.tenantConfiguration.deploymentGroups.find((entry) => entry.deploymentIds.includes(deployment.deploymentId) && entry.clientDialectId === 'anthropic.messages')!;
  const manifest = base.registries.adapter.manifests.find((entry) => entry.trustedImplementationId === 'anthropic.direct')!;
  const api = base.catalogue.providerApis.find((entry) => entry.providerApiId === endpoint.providerApiId)!;
  const tenant = base.tenantConfiguration.providerTenants.find((entry) => entry.providerTenantId === deployment.providerTenantId)!;
  const templatePolicy = base.tenantConfiguration.fidelityPolicies.find((entry) => entry.policyId === deployment.fidelityPolicyId)!;
  assert.equal(templatePolicy.mode, 'best_effort');
  const origins = ['anthropic', 'minimax'] as const;
  const apiId = (origin: Origin) => origin === 'anthropic' ? api.providerApiId : 'minimax-messages';
  const adapterId = (origin: Origin) => origin === 'anthropic' ? manifest.adapterId : 'minimax.messages';
  const catalogue = CatalogueArtifactSchema.parse(reseal('catalogue.v1', {
    ...base.catalogue,
    providers: [...base.catalogue.providers, { providerId: 'minimax', displayName: 'MiniMax' }],
    providerApis: origins.map((origin) => ({ ...api, providerApiId: apiId(origin), providerId: origin,
      origin: origin === 'anthropic' ? api.origin : 'https://api.minimax.io/anthropic',
      adapterManifestRef: { ...api.adapterManifestRef, adapterId: adapterId(origin) } })),
    endpoints: origins.map((origin) => ({ ...endpoint, endpointId: `${origin}-origin`, providerApiId: apiId(origin),
      native: { ...endpoint.native, adapterId: adapterId(origin), ...(permissionOnlyNative ? { messagesWire: {
        thinkingBlock: 'accepted', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'accepted', midConversationSystem: 'accepted',
      } } : {}) },
      routes: endpoint.routes.map((route) => ({ ...route, degradationIds: [...new Set([...route.degradationIds, DROP.degradationId])] })) })),
  }));
  const adapterRegistry = reseal('adapter-registry-snapshot.v1', {
    ...base.registries.adapter,
    manifests: origins.map((origin) => ({ ...manifest, adapterId: adapterId(origin), trustedImplementationId: origin === 'anthropic' ? 'anthropic.direct' : 'minimax.messages',
      operations: manifest.operations.map((operation) => ({ ...operation, continuationDomainIds: [`${origin}.messages.conversation`],
        degradationRules: [...operation.degradationRules.filter((rule) => rule.degradationId !== DROP.degradationId), DROP],
        reportCarriers: [...operation.reportCarriers.filter((carrier) => carrier.clientDialectId !== 'anthropic.messages'),
          { clientDialectId: 'anthropic.messages', reportCarrierId: 'fidelity-report-header', contractVersion: 'degradation-report.v1' as const }] })) })),
  });
  const { modelGroups: _modelGroups, ...baseTenant } = base.tenantConfiguration;
  const tenantConfiguration = reseal('tenant-configuration.v1', {
    ...baseTenant,
    providerTenants: origins.map((origin) => ({ ...tenant, providerTenantId: `${origin}-default`, providerId: origin,
      credentialResolverRef: { kind: 'environment' as const, reference: origin === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'MINIMAX_API_KEY' },
      enabledEndpointIds: [`${origin}-origin`] })),
    deployments: origins.map((origin) => ({ ...deployment, deploymentId: `${origin}-origin`, endpointId: `${origin}-origin`, providerTenantId: `${origin}-default`,
      fidelityPolicyId: 'origin-policy', continuationPolicies: deployment.continuationPolicies.map((policy) => ({ ...policy, continuationDomainId: `${origin}.messages.conversation` })) })),
    deploymentGroups: origins.map((origin) => ({ ...group, groupId: `${origin}-origin`, publicModelId: MODELS[origin], deploymentIds: [`${origin}-origin`] })),
    fidelityPolicies: [{ ...templatePolicy, policyId: 'origin-policy', operationApprovals: templatePolicy.operationApprovals.map((approval) => ({ ...approval,
      approvedDegradationIds: [...(permissionOnlyNative && approval.clientDialectId === 'anthropic.messages' ? []
        : approval.approvedDegradationIds.filter((id) => id !== DROP.degradationId)), ...(approveDrop ? [DROP.degradationId] : [])] })) }],
  });
  const behaviorContract = declareFixtureUpstreams(catalogue, base.registries.behaviorContract);
  const parsedTenant = TenantConfigurationSchema.safeParse(tenantConfiguration);
  assert.ok(parsedTenant.success, JSON.stringify(parsedTenant.error?.issues));
  const input = compileFixtureProviderConfiguration({ catalogue, tenantConfiguration, adapterRegistry,
    behaviorContractRegistry: behaviorContract, projectionContractRegistry: base.registries.projectionContract,
    routingStrategyRegistry: base.registries.routingStrategy, modelGroupStrategyRegistry: base.registries.modelGroupStrategy! });
  const registries = { ...base.registries, adapter: adapterRegistry, behaviorContract };
  return { input, composition: { ...testCatalogueRegistries({ registries }, input.deployments), validator: { validate: validateFixtureCompiled } } };
}

function nativeBlocks(origin: Origin, thinking = 'private thought', signature = `sig-${origin}-opaque`): Block[] {
  return [
    { type: 'thinking', thinking, signature },
    { type: 'text', text: `visible-${origin}` },
    { type: 'tool_use', id: 'call-weather', name: 'weather', input: { city: 'Oslo' } },
  ];
}

function sourceSse(origin: Origin, thinking: string, signature = `sig-${origin}-opaque`, model: string = MODELS[origin]) {
  const events: Block[] = [{ type: 'message_start', message: { id: 'msg-source', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 0 } } }];
  nativeBlocks(origin, thinking, signature).forEach((block, index) => {
    events.push({ type: 'content_block_start', index, content_block: block.type === 'thinking' ? { type: 'thinking', thinking: '', signature: '' } : block.type === 'text' ? { type: 'text', text: '' } : { ...block, input: {} } });
    if (block.type === 'thinking') events.push(
      { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking } },
      { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: signature.slice(0, Math.ceil(signature.length / 2)) } },
      { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: signature.slice(Math.ceil(signature.length / 2)) } });
    if (block.type === 'text') events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } });
    if (block.type === 'tool_use') events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    events.push({ type: 'content_block_stop', index });
  });
  events.push({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 4 } }, { type: 'message_stop' });
  return events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

async function publicBlocks(response: Response): Promise<Block[]> {
  assert.equal(response.status, 200, await response.clone().text());
  if (!response.headers.get('content-type')?.includes('event-stream')) return (await response.json() as { content: Block[] }).content;
  const blocks: Block[] = [];
  const json = new Map<number, string>();
  for (const frame of (await response.text()).split('\n\n')) {
    const data = frame.split('\n').find((line) => line.startsWith('data: '));
    if (data === undefined) continue;
    const event = JSON.parse(data.slice(6)) as { type: string; index: number; content_block: Block; delta: Block };
    assert.notEqual(event.type, 'error', data);
    if (event.type === 'content_block_start') blocks[event.index] = event.content_block;
    if (event.type !== 'content_block_delta') continue;
    const block = blocks[event.index]!;
    for (const key of ['thinking', 'signature', 'text']) if (typeof event.delta[key] === 'string') block[key] = `${String(block[key] ?? '')}${event.delta[key]}`;
    if (event.delta.type === 'input_json_delta') {
      const value = `${json.get(event.index) ?? ''}${String(event.delta.partial_json)}`;
      json.set(event.index, value);
      block.input = JSON.parse(value);
    }
  }
  return blocks;
}

function harness(approveDrop = true, thinking = 'private thought', signature?: string, permissionOnlyNative = false) {
  const admitted = authority(approveDrop, permissionOnlyNative);
  const calls: { origin: Origin; body: Block }[] = [];
  let authorizations = 0;
  const built = createCompiledGatewayApp({ tenantId: admitted.input.tenantId,
    bindings: [compiledAnthropicMessagesBinding()], authEnv: ENV,
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
    compiled: { ...admitted, ports: { continuationStore: createInMemoryContinuationLeaseStore(),
      authentication: testStaticAuthentication(() => () => { authorizations += 1; return 'fixture-key'; }),
      fetchImpl: async (url, init) => {
        const origin: Origin = String(url).includes('api.minimax.io') ? 'minimax' : 'anthropic';
        const body = JSON.parse(String(init?.body)) as Block;
        calls.push({ origin, body });
        if (body.stream === true) return new Response(sourceSse(origin, thinking, signature), { headers: { 'content-type': 'text/event-stream' } });
        return Response.json({ id: 'msg-source', type: 'message', role: 'assistant', model: MODELS[origin], content: nativeBlocks(origin, thinking, signature), stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 4 } });
      } } } });
  return { calls, authorizations: () => authorizations,
    send: (origin: Origin, messages: Block[], policy: 'strict' | 'best_effort' | undefined, stream = false) => built.app.request('/v1/messages', {
      method: 'POST', headers: { authorization: 'Bearer master', 'content-type': 'application/json', ...(policy === undefined ? {} : { 'x-tokedex-fidelity-policy': policy }) },
      body: JSON.stringify({ model: MODELS[origin], max_tokens: 100, stream, metadata: { user_id: 'retained-user' }, messages }) }),
  };
}

const user = { role: 'user', content: 'initial visible input' };
const followup = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-weather', content: 'sunny' }, { type: 'text', text: 'current visible input' }] };

test('reviewed native MiniMax public Messages Group admits its own signed thinking and preserves foreign omission', async (context) => {
  const contents = structuredClone(productionCatalogue());
  const base = { ...contents, registries: { ...contents.registries } };
  const members = new Set(base.compiled.deployments.filter((entry) => entry.trustedImplementationId === 'minimax.messages').map((entry) => entry.deploymentId));
  const selected = base.compiled.deploymentGroups.find((entry) => entry.groupId === 'minimax-minimax-m3-messages')!;
  assert.ok(selected);
  assert.equal(selected.clientDialectId, 'anthropic.messages');
  assert.ok(selected.deploymentIds.every((id) => members.has(id)));
  const deployment = base.compiled.deployments.find((entry) => entry.deploymentId === selected.deploymentIds[0])!;
  assert.equal(deployment.providerApiId, 'minimax-messages');
  assert.equal(deployment.trustedImplementationId, 'minimax.messages');
  const origin = deployment.trustedImplementationId.split('.')[0] as Origin;
  assert.equal(selected.operation.continuationDomainId, 'minimax.messages.conversation');
  base.registries.behaviorContract = declareFixtureUpstreams(base.catalogue, base.registries.behaviorContract);
  const input = compileFixtureProviderConfiguration({ catalogue: base.catalogue, tenantConfiguration: base.tenantConfiguration,
    adapterRegistry: base.registries.adapter, behaviorContractRegistry: base.registries.behaviorContract,
    projectionContractRegistry: base.registries.projectionContract, routingStrategyRegistry: base.registries.routingStrategy,
    modelGroupStrategyRegistry: base.registries.modelGroupStrategy!, modelMetadata: base.modelMetadata });
  const group = input.deploymentGroups.find((entry) => entry.groupId === selected.groupId)!;
  console.log(`Public Group ${group.groupId}; model ${group.publicModelId}; API ${deployment.providerApiId}; implementation ${deployment.trustedImplementationId}; domain ${group.operation.continuationDomainId}`);
  const calls: Block[] = [];
  let authorizations = 0;
  const signature = 'invented-mini-A7\\opaque-λ-19';
  const thinking = 'invented private MiniMax thought';
  const built = createCompiledGatewayApp({ tenantId: input.tenantId, bindings: [compiledAnthropicMessagesBinding()], authEnv: ENV,
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
    compiled: { input, composition: { ...testCatalogueRegistries(base, input.deployments), validator: { validate: validateFixtureCompiled } },
      ports: { continuationStore: createInMemoryContinuationLeaseStore(),
        authentication: testStaticAuthentication(() => () => { authorizations += 1; return 'fixture-key'; }),
        fetchImpl: async (url, init) => {
          assert.ok(String(url).startsWith(`${deployment.providerApiOrigin}/`));
          const body = JSON.parse(String(init?.body)) as Block;
          assert.equal(body.model, deployment.upstreamModelId);
          calls.push(body);
          return body.stream === true
            ? new Response(sourceSse(origin, thinking, signature, deployment.upstreamModelId), { headers: { 'content-type': 'text/event-stream' } })
            : Response.json({ id: 'msg-native', type: 'message', role: 'assistant', model: deployment.upstreamModelId,
              content: nativeBlocks(origin, thinking, signature), stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 4 } });
        } } } });
  const send = (messages: Block[], policy: 'strict' | 'best_effort', stream: boolean) => built.app.request('/v1/messages', {
    method: 'POST', headers: { authorization: 'Bearer master', 'content-type': 'application/json', 'x-tokedex-fidelity-policy': policy },
    body: JSON.stringify({ model: group.publicModelId, max_tokens: 100, stream, messages }),
  });
  const foreign = await publicBlocks(await harness().send('anthropic', [user], 'strict'));
  for (const stream of [false, true]) for (const withTools of [false, true]) {
    const source = await publicBlocks(await send([user], 'strict', stream));
    const blocks = withTools ? source : source.filter((block) => block.type !== 'tool_use');
    const current = withTools ? followup : { role: 'user', content: 'current visible input' };
    const statuses: number[] = [];
    for (const policy of ['strict', 'best_effort'] as const) {
      for (const control of [blocks.filter((block) => block.type !== 'thinking'), blocks.map((block) => {
        if (block.type !== 'thinking') return block;
        const { signature: _signature, ...unsigned } = block;
        return unsigned;
      })]) await publicBlocks(await send([user, { role: 'assistant', content: control }, current], policy, stream));
      const count = calls.length;
      const authCount = authorizations;
      const own = await send([user, { role: 'assistant', content: blocks }, current], policy, stream);
      statuses.push(own.status);
      console.log(`Own echo ${policy}; stream=${stream}; tools=${withTools}; status=${own.status}; dispatch=${calls.length - count}; authorization=${authorizations - authCount}`);
      if (own.status !== 200) {
        assert.equal(calls.length, count);
        assert.equal(authorizations, authCount);
        console.log(`Public refusal: ${await own.text()}`);
        continue;
      }
      await publicBlocks(own);
      assert.equal(calls.length, count + 1);
      assert.equal(authorizations, authCount + 1);
      const report = own.headers.get('x-tokedex-fidelity-v1');
      assert.ok(report === null || (JSON.parse(report) as { degradations: unknown[] }).degradations.length === 0);
      assert.deepEqual(calls.at(-1)?.messages, [user, { role: 'assistant', content: blocks.map((block) => block.type === 'thinking' ? { ...block, signature } : block) }, current]);
      const foreignBlocks = [foreign[0]!, ...blocks.filter((block) => block.type !== 'thinking')];
      const beforeForeign = calls.length;
      const beforeAuth = authorizations;
      const switched = await send([user, { role: 'assistant', content: foreignBlocks }, current], policy, stream);
      if (policy === 'strict') {
        assert.equal(switched.status, 422, await switched.text());
        assert.equal(calls.length, beforeForeign);
        assert.equal(authorizations, beforeAuth);
      } else {
        await publicBlocks(switched);
        assert.equal(calls.length, beforeForeign + 1);
        assert.equal(authorizations, beforeAuth + 1);
        const loss = JSON.parse(switched.headers.get('x-tokedex-fidelity-v1')!) as { degradations: Block[] };
        assert.deepEqual(loss.degradations.map(({ code, path, action }) => ({ code, path, action })), [{ code: DROP.resultContract.reportCode, path: '$.input', action: 'omit' }]);
        assert.deepEqual(calls.at(-1)?.messages, [user, { role: 'assistant', content: foreignBlocks.slice(1) }, current]);
      }
    }
    assert.deepEqual(statuses, [200, 200]);
  }
  assert.ok(group.capabilities.includes('reasoning.signed-state'));
  assert.ok(group.capabilities.includes('continuation.signed-tool-state'));
  const compiledDeployment = input.deployments.find((entry) => entry.deploymentId === deployment.deploymentId)!;
  for (const operation of [group.operation, compiledDeployment.operations[0]!]) {
    assert.equal(operation.continuationDomainId, 'minimax.messages.conversation');
    assert.deepEqual(operation.effectiveBehaviorBindings.find((binding) => binding.behaviorContractId === 'behavior.anthropic.messages.adaptive-signed-reasoning-state.v1')?.parameterBindings,
      [{ parameterId: 'continuation.signed-state-kind', parameterDomainId: 'domain.anthropic.signed-tool-state.v1' }]);
  }
  assert.deepEqual(base.registries.behaviorContract.parameterDomains.find((domain) => domain.parameterDomainId === 'domain.anthropic.signed-tool-state.v1')?.domain,
    { kind: 'enum', values: ['thinking-signature'] });
  assert.deepEqual(group.operation.fidelityAdmission, selected.operation.fidelityAdmission);
});

test('public Messages opt-in permission preserves strict defaults and existing best-effort defaults', async () => {
  for (const permissionOnlyNative of [true, false]) for (const origin of ['anthropic', 'minimax'] as const) for (const stream of [false, true]) {
    const h = harness(true, 'private thought', undefined, permissionOnlyNative);
    const foreign = origin === 'anthropic' ? 'minimax' : 'anthropic';
    const blocks = await publicBlocks(await h.send(origin, [user], undefined, stream));
    const messages = [user, { role: 'assistant', content: blocks }, followup];
    for (const policy of [undefined, 'strict', 'best_effort'] as const) {
      const own = await h.send(origin, messages, policy, stream);
      await publicBlocks(own);
      assert.equal(own.headers.get('x-tokedex-fidelity-policy'), policy ?? (permissionOnlyNative ? 'strict' : 'best_effort'));
      const ownReport = own.headers.get('x-tokedex-fidelity-v1');
      assert.ok(ownReport === null || (JSON.parse(ownReport) as { degradations: unknown[] }).degradations.length === 0);
      const native = blocks.map((block) => block.type === 'thinking' ? { ...block, signature: `sig-${origin}-opaque` } : block);
      assert.deepEqual(h.calls.at(-1)?.body.messages, [user, { role: 'assistant', content: native }, followup]);
      const callsBefore = h.calls.length;
      const authBefore = h.authorizations();
      const switched = await h.send(foreign, messages, policy, stream);
      // Dropping a foreign signature is never default-eligible, so a request
      // naming no mode is refused as strict is, even where the Group defaults
      // to best effort; only an explicit best_effort takes the loss.
      if (policy !== 'best_effort') {
        assert.equal(switched.status, 422, await switched.text());
        assert.equal(h.calls.length, callsBefore);
        assert.equal(h.authorizations(), authBefore);
      } else {
        await publicBlocks(switched);
        assert.equal(h.calls.length, callsBefore + 1);
        assert.equal(h.authorizations(), authBefore + 1);
        assert.equal(switched.headers.get('x-tokedex-fidelity-policy'), 'best_effort');
        const report = JSON.parse(switched.headers.get('x-tokedex-fidelity-v1')!) as { degradations: Block[] };
        assert.deepEqual(report.degradations.map(({ code, path, action }) => ({ code, path, action })), [
          { code: DROP.resultContract.reportCode, path: '$.input', action: 'omit' },
        ]);
        assert.deepEqual(h.calls.at(-1)?.body.messages, [user, { role: 'assistant', content: blocks.slice(1) }, followup]);
        assert.deepEqual(h.calls.at(-1)?.body.metadata, { user_id: 'retained-user' });
      }
    }
  }
});

test('public Messages preserves and isolates reserved-looking native signatures through buffered and SSE output', async () => {
  for (const origin of ['anthropic', 'minimax'] as const) for (const sourceStream of [false, true]) for (const signature of [
    'tokedex.minimax-thinking.v1:"opaque-inner"',
    'tokedex.anthropic-thinking.v1:"opaque-inner"',
    String.raw`tokedex.minimax-thinking.v1:"tokedex.anthropic-thinking.v1:\"opaque-inner\""`,
    String.raw`tokedex.anthropic-thinking.v1:"tokedex.minimax-thinking.v1:\"opaque-inner\""`,
    'opaque-λ-雪-\\-\u0000',
    'tokedex.minimax-thinking.v2:malformed-looking-native-bytes',
  ]) {
    const h = harness(true, 'private thought', signature);
    const blocks = await publicBlocks(await h.send(origin, [user], 'strict', sourceStream));
    const messages = [user, { role: 'assistant', content: blocks }, followup];
    const foreign = origin === 'anthropic' ? 'minimax' : 'anthropic';
    for (const policy of ['strict', 'best_effort'] as const) {
      const own = await h.send(origin, messages, policy, sourceStream);
      await publicBlocks(own);
      const ownReport = own.headers.get('x-tokedex-fidelity-v1');
      assert.ok(ownReport === null || (JSON.parse(ownReport) as { degradations: unknown[] }).degradations.length === 0);
      assert.deepEqual(h.calls.at(-1)?.body.messages, [user, { role: 'assistant', content: blocks.map((block) => block.type === 'thinking' ? { ...block, signature } : block) }, followup]);
      const before = h.calls.length;
      const authBefore = h.authorizations();
      const switched = await h.send(foreign, messages, policy);
      if (policy === 'strict') {
        assert.equal(switched.status, 422, await switched.text());
        assert.equal(h.calls.length, before);
        assert.equal(h.authorizations(), authBefore);
      } else {
        assert.equal(switched.status, 200, await switched.text());
        assert.deepEqual(h.calls.at(-1)?.body.messages, [user, { role: 'assistant', content: blocks.slice(1) }, followup]);
        const report = JSON.parse(switched.headers.get('x-tokedex-fidelity-v1')!) as { degradations: Block[] };
        assert.deepEqual(report.degradations.map(({ code, path, action }) => ({ code, path, action })), [{ code: DROP.resultContract.reportCode, path: '$.input', action: 'omit' }]);
      }
    }
  }
});

for (const origin of ['anthropic', 'minimax'] as const) for (const sourceStream of [false, true]) {
  test(`public Messages isolates ${origin} thinking from the opposite origin (${sourceStream ? 'SSE' : 'buffered'})`, async () => {
    const target = origin === 'anthropic' ? 'minimax' : 'anthropic';
    const h = harness();
    const blocks = await publicBlocks(await h.send(origin, [user], 'strict', sourceStream));
    assert.equal(blocks[0]?.thinking, 'private thought');
    for (const policy of ['strict', 'best_effort'] as const) {
      const before = h.calls.length;
      const authBefore = h.authorizations();
      const response = await h.send(target, [user, { role: 'assistant', content: blocks }, followup], policy);
      if (policy === 'strict') {
        const refusal = await response.text();
        assert.equal(response.status, 422, `${refusal}; dispatched=${JSON.stringify(h.calls.slice(before))}`);
        assert.match(refusal, /without losing required state: \$\.input/u);
        assert.equal(h.calls.length, before);
        assert.equal(h.authorizations(), authBefore);
      } else {
        assert.equal(response.status, 200, await response.clone().text());
        const report = JSON.parse(response.headers.get('x-tokedex-fidelity-v1')!) as { degradations: Block[] };
        assert.equal(report.degradations.length, 1);
        assert.equal(report.degradations[0]?.code, DROP.resultContract.reportCode);
        assert.equal(report.degradations[0]?.path, '$.input');
        assert.equal(report.degradations[0]?.action, 'omit');
        assert.deepEqual(h.calls.at(-1)?.body.messages, [user, { role: 'assistant', content: blocks.slice(1) }, followup]);
        assert.deepEqual(h.calls.at(-1)?.body.metadata, { user_id: 'retained-user' });
        assert.ok(!JSON.stringify(h.calls.at(-1)?.body).includes(`sig-${origin}-opaque`));
        assert.ok(!JSON.stringify(h.calls.at(-1)?.body).includes('private thought'));
      }
    }
    assert.equal(blocks[0]?.signature === `sig-${origin}-opaque`, origin === 'anthropic');
  });

  test(`public Messages preserves ${origin} native replay (${sourceStream ? 'SSE' : 'buffered'})`, async () => {
    for (const thinking of ['private thought', '']) {
      const h = harness(true, thinking);
      const blocks = await publicBlocks(await h.send(origin, [user], 'strict', sourceStream));
      for (const policy of ['strict', 'best_effort'] as const) for (const stream of [false, true]) {
        const response = await h.send(origin, [user, { role: 'assistant', content: blocks }, followup], policy, stream);
        await publicBlocks(response);
        const report = response.headers.get('x-tokedex-fidelity-v1');
        assert.ok(report === null || (JSON.parse(report) as { degradations: unknown[] }).degradations.length === 0);
        const native = blocks.map((block) => block.type === 'thinking' ? { ...block, signature: `sig-${origin}-opaque` } : block);
        assert.deepEqual(h.calls.at(-1)?.body.messages, [user, { role: 'assistant', content: native }, followup]);
      }
    }
  });
}

test('public Messages drops only foreign thinking from mixed history and requires approved loss', async () => {
  for (const origin of ['anthropic', 'minimax'] as const) {
    const foreign = origin === 'anthropic' ? 'minimax' : 'anthropic';
    const h = harness();
    const own = await publicBlocks(await h.send(origin, [user], 'strict'));
    const other = await publicBlocks(await h.send(foreign, [user], 'strict', true));
    const blocks = [own[0]!, other[0]!, ...own.slice(1)];
    const response = await h.send(origin, [user, { role: 'assistant', content: blocks }, followup], 'best_effort');
    assert.equal(response.status, 200, await response.text());
    assert.deepEqual(h.calls.at(-1)?.body.messages, [user, { role: 'assistant', content: nativeBlocks(origin) }, followup]);
    const noApproval = harness(false);
    const refused = await noApproval.send(origin, [user, { role: 'assistant', content: other }, followup], 'best_effort');
    assert.equal(refused.status, 422, await refused.text());
    assert.equal(noApproval.calls.length, 0);
    assert.equal(noApproval.authorizations(), 0);
  }
});

test('public Messages isolates signature-only history without tool custody and removes an emptied assistant turn', async () => {
  for (const origin of ['anthropic', 'minimax'] as const) {
    const h = harness(true, '');
    const target = origin === 'anthropic' ? 'minimax' : 'anthropic';
    const blocks = await publicBlocks(await h.send(origin, [user], 'strict', true));
    const current = { role: 'user', content: 'current visible turn' };
    for (const policy of ['strict', 'best_effort'] as const) {
      const count = h.calls.length;
      const response = await h.send(target, [user, { role: 'assistant', content: [blocks[0]] }, current], policy);
      assert.equal(response.status, policy === 'strict' ? 422 : 200, await response.text());
      if (policy === 'strict') assert.equal(h.calls.length, count);
      else assert.deepEqual(h.calls.at(-1)?.body.messages, [user, current]);
    }
  }
});
