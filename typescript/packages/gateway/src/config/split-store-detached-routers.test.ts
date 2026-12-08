import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { memberOnlyGroupId, ModelGroupStrategyRegistrySnapshotSchema, sealArtifact, TenantConfigurationSchema } from '@tokedex/provider-configuration';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { CatalogueOutOfSync, createSplitConfigStore, detachedRouterPlanDigest } from './split-store.js';
import { storeRevisionIdentity, type StoreState } from './store-state.js';
import { testEnv } from '../test-env.fixtures.js';
import { compileStoredAuthoring } from '../compiled/authoring.js';
import { authoringDigest } from '../compiled/admin-configuration.js';
import { builtInRouterTestAuthority, testAuthorityOver } from '../compiled/installed-authority.fixtures.js';
import { runAdminCommand } from '../compiled/admin-command.js';
import type { Backends } from '../runtime/backends.js';
import { fixture } from './split-store.fixtures.js';

describe('saved ordinary address release remains readable in catalogue status and predecessor adoption', () => {
  const installed = builtInRouterTestAuthority();
  const plan = installed.authority.composition.admittedPlan!;
  const memberIds = new Set(installed.memberRoots!.members);
  const fallbackIds = new Set(plan.input.deploymentGroups.flatMap(({ routing }) => [
    ...routing.fallbackRules.flatMap((rule) => rule.fallbackGroupIds),
    ...(routing.capabilityRoutes ?? []).map(({ groupId }) => groupId),
  ]));
  const group = plan.input.deploymentGroups.find((row) => row.addressable !== false && memberIds.has(row.groupId) && !fallbackIds.has(row.groupId));
  assert.ok(group);
  const aliases = { sourceEdits: {}, addresses: { [group.clientDialectId]: {
    [group.publicModelId]: { target: null, replaces: group.groupId },
  } } };

  test('catalogue status is read-only', async (t) => {
    const f = await fixture(t, installed, aliases);
    const before = await f.raw.read();
    assert.throws(() => compileStoredAuthoring(f.state.compiledAuthoring), /Unreachable Deployment Group/);
    const status = JSON.parse(await runAdminCommand(['status'], { configStore: f.store } as unknown as Backends, f.env, installed));
    assert.deepEqual(status.disabled, []);
    assert.deepEqual(await f.raw.read(), before);
  });

  test('a known inline predecessor publishes its report and retains the release', async (t) => {
    const { revision: _revision, contentDigest: _digest, ...tenant } = TenantConfigurationSchema.parse(installed.authoring.tenantConfiguration);
    // Detached router programs are not reviewed registry entries, so the inline
    // predecessor names a reviewed strategy over the same members.
    const [reviewed] = ModelGroupStrategyRegistrySnapshotSchema.parse(installed.authoring.modelGroupStrategyRegistry).strategies;
    const modelGroups = plan.modelGroups.map(({ clientDialects: _dialects, strategySource: _source, modelGroupStrategy: _strategy, ...row }) => ({
      ...row, strategyRef: { modelGroupStrategyId: reviewed!.id, modelGroupStrategyVersion: reviewed!.version },
    }));
    const old = testAuthorityOver({ ...installed.authoring, tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, modelGroups }) });
    const f = await fixture(t, old, aliases);
    const before = await f.raw.read();
    const unlisted = createSplitConfigStore(f.raw, f.env, installed, () => {});
    await assert.rejects(unlisted.readAtStartup(({ persist }) => persist(), async () => []), CatalogueOutOfSync);
    assert.deepEqual(await f.raw.read(), before);
    const store = createSplitConfigStore(f.raw, f.env, { ...installed, cataloguePredecessors: {
      target: authoringDigest(installed.authoring), predecessors: [{ digest: authoringDigest(old.authoring) }],
    } }, () => {});
    const state = await store.readAtStartup(({ persist }) => persist(), async () => []);
    assert.ok(state);
    assert.deepEqual(state.catalogueReports?.map(({ source, target, disabled }) => ({ source, target, disabled })), [{
      source: authoringDigest(old.authoring), target: authoringDigest(installed.authoring), disabled: [],
    }]);
    assert.equal((await f.raw.read()).operator, before.operator);
    assert.deepEqual(state.adminConfiguration?.aliases, aliases);
    const compiled = compileStoredAuthoring(state.compiledAuthoring, installed.memberRoots);
    assert.equal(compiled.deploymentGroups.find(({ groupId }) => groupId === memberOnlyGroupId(group.groupId))?.addressable, false);
    assert.ok(!compiled.deploymentGroups.some(({ groupId }) => groupId === group.groupId));
  });
});

