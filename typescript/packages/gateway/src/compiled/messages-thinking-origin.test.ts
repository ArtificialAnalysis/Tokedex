import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { sealArtifact, CatalogueArtifactSchema, TenantConfigurationSchema } from '@tokedex/provider-configuration';
import { productionCatalogue, testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { compileFixtureProviderConfiguration, declareFixtureUpstreams, validateFixtureCompiled } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import { testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { testStaticAuthentication } from '../../../engine/src/compiled-authentication.fixtures.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { createInstalledCompiledGatewayAuthority } from './installed-authority.js';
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

function nativeBlocks(origin: Origin = 'anthropic', thinking = 'private thought', signature = `sig-${origin}-opaque`): Block[] {
  return [
    { type: 'thinking', thinking, signature },
    { type: 'text', text: `visible-${origin}` },
    { type: 'tool_use', id: 'call-weather', name: 'weather', input: { city: 'Oslo' } },
  ];
}

function sourceSse(origin: Origin = 'anthropic', thinking: string, signature = `sig-${origin}-opaque`, model: string = MODELS[origin], state?: Block) {
  const events: Block[] = [{ type: 'message_start', message: { id: 'msg-source', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 0 } } }];
  const content = nativeBlocks(origin, thinking, signature);
  if (state) content[0] = state;
  content.forEach((block, index) => {
    events.push({ type: 'content_block_start', index, content_block: block.type === 'thinking' ? { type: 'thinking', thinking: '', signature: '' } : block.type === 'text' ? { type: 'text', text: '' } : block.type === 'tool_use' ? { ...block, input: {} } : block });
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

test('MiniMax M3 binds signed-state replay on its own Messages wire only', () => {
  const { compiled } = productionCatalogue();
  const group = compiled.deploymentGroups.find((entry) => entry.groupId === 'minimax-minimax-m3-messages')!;
  assert.equal(group.clientDialectId, 'anthropic.messages');
  const members = compiled.deployments.filter((entry) => group.deploymentIds.includes(entry.deploymentId));
  const onMessages = (member: (typeof members)[number]) => member.operations[0]!.providerDialectId === 'anthropic.messages';
  assert.deepEqual([...new Set(members.map(onMessages))].sort(), [false, true]);
  const chatGroup = compiled.deploymentGroups.find((entry) => entry.publicModelId === group.publicModelId && entry.clientDialectId === 'openai.chat-completions')!;
  assert.deepEqual(group.deploymentIds, chatGroup.deploymentIds);
  for (const member of members) {
    const slice = memberSlice(group, member);
    const own = onMessages(member);
    assert.equal(slice.providerDialectId, own ? 'anthropic.messages' : 'openai.chat-completions', member.deploymentId);
    assert.equal(slice.continuationDomainId === 'minimax.messages.conversation', own, member.deploymentId);
    for (const contract of ['reasoning-state', 'tool-continuation']) {
      assert.equal(slice.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === `behavior.anthropic.messages.adaptive-signed-${contract}.v1`), own, member.deploymentId);
    }
  }
  assert.ok(group.capabilities.includes('tools.function-roundtrip'));
});

test('public Messages preserves strict and discloses approved foreign history loss with omitted or explicit best effort', async () => {
  for (const permissionOnlyNative of [true, false]) for (const origin of ['anthropic', 'minimax'] as const) for (const stream of [false, true]) {
    const h = harness(true, 'private thought', undefined, permissionOnlyNative);
    const foreign = origin === 'anthropic' ? 'minimax' : 'anthropic';
    const blocks = await publicBlocks(await h.send(origin, [user], undefined, stream));
    const messages = [user, { role: 'assistant', content: blocks }, followup];
    for (const policy of [undefined, 'strict', 'best_effort'] as const) {
      const own = await h.send(origin, messages, policy, stream);
      await publicBlocks(own);
      assert.equal(own.headers.get('x-tokedex-fidelity-policy'), policy ?? 'best_effort');
      const ownReport = own.headers.get('x-tokedex-fidelity-v1');
      assert.ok(ownReport === null || (JSON.parse(ownReport) as { degradations: unknown[] }).degradations.length === 0);
      const native = blocks.map((block) => block.type === 'thinking' ? { ...block, signature: `sig-${origin}-opaque` } : block);
      assert.deepEqual(h.calls.at(-1)?.body.messages, [user, { role: 'assistant', content: native }, followup]);
      const callsBefore = h.calls.length;
      const authBefore = h.authorizations();
      const switched = await h.send(foreign, messages, policy, stream);
      if (policy === 'strict') {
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

test('Messages replay follows the serving domain across model switches and host changes', async () => {
  const { compiled } = productionCatalogue();
  const installed = createInstalledCompiledGatewayAuthority();
  const routes = compiled.deploymentGroups.flatMap((group) => {
    if (!group.enabled || group.clientDialectId !== 'anthropic.messages' || !group.capabilities.includes('reasoning.signed-state')) return [];
    const wire = group.operations.find((slice) => slice.providerDialectId === 'anthropic.messages');
    if (wire === undefined) return [];
    return compiled.deployments.filter((d) => group.deploymentIds.includes(d.deploymentId) && memberSlice(group, d) === wire && d.enabled && !d.slots && !d.nativeTransport)
      .map((d) => ({ model: group.publicModelId, canonical: group.canonicalModelId, provider: d.providerId, credential: d.credentialResolverRef.reference, domain: wire.continuationDomainId, signed: d.operations.some((op) => op.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId.includes('signed-reasoning-state'))) }));
  });
  const claude = routes.find((r) => r.domain === 'anthropic.messages.conversation');
  const muse = routes.find((r) => r.domain === 'meta.messages.conversation');
  const mini = routes.find((r) => r.domain === 'minimax.messages.conversation');
  assert.ok(claude && muse && mini);
  const baseEnv = { ...ENV, ...Object.fromEntries(routes.map((r) => [r.credential, 'fixture-key'])) };
  const calls: Block[] = [];
  let state: Block = {};
  const { app } = createCompiledGatewayApp(createCompiledGatewayDepsFromStore({
    authority: installed.authority, installed: installed.authority, baseEnv,
    state: { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', baseEnv) }, virtualKeys: [] } },
    logger: () => undefined,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Block;
      calls.push(body);
      if (body.stream) return new Response(sourceSse(undefined, 'private thought', 'signed-state', String(body.model), state), { headers: { 'content-type': 'text/event-stream' } });
      return Response.json({ id: 'msg-source', type: 'message', role: 'assistant', model: body.model,
        content: [state, ...nativeBlocks().slice(1)], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 4 } });
    },
  }));
  const send = (route: typeof routes[number], messages: Block[], stream: boolean, strict = false) => app.request('/v1/messages', {
    method: 'POST', headers: { authorization: 'Bearer master', 'content-type': 'application/json', 'x-tokedex-provider': route.provider,
      ...(strict ? { 'x-tokedex-fidelity-policy': 'strict' } : {}) },
    body: JSON.stringify({ model: route.model, messages, stream, max_tokens: 4096 }),
  });
  type Route = typeof routes[number];
  const targets: Route[] = [claude, mini, muse];
  const switches: [Route, Route][] = [[muse, claude], [claude, muse]];
  for (const stream of [false, true]) {
    state = { type: 'thinking', thinking: 'private thought', signature: 'signed-state' };
    for (const target of targets) {
      // Neither native Claude nor MiniMax emits this envelope. A plausible
      // model and domain on a labelled route still require an actual issuer.
      const data: string = 'tokedex.messages-thinking.v1:' + JSON.stringify({
        provider: target === muse ? claude.provider : target.provider,
        model: target.canonical, continuationDomain: target.domain,
        kind: 'anthropic.redacted_thinking', bytes: 'cmVkYWN0ZWQ=',
      });
      const text = { type: 'text', text: 'visible' };
      const history: Block[] = [user, { role: 'assistant', content: [{ type: 'redacted_thinking', data }, text] }, user];
      const before = calls.length;
      assert.equal((await send(target, history, stream, true)).status, 422);
      assert.equal(calls.length, before);
      const dropped = await send(target, history, stream);
      assert.equal(dropped.status, 200, await dropped.text());
      assert.match(dropped.headers.get('x-tokedex-fidelity-v1') ?? '', /foreign_reasoning_state_dropped/u);
      assert.deepEqual(calls.at(-1)?.messages, [user, { role: 'assistant', content: [text] }, user]);
    }
    for (const [from, to] of switches) {
      for (state of [{ type: 'thinking', thinking: 'private thought', signature: 'signed-state' },
        { type: 'redacted_thinking', data: 'cmVkYWN0ZWQ=' }]) {
        const blocks = await publicBlocks(await send(from, [user], stream));
        assert.equal(blocks.length, 3);
        const own = [user, { role: 'assistant', content: blocks }, followup];
        await publicBlocks(await send(from, own, stream));
        assert.deepEqual(calls.at(-1)?.messages, [user, { role: 'assistant', content: [state, ...blocks.slice(1)] }, followup]);
        for (const tool of [true, false]) {
          const content = tool ? blocks : blocks.slice(0, 2);
          const end = tool ? followup : user;
          const history = [user, { role: 'assistant', content }, end];
          const before = calls.length;
          assert.equal((await send(to, history, stream, true)).status, 422);
          assert.equal(calls.length, before);
          const switched = await send(to, history, stream);
          await publicBlocks(switched);
          assert.match(switched.headers.get('x-tokedex-fidelity-v1') ?? '', /foreign_reasoning_state_dropped/u);
          assert.deepEqual(calls.at(-1)?.messages, [user, { role: 'assistant', content: content.slice(1) }, end]);
        }
      }
    }
    for (const tool of [true, false]) {
      const kept = nativeBlocks().slice(1, tool ? 3 : 2);
      const end = tool ? followup : user;
      const unsigned = [user, { role: 'assistant', content: [{ type: 'thinking', thinking: 'private' }, ...kept] }, end];
      const before = calls.length;
      const strict = await send(claude, unsigned, stream, true);
      assert.equal(strict.status, 422);
      assert.match(await strict.text(), /unsigned thinking/u);
      assert.equal(calls.length, before);
      const dropped = await send(claude, unsigned, stream);
      await publicBlocks(dropped);
      assert.match(dropped.headers.get('x-tokedex-fidelity-v1') ?? '', /foreign_reasoning_state_dropped/u);
      assert.deepEqual(calls.at(-1)?.messages, [user, { role: 'assistant', content: kept }, end]);
    }
  }
  const hosts = routes.filter((r) => r.signed && r.domain === 'zai.messages.conversation');
  const first = hosts.find((host) => hosts.some((candidate) => candidate.model === host.model && candidate.provider !== host.provider));
  const second = hosts.find((r) => r.model === first?.model && r.provider !== first.provider);
  assert.ok(first && second);
  state = { type: 'thinking', thinking: 'private thought', signature: 'same-model' };
  const blocks = await publicBlocks(await send(first, [user], false));
  await publicBlocks(await send(second, [user, { role: 'assistant', content: blocks.slice(0, 2) }, user], false));
  assert.deepEqual(calls.at(-1)?.messages, [user, { role: 'assistant', content: [state, blocks[1]] }, user]);
});
