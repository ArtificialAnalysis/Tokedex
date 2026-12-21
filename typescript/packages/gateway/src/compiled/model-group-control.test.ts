import assert from 'node:assert/strict';
import { describe, it, vi, onTestFinished } from 'vitest';
import { memberOnlyGroupId, sealArtifact, type ModelGroup, type ProjectionContractRegistrySnapshot, type TenantConfiguration } from '@tokedex/provider-configuration';
import { compileStoredAuthoring } from './authoring.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { createControlPlaneApp } from '../control-plane/router.js';
import * as dashboard from '../dashboard/client.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import type { MutationCoordinator, MutationDescriptor } from '../control-plane/mutation-coordinator.js';
import type { StoreState } from '../config/store-state.js';
import { testEnv } from '../test-env.fixtures.js';
import { createAdminAddressManager, type AdminGroupReach, type AdminAddressesView } from './admin-addresses.js';
import { createAdminConfiguration } from './admin-configuration.js';
import { createAdminGroupManager } from './admin-groups.js';
import { initializeAdminState, resolveAdminState, type AdminInstalledAuthority } from './admin-lifecycle.js';
import { createCompiledGatewayController } from './controller.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { compactAdminAuthority } from './admin-authoring.fixtures.js';
import { MODEL_METADATA_DOMAIN, validateModelMetadataArtifact } from '@tokedex/provider-configuration/model-metadata';
import { testAuthorityOver, testCatalogueInstalledAuthority } from './installed-authority.fixtures.js';

const { modelGroupStrategyRegistry: STRATEGY_REGISTRY, modelMetadata: MODEL_METADATA } = testCatalogueInstalledAuthority().authoring;

const ENV = testEnv({ OPENAI_API_KEY: 'model-group-openai-placeholder', ANTHROPIC_API_KEY: 'model-group-anthropic-placeholder', TOKEDEX_OBSERVABILITY: '0' });
const MASTER = 'model-group-master';
const CHAT = 'openai.chat-completions';
const RESPONSES = 'openai.responses';
const PRIMARY_CHAT = 'openai-fixture-openai-chat-none-tools-chat';
const PRIMARY_RESPONSES = 'openai-fixture-openai-chat-none-tools-responses';
const ANTHROPIC_CHAT = 'openai-chat-fixture-anthropic-fallback-target';
const ANTHROPIC_RESPONSES = 'openai-responses-fixture-anthropic-fallback-target';
const TARGET_CHAT = 'openai-fixture-openai-responses-native-chat';
const ANTHROPIC_MODEL = 'fixture/fixture-anthropic-fallback-target';
const ANTHROPIC_WIRE_MODEL = 'fixture-anthropic-fallback-target';
// Reviewed Groups whose models the test catalogue's metadata scores at one or more variants.
const QUALITY_A = 'openai-chat-fixture-anthropic-adaptive';
const QUALITY_B = 'openai-chat-fixture-google-no-context-window';
const ORDERED = { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' };
const TEAM = {
  strategy: { reviewed: ORDERED },
  members: [
    { sourceGroupIds: { [CHAT]: PRIMARY_CHAT, [RESPONSES]: PRIMARY_RESPONSES } },
    { sourceGroupIds: { [CHAT]: ANTHROPIC_CHAT, [RESPONSES]: ANTHROPIC_RESPONSES } },
  ],
  maxRequestNativeAttempts: 2,
  fallbackEligibleFailureClasses: ['rate-limited', 'provider-unavailable'],
  enabled: true,
  listed: true,
};

function modelGroupAuthority(): AdminInstalledAuthority {
  return compactAdminAuthority([
    PRIMARY_CHAT, PRIMARY_RESPONSES, ANTHROPIC_CHAT, ANTHROPIC_RESPONSES, TARGET_CHAT, 'openai-fixture-openai-responses-native-responses',
    'openai-chat-fixture-anthropic-adaptive', 'openai-chat-fixture-google-no-context-window',
    'openai-fixture-openai-responses-namespace-chat',
  ], ['aa-fast']);
}

/** OpenAI refuses with 429 when `openAiStatus` says so; Anthropic always answers. */
function upstream(openAiStatus = 200) {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = JSON.parse(String(init?.body)) as { model: string };
    calls.push(`${new URL(url).host} ${body.model}`);
    if (url.startsWith('https://api.anthropic.com/')) {
      return Response.json({
        id: 'msg_model_group', type: 'message', role: 'assistant', model: body.model,
        content: [{ type: 'text', text: 'from anthropic' }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 2 },
      });
    }
    if (openAiStatus !== 200) {
      return Response.json({ error: { message: 'slow down', type: 'rate_limit_error' } }, { status: openAiStatus });
    }
    return Response.json({
      id: 'chatcmpl-model-group', object: 'chat.completion', created: 1, model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'from openai' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    });
  };
  return { calls, fetchImpl };
}

/** The installed catalogue with its reviewed ModelGroups replaced by one ordered ModelGroup at `aa/fast`, whose members these tests choose. */
function reviewedFastAuthority(): AdminInstalledAuthority {
  const installed = modelGroupAuthority();
  const plain = createAdminConfiguration(installed.authoring);
  const modelOf = (groupId: string) => plain.compiled.deploymentGroups.find((group) => group.groupId === groupId)!.canonicalModelId;
  const { revision: _revision, contentDigest: _digest, ...tenant } = installed.authoring.tenantConfiguration as Record<string, unknown>;
  const fast: ModelGroup = {
    modelGroupId: 'fast-group', publicModelId: 'aa/fast', enabled: true, discovery: { listed: true }, strategyRef: ORDERED,
    maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['rate-limited'],
    models: [
      { modelId: modelOf(PRIMARY_CHAT), deploymentGroups: [{ clientDialectId: CHAT, groupId: PRIMARY_CHAT }] },
      { modelId: modelOf(ANTHROPIC_CHAT), deploymentGroups: [{ clientDialectId: CHAT, groupId: ANTHROPIC_CHAT }] },
    ],
  };
  return {
    ...installed,
    authoring: {
      ...installed.authoring,
      tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, modelGroups: [fast] } as never),
      modelGroupStrategyRegistry: STRATEGY_REGISTRY,
      modelMetadata: MODEL_METADATA,
    },
  };
}

