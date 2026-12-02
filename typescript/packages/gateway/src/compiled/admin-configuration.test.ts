import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { authoringDigest, createAdminConfiguration, narrowAdminConfiguration, narrowAdminSourceRouting, operatorRoutedGroups, takesProviderOrder, verifyAdminPublication, publicationBindingDigest } from './admin-configuration.js';
import type { CompiledGatewayAuthoring } from './authoring.js';
import { CompiledProviderConfigurationSchema, memberOnlyGroupId } from '@tokedex/provider-configuration';
import { compileProviderConfiguration } from '@tokedex/provider-configuration/compiler';
import { getInstalledRouterPlan } from '@tokedex/provider-runtime-assets/trusted-composition';
import { createInstalledCompiledGatewayAuthority } from './installed-authority.js';
import { testCatalogueInstalledAuthority as defaultTestAuthority } from './installed-authority.fixtures.js';

function installedAuthoring(): CompiledGatewayAuthoring {
  return structuredClone(defaultTestAuthority().authoring) as CompiledGatewayAuthoring;
}

describe('admin configuration', () => {
  it('compiles an operator provider order to the ordered strategy with its members in that order', () => {
    const installed = installedAuthoring();
    const baseline = createAdminConfiguration(installed).compiled;
    const providerOf = new Map(baseline.deployments.map((deployment) => [deployment.deploymentId, deployment.providerId]));
    const group = baseline.deploymentGroups.find((row) => row.enabled && row.addressable !== false
      && new Set(row.deploymentIds.map((id) => providerOf.get(id))).size >= 2);
    assert.ok(group, 'a Group on two or more providers');
    const providers = [...new Set(group.deploymentIds.map((id) => providerOf.get(id)!))];
    const last = providers[providers.length - 1]!;
    const ordered = createAdminConfiguration(installed, {
      sourceEdits: { [group.groupId]: { routing: { providerOrder: [last] } } }, addresses: {},
    }).compiled.deploymentGroups.find((row) => row.groupId === group.groupId)!;
    assert.equal(ordered.routingStrategy.routingStrategyId, 'routing.ordered.v1');
    // The named provider first; the rest keep their authored order after it.
    const order = [...new Set(ordered.deploymentIds.map((id) => providerOf.get(id)!))];
    assert.deepEqual(order, [last, ...providers.slice(0, -1)]);
    // Only the members move: the Group keeps the strategy version and attempt budget the catalogue sealed.
    assert.deepEqual(ordered.routingStrategy, group.routingStrategy);
    assert.deepEqual(ordered.routing, group.routing);
  });

  it('keeps the catalogue routing of a Group with one member whatever provider order is saved for it', () => {
    const installed = installedAuthoring();
    const group = createAdminConfiguration(installed).compiled.deploymentGroups.find((row) => row.enabled && row.addressable !== false && row.deploymentIds.length === 1);
    assert.ok(group, 'a Group with one member');
    // Only a catalogue that later left the Group one member, or a hand-written configuration, can hold such an order.
    const intent = { sourceEdits: { [group.groupId]: { routing: { providerOrder: ['fixture-provider'] } } }, addresses: {} };
    const compiled = createAdminConfiguration(installed, intent).compiled.deploymentGroups.find((row) => row.groupId === group.groupId)!;
    assert.deepEqual(compiled.routingStrategy, group.routingStrategy);
    assert.deepEqual(compiled.deploymentIds, group.deploymentIds);
    assert.deepEqual(operatorRoutedGroups(installed, intent), [], 'the catalogue, not the operator, set its routing');
  });

  it('takes a provider order only on a Group whose members span more than one provider', () => {
    const providerOf = (deploymentId: string): string | undefined => deploymentId.startsWith('fixture-unknown') ? undefined : deploymentId.split('--')[0];
    assert.equal(takesProviderOrder({ deploymentIds: ['fixture-alpha--one'] }, providerOf), false, 'one member');
    assert.equal(takesProviderOrder({ deploymentIds: ['fixture-alpha--one', 'fixture-alpha--two'] }, providerOf), false,
      'two deployments of one provider have no provider order to set');
    assert.equal(takesProviderOrder({ deploymentIds: ['fixture-alpha--one', 'fixture-unknown--one'] }, providerOf), false, 'a member of no known provider adds none');
    assert.equal(takesProviderOrder({ deploymentIds: ['fixture-alpha--one', 'fixture-alpha--two', 'fixture-beta--one'] }, providerOf), true);
  });

  it('refuses an operator routing that is not a distinct provider order', () => {
    assert.deepEqual(narrowAdminSourceRouting({ providerOrder: ['alpha', 'beta'] }), { providerOrder: ['alpha', 'beta'] });
    // A routing saved with a strategy beside its order is refused, not read as an order.
    for (const value of [{}, { strategy: 'ordered', providerOrder: ['alpha'] }, { providerOrder: ['alpha', 'alpha'] },
      { providerOrder: [] }, { providerOrder: ['Not An Id'] }, { order: ['alpha'] }, { providerOrder: Array.from({ length: 257 }, (_, index) => `provider-${index}`) }]) {
      assert.throws(() => narrowAdminSourceRouting(value), Error, JSON.stringify(value));
    }
    assert.throws(() => narrowAdminConfiguration({ schemaVersion: 'admin-configuration.v2', aliases: {
      sourceEdits: { 'fixture-group': { routing: { strategy: 'ordered', providerOrder: ['alpha'] } } }, addresses: {},
    } }), /unexpected field/u);
  });



  it('releases an ordinary address retained only by an installed router member', () => {
    const installed = createInstalledCompiledGatewayAuthority();
    const plan = getInstalledRouterPlan();
    const memberIds = new Set(plan.modelGroups.flatMap((router) => router.models.flatMap((member) => member.deploymentGroups.map(({ groupId }) => groupId))));
    const fallbackIds = new Set(plan.input.deploymentGroups.flatMap(({ routing }) => [
      ...routing.fallbackRules.flatMap((rule) => rule.fallbackGroupIds),
      ...(routing.capabilityRoutes ?? []).map(({ groupId }) => groupId),
    ]));
    const group = plan.input.deploymentGroups.find((row) => row.addressable !== false && memberIds.has(row.groupId) && !fallbackIds.has(row.groupId));
    assert.ok(group);
    const candidate = createAdminConfiguration(installed.authoring, { sourceEdits: {}, addresses: {
      [group.clientDialectId]: { [group.publicModelId]: { target: null, replaces: group.groupId } },
    } }, undefined, installed.memberRoots);
    const retained = candidate.compiled.deploymentGroups.find((row) => row.groupId === memberOnlyGroupId(group.groupId));
    assert.equal(retained?.addressable, false);
    assert.equal(retained.discovery.listed, false);
    assert.ok(!candidate.compiled.deploymentGroups.some((row) => row.groupId === group.groupId));
    assert.throws(() => compileProviderConfiguration(candidate.compiledAuthoring as Parameters<typeof compileProviderConfiguration>[0]), /Unreachable Deployment Group/);
    const admitted = installed.admit(candidate.compiled, candidate.compiledAuthoring);
    assert.equal(CompiledProviderConfigurationSchema.parse(admitted.input).contentDigest, candidate.compiled.contentDigest);
    assert.deepEqual(admitted.composition.admittedPlan?.detachedRouterReview, plan.detachedRouterReview);
  });

  it('derives a sealed address edit and verifies its exact generated output', () => {
    const installed = installedAuthoring();
    const created = createAdminConfiguration(installed, { sourceEdits: {}, addresses: { 'openai.responses': {
      'fixture/fixture-openai-chat-none-tools': { target: null, replaces: 'openai-fixture-openai-chat-none-tools-responses' },
      'team-primary': { target: { sourceGroupId: 'openai-fixture-openai-chat-none-tools-responses' }, replaces: null },
    } } });
    const primary = created.compiled.deploymentGroups.filter((group) => group.clientDialectId === 'openai.responses' && ['team-primary', 'fixture/fixture-openai-chat-none-tools'].includes(group.publicModelId));
    assert.deepEqual(primary.filter((group) => group.addressable !== false).map((group) => group.publicModelId), ['team-primary']);
    // aa/fast and aa/openai-fast still reach the released Group, through an instance with no address.
    assert.deepEqual(primary.filter((group) => group.addressable === false).map((group) => group.publicModelId), ['fixture/fixture-openai-chat-none-tools']);
    assert.equal(verifyAdminPublication(created.adminConfiguration, created.compiledAuthoring, installed), undefined);
  });

  it('verifies without changing publication and refuses a different installed baseline', () => {
    const installed = installedAuthoring();
    const created = createAdminConfiguration(installed);
    const accepted = created.adminConfiguration;
    const before = JSON.stringify(accepted);
    assert.equal(verifyAdminPublication(accepted, created.compiledAuthoring, installed), undefined);
    assert.equal(JSON.stringify(accepted), before);
    const different = createAdminConfiguration(installed, { sourceEdits: { 'openai-fixture-openai-responses-namespace-responses': { enabled: false } }, addresses: {} });
    assert.throws(() => verifyAdminPublication(accepted, created.compiledAuthoring, different.compiledAuthoring), /does not match publication baseline/);
  });

  it('rejects a rehashed output that does not derive from the saved intent on the same baseline', () => {
    const installed = installedAuthoring();
    const original = createAdminConfiguration(installed);
    const changed = createAdminConfiguration(installed, { sourceEdits: { 'openai-fixture-openai-responses-namespace-responses': { enabled: false } }, addresses: {} });
    const { bindingDigest: _binding, ...publication } = original.adminConfiguration.publication;
    const next = { ...publication, outputDigest: authoringDigest(changed.compiledAuthoring) };
    const tampered = { ...original.adminConfiguration, publication: { ...next,
      bindingDigest: publicationBindingDigest({ ...next, aliases: original.adminConfiguration.aliases }),
    } };
    // Individually sealed artifacts and a consistent checksum are insufficient.
    assert.doesNotThrow(() => verifyAdminPublication(tampered, changed.compiledAuthoring));
    assert.throws(() => verifyAdminPublication(tampered, changed.compiledAuthoring, installed), /same reviewed inputs/);
  });



  it('rejects withdrawn acceptance state and publication tampering', () => {
    const created = createAdminConfiguration(installedAuthoring());
    assert.throws(() => narrowAdminConfiguration({ ...created.adminConfiguration, publication: { ...created.adminConfiguration.publication, acceptedExposureIds: [] } }), /unexpected field/);
    assert.throws(() => verifyAdminPublication({ ...created.adminConfiguration, publication: { ...created.adminConfiguration.publication, outputDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' } }, created.compiledAuthoring), /binding digest/);
  });

});
