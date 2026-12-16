// A coding agent's setup for one inference key, from the control plane to
// the call it makes. Where a member fixed at max narrows a Group's shared
// efforts to max, a setup may default from what the other members share,
// but only through the key's own view: a key confined to the member fixed at
// max, or in a workspace that turns the others off, keeps max, and each
// key's setup effort is one its own calls are admitted at.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { BehaviorContractRegistrySnapshotSchema, TenantConfigurationSchema, sealArtifact } from '@tokedex/provider-configuration';
import { agentConnection, agentSetupModels } from '../../../../gateway-dashboard/src/agent-configs.js';
import { controlRequests, parseCatalogueModels, parseKeySetupEfforts, withKeySetupEfforts } from '../../../../gateway-dashboard/src/user-management/shared.js';
import { testCatalogue } from '../../../../provider-configuration/src/catalogue-file.fixtures.js';
import { testAuthorityOver, testCatalogueInstalledAuthority } from '../../compiled/installed-authority.fixtures.js';
import type { InstalledCompiledGatewayAuthority } from '../../compiled/installed-authority.js';
import type { AccessHarness } from '../control-plane.fixtures.js';
import { DAN, as, mint, ok, refusal, reviewThenApply, setUpNorthwind, workspacesHarness, type Northwind } from './workspaces.fixtures.js';

const DIALECT = 'openai.chat-completions';
const GROUP_DOMAIN = 'domain.fixture.setup-efforts.group.reasoning-effort.v1';

/**
 * The test catalogue's one Chat Group on two providers, with its DeepInfra
 * member fixed at max and its Fireworks member at low, high and max: they
 * share only max, and Fireworks alone offers a setup anything else.
 */
function fixedAtMaxAuthority(): { readonly installed: InstalledCompiledGatewayAuthority; readonly model: string; readonly fixed: string; readonly other: string } {
  const catalogue = testCatalogue();
  const original = testCatalogueInstalledAuthority().authoring;
  const { revision: _tenantRevision, contentDigest: _tenantDigest, ...tenant } = TenantConfigurationSchema.parse(original.tenantConfiguration);
  const { revision: _revision, contentDigest: _digest, ...registry } = BehaviorContractRegistrySnapshotSchema.parse(original.behaviorContractRegistry);
  const providerOf = (deploymentId: string) => catalogue.compiled.deployments.find((deployment) => deployment.deploymentId === deploymentId)!.providerId;
  const group = tenant.deploymentGroups.find((candidate) => candidate.clientDialectId === DIALECT && new Set(candidate.deploymentIds.map(providerOf)).size === 2)!;
  const memberDomain = (deploymentId: string) => tenant.deployments.find((deployment) => deployment.deploymentId === deploymentId)!.behaviorSelections
    .flatMap((selection) => selection.bindings).flatMap((binding) => binding.parameterBindings)
    .find((binding) => binding.parameterId === 'reasoning.effort')!.parameterDomainId;
  const groupDomain = group.behaviorSelections.flatMap((binding) => binding.parameterBindings).find((binding) => binding.parameterId === 'reasoning.effort')!.parameterDomainId;
  const fixed = group.deploymentIds.find((id) => providerOf(id) === 'deepinfra')!;
  const other = group.deploymentIds.find((id) => providerOf(id) === 'fireworks')!;
  // Each member's own domain, and any other domain of its provider's (its model's), so none is wider than another.
  const valuesOf = (domainId: string) => domainId === memberDomain(fixed) || domainId.includes(`.${providerOf(fixed)}.`) ? ['max']
    : domainId === memberDomain(other) || domainId.includes(`.${providerOf(other)}.`) ? ['low', 'high', 'max'] : undefined;
  const authoring = {
    ...original,
    tenantConfiguration: sealArtifact('tenant-configuration.v1', {
      ...tenant,
      deploymentGroups: tenant.deploymentGroups.map((candidate) => candidate.groupId !== group.groupId ? candidate : {
        ...candidate,
        behaviorSelections: candidate.behaviorSelections.map((binding) => ({ ...binding,
          parameterBindings: binding.parameterBindings.map((parameter) => parameter.parameterDomainId === groupDomain ? { ...parameter, parameterDomainId: GROUP_DOMAIN } : parameter),
        })),
      }),
    }),
    behaviorContractRegistry: sealArtifact('behavior-contract-registry-snapshot.v1', {
      ...registry,
      parameterDomains: [
        ...registry.parameterDomains.map((domain) => {
          const values = domain.parameterId === 'reasoning.effort' ? valuesOf(domain.parameterDomainId) : undefined;
          return values === undefined ? domain : { ...domain, domain: { kind: 'enum' as const, values } };
        }),
        { ...registry.parameterDomains.find((domain) => domain.parameterDomainId === groupDomain)!, parameterDomainId: GROUP_DOMAIN, domain: { kind: 'enum' as const, values: ['low', 'high', 'max'] } },
      ],
    }),
  };
  return { installed: testAuthorityOver(authoring), model: group.publicModelId, fixed: providerOf(fixed), other: providerOf(other) };
}