test('an unchanged stored catalogue reads as the installed admission, and one altered under the installed digest is refused', async (t) => {
  const installed = builtInRouterTestAuthority();
  const f = await fixture(t, installed);
  // A cold store, as each command's own process opens one.
  const read = () => createSplitConfigStore(f.raw, f.env, installed).read();
  const bytes = await readFile(f.cataloguePath, 'utf8');
  const stored = JSON.parse(bytes) as { digest: string; detachedPlanDigest: string; authoring: { tenantConfiguration: Record<string, unknown> & { deploymentGroups: { discovery: { listed: boolean } }[] } } };
  assert.equal(stored.digest, authoringDigest(installed.authoring));

  const unchanged = (await read())!;
  assert.deepEqual(unchanged, await f.store.read(), 'a cold read gives what the writing store reads');
  assert.deepEqual(unchanged.compiledAuthoring, installed.initialAdminConfiguration.compiledAuthoring);
  assert.deepEqual(unchanged.adminConfiguration, installed.initialAdminConfiguration.adminConfiguration);
  assert.equal(installed.resolve!(unchanged), installed.authority);
  assert.equal(stored.detachedPlanDigest, detachedRouterPlanDigest(installed.authority.composition.admittedPlan!.detachedRouterReview!));

  // Content altered while the document still advertises the installed digest, with and without its own seal repaired.
  const altered = structuredClone(stored);
  const group = altered.authoring.tenantConfiguration.deploymentGroups[0]!;
  group.discovery.listed = !group.discovery.listed;
  await writeFile(f.cataloguePath, JSON.stringify(altered));
  await assert.rejects(read(), /seal mismatch/);
  const { revision: _revision, contentDigest: _digest, ...tenant } = altered.authoring.tenantConfiguration;
  altered.authoring.tenantConfiguration = sealArtifact('tenant-configuration.v1', tenant as never) as never;
  await writeFile(f.cataloguePath, JSON.stringify(altered));
  await assert.rejects(read(), /seal mismatch/);

  // Under its own digest it is another catalogue, derived and admitted in full rather than taken for the installed one.
  altered.digest = authoringDigest(altered.authoring as never);
  await writeFile(f.cataloguePath, JSON.stringify(altered));
  const other = (await read())!;
  assert.deepEqual(other.catalogueAuthoring, altered.authoring);
  assert.notDeepEqual(other.compiledAuthoring, installed.initialAdminConfiguration.compiledAuthoring);
  assert.notEqual(installed.resolve!(other), installed.authority);

  await writeFile(f.cataloguePath, bytes);
  assert.deepEqual(await read(), unchanged);
});