function harness(options: {
  installed?: AdminInstalledAuthority;
  manage?: AdminInstalledAuthority;
  seed?: (state: StoreState) => StoreState;
  fetchImpl?: typeof fetch;
  env?: ReturnType<typeof testEnv>;
} = {}) {
  const installed = options.installed ?? modelGroupAuthority();
  const manage = options.manage ?? installed;
  const initial = initializeAdminState({

    config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) } },
  }, installed);
  const state = options.seed?.(initial) ?? initial;
  const installedInput = compileStoredAuthoring(installed.authoring);
  const controller = createCompiledGatewayController(state, {
    createDeps: (next) => createCompiledGatewayDepsFromStore({
      state: next, baseEnv: options.env ?? ENV, authority: resolveAdminState(next, installed), installed: { input: installedInput },
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    }),
  });
  const audited: MutationDescriptor[] = [];
  const persisted: StoreState[] = [];
  const coordinator = {
    fingerprint: (value: string) => value,
    async runMutation(descriptor: MutationDescriptor, run: { prepare(): unknown; persist(prepared: unknown): Promise<void> | void; activate(prepared: unknown): void }) {
      audited.push(descriptor);
      const prepared = run.prepare();
      await run.persist(prepared);
      run.activate(prepared);
    },
  } as unknown as MutationCoordinator;
  const app = createControlPlaneApp({
    controller,
    masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV),
    persist: (next) => { persisted.push(next); },
    custody: testCredentialCustody(),
    env: ENV,
    coordinator,
    compiledGroups: createAdminGroupManager(manage),
    compiledAddresses: createAdminAddressManager(manage),
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await app.fetch(new Request(`http://gateway.test${path}`, {
      method,
      headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const chat = async (model: string) => {
    const response = await controller.fetch(new Request('http://gateway.test/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }] }),
    }));
    return { status: response.status, headers: response.headers, text: await response.text() };
  };
  const models = async () => {
    const response = await controller.fetch(new Request('http://gateway.test/v1/models', { headers: { authorization: `Bearer ${MASTER}` } }));
    return ((await response.json()) as { data: Array<{ id: string; client_dialect_id: string }> }).data;
  };
  const inventory = async () => {
    const response = await controller.fetch(new Request('http://gateway.test/v1/compiled/groups', { headers: { authorization: `Bearer ${MASTER}` } }));
    return (await response.json()) as unknown;
  };
  /** Send a request the dashboard client built; the dashboard reaches these routes under `/control`. */
  const send = (spec: dashboard.RequestSpec) =>
    call(spec.method, spec.url.replace(/^\/control/u, ''), spec.body === undefined ? undefined : JSON.parse(spec.body) as unknown);
  return { call, chat, models, inventory, send, audited, persisted };
}

const errorMessage = (body: Record<string, unknown>) => (body['error'] as { message?: string } | undefined)?.message ?? '';
const view = (body: Record<string, unknown>) => body as unknown as AdminAddressesView;
const point = (address: string, modelGroupId: string | null, clientDialectId = CHAT, replaces: string | null = null) =>
  ({ changes: [{ clientDialectId, address, entry: modelGroupId === null ? null : { target: { modelGroupId }, replaces } }] });

describe('compiled ModelGroup control routes', () => {
  it('removes stale source and reviewed ModelGroup edits with audited persistence, refusing live targets', async () => {
    const installed = modelGroupAuthority();
    const sourceId = 'retired-source';
    const modelGroupId = 'retired-reviewed';
    const { call, persisted, audited } = harness({ installed, seed: (state) => initializeAdminState(state, installed, {
      sourceEdits: { [sourceId]: { listed: false }, [PRIMARY_CHAT]: { listed: false } },
      modelGroupEdits: { [modelGroupId]: { listed: false }, 'aa-fast': { listed: false } }, addresses: {},
    }) });
    const initial = view((await call('GET', '/compiled/addresses')).body);
    assert.equal(initial.problems.length, 2);
    for (const path of [`/compiled/source-edits/${PRIMARY_CHAT}`, '/compiled/model-group-edits/aa-fast']) {
      const refused = await call('DELETE', path);
      assert.equal(refused.status, 400, errorMessage(refused.body));
      assert.match(errorMessage(refused.body), /still exists/);
    }
    assert.equal(persisted.length, 0);
    const source = await call('DELETE', `/compiled/source-edits/${sourceId}`);
    assert.equal(source.status, 200, errorMessage(source.body));
    assert.equal(view(source.body).problems.length, 1);
    assert.equal(Object.hasOwn(view(source.body).intent.sourceEdits, sourceId), false);
    assert.equal(Object.hasOwn(view(source.body).intent.modelGroupEdits!, modelGroupId), true);
    const group = await call('DELETE', `/compiled/model-group-edits/${modelGroupId}`);
    assert.equal(group.status, 200, errorMessage(group.body));
    assert.deepEqual(view(group.body).problems, []);
    assert.deepEqual(view(group.body).intent.sourceEdits, { [PRIMARY_CHAT]: { listed: false } });
    assert.deepEqual(view(group.body).intent.modelGroupEdits, { 'aa-fast': { listed: false } });
    assert.equal(persisted.length, 2);
    assert.deepEqual(audited.slice(-2).map(({ action, resource, changedFields }) => ({ action, resource, changedFields })), [sourceId, modelGroupId].map((id) => ({
      action: 'compiled_group.delete', resource: { type: 'public_exposure_group', id }, changedFields: ['adminConfiguration'],
    })));
    assert.equal((await call('DELETE', `/compiled/source-edits/${sourceId}`)).status, 404);
    assert.equal((await call('DELETE', `/compiled/model-group-edits/${modelGroupId}`)).status, 404);
  });
  it('authors an operator ModelGroup, addresses it, and serves its fallback', async () => {
    const openAi429 = upstream(429);
    const { call, chat, models, audited } = harness({ fetchImpl: openAi429.fetchImpl });
    const created = await call('PUT', '/compiled/model-groups/team', TEAM);
    assert.equal(created.status, 201, errorMessage(created.body));
    assert.equal(view(created.body).sources.find((source) => source.groupId === PRIMARY_CHAT)?.totalNativeAttemptCeiling, 1, 'an editor can show a ModelGroup\'s capacity');
    assert.deepEqual(view(created.body).modelGroups.find((group) => group.modelGroupId === 'team'),
      { modelGroupId: 'team', origin: 'operator', enabled: true, listed: true, addresses: [] });
    assert.equal((await call('PUT', '/compiled/model-groups/team', { ...TEAM, listed: false })).status, 200);
    assert.equal((await call('PUT', '/compiled/model-groups/team', TEAM)).status, 200);

    const addressed = await call('PATCH', '/compiled/addresses', point('team-fb', 'team'));
    assert.equal(addressed.status, 200, errorMessage(addressed.body));
    assert.deepEqual(view(addressed.body).modelGroups.find((group) => group.modelGroupId === 'team')!.addresses, [{ clientDialectId: CHAT, address: 'team-fb' }]);
    assert.ok((await models()).some((model) => model.id === 'team-fb'));

    const served = await chat('team-fb');
    assert.equal(served.status, 200, served.text);
    assert.match(served.text, /from anthropic/);
    assert.deepEqual(openAi429.calls.map((call) => call.split(' ')[0]), ['api.openai.com', 'api.anthropic.com'], 'the OpenAI member refused with 429, so the Anthropic one served');
    assert.deepEqual(
      ['x-tokedex-strategy', 'x-tokedex-model', 'x-tokedex-deployment', 'x-tokedex-fidelity-policy'].map((name) => served.headers.get(name)),
      ['model-group.ordered.v1', ANTHROPIC_WIRE_MODEL, 'anthropic-messages--fixture-anthropic-fallback-target--default', 'strict'],
    );

    assert.deepEqual(audited.map(({ action, resource }) => [action, resource?.id]), [
      ['compiled_group.create', 'team'], ['compiled_group.update', 'team'], ['compiled_group.update', 'team'],
      ['compiled_group.create', `${CHAT}/team-fb`],
    ]);
  });

  it('refuses to delete a ModelGroup an address still targets, then deletes it once none does', async () => {
    const { call, audited } = harness({ fetchImpl: upstream().fetchImpl });
    await call('PUT', '/compiled/model-groups/team', TEAM);
    await call('PATCH', '/compiled/addresses', point('team-fb', 'team'));
    const refused = await call('DELETE', '/compiled/model-groups/team');
    assert.equal(refused.status, 400);
    assert.match(errorMessage(refused.body), /ModelGroup "team" is still the target of "team-fb" on openai\.chat-completions/);
    assert.equal((await call('PATCH', '/compiled/addresses', point('team-fb', null))).status, 200);
    const deleted = await call('DELETE', '/compiled/model-groups/team');
    assert.equal(deleted.status, 200, errorMessage(deleted.body));
    assert.equal(view(deleted.body).intent.modelGroups, undefined, 'the last ModelGroup leaves no empty map behind');
    assert.equal((await call('DELETE', '/compiled/model-groups/team')).status, 404);
    assert.equal(audited.at(-1)?.action, 'compiled_group.delete');
  });


  it('records create then update for two concurrent writes of one new ModelGroup, and allows edits without a catalogue review lock', async () => {
    const { call, audited } = harness({ fetchImpl: upstream().fetchImpl });
    const results = await Promise.all([call('PUT', '/compiled/model-groups/team', TEAM), call('PUT', '/compiled/model-groups/team', { ...TEAM, listed: false })]);
    assert.deepEqual(results.map((result) => result.status), [201, 200]);
    assert.deepEqual(audited.map((descriptor) => descriptor.action), ['compiled_group.create', 'compiled_group.update']);

    const installed = reviewedFastAuthority();
    const pending = harness({
      installed,
      manage: installed,
      seed: (state) => createAdminAddressManager(installed).putModelGroup(state, 'team', TEAM),
    });
    for (const [method, path, body] of [
      ['PUT', '/compiled/model-groups/team', TEAM],
      ['DELETE', '/compiled/model-groups/team', undefined],
      ['PATCH', '/compiled/model-group-edits/fast-group', { listed: false }],
    ] as const) {
      const result = await pending.call(method, path, body);
      assert.equal(result.status, 200, `${method} ${path}: ${JSON.stringify(result.body)}`);
    }
    assert.equal(pending.persisted.length, 3);
  });


});

describe('compiled address edit preview', () => {
  const release = (clientDialectId: string, holder: string) => ({ clientDialectId, address: ANTHROPIC_MODEL, entry: { target: null, replaces: holder } });
  const both = [CHAT, RESPONSES].map((clientDialectId) => ({ clientDialectId, address: 'team-fb', entry: { target: { modelGroupId: 'team' }, replaces: null } }));
  const preview = async (call: ReturnType<typeof harness>['call'], changes: unknown[]) => {
    const result = await call('POST', '/compiled/addresses/preview', { changes });
    assert.equal(result.status, 200, errorMessage(result.body));
    return result.body as unknown as AdminGroupReach;
  };
  const isUnaddressed = (result: AdminGroupReach, groupId: string) => result.unaddressed.includes(groupId);

  it('A: a ModelGroup with no address keeps nothing serving', async () => {
    const { call } = harness();
    await call('PUT', '/compiled/model-groups/team', TEAM);
    const result = await preview(call, [release(CHAT, ANTHROPIC_CHAT)]);
    assert.deepEqual(result.memberOnly, []);
    assert.ok(isUnaddressed(result, ANTHROPIC_CHAT));
    assert.equal(isUnaddressed(result, TARGET_CHAT), false, 'a Group that keeps its own id is not listed');
  });






  it('still shows the Groups when the ceilings cannot be compiled, and says so once', async (t) => {
    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const installed = modelGroupAuthority();
    const { call } = harness({ manage: {
      ...installed,
      authoring: { ...installed.authoring, adapterRegistry: { ...(installed.authoring.adapterRegistry as Record<string, unknown>), pendingUpdate: true } },
    } });
    const first = view((await call('GET', '/compiled/addresses')).body);
    await call('GET', '/compiled/addresses');
    assert.ok(first.sources.length > 0);
    assert.equal(first.sources.some((source) => source.totalNativeAttemptCeiling !== undefined), false);
    const logged = warn.mock.calls.map((entry) => String(entry[0])).filter((line) => line.includes('admin_attempt_ceilings_unavailable'));
    assert.equal(logged.length, 1);
  });

  it('saves and audits nothing, and refuses what the edit refuses', async () => {
    const { call, audited, persisted } = harness();
    await call('PUT', '/compiled/model-groups/team', TEAM);
    await call('PATCH', '/compiled/addresses', { changes: both });
    const before = { audited: audited.length, persisted: persisted.length, view: (await call('GET', '/compiled/addresses')).body };
    await preview(call, [release(CHAT, ANTHROPIC_CHAT)]);
    const wrongHolder = { clientDialectId: CHAT, address: ANTHROPIC_MODEL, entry: { target: null, replaces: TARGET_CHAT } };
    const refused = await call('POST', '/compiled/addresses/preview', { changes: [wrongHolder] });
    const edit = await call('PATCH', '/compiled/addresses', { changes: [wrongHolder] });
    assert.equal(refused.status, 400);
    assert.deepEqual([refused.status, errorMessage(refused.body)], [edit.status, errorMessage(edit.body)]);
    assert.deepEqual({ audited: audited.length, persisted: persisted.length, view: (await call('GET', '/compiled/addresses')).body }, before);
  });
});

describe('router preview', () => {
  const QUALITY_REF = { modelGroupStrategyId: 'model-group.quality.v1', modelGroupStrategyVersion: '2.0.0' };
  const body = (members: ReadonlyArray<{ groupId: string; rankingVariantId?: string }>, strategy: unknown = { reviewed: QUALITY_REF }) => ({
    ...TEAM, strategy, maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['rate-limited'],
    members: members.map(({ groupId, rankingVariantId }) => ({ sourceGroupIds: { [CHAT]: groupId }, ...(rankingVariantId === undefined ? {} : { rankingVariantId }) })),
  });

  it('explains incompatible address projections before an unbound draft is saved', async () => {
    const { authoring } = modelGroupAuthority();
    const { revision: _revision, contentDigest: _digest, ...tenant } = authoring.tenantConfiguration as TenantConfiguration;
    const { revision: _registryRevision, contentDigest: _registryDigest, ...registry } = authoring.projectionContractRegistry as ProjectionContractRegistrySnapshot;
    const chat = registry.contracts.find((contract) => contract.clientDialectId === CHAT)!;
    const alternate = { ...chat, projectionContractId: 'gateway.openai-chat.strict.v5', trustedImplementationId: 'projection.gateway.openai-chat.strict.v5' };
    const projectionContractRegistry = sealArtifact('projection-contract-registry-snapshot.v1', { ...registry, contracts: [...registry.contracts, alternate] });
    const tenantConfiguration = sealArtifact('tenant-configuration.v1', { ...tenant, deploymentGroups: tenant.deploymentGroups.map((group) => group.groupId !== ANTHROPIC_CHAT ? group : {
      ...group, projectionContractRef: { projectionContractId: alternate.projectionContractId, projectionContractVersion: alternate.projectionContractVersion },
    }) });
    const installed = testAuthorityOver({ ...authoring, projectionContractRegistry, tenantConfiguration });
    const { call, audited, persisted } = harness({ installed });
    const draft = body([{ groupId: PRIMARY_CHAT }, { groupId: ANTHROPIC_CHAT }], { reviewed: ORDERED });

    const result = await call('POST', '/compiled/model-groups/preview', draft);

    assert.equal(result.status, 200, errorMessage(result.body));
    const inspected = dashboard.parseModelGroupPreview(result.body);
    assert.equal(inspected.addressProblem, `candidates on client dialect ${CHAT} do not share one projection contract`);
    assert.ok(inspected.explanation.members.every((member) => member.outcome === 'ranked'));
    assert.ok(inspected.readiness?.every((row) => row.pick === undefined));
    assert.deepEqual([audited.length, persisted.length], [0, 0]);
    assert.deepEqual((await call('POST', '/compiled/model-groups/preview', draft)).body, result.body, 'the temporary preview id is never exposed');
    assert.equal((await call('PUT', '/compiled/model-groups/mixed-draft', draft)).status, 201);
    const bind = await call('PATCH', '/compiled/addresses', point('mixed-draft', 'mixed-draft'));
    assert.equal(bind.status, 400);
    assert.ok(errorMessage(bind.body).endsWith(inspected.addressProblem), errorMessage(bind.body));
  });


  it('answers a draft no model qualifies for, which the save refuses', async () => {
    const { call } = harness();
    const draft = body([{ groupId: QUALITY_A }, { groupId: QUALITY_B, rankingVariantId: 'fixture-no-such-variant' }]);
    const result = await call('POST', '/compiled/model-groups/preview', draft);
    assert.equal(result.status, 200, errorMessage(result.body));
    assert.deepEqual(dashboard.parseModelGroupPreview(result.body).explanation.members.map((member) => [member.outcome, member.detail]),
      [['excluded', 'no-ranking-variant'], ['excluded', 'unknown-variant']]);
    assert.ok(dashboard.parseModelGroupPreview(result.body).readiness?.every((row) => row.pick === undefined));
    const saved = await call('PUT', '/compiled/model-groups/best', draft);
    assert.equal(saved.status, 400);
    assert.match(errorMessage(saved.body), /has no qualifying member/);
  });

  it('keeps a partial draft with no common format explainable without claiming a serving pick', async () => {
    const { call, audited, persisted } = harness();
    const draft = { ...TEAM, members: [
      { sourceGroupIds: { [CHAT]: PRIMARY_CHAT } },
      { sourceGroupIds: { [RESPONSES]: ANTHROPIC_RESPONSES } },
    ] };
    const result = await call('POST', '/compiled/model-groups/preview', draft);
    assert.equal(result.status, 200, errorMessage(result.body));
    const preview = dashboard.parseModelGroupPreview(result.body);
    assert.deepEqual(preview.explanation.members.map((member) => member.position), [1, 2]);
    assert.ok(preview.readiness?.every((row) => row.pick === undefined));
    assert.deepEqual([audited.length, persisted.length], [0, 0]);
  });

  it('inspects only formats every draft member can serve, even when another member has a ready binding there', async () => {
    const { call } = harness();
    const expected = createAdminConfiguration(modelGroupAuthority().authoring).compiled.deploymentGroups.find((group) => group.groupId === PRIMARY_CHAT)!.canonicalModelId;
    const draft = { ...TEAM, members: [
      { sourceGroupIds: { [CHAT]: PRIMARY_CHAT, [RESPONSES]: PRIMARY_RESPONSES } },
      { sourceGroupIds: { [CHAT]: ANTHROPIC_CHAT } },
    ] };
    const result = await call('POST', '/compiled/model-groups/preview', draft);
    assert.equal(result.status, 200, errorMessage(result.body));
    const preview = dashboard.parseModelGroupPreview(result.body);
    assert.equal(preview.readiness?.find((row) => row.clientDialectId === CHAT)?.pick, expected);
    assert.equal(preview.readiness?.find((row) => row.clientDialectId === RESPONSES)?.pick, undefined);
  });

  it('ranks In order by the list, and refuses what the save refuses with the same detail', async () => {
    const { call } = harness();
    const ordered = await call('POST', '/compiled/model-groups/preview', body([{ groupId: QUALITY_B }, { groupId: QUALITY_A }], { reviewed: ORDERED }));
    assert.equal(ordered.status, 200, errorMessage(ordered.body));
    assert.deepEqual(dashboard.parseModelGroupPreview(ordered.body).explanation.members.map((member) => member.position), [1, 2]);
    const cases: Array<[unknown, RegExp]> = [
      [body([{ groupId: QUALITY_A }, { groupId: QUALITY_A }]), /^ModelGroup: members 1 and 2 are both .+; list each model once$/],
      [body([{ groupId: 'retired-group' }]), /^ModelGroup: member 1 names "retired-group" on openai\.chat-completions, which is no reviewed Group on that client dialect$/],
      [body([{ groupId: QUALITY_A }], { operator: 'fixture-missing' }), /references unknown operator strategy "fixture-missing"/],
      [{ ...body([{ groupId: QUALITY_A }]), members: [] }, /ModelGroup members must list 1 to 16 members/],
    ];
    for (const [draft, message] of cases) {
      const result = await call('POST', '/compiled/model-groups/preview', draft);
      assert.equal(result.status, 400, JSON.stringify(result.body));
      assert.match(errorMessage(result.body), message);
    }
  });
});

describe('the dashboard client against the control routes', () => {
  const dashboardView = async (send: ReturnType<typeof harness>['send']) =>
    dashboard.parseCompiledAddresses((await send(dashboard.compiledAddressesRequest())).body);

  it('uses metric order with two simultaneously ready members, and flips the winner with facts or provider limits', async () => {
    const installed = modelGroupAuthority();
    const compiled = createAdminConfiguration(installed.authoring).compiled;
    const modelOf = (id: string) => compiled.deploymentGroups.find((group) => group.groupId === id)!.canonicalModelId;
    const first = modelOf(QUALITY_A), second = modelOf(TARGET_CHAT);
    const metadata = validateModelMetadataArtifact(MODEL_METADATA);
    for (const [strategy, flipped, denied, expected] of [
      ['ordered', false, false, first], ['cost', false, false, second],
      ['quality', false, false, first], ['quality', true, false, second], ['quality', false, true, second],
    ] as const) {
      const { revision: _revision, contentDigest: _digest, ...facts } = metadata;
      const endpointModel = new Map(compiled.deployments.map((deployment) => [deployment.endpointId, deployment.modelId]));
      const fixture = sealArtifact(MODEL_METADATA_DOMAIN, { ...facts,
        endpoints: facts.endpoints.map((endpoint) => {
          const model = endpointModel.get(endpoint.endpointId);
          if (model !== first && model !== second) return endpoint;
          const prices = { ...endpoint.prices, input: model === first ? '8' : '1', output: model === first ? '8' : '1' };
          return { ...endpoint, prices, schedule: endpoint.schedule.map((entry) => ({ ...entry, prices })) };
        }),
        models: facts.models.map((model) => ({ ...model,
        variants: model.variants.map((variant) => model.modelId !== first && model.modelId !== second ? variant : { ...variant,
          intelligenceIndex: { value: model.modelId === first ? 90 : flipped ? 100 : 30, estimated: false },
          costPerTask: { usd: model.modelId === first ? '0.8' : '0.02' },
        }),
      })) });
      const mock = upstream();
      const { call, chat, inventory } = harness({ installed: testAuthorityOver({ ...installed.authoring, modelMetadata: fixture }), fetchImpl: mock.fetchImpl });
      const draft = { ...TEAM, strategy: { reviewed: { ...ORDERED, modelGroupStrategyId: `model-group.${strategy}.v1` } }, members: [
        { sourceGroupIds: { [CHAT]: QUALITY_A }, rankingVariantId: 'high', ...(denied ? { providers: [] } : {}) },
        { sourceGroupIds: { [CHAT]: TARGET_CHAT }, rankingVariantId: 'medium' },
      ] };
      const previewed = await call('POST', '/compiled/model-groups/preview', draft);
      assert.equal(previewed.status, 200, errorMessage(previewed.body));
      const preview = dashboard.parseModelGroupPreview(previewed.body);
      assert.equal(preview.readiness?.[0]?.pick, expected, `${strategy}, flipped=${flipped}, denied=${denied}`);
      assert.equal(preview.readiness?.[0]?.candidates.filter((candidate) => candidate.available).length, denied ? 1 : 2);
      assert.equal(mock.calls.length, 0, 'inspection dispatches nothing');
      assert.equal((await call('PUT', '/compiled/model-groups/metric-pick', draft)).status, 201);
      assert.equal((await call('PATCH', '/compiled/addresses', point('house-metric', 'metric-pick'))).status, 200);
      const saved = dashboard.parseCompiledModelGroupInventory(await inventory()).find((row) => row.publicModelId === 'house-metric')!;
      assert.equal(saved.clientDialects[0]?.readiness?.pick, expected);
      const response = await chat('house-metric');
      assert.equal(response.status, 200, response.text);
      assert.equal(response.headers.get('x-tokedex-model'), expected === first ? 'fixture-anthropic-adaptive' : 'fixture-openai-responses-native');
      assert.equal(mock.calls.length, 1);
    }
  });

  it('preserves an unaddressable source identity when previewing an edited router', async () => {
    const installed = modelGroupAuthority();
    const { revision: _revision, contentDigest: _digest, ...tenant } = installed.authoring.tenantConfiguration as TenantConfiguration;
    const tenantConfiguration = sealArtifact('tenant-configuration.v1', { ...tenant,
      deploymentGroups: tenant.deploymentGroups.map((group) => group.groupId === PRIMARY_CHAT
        ? { ...group, addressable: false, discovery: { listed: false } } : group),
    });
    const authority = testAuthorityOver({ ...installed.authoring, tenantConfiguration });
    const compiled = createAdminConfiguration(authority.authoring).compiled;
    const expected = compiled.deploymentGroups.find((group) => group.groupId === PRIMARY_CHAT)!.canonicalModelId;
    const mock = upstream();
    const { call, chat, inventory } = harness({ installed: authority, fetchImpl: mock.fetchImpl });
    const draft = { ...TEAM, members: [{ sourceGroupIds: { [CHAT]: PRIMARY_CHAT } }, { sourceGroupIds: { [CHAT]: ANTHROPIC_CHAT } }] };
    assert.equal((await call('PUT', '/compiled/model-groups/unaddressable-pick', draft)).status, 201);
    assert.equal((await call('PATCH', '/compiled/addresses', point('house-unaddressable', 'unaddressable-pick'))).status, 200);
    const saved = dashboard.parseCompiledModelGroupInventory(await inventory()).find((row) => row.publicModelId === 'house-unaddressable')!;
    assert.deepEqual(saved.clientDialects[0]?.readiness?.candidates.map((candidate) => candidate.available), [true, true]);
    assert.equal(saved.clientDialects[0]?.readiness?.pick, expected);
    const served = await chat('house-unaddressable');
    assert.equal(served.status, 200, served.text);
    assert.equal(served.headers.get('x-tokedex-model'), 'fixture-openai-chat-none-tools');
    assert.equal(mock.calls.length, 1);
    const response = await call('POST', '/compiled/model-groups/preview', draft);
    assert.equal(response.status, 200, errorMessage(response.body));
    const preview = dashboard.parseModelGroupPreview(response.body);
    assert.equal(preview.readiness?.[0]?.pick, expected);
    assert.equal(preview.members[0]?.sourceGroupIds[CHAT], PRIMARY_CHAT);
    assert.equal(preview.members[0]?.publicModelIds[CHAT], undefined, 'an unaddressable source has no public copy identity');
    assert.deepEqual(preview.readiness?.[0]?.candidates.map((candidate) => candidate.available), [true, true]);
    assert.equal(mock.calls.length, 1, 'preview does not dispatch');
  });

  it('previews the member-only binding a new router will create after its source address was already repointed', async () => {
    const compiled = createAdminConfiguration(modelGroupAuthority().authoring).compiled;
    const expected = compiled.deploymentGroups.find((group) => group.groupId === ANTHROPIC_CHAT)!.canonicalModelId;
    const mock = upstream();
    const { call, chat, inventory, audited, persisted } = harness({ fetchImpl: mock.fetchImpl,
      env: testEnv({ ANTHROPIC_API_KEY: 'synthetic-preview-placeholder', TOKEDEX_OBSERVABILITY: '0' }),
    });
    const repointed = await call('PATCH', '/compiled/addresses', { changes: [{ clientDialectId: CHAT, address: ANTHROPIC_MODEL,
      entry: { target: { sourceGroupId: TARGET_CHAT }, replaces: ANTHROPIC_CHAT } }] });
    assert.equal(repointed.status, 200, errorMessage(repointed.body));
    assert.ok(view(repointed.body).serving.unaddressed.includes(ANTHROPIC_CHAT));
    const before = await inventory();
    const addressesBefore = (await call('GET', '/compiled/addresses')).body;
    const effects = [audited.length, persisted.length];
    const draft = { ...TEAM, members: [{ sourceGroupIds: { [CHAT]: ANTHROPIC_CHAT } }, { sourceGroupIds: { [CHAT]: QUALITY_A } }] };
    const response = await call('POST', '/compiled/model-groups/preview', draft);
    assert.equal(response.status, 200, errorMessage(response.body));
    const preview = dashboard.parseModelGroupPreview(response.body);
    assert.equal(Object.hasOwn(response.body, 'state'), false, 'temporary publication state never enters the response');
    assert.deepEqual((await call('POST', '/compiled/model-groups/preview', draft)).body, response.body, 'temporary addresses do not leak into preview identity');
    assert.deepEqual(await inventory(), before, 'preview leaves the live publication unchanged');
    assert.deepEqual((await call('GET', '/compiled/addresses')).body, addressesBefore, 'preview leaves saved intent unchanged');
    assert.deepEqual([audited.length, persisted.length], effects, 'preview neither persists nor audits');
    assert.equal(mock.calls.length, 0, 'preview makes no provider request');
    assert.equal(preview.readiness?.[0]?.pick, expected);
    assert.equal(preview.members[0]?.sourceGroupIds[CHAT], memberOnlyGroupId(ANTHROPIC_CHAT));
    assert.equal(preview.members[0]?.publicModelIds[CHAT], undefined, 'the old public id now serves another model');
    assert.ok(preview.members[1]?.publicModelIds[CHAT], 'the still-addressed member has a public copy identity');
    assert.deepEqual(preview.readiness?.[0]?.candidates.map((candidate) => candidate.available), [true, true]);
    assert.equal((await call('PUT', '/compiled/model-groups/new-source-pick', draft)).status, 201);
    assert.equal((await call('PATCH', '/compiled/addresses', point('house-new-source', 'new-source-pick'))).status, 200);
    const saved = dashboard.parseCompiledModelGroupInventory(await inventory()).find((row) => row.publicModelId === 'house-new-source')!;
    assert.equal(saved.clientDialects[0]?.readiness?.pick, expected);
    assert.deepEqual(saved.clientDialects[0]?.readiness?.candidates.map((candidate) => candidate.available), [true, true]);
    const served = await chat('house-new-source');
    assert.equal(served.status, 200, served.text);
    assert.equal(served.headers.get('x-tokedex-model'), ANTHROPIC_WIRE_MODEL);
    assert.deepEqual(mock.calls, [`api.anthropic.com ${ANTHROPIC_WIRE_MODEL}`]);
    const savedPreview = dashboard.parseModelGroupPreview((await call('POST', '/compiled/model-groups/preview', { modelGroupId: 'new-source-pick' })).body);
    assert.equal(savedPreview.members[0]?.publicModelIds[CHAT], undefined);
    assert.equal((await call('PATCH', '/compiled/addresses', { changes: [{ clientDialectId: CHAT, address: 'house-source-alias',
      entry: { target: { sourceGroupId: ANTHROPIC_CHAT }, replaces: null } }] })).status, 200);
    const addressed = dashboard.parseModelGroupPreview((await call('POST', '/compiled/model-groups/preview', { modelGroupId: 'new-source-pick' })).body);
    assert.equal(addressed.members[0]?.publicModelIds[CHAT], 'house-source-alias', 'copy the current alias, never the repointed reviewed name');
    const aliased = await chat(addressed.members[0]!.publicModelIds[CHAT]!);
    assert.equal(aliased.status, 200, aliased.text);
    assert.equal(aliased.headers.get('x-tokedex-model'), ANTHROPIC_WIRE_MODEL);
  });

  it('inspects the original source member-only binding after its address is repointed to an unavailable model', async () => {
    const compiled = createAdminConfiguration(modelGroupAuthority().authoring).compiled;
    const expected = compiled.deploymentGroups.find((group) => group.groupId === ANTHROPIC_CHAT)!.canonicalModelId;
    const mock = upstream();
    const { call, chat, inventory } = harness({ fetchImpl: mock.fetchImpl,
      env: testEnv({ ANTHROPIC_API_KEY: 'synthetic-preview-placeholder', TOKEDEX_OBSERVABILITY: '0' }),
    });
    const draft = { ...TEAM, members: [{ sourceGroupIds: { [CHAT]: ANTHROPIC_CHAT } }, { sourceGroupIds: { [CHAT]: QUALITY_A } }] };
    assert.equal((await call('PUT', '/compiled/model-groups/source-pick', draft)).status, 201);
    assert.equal((await call('PATCH', '/compiled/addresses', point('house-source', 'source-pick'))).status, 200);
    const repointed = await call('PATCH', '/compiled/addresses', { changes: [{ clientDialectId: CHAT, address: ANTHROPIC_MODEL,
      entry: { target: { sourceGroupId: TARGET_CHAT }, replaces: ANTHROPIC_CHAT } }] });
    assert.equal(repointed.status, 200, errorMessage(repointed.body));
    const response = await call('POST', '/compiled/model-groups/preview', { modelGroupId: 'source-pick' });
    assert.equal(response.status, 200, errorMessage(response.body));
    const preview = dashboard.parseModelGroupPreview(response.body);
    assert.equal(preview.members[0]?.sourceGroupIds[CHAT], memberOnlyGroupId(ANTHROPIC_CHAT));
    assert.equal(preview.readiness?.[0]?.pick, expected);
    assert.deepEqual(preview.readiness?.[0]?.candidates.map((candidate) => candidate.available), [true, true]);
    const saved = dashboard.parseCompiledModelGroupInventory(await inventory()).find((row) => row.publicModelId === 'house-source')!;
    assert.equal(saved.clientDialects[0]?.readiness?.pick, expected);
    const served = await chat('house-source');
    assert.equal(served.status, 200, served.text);
    assert.equal(served.headers.get('x-tokedex-model'), ANTHROPIC_WIRE_MODEL);
    assert.equal((await chat(ANTHROPIC_MODEL)).status, 404, 'the repointed OpenAI target has no credentials');
    assert.equal(mock.calls.length, 1);
  });


  it('predicts the actual engine dispatch with authored provider exclusions, without a provider call escaping the mock', async () => {
    for (const strategyId of ['model-group.ordered.v1', 'model-group.cost.v1', 'model-group.quality.v1']) {
      const mock = upstream();
      const { call, chat, inventory, audited, persisted } = harness({ fetchImpl: mock.fetchImpl });
      const draft = { ...TEAM, strategy: { reviewed: { ...ORDERED, modelGroupStrategyId: strategyId } },
        members: [{ sourceGroupIds: { [CHAT]: QUALITY_A }, providers: [] }, { sourceGroupIds: { [CHAT]: TARGET_CHAT }, rankingVariantId: 'medium' }],
      };
      const previewed = await call('POST', '/compiled/model-groups/preview', draft);
      assert.equal(previewed.status, 200, errorMessage(previewed.body));
      const preview = dashboard.parseModelGroupPreview(previewed.body);
      assert.deepEqual(preview.members.map((member) => member.providerAllowed), [false, true]);
      const picked = preview.explanation.members.find((member) => member.position === 1)?.model;
      assert.equal(picked, preview.members[1]!.modelId, strategyId);
      assert.deepEqual([audited.length, persisted.length, mock.calls.length], [0, 0, 0]);
      assert.equal((await call('PUT', '/compiled/model-groups/predicted', draft)).status, 201);
      assert.equal((await call('PATCH', '/compiled/addresses', point('house-predicted', 'predicted'))).status, 200);
      const saved = dashboard.parseModelGroupPreview((await call('POST', '/compiled/model-groups/preview', { modelGroupId: 'predicted' })).body);
      assert.deepEqual(saved.explanation, preview.explanation);
      const served = dashboard.parseCompiledModelGroupInventory(await inventory()).find((row) => row.publicModelId === 'house-predicted')!;
      assert.equal(served.clientDialects[0]?.strategyExplanation?.members.find((member) => member.position === 1)?.model, picked);
      const response = await chat('house-predicted');
      assert.equal(response.status, 200, response.text);
      assert.equal(mock.calls.length, 1);
      assert.ok(mock.calls[0]!.endsWith('fixture-openai-responses-native'), `${strategyId}: ${mock.calls[0]}`);
    }
  });

  it('previews a generated reviewed router by saved identity without an editable body or writes', async () => {
    const { call, audited, persisted } = harness({ installed: reviewedFastAuthority() });
    const response = await call('POST', '/compiled/model-groups/preview', { modelGroupId: 'fast-group' });
    assert.equal(response.status, 200, errorMessage(response.body));
    const preview = dashboard.parseModelGroupPreview(response.body);
    assert.ok(preview.members.length > 0);
    assert.deepEqual(preview.strategyTree, { strategy: { pipeline: [] }, facts: {} });
    assert.deepEqual([audited.length, persisted.length], [0, 0]);
    assert.equal((await call('POST', '/compiled/model-groups/preview', { modelGroupId: 'missing-router' })).status, 404);
  });

  it('toggles and re-saves an addressed quality ModelGroup without losing its ranking variants', async () => {
    const { call, send } = harness();
    const quality = {
      strategy: { reviewed: { modelGroupStrategyId: 'model-group.quality.v1', modelGroupStrategyVersion: '2.0.0' } },
      members: [
        { sourceGroupIds: { [CHAT]: 'openai-chat-fixture-anthropic-adaptive' }, rankingVariantId: 'high' },
        { sourceGroupIds: { [CHAT]: 'openai-chat-fixture-google-no-context-window' }, rankingVariantId: 'default' },
        { sourceGroupIds: { [CHAT]: TARGET_CHAT }, rankingVariantId: 'medium' },
      ],
      maxRequestNativeAttempts: 3, fallbackEligibleFailureClasses: ['rate-limited'], enabled: true, listed: true,
    };
    const created = await call('PUT', '/compiled/model-groups/best', quality);
    assert.equal(created.status, 201, errorMessage(created.body));
    const addressed = await call('PATCH', '/compiled/addresses', point('house-best', 'best'));
    assert.equal(addressed.status, 200, errorMessage(addressed.body));

    const body = (await dashboardView(send)).modelGroupBodies['best']!;
    for (const patch of [{ listed: false }, { enabled: false, listed: false }]) {
      const toggled = await send(dashboard.putCompiledModelGroupRequest('best', { ...body, ...patch }));
      assert.equal(toggled.status, 200, `${JSON.stringify(patch)}: ${errorMessage(toggled.body)}`);
    }
    const resaved = await send(dashboard.putCompiledModelGroupRequest('best', dashboard.modelGroupBody({
      strategy: body.strategy,
      members: body.members.map(dashboard.modelGroupFormMember),
      needsRankingVariant: true,
      failureClasses: body.fallbackEligibleFailureClasses, maxRequestNativeAttempts: 3, enabled: true, listed: true,
    })));
    assert.equal(resaved.status, 200, errorMessage(resaved.body));
    assert.deepEqual(view(resaved.body).intent.modelGroups?.['best']?.members, quality.members);
  });




});