describe('a key\'s coding-agent setup effort, where a member fixed at max narrows the shared efforts', () => {
  const { installed, model, fixed, other } = fixedAtMaxAuthority();
  let harness: AccessHarness;
  let nw: Northwind;

  beforeEach(async () => {
    harness = await workspacesHarness({ record: true, installed, providerEnv: { FIREWORKS_API_KEY: 'synthetic-fireworks-key', DEEPINFRA_API_KEY: 'synthetic-deepinfra-key' } });
    nw = await setUpNorthwind(harness);
  });

  afterEach(async () => {
    await harness.close();
  });

  /** The effort the key's Connect tab sets up a Chat Completions agent with, as the dashboard reads the control plane. */
  async function setupEffort(keyId: string): Promise<string | undefined> {
    const rows = parseCatalogueModels(await ok(await nw.priya.get(controlRequests.catalogueModels().url)));
    const efforts = parseKeySetupEfforts(await ok(await nw.priya.get(controlRequests.keySetupEfforts(keyId).url)));
    const catalogue = withKeySetupEfforts(rows, efforts);
    return agentConnection('opencode', { models: agentSetupModels('opencode', catalogue, [model]), catalogue }).effort;
  }

  async function call(token: string, effort: string): Promise<Response> {
    return harness.request('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, reasoning_effort: effort, messages: [{ role: 'user', content: 'hi' }] }),
    });
  }

  it('defaults an unrestricted key from the other members, and a key that reaches only the member fixed at max to max, each admitted', async () => {
    const owner = { kind: 'service', workspaceId: nw.support };
    const profile = parseCatalogueModels(await ok(await nw.priya.get(controlRequests.catalogueModels().url))).find((row) => row.id === model)!.clientProfiles![DIALECT]!;
    assert.deepEqual([profile.sharedReasoningEfforts, profile.setupReasoningEfforts], [['max'], undefined], 'the catalogue alone keeps the shared efforts');

    const unrestricted = await mint(nw.priya, { name: 'unrestricted', owner });
    const confined = await mint(nw.priya, { name: 'confined', allowedProviders: [fixed], owner });
    assert.equal(await setupEffort(unrestricted.id), 'high');
    assert.equal(await setupEffort(confined.id), 'max');
    // A key that may not call the model gets no setup efforts for it.
    const elsewhere = harness.catalogue()!.models.find((row) => row.id !== model && row.kind === 'group')!.id;
    const otherModel = await mint(nw.priya, { name: 'other-model', allowedModels: [elsewhere], owner });
    const allowed = parseKeySetupEfforts(await ok(await nw.priya.get(controlRequests.keySetupEfforts(otherModel.id).url)));
    assert.ok(allowed.every((row) => row.id === elsewhere && row.setupReasoningEfforts === undefined));
    assert.equal(allowed.find((row) => row.clientDialect === 'openai.responses')?.codexSearch, 'disabled');
    const reached = await call(unrestricted.token, 'high');
    assert.equal(reached.status, 200, await reached.clone().text());
    assert.equal(reached.headers.get('x-tokedex-provider'), other);
    const confinedMax = await call(confined.token, 'max');
    assert.equal(confinedMax.status, 200, await confinedMax.clone().text());
    assert.equal(confinedMax.headers.get('x-tokedex-provider'), fixed);
    assert.notEqual((await call(confined.token, 'high')).status, 200, 'the unrestricted setup\'s effort is refused to the confined key');

    // A workspace that turns the other provider off: its keys reach only the member fixed at max.
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy/provider-access${query}`, { providerId: other, workspaces: [nw.search], ...extra }));
    const excluded = await mint(nw.priya, { name: 'excluded', owner });
    assert.equal(await setupEffort(excluded.id), 'max');
    assert.equal(await setupEffort(unrestricted.id), 'max', 'read again, a key\'s setup follows its workspace');
    const excludedMax = await call(excluded.token, 'max');
    assert.equal(excludedMax.status, 200, await excludedMax.clone().text());
    assert.notEqual((await call(excluded.token, 'high')).status, 200);
  });

  it('answers a caller who cannot read the key as for a key that does not exist', async () => {
    const key = await mint(nw.priya, { name: 'support-only', owner: { kind: 'service', workspaceId: nw.support } });
    const dan = await as(harness, DAN);
    const hidden = await refusal(await dan.get(controlRequests.keySetupEfforts(key.id).url));
    const missing = await refusal(await dan.get(controlRequests.keySetupEfforts(`${key.id.slice(0, -4)}ZZZZ`).url));
    assert.deepEqual([hidden.status, hidden.code], [404, 'not_found']);
    assert.deepEqual([hidden.status, hidden.code], [missing.status, missing.code]);
    assert.doesNotMatch(JSON.stringify(hidden.body), /max|high|setup/u);
  });
});