test('an operator HTTP save that drops an installed router member is audited, answered, saved and served', async (t) => {
  const installed = builtInRouterTestAuthority();
  const f = await fixture(t, installed);
  const env = testEnv({ ANTHROPIC_API_KEY: 'synthetic-anthropic-placeholder', TOKEDEX_OBSERVABILITY: '0' });
  const initial = (await f.store.read())!;
  const plan = (state: StoreState) => installed.resolve!(state).composition.admittedPlan!;
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  const initialPlan = plan(initial);
  const routerIds = new Set(initialPlan.installedRouters.map(({ modelGroupId }) => modelGroupId));
  const routerRows = (admitted: ReturnType<typeof plan>) => admitted.modelGroups.filter(({ modelGroupId }) => routerIds.has(modelGroupId));
  const initialRouters = routerRows(initialPlan);
  // A reviewed Anthropic Messages source shared by every installed router. This environment
  // carries only Anthropic's key, so it serves the Group's Anthropic members; another host's
  // member has no credential here and stays unready.
  const member = installed.memberRoots!.members.find((id) => {
    const group = compiled.deploymentGroups.find(({ groupId }) => groupId === id);
    const members = group?.deploymentIds.map((deploymentId) => compiled.deployments.find((deployment) => deployment.deploymentId === deploymentId)!) ?? [];
    return group?.clientDialectId === 'anthropic.messages'
      && members.some((deployment) => deployment.providerApiOrigin === 'https://api.anthropic.com')
      && members.every((deployment) => deployment.providerApiOrigin === 'https://api.anthropic.com'
        || (deployment.credentialResolverRef.kind === 'environment' && env[deployment.credentialResolverRef.reference] === undefined))
      && initialRouters.every(({ models }) => models.some(({ deploymentGroups }) =>
        deploymentGroups.some(({ groupId }) => groupId === id || groupId === memberOnlyGroupId(id))));
  });
  assert.ok(member, 'the installed routers need a shared Anthropic Messages member');
  const publicModelId = compiled.deploymentGroups.find(({ groupId }) => groupId === member)!.publicModelId;
  const disabledBindings = new Set([member, memberOnlyGroupId(member)]);
  const expectedRouters = initialRouters.map(({ modelGroupId, models }) => ({
    modelGroupId,
    models: models.flatMap(({ modelId, deploymentGroups }) => {
      const bindings = deploymentGroups.filter(({ groupId }) => !disabledBindings.has(groupId));
      return bindings.length === 0 ? [] : [{ modelId, deploymentGroups: bindings }];
    }),
  }));
  // The HTTP diff reports whole-model membership. A model with another enabled
  // dialect stays in the pool even though the approved binding set changes.
  const removedModels = initialRouters.flatMap(({ modelGroupId, models }) => {
    const removed = models.filter(({ deploymentGroups }) => deploymentGroups.every(({ groupId }) => disabledBindings.has(groupId)))
      .map(({ modelId }) => modelId).sort();
    return removed.length === 0 ? [] : [{ modelGroupId, removed, added: [] }];
  }).sort((a, b) => a.modelGroupId.localeCompare(b.modelGroupId));

  const upstream: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    upstream.push(`${String(input instanceof Request ? input.url : input)} ${body.model}`);
    return Response.json({ id: 'msg_synthetic', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'pong' }],
      stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 1 } });
  };
  const { createCompiledGatewayController } = await import('../compiled/controller.js');
  const { createCompiledGatewayDepsFromStore } = await import('../compiled/from-store.js');
  const { createAdminAddressManager } = await import('../compiled/admin-addresses.js');
  const { createControlPlaneApp } = await import('../control-plane/router.js');
  const { testCredentialCustody } = await import('../control-plane/credential-custody.fixtures.js');
  const controller = createCompiledGatewayController(initial, {
    createDeps: (next) => createCompiledGatewayDepsFromStore({ state: next, baseEnv: env, authority: installed.resolve!(next), installed: installed.authority, fetchImpl }),
  });
  const { createMutationCoordinator } = await import('../control-plane/mutation-coordinator.js');
  const { validateControlEvent } = await import('@tokedex/gateway-dashboard/control-events');
  // The file journal validates every event it appends.
  const journalDir = join(f.path, '..', 'events');
  const coordinator = createMutationCoordinator({ journalDir, mode: 'local-required' });
  const app = createControlPlaneApp({ controller, env, masterKeyVerifier: initial.config.server.masterKeyVerifier!, custody: testCredentialCustody(), coordinator,
    persist: (next, options) => f.store.write(next, options), compiledAddresses: createAdminAddressManager(installed) });
  const messages = (model: string) => controller.fetch(new Request('http://gateway.test/v1/messages', {
    method: 'POST', headers: { authorization: 'Bearer synthetic-master', 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: 'user', content: 'ping' }] }),
  }));
  const served = await messages(publicModelId);
  assert.equal(served.status, 200, await served.text());

  const catalogueBytes = await readFile(f.cataloguePath, 'utf8');
  const previousDigest = (JSON.parse(catalogueBytes) as { detachedPlanDigest: string }).detachedPlanDigest;
  const response = await app.fetch(new Request(`http://gateway.test/compiled/source-edits/${member}`, {
    method: 'PATCH', headers: { authorization: 'Bearer synthetic-master', 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
  }));
  const body = await response.json() as { detachedPlanChange?: { previousDigest: string; candidateDigest: string; routers: unknown } };
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(await readFile(f.cataloguePath, 'utf8'), catalogueBytes);
  const candidateDigest = (JSON.parse(await readFile(f.path, 'utf8')) as { detachedPlanApproval: { planDigest: string } }).detachedPlanApproval.planDigest;
  assert.notEqual(candidateDigest, previousDigest);
  assert.deepEqual(body.detachedPlanChange, { previousDigest, candidateDigest, routers: removedModels });
  // The durable intent names both plans; its terminal joins the candidate plan.
  const events = (await Promise.all((await readdir(journalDir)).filter((name) => name.endsWith('.jsonl'))
    .map((name) => readFile(join(journalDir, name), 'utf8')))).join('\n').split('\n').filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, any>);
  const intent = events.find((event) => event.eventType === 'control.change.requested')!;
  const terminal = events.find((event) => event.eventType === 'control.change.completed')!;
  assert.equal(intent.correlation.correlationId, candidateDigest);
  assert.equal(intent.data.previousPlanDigest, previousDigest);
  assert.equal(terminal.data.outcome, 'committed');
  assert.equal(terminal.correlation.correlationId, candidateDigest);
  for (const event of [intent, terminal]) assert.deepEqual(validateControlEvent(event).errors, []);
  const schema = JSON.parse(await readFile(new URL('../../../../../conformance/schemas/ts-compiled/control-events/control-event.schema.json', import.meta.url), 'utf8'));
  const requested = JSON.stringify(schema).includes('previousPlanDigest')
    ? (function find(node: any): any { if (node === null || typeof node !== 'object') return undefined;
      if (node.properties?.idempotencyKeyHash !== undefined) return node;
      for (const child of Object.values(node)) { const found = find(child); if (found !== undefined) return found; } return undefined; })(schema)
    : undefined;
  assert.ok(requested, 'the compiled schema admits previousPlanDigest');
  assert.deepEqual(Object.keys(intent.data).filter((key) => !(key in requested.properties)), []);
  assert.match(intent.data.previousPlanDigest, new RegExp(requested.properties.previousPlanDigest.pattern, 'u'));

  // The saved settings and approved plan survive a restart, and the live gateway serves without the member.
  const restarted = (await createSplitConfigStore(f.raw, f.env, installed).readAtStartup())!;
  assert.equal(restarted.adminConfiguration!.aliases.sourceEdits[member]?.enabled, false);
  assert.equal(storeRevisionIdentity(restarted), intent.revisions.candidate);
  assert.deepEqual(routerRows(plan(restarted)).map(({ modelGroupId, models }) => ({
    modelGroupId,
    models: models.map(({ modelId, deploymentGroups }) => ({ modelId, deploymentGroups })),
  })), expectedRouters, 'each router retains only its surviving bindings');
  const calls = upstream.length;
  assert.notEqual((await messages(publicModelId)).status, 200, 'the disabled source no longer serves');
  assert.equal(upstream.length, calls);
  const sibling = compiled.deploymentGroups.find(({ groupId, clientDialectId }) => groupId !== member && clientDialectId === 'anthropic.messages'
    && installed.memberRoots!.members.includes(groupId) && compiled.deployments.some(({ deploymentId, providerApiOrigin }) =>
      deploymentId === compiled.deploymentGroups.find((row) => row.groupId === groupId)!.deploymentIds[0] && providerApiOrigin === 'https://api.anthropic.com'))!;
  const still = await messages(sibling.publicModelId);
  assert.equal(still.status, 200, await still.text());
  await coordinator.close();
});
