import { memberSlice, singleWireOperation } from './group-operations.js';
import { compileFixtureProviderConfiguration as compileProviderConfiguration, validateFixtureCompiled as validateCompiledProviderConfiguration } from './compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, test } from 'vitest';


import {
  CatalogueArtifactSchema,
  CompiledDeploymentSchema,
  ProjectionContractRegistrySnapshotSchema,
  AdapterOperationContractSchema,
  CompiledDegradationDecisionSchema,
  DegradationRuleSchema,
  CompiledOperationContractSchema,
  CompiledGroupOperationSchema,
  type CatalogueArtifact,
  TenantConfigurationSchema,
  DeploymentGroupSchema,
  RoutingStrategySchema,
  assertArtifactDigest,
  assertSecretFreeArtifact,
  canonicalJson,
  ModelGroupError,
  sealArtifact,
  validateCatalogueGraph,
} from './index.js';
import { NativeBlockSchema } from './native-registry/registry.js';
import type { AdapterRegistrySnapshot } from './schemas.js';
import {
  fixtureAdapterRegistry,
  fixtureBehaviorContractRegistry,
  fixtureCatalogue,
  fixtureProjectionContractRegistry,
  fixtureRoutingStrategyRegistry,
  fixtureTenant,
} from './provider-configuration.fixtures.js';
import { assertDeploymentFallbackTargets } from './fallback-targets.js';
import { providerManagedFallbackAuthority, PROVIDER_MANAGED_NAMED_FALLBACK, PROVIDER_MANAGED_DEFAULT_FALLBACK, SHARED_FALLBACK_TARGET_PARAMETERS } from './provider-managed-fallback.js';
import { testFallbackFixture, compileFallbackFixture, twoMemberFallbackFixture, fallbackModelId, FALLBACK_NAMED_ID, FALLBACK_DEFAULT_ID, FALLBACK_CEILING_DOMAIN, FALLBACK_GROUP_ID } from './provider-managed-fallback.fixtures.js';
import { testArtifact, testCatalogue } from './catalogue-file.fixtures.js';
import { encodeCompiledSection, hydrateCompiledSection } from './catalogue-file.js';
import { selectGroup, traits } from './catalogue-traits.fixtures.js';
import type { ProjectionContractRegistrySnapshot } from './schemas.js';
import type { MessagesNativeBlock } from './native-registry/anthropic-messages.js';

for (const field of ['maxOutputTokens', 'contextWindowTokens'] as const) {
  test(`same and cross-Endpoint siblings preserve divergent ${field}`, () => {
    const input = testFallbackFixture();
    const group = input.tenantConfiguration.deploymentGroups.find((entry) => entry.groupId === 'fixture-multi-host-chat')!;
    // The member the Group's image input comes from, so the Group of it and its sibling keeps that behavior.
    const first = input.tenantConfiguration.deployments.find((entry) => group.deploymentIds.includes(entry.deploymentId)
      && entry.behaviorSelections.some((selection) => selection.bindings.some((binding) => binding.behaviorContractId === 'behavior.chat.image-input.v1')))!;
    const sibling = { ...structuredClone(first), deploymentId: 'fixture-limit-sibling', limits: { ...first.limits, [field]: 12345 } };
    input.tenantConfiguration.deployments.push(sibling);
    const crossId = group.deploymentIds.find((id) => id !== first.deploymentId)!;
    group.deploymentIds = [first.deploymentId, sibling.deploymentId];
    const compiled = compileFallbackFixture(input);
    assert.doesNotThrow(() => validateCompiledProviderConfiguration(compiled));
    group.deploymentIds.push(crossId);
    assert.doesNotThrow(() => compileFallbackFixture(input));
    const compiledGroup = compiled.deploymentGroups.find((entry) => entry.groupId === group.groupId)!;
    compiledGroup.deploymentIds.push(crossId);
    const cross = compiled.deployments.find((entry) => entry.deploymentId === crossId)!;
    const compiledFirst = compiled.deployments.find((entry) => entry.deploymentId === first.deploymentId)!;
    cross.limits[field] = compiledFirst.limits[field];
    const { revision: _revision, contentDigest: _digest, ...body } = compiled;
    assert.doesNotThrow(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body)));
  });
  for (const values of [[16000, 32000], [32000, 16000], [16000, undefined], [undefined, 16000], [16000, 16000], [undefined, undefined]] as const) {
    test(`Group ${field} preserves known and unknown member limits: ${String(values)}`, () => {
      const input = testFallbackFixture();
      const group = input.tenantConfiguration.deploymentGroups.find((entry) => entry.groupId === 'fixture-multi-host-chat')!;
      delete input.tenantConfiguration.modelGroups;
      for (const other of input.tenantConfiguration.deploymentGroups) {
        if (other !== group) {
          other.deploymentIds = other.deploymentIds.slice(0, 1);
          other.routing.maxTotalNativeAttempts = 1;
        }
      }
      for (const [index, id] of group.deploymentIds.entries()) {
        const deployment = input.tenantConfiguration.deployments.find((entry) => entry.deploymentId === id)!;
        const endpoint = input.catalogue.endpoints.find((entry) => entry.endpointId === deployment.endpointId)!;
        delete deployment.limits[field];
        if (values[index] === undefined) delete endpoint[field];
        else endpoint[field] = values[index];
      }
      const baseline = testArtifact('compiled.v1.json') as ReturnType<typeof compileProviderConfiguration>;
      delete baseline.modelGroups;
      delete baseline.modelGroupStrategies;
      delete baseline.revisionInputs.modelGroupStrategyRegistryDigest;
      for (const other of baseline.deploymentGroups) {
        if (other.groupId !== group.groupId) {
          other.deploymentIds = other.deploymentIds.slice(0, 1);
          other.routing.maxTotalNativeAttempts = 1;
          other.totalNativeAttemptCeiling = 1;
        }
      }
      baseline.deployments.forEach((deployment) => {
        const index = group.deploymentIds.indexOf(deployment.deploymentId);
        if (index < 0) return;
        if (values[index] === undefined) delete deployment.limits[field];
        else deployment.limits[field] = values[index];
      });
      const { revision: _revision, contentDigest: _digest, ...body } = baseline;
      const validate = () => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body));
      assert.doesNotThrow(() => compileFallbackFixture(input));
      assert.doesNotThrow(validate);
    });
  }
}

for (const field of ['operationId', 'replayRetentionMs'] as const) {
  test(`second member ${field} violates an earlier public invariant`, () => {
    const input = testFallbackFixture();
    const group = input.tenantConfiguration.deploymentGroups.find((entry) => entry.groupId === 'fixture-multi-host-chat')!;
    input.tenantConfiguration.deploymentGroups = [group, ...input.tenantConfiguration.deploymentGroups.filter((entry) => entry !== group)];
    const second = input.tenantConfiguration.deployments.find((entry) => entry.deploymentId === group.deploymentIds[1])!;
    const endpoint = input.catalogue.endpoints.find((entry) => entry.endpointId === second.endpointId)!;
    const api = input.catalogue.providerApis.find((entry) => entry.providerApiId === endpoint.providerApiId)!;
    const manifest = input.adapterRegistry.manifests.find((entry) => entry.adapterId === api.adapterManifestRef.adapterId)!;
    const operation = manifest.operations.find((entry) => entry.operationId === group.operationId)!;
    const compiled = compileFallbackFixture(input);
    const selected = compiled.deployments.find((entry) => entry.deploymentId === second.deploymentId)!.operations.find((entry) => entry.operationId === group.operationId)!;
    if (field === 'operationId') {
      operation.operationId = 'fixture.unavailable.v1';
      selected.operationId = 'fixture.unavailable.v1';
      assert.throws(() => compileFallbackFixture(input), { message: `Adapter ${manifest.adapterId}@${manifest.adapterVersion} behavior contract ${operation.behaviorCeiling[0]!.behaviorContractId} has the wrong semantic operation` });
    } else {
      operation.replayRetentionMs = 1;
      selected.replayRetentionMs = 1;
      assert.throws(() => compileFallbackFixture(input), { message: `Adapter ${manifest.adapterId}@${manifest.adapterVersion} operation ${group.operationId} assigns replay retention to an unreviewed replay contract` });
    }
    const { revision: _revision, contentDigest: _digest, ...body } = compiled;
    assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body)), {
      message: field === 'operationId' ? `Deployment ${second.deploymentId} upstream (${endpoint.providerApiId}, ${endpoint.upstreamModelId}) does not own operation fixture.unavailable.v1 classified Chat control witness; install a package that declares it`
        : `Compiled ${second.deploymentId} operation ${group.operationId} assigns replay retention to an unreviewed replay contract`,
    });
  });
}

for (const field of ['nativeOperationId', 'requestContractId', 'responseContractId',
  'streamContractId', 'replayContractId', 'errorContractId', 'continuationDomainId', 'continuationPolicyId'] as const) {
  test(`second Group member differs only in ${field}`, () => {
    const input = testFallbackFixture();
    const group = input.tenantConfiguration.deploymentGroups.find((entry) => entry.groupId === 'fixture-multi-host-chat')!;
    input.tenantConfiguration.deploymentGroups = [group, ...input.tenantConfiguration.deploymentGroups.filter((entry) => entry !== group)];
    const second = input.tenantConfiguration.deployments.find((entry) => entry.deploymentId === group.deploymentIds[1])!;
    const endpoint = input.catalogue.endpoints.find((entry) => entry.endpointId === second.endpointId)!;
    const api = input.catalogue.providerApis.find((entry) => entry.providerApiId === endpoint.providerApiId)!;
    const manifest = input.adapterRegistry.manifests.find((entry) => entry.adapterId === api.adapterManifestRef.adapterId)!;
    const operation = manifest.operations.find((entry) => entry.operationId === group.operationId)!;
    const baseline = compileFallbackFixture(input);
    const selected = baseline.deployments.find((entry) => entry.deploymentId === second.deploymentId)!.operations.find((entry) => entry.operationId === group.operationId)!;
    {
      const value = 'fixture.incompatible.v1';
      selected[field] = value;
      if (field === 'nativeOperationId') {
        operation.nativeOperationIds.push(value);
        endpoint.routes.find((entry) => entry.operationId === group.operationId)!.nativeOperationId = value;
      } else if (field === 'continuationDomainId' || field === 'continuationPolicyId') {
        operation[field === 'continuationDomainId' ? 'continuationDomainIds' : 'continuationPolicyIds'].push(value);
        second.continuationPolicies.find((entry) => entry.operationId === group.operationId)![field] = value;
      } else operation[field] = value;
    }
    const error = { message: `Public exposure Group ${group.groupId} mixes incompatible ${field}` };
    assert.throws(() => compileFallbackFixture(input), error);
    baseline.deploymentGroups.sort((left, right) => left.groupId === group.groupId ? -1 : right.groupId === group.groupId ? 1 : 0);
    const { revision: _revision, contentDigest: _digest, ...body } = baseline;
    assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body)), field === 'nativeOperationId'
      ? { message: `Deployment ${second.deploymentId} upstream (${endpoint.providerApiId}, ${endpoint.upstreamModelId}) does not own operation ${group.operationId}/${selected.nativeOperationId}; install a package that declares it` }
      : error);
  });
}

test('members on two provider dialects compile to two slices, each with its own members\' behavior', () => {
  const input = testFallbackFixture();
  const group = input.tenantConfiguration.deploymentGroups.find((entry) => entry.groupId === 'fixture-multi-host-chat')!;
  const second = input.tenantConfiguration.deployments.find((entry) => entry.deploymentId === group.deploymentIds[1])!;
  const endpoint = input.catalogue.endpoints.find((entry) => entry.endpointId === second.endpointId)!;
  const api = input.catalogue.providerApis.find((entry) => entry.providerApiId === endpoint.providerApiId)!;
  const manifest = input.adapterRegistry.manifests.find((entry) => entry.adapterId === api.adapterManifestRef.adapterId)!;
  manifest.operations.find((entry) => entry.operationId === group.operationId)!.providerDialectId = 'fixture.second-dialect.v1';
  const imageInput = 'behavior.chat.image-input.v1';

  const compiled = compileFallbackFixture(input);
  validateCompiledProviderConfiguration(compiled);
  const mixed = compiled.deploymentGroups.find((entry) => entry.groupId === group.groupId)!;
  const slices = mixed.deploymentIds.map((id) => memberSlice(mixed, compiled.deployments.find((entry) => entry.deploymentId === id)!));
  const binds = (slice: typeof slices[number]) => slice.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === imageInput);
  assert.equal(mixed.operations.length, 2);
  assert.equal(slices[1]!.providerDialectId, 'fixture.second-dialect.v1');
  assert.notEqual(slices[0], slices[1]);
  assert.deepEqual([slices[0], slices[1]].map((slice) => binds(slice!)), [false, true]);
  assert.ok(mixed.capabilities.includes('input.image'));

  const { revision: _revision, contentDigest: _digest, ...body } = compiled;
  for (const operations of [[...mixed.operations].reverse(), [mixed.operations[0]!]]) {
    assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
      ...body, deploymentGroups: body.deploymentGroups.map((entry) => entry === mixed ? { ...mixed, operations } : entry),
    })), { message: `Compiled Deployment Group ${group.groupId} operation tuple is not derived from its members` });
  }
});

for (const reverse of [false, true]) for (const variant of ['subset', 'different-defaults', 'empty', 'strict', 'carrier', 'permission-only', 'second-carrier', 'eligibility-conflict'] as const) {
  test(`Group fidelity meet is member-order independent: ${variant}, reverse=${reverse}`, () => {
    const input = testFallbackFixture();
    const group = input.tenantConfiguration.deploymentGroups.find((entry) => entry.groupId === 'fixture-multi-host-chat')!;
    group.clientDialectId = 'openai.responses';
    const projection = input.projectionContractRegistry.contracts.find((entry) => entry.clientDialectId === group.clientDialectId)!;
    group.projectionContractRef = { projectionContractId: projection.projectionContractId, projectionContractVersion: projection.projectionContractVersion };
    group.targetOperationId = group.operationId;
    group.operationId = projection.semanticOperationId;
    delete input.tenantConfiguration.modelGroups;
    input.tenantConfiguration.deploymentGroups = [group];
    const members = group.deploymentIds.map((id) => input.tenantConfiguration.deployments.find((entry) => entry.deploymentId === id)!);
    input.tenantConfiguration.deployments = members;
    const policy = input.tenantConfiguration.fidelityPolicies.find((entry) => entry.policyId === members[1]!.fidelityPolicyId)!;
    assert.ok(policy.mode === 'best_effort');
    const approval = policy.operationApprovals.find((entry) => entry.clientDialectId === group.clientDialectId)!;
    const lostId = approval.approvedDegradationIds[0]!;
    if (variant === 'subset') approval.approvedDegradationIds = approval.approvedDegradationIds.slice(1);
    if (variant === 'empty') policy.operationApprovals = policy.operationApprovals.filter((entry) => entry !== approval);
    if (variant === 'different-defaults') policy.defaultMode = 'strict';
    if (variant === 'permission-only') {
      for (const manifest of input.adapterRegistry.manifests) for (const operation of manifest.operations) {
        for (const rule of operation.degradationRules) rule.defaultEligible = false;
      }
    }
    if (variant === 'carrier') {
      const endpoint = input.catalogue.endpoints.find((entry) => entry.endpointId === members[1]!.endpointId)!;
      const api = input.catalogue.providerApis.find((entry) => entry.providerApiId === endpoint.providerApiId)!;
      const operation = input.adapterRegistry.manifests.find((entry) => entry.adapterId === api.adapterManifestRef.adapterId)!.operations[0]!;
      operation.reportCarriers.push({ ...operation.reportCarriers.find((entry) => entry.clientDialectId === group.clientDialectId)!, reportCarrierId: 'fixture-alternate-report' });
      approval.reportCarrierId = 'fixture-alternate-report';
    }
    const memberManifest = (index: number) => {
      const endpoint = input.catalogue.endpoints.find((entry) => entry.endpointId === members[index]!.endpointId)!;
      const api = input.catalogue.providerApis.find((entry) => entry.providerApiId === endpoint.providerApiId)!;
      return input.adapterRegistry.manifests.find((entry) => entry.adapterId === api.adapterManifestRef.adapterId)!;
    };
    if (variant === 'second-carrier' || variant === 'eligibility-conflict') assert.notEqual(memberManifest(0), memberManifest(1), 'the members need their own adapters');
    if (variant === 'second-carrier') {
      // Only the second member's adapter declares a carrier the projection admits.
      const operation = memberManifest(1).operations[0]!;
      operation.reportCarriers.push({ ...operation.reportCarriers.find((entry) => entry.clientDialectId === group.clientDialectId)!, reportCarrierId: 'fixture-alternate-report' });
      projection.fidelityCeiling.reportCarriers.push({ ...projection.fidelityCeiling.reportCarriers.find((entry) => entry.clientDialectId === group.clientDialectId)!, reportCarrierId: 'fixture-alternate-report' });
      approval.reportCarrierId = 'fixture-alternate-report';
    }
    if (variant === 'eligibility-conflict') {
      // The same decisions, but only the second member's are permission-only.
      for (const operation of memberManifest(1).operations) for (const rule of operation.degradationRules) rule.defaultEligible = false;
    }
    if (variant === 'strict') {
      input.tenantConfiguration.fidelityPolicies.push({ policyId: 'fixture-meet-strict', policyVersion: 'fidelity-admission-policy.v1', mode: 'strict' });
      members[1]!.fidelityPolicyId = 'fixture-meet-strict';
    }
    if (reverse) group.deploymentIds.reverse();
    const compiled = compileFallbackFixture(input);
    const selected = singleWireOperation(compiled.deploymentGroups[0]!);
    const operations = members.map((member) => compiled.deployments.find((entry) => entry.deploymentId === member.deploymentId)!.operations[0]!);
    // The Group admits the union of what its members admit for its dialect,
    // and defaults to best effort when some member does with a decision that
    // may be a default.
    const ceiling = projection.fidelityCeiling;
    const memberDecisions = operations.map((operation) => operation.fidelityAdmission.degradationDecisions
      .filter((decision) => decision.clientDialectId === group.clientDialectId
        && ceiling.allowedDegradationIds.includes(decision.degradationId)
        && ceiling.reportCarriers.some((carrier) => carrier.clientDialectId === decision.clientDialectId
          && carrier.reportCarrierId === decision.reportCarrierId)));
    // Members' decisions merge at their (degradation, dialect, carrier)
    // identity, default-eligible when any member's is.
    const identity = (decision: { degradationId: string; clientDialectId: string; reportCarrierId: string }) => `${decision.degradationId}\0${decision.clientDialectId}\0${decision.reportCarrierId}`;
    const merged = new Map<string, (typeof memberDecisions)[number][number]>();
    for (const decision of memberDecisions.flat()) {
      if (!merged.has(identity(decision)) || decision.defaultEligible !== false) merged.set(identity(decision), decision);
    }
    const union = [...merged.values()].sort((a, b) => a.degradationId.localeCompare(b.degradationId) || a.reportCarrierId.localeCompare(b.reportCarrierId));
    if (variant === 'eligibility-conflict') {
      // The conflict: decisions the first member may default to and the second only permits.
      const conflicted = memberDecisions[0]!.filter((decision) => decision.defaultEligible !== false
        && memberDecisions[1]!.some((other) => identity(other) === identity(decision) && other.defaultEligible === false)).map(identity);
      assert.ok(conflicted.length > 0);
      assert.ok(conflicted.every((key) => merged.get(key)!.defaultEligible !== false));
    }
    if (variant === 'second-carrier') assert.ok(union.some((decision) => decision.reportCarrierId === 'fixture-alternate-report'));
    assert.deepEqual(selected.fidelityAdmission, {
      defaultMode: union.length === 0 ? 'strict' : 'best_effort',
      requestModes: union.length === 0 ? ['strict'] : ['strict', 'best_effort'], degradationDecisions: union,
    });
    assert.equal(selected.fidelityAdmission.defaultMode, 'best_effort');
    // A member that lacks a decision never removes it from the Group.
    if (variant === 'subset') assert.ok(union.some((decision) => decision.degradationId === lostId));
    assert.doesNotThrow(() => validateCompiledProviderConfiguration(compiled));
    // The catalogue file carries each Group decision by reference and
    // resolves it against the members that declare it.
    const registries = { adapter: input.adapterRegistry, behaviorContract: input.behaviorContractRegistry, projectionContract: input.projectionContractRegistry, routingStrategy: input.routingStrategyRegistry, modelGroupStrategy: input.modelGroupStrategyRegistry };
    assert.deepEqual(hydrateCompiledSection(encodeCompiledSection(compiled, registries), registries), compiled);
    const { revision: _orderedRevision, contentDigest: _orderedDigest, ...reordered } = structuredClone(compiled);
    for (const deployment of reordered.deployments) for (const operation of deployment.operations) operation.fidelityAdmission.degradationDecisions.reverse();
    reordered.deploymentGroups[0]!.deploymentIds.reverse();
    assert.doesNotThrow(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', reordered)));
    const opposite = structuredClone(input);
    opposite.tenantConfiguration.deploymentGroups[0]!.deploymentIds.reverse();
    assert.deepEqual(singleWireOperation(compileFallbackFixture(opposite).deploymentGroups[0]!), selected);
    const forged = structuredClone(compiled);
    // A stored admission narrower than its members' union, or with the other
    // default, is not derived from them.
    singleWireOperation(forged.deploymentGroups[0]!).fidelityAdmission = variant === 'different-defaults'
      ? { ...selected.fidelityAdmission, defaultMode: 'strict' }
      : { ...selected.fidelityAdmission, degradationDecisions: selected.fidelityAdmission.degradationDecisions.slice(1) };
    const { revision: _revision, contentDigest: _digest, ...body } = forged;
    assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body)), /not derived from its members/);
  });
}

test('a resealed deployment cannot invent enforcement for optional schema properties', () => {
  const { revision: _revision, contentDigest: _digest, ...body } = compileFallbackFixture(testFallbackFixture());
  const operation = body.deployments.flatMap((deployment) => deployment.operations)
    .find((candidate) => candidate.providerDialectId === 'openai.chat-completions' && candidate.optionalSchemaProperties === undefined)!;
  for (const assumption of ['with-strict', 'without-strict'] as const) {
    operation.optionalSchemaProperties = assumption;
    assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body)), /optional JSON schema properties/u);
  }
  delete operation.optionalSchemaProperties;
  operation.strictSchemaRefuses = ['date'];
  assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body)), /strict JSON schema refusals/u);
});

test('permission-only declarations reject invalid values and forged stored defaults or markers', () => {
  for (const permissionOnly of [false, true]) {
    const input = testFallbackFixture();
    if (permissionOnly) for (const manifest of input.adapterRegistry.manifests) for (const operation of manifest.operations) {
      for (const rule of operation.degradationRules) rule.defaultEligible = false;
    }
    const compiled = compileFallbackFixture(input);
    const deployment = compiled.deployments.find((entry) => entry.operations.some((operation) => operation.fidelityAdmission.degradationDecisions.length > 0))!;
    const operation = deployment.operations.find((entry) => entry.fidelityAdmission.degradationDecisions.length > 0)!;
    const decision = operation.fidelityAdmission.degradationDecisions[0]!;
    const { clientDialectId: _dialect, reportCarrierId: _carrier, ...rule } = decision;
    assert.ok(DegradationRuleSchema.safeParse(rule).success);
    for (const value of [true, 'false', 'request-only', null, 0, undefined]) {
      assert.equal(DegradationRuleSchema.safeParse({ ...rule, defaultEligible: value }).success, false);
      assert.equal(CompiledDegradationDecisionSchema.safeParse({ ...decision, defaultEligible: value }).success, false);
    }
    const { revision: _revision, contentDigest: _digest, ...forged } = structuredClone(compiled);
    const changed = forged.deployments.find((entry) => entry.deploymentId === deployment.deploymentId)!.operations.find((entry) => entry.operationId === operation.operationId)!;
    for (const entry of [...changed.fidelityAdmission.degradationDecisions, ...changed.reviewedDegradationApprovals!]) {
      if (entry.degradationId !== decision.degradationId || entry.clientDialectId !== decision.clientDialectId) continue;
      if (permissionOnly) delete entry.defaultEligible;
      else entry.defaultEligible = false;
    }
    assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', forged)), /does not match installed rule and report carrier/u);
    if (permissionOnly) {
      const { revision: _groupRevision, contentDigest: _groupDigest, ...forgedDefault } = structuredClone(compiled);
      const group = forgedDefault.deploymentGroups.find((entry) => singleWireOperation(entry).fidelityAdmission.requestModes.includes('best_effort'))!;
      assert.equal(singleWireOperation(group).fidelityAdmission.defaultMode, 'best_effort');
      singleWireOperation(group).fidelityAdmission.defaultMode = 'strict';
      assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', forgedDefault)), /not derived from its members/u);
      const { revision: _markerRevision, contentDigest: _markerDigest, ...forgedMarker } = structuredClone(compiled);
      const changedGroup = forgedMarker.deploymentGroups.find((entry) => entry.groupId === group.groupId)!;
      for (const entry of [...singleWireOperation(changedGroup).fidelityAdmission.degradationDecisions, ...singleWireOperation(changedGroup).reviewedDegradationApprovals!]) {
        delete entry.defaultEligible;
      }
      assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', forgedMarker)), /not derived from its members/u);
    }
  }
});


test('canonical JSON Unicode validation preserves UTF-16 reference behavior and encoded bytes', () => {
  const unpaired = (value: string): boolean => {
    for (let index = 0; index < value.length; index++) {
      const unit = value.charCodeAt(index);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        const next = value.charCodeAt(++index);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      } else if (unit >= 0xdc00 && unit <= 0xdfff) return true;
    }
    return false;
  };
  const verify = (value: string): void => {
    if (unpaired(value)) {
      assert.throws(() => canonicalJson(value), { name: 'TypeError', message: 'Canonical JSON rejects an unpaired surrogate at $' });
      assert.throws(() => canonicalJson({ nested: [value] }), { name: 'TypeError', message: 'Canonical JSON rejects an unpaired surrogate at $.nested[0]' });
      assert.throws(() => canonicalJson({ [value]: 'valid' }), { name: 'TypeError', message: 'Canonical JSON rejects an unpaired surrogate at $ key' });
    } else {
      const encoded = JSON.stringify(value);
      assert.equal(canonicalJson(value), encoded);
      assert.equal(canonicalJson({ [value]: [value] }), `{${encoded}:[${encoded}]}`);
    }
  };
  for (let unit = 0; unit <= 0xffff; unit++) verify(String.fromCharCode(unit));
  // Every high/low code unit also appears in a valid pair at the opposite
  // range's boundaries; the million interior pairs need no separate cases.
  for (let high = 0xd800; high <= 0xdbff; high++) {
    for (const low of [0xdc00, 0xdc01, 0xdffe, 0xdfff]) verify(String.fromCharCode(high, low));
  }
  for (let low = 0xdc00; low <= 0xdfff; low++) {
    for (const high of [0xd800, 0xd801, 0xdbfe, 0xdbff]) verify(String.fromCharCode(high, low));
  }
  const boundaries = [0, 0x20, 0x61, 0x7f, 0x7ff, 0x800, 0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0xfffd, 0xffff];
  let state = 0x2fc194aa;
  const next = (): number => (state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0);
  for (let sample = 0; sample < 4096; sample++) {
    const length = next() % 32;
    let value = '';
    for (let index = 0; index < length; index++) {
      const unit = next() % 4 === 0 ? next() & 0xffff : boundaries[next() % boundaries.length]!;
      value += String.fromCharCode(unit);
    }
    verify(value);
  }
});


test('a compiled Group whose members share a wire has one slice, and a second copy of it is refused', () => {
  const compiled = compileFallbackFixture(testFallbackFixture());
  assert.ok(compiled.deploymentGroups.length > 0);
  assert.ok(compiled.deploymentGroups.every((group) => group.operations.length === 1));
  const { revision: _revision, contentDigest: _digest, ...body } = compiled;
  const group = body.deploymentGroups.find((entry) => entry.deploymentIds.length > 1);
  assert.ok(group);
  const slice = singleWireOperation(group);
  const twoSlices = { ...group, operations: [slice, { ...slice }] };
  assert.throws(
    () => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
      ...body, deploymentGroups: body.deploymentGroups.map((entry) => entry === group ? twoSlices : entry),
    })),
    { message: `Compiled Deployment Group ${group.groupId} operation tuple is not derived from its members` },
  );
});

test('a deployment serves exactly one operation', () => {
  const fixture = testFallbackFixture();
  const [deployment] = fixture.tenantConfiguration.deployments as unknown as { operationIds: string[] }[];
  const second = structuredClone(fixture);
  (second.tenantConfiguration.deployments[0] as unknown as { operationIds: string[] }).operationIds = [...deployment!.operationIds, 'responses'];
  assert.throws(() => compileFallbackFixture(second), /has 2 operations; it serves exactly one/u);
  const { revision: _revision, contentDigest: _digest, ...body } = compileFallbackFixture(fixture);
  const [first, ...rest] = body.deployments;
  const twoOperations = { ...first!, operations: [...first!.operations, { ...first!.operations[0]!, operationId: 'responses' }] };
  assert.throws(
    () => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', { ...body, deployments: [twoOperations, ...rest] })),
    /has 2 operations; it serves exactly one/u,
  );
});

test('a Group\'s one wire slice serves exactly its members, in its routing order', () => {
  const fixture = testFallbackFixture();
  const authored = fixture.tenantConfiguration.deploymentGroups.find((entry) => entry.deploymentIds.length > 1)!;
  const order = [...authored.deploymentIds].reverse();
  authored.deploymentIds = [...order];
  const { revision: _revision, contentDigest: _digest, ...body } = compileFallbackFixture(fixture);
  const group = body.deploymentGroups.find((entry) => entry.groupId === authored.groupId)!;
  assert.deepEqual(group.deploymentIds, order);
  const slice = singleWireOperation(group);
  assert.equal(Object.hasOwn(slice, 'deploymentIds'), false);
  const validate = (changed: typeof group) => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
    ...body, deploymentGroups: body.deploymentGroups.map((entry) => entry === group ? changed : entry),
  }));
  assert.doesNotThrow(() => validate(group));
  assert.throws(() => validate({ ...group, deploymentIds: [] }), /deploymentIds/u);
  assert.throws(() => validate({ ...group, deploymentIds: [...order, order[0]!] }), /Duplicate member in compiled Deployment Group/u);
  assert.throws(() => validate({ ...group, deploymentIds: [...order, 'unknown-member'] }), /references unknown deployment unknown-member/u);
  const unrelated = body.deployments.find((entry) => entry.modelId !== group.canonicalModelId)!;
  assert.throws(() => validate({ ...group, deploymentIds: [...order, unrelated.deploymentId] }), /inconsistent canonical model identity/u);
  for (const deploymentIds of [[], order.slice(1), [...order].reverse(), [...order, order[0]!], [...order, unrelated.deploymentId]]) {
    const stale = { ...slice, deploymentIds };
    assert.throws(() => validate({ ...group, operations: [stale] }), /deploymentIds/u);
  }
});

test('standalone compiled validation rejects duplicate graph and incoherent fidelity authority', () => {
  const compiled = compileProviderConfiguration({
    catalogue: fixtureCatalogue(),
    tenantConfiguration: fixtureTenant(),
    adapterRegistry: fixtureAdapterRegistry(),
    behaviorContractRegistry: fixtureBehaviorContractRegistry(),
    projectionContractRegistry: fixtureProjectionContractRegistry(),
    routingStrategyRegistry: fixtureRoutingStrategyRegistry(),
  });
  const { revision: _revision, contentDigest: _contentDigest, ...body } = compiled;
  const reseal = (deployments: typeof compiled.deployments, deploymentGroups = body.deploymentGroups) => sealArtifact(
    'compiled-provider-configuration.v1',
    { ...body, deployments, deploymentGroups },
  );

  assert.throws(
    () => validateCompiledProviderConfiguration(reseal([...compiled.deployments, compiled.deployments[0]!])),
    /Duplicate compiled deployment/u,
  );
  assert.throws(
    () => validateCompiledProviderConfiguration(reseal(compiled.deployments.map((deployment) => ({
      ...deployment,
      operations: [...deployment.operations, deployment.operations[0]!],
    })))),
    /Duplicate compiled operation/u,
  );
  assert.throws(
    () => validateCompiledProviderConfiguration(reseal(compiled.deployments.map((deployment) => ({
      ...deployment,
      operations: deployment.operations.map((operation) => ({
        ...operation,
        fidelityAdmission: {
          ...operation.fidelityAdmission,
          defaultMode: 'best_effort' as const,
          requestModes: ['strict'] as const,
        },
      })),
    })))),
    /inconsistent default and request modes/u,
  );
  assert.throws(
    () => validateCompiledProviderConfiguration(reseal(compiled.deployments.map((deployment) => ({
      ...deployment,
      operations: deployment.operations.map((operation) => ({
        ...operation,
        fidelityAdmission: {
          ...operation.fidelityAdmission,
          defaultMode: 'strict' as const,
          requestModes: ['strict'] as const,
        },
      })),
    })))),
    /strict-only admission .* contains degradation decisions/u,
  );
  assert.doesNotThrow(
    () => validateCompiledProviderConfiguration(reseal(compiled.deployments.map((deployment) => ({
      ...deployment,
      operations: deployment.operations.map((operation) => ({
        ...operation,
        fidelityAdmission: {
          ...operation.fidelityAdmission,
          defaultMode: 'strict' as const,
          requestModes: ['strict', 'best_effort'] as const,
        },
      })),
    })), compiled.deploymentGroups.map((group) => ({ ...group, operations: [{ ...singleWireOperation(group),
      fidelityAdmission: { ...singleWireOperation(group).fidelityAdmission, defaultMode: 'strict' as const },
    }] })))),
  );
  assert.throws(
    () => validateCompiledProviderConfiguration(reseal(compiled.deployments.map((deployment) => ({
      ...deployment,
      operations: deployment.operations.map((operation) => ({
        ...operation,
        fidelityAdmission: {
          ...operation.fidelityAdmission,
          degradationDecisions: operation.fidelityAdmission.degradationDecisions.map((decision) => ({
            ...decision,
            when: {
              semanticFeatureId: 'operational.provider-preference' as const,
              canonicalPath: '$.request.providerState',
            },
            semanticClass: 'operational' as const,
          })),
        },
      })),
    })))),
    /closed semantic feature authority/u,
  );
  assert.throws(
    () => validateCompiledProviderConfiguration(reseal(compiled.deployments.map((deployment) => ({
      ...deployment,
      operations: deployment.operations.map((operation) => ({
        ...operation,
        fidelityAdmission: {
          ...operation.fidelityAdmission,
          degradationDecisions: operation.fidelityAdmission.degradationDecisions.map((decision) => ({
            ...decision,
            semanticClass: 'operational' as const,
          })),
        },
      })),
    })))),
    /semantic class conflicts/u,
  );
  assert.throws(
    () => validateCompiledProviderConfiguration(reseal(compiled.deployments.map((deployment) => ({
      ...deployment,
      operations: deployment.operations.map((operation) => ({
        ...operation,
        fidelityAdmission: {
          ...operation.fidelityAdmission,
          degradationDecisions: [
            ...operation.fidelityAdmission.degradationDecisions,
            operation.fidelityAdmission.degradationDecisions[0]!,
          ],
        },
      })),
    })))),
    /Duplicate compiled degradation decision/u,
  );
});

test('Google replay retention is a sealed replay-contract fact', () => {
  const compiled = validateCompiledProviderConfiguration(testArtifact('compiled.v1.json'));
  const googleOperations = compiled.deployments.flatMap((deployment) => deployment.operations)
    .filter((operation) => operation.replayContractId === 'google.generate-content.replay.v1');
  assert.ok(googleOperations.length > 0);
  assert.ok(googleOperations.every((operation) => operation.replayRetentionMs === 86_400_000));
  assert.ok(compiled.deployments.flatMap((deployment) => deployment.operations)
    .filter((operation) => operation.replayContractId !== 'google.generate-content.replay.v1')
    .every((operation) => operation.replayRetentionMs === undefined));

  const { revision: _revision, contentDigest: _contentDigest, ...body } = structuredClone(compiled);
  const reseal = (deployments: typeof compiled.deployments) => sealArtifact('compiled-provider-configuration.v1', {
    ...body, deployments,
  });
  for (const retention of [undefined, 300_000, 86_400_001] as const) {
    assert.throws(
      () => validateCompiledProviderConfiguration(reseal(compiled.deployments.map((deployment) => ({
        ...deployment,
        operations: deployment.operations.map((operation) => operation.replayContractId === 'google.generate-content.replay.v1'
          ? (retention === undefined
            ? (() => { const { replayRetentionMs: _replayRetentionMs, ...withoutRetention } = operation; return withoutRetention; })()
            : { ...operation, replayRetentionMs: retention })
          : operation),
      })))),
      /must retain google\.generate-content\.replay\.v1/i,
    );
  }

  const changedDeployments = compiled.deployments.map((deployment) => ({
    ...deployment,
    operations: deployment.operations.map((operation) => operation.replayContractId === 'google.generate-content.replay.v1'
      ? { ...operation, replayRetentionMs: 86_400_001 }
      : operation),
  }));
  assert.notEqual(reseal(changedDeployments).contentDigest, compiled.contentDigest);
  const staleDigest = { ...compiled, deployments: changedDeployments };
  assert.throws(() => assertArtifactDigest('compiled-provider-configuration.v1', staleDigest), /content digest/);

  assert.throws(() => validateCompiledProviderConfiguration(reseal(compiled.deployments.map((deployment) => ({
    ...deployment,
    operations: deployment.operations.map((operation) => operation.replayContractId !== 'google.generate-content.replay.v1'
      ? { ...operation, replayRetentionMs: 86_400_000 }
      : operation),
  })))), /unreviewed replay contract/);

  for (const schema of [AdapterOperationContractSchema, CompiledOperationContractSchema, CompiledGroupOperationSchema]) {
    const retentionSchema = schema.shape.replayRetentionMs;
    assert.equal(retentionSchema.safeParse(86_400_000).success, true);
    for (const malformed of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY, '86400000', null]) {
      assert.equal(retentionSchema.safeParse(malformed).success, false, 'every authority layer rejects malformed retention');
    }
  }
});


test('explicit reviewed alternate projection targets preserve public identity and fail closed when resealed', () => {
  const compiled = validateCompiledProviderConfiguration(testArtifact('compiled.v1.json'));
  const crossGroupId = selectGroup(testCatalogue(), traits.onClientDialect('openai.responses'), traits.onProviderApi('anthropic-messages')).group.groupId;
  const cross = compiled.deploymentGroups.find((group) => group.groupId === crossGroupId);
  assert.ok(cross);
  assert.equal(cross.clientDialectId, 'openai.responses');
  assert.equal(singleWireOperation(cross).operationId, 'chat.completions');
  assert.equal(singleWireOperation(cross).providerDialectId, 'anthropic.messages');
  assert.equal(singleWireOperation(cross).nativeOperationId, 'anthropic.messages.create');
  const { revision: _revision, contentDigest: _contentDigest, ...body } = structuredClone(compiled);
  const reseal = (change: (value: typeof body) => typeof body) => sealArtifact('compiled-provider-configuration.v1', change(body));
  const replaceProjection = (value: typeof body, change: (projection: (typeof compiled.projectionContracts)[number]) => (typeof compiled.projectionContracts)[number]) => {
    const projectionContracts = value.projectionContracts.map((projection) => projection.projectionContractId === 'gateway.openai-responses.v2'
      ? change(projection)
      : projection,
    );
    return {
      ...value,
      projectionContracts,
      deploymentGroups: value.deploymentGroups.map((group) => group.projectionContract.projectionContractId === 'gateway.openai-responses.v2'
        ? { ...group, projectionContract: projectionContracts.find((projection) => projection.projectionContractId === 'gateway.openai-responses.v2')! }
        : group,
      ),
    };
  };
  assert.throws(
    () => validateCompiledProviderConfiguration(reseal((value) => replaceProjection(value, (projection) => {
      const { targetOperationIds: _targetOperationIds, ...withoutAlternateTarget } = projection;
      return withoutAlternateTarget;
    }))),
    /operation tuple is not derived/i,
  );
  assert.throws(
    () => validateCompiledProviderConfiguration(reseal((value) => ({
      ...value,
      deploymentGroups: value.deploymentGroups.map((group) => group.groupId === cross.groupId
        ? {
            ...group,
            operations: [{
              ...singleWireOperation(group),
              effectiveBehaviorBindings: [...singleWireOperation(group).effectiveBehaviorBindings, {
                behaviorContractId: 'behavior.responses.history.v1', parameterBindings: [],
              }],
            }],
          }
        : group,
      ),
    }))),
    /semantic operation|behavior.*intersection/i,
  );
  assert.throws(
    () => validateCompiledProviderConfiguration(reseal((value) => ({
      ...value,
      deploymentGroups: value.deploymentGroups.map((group) => group.groupId === cross.groupId
        ? { ...group, operations: [{ ...singleWireOperation(group), clientDialectId: 'forged.public.protocol' }] }
        : group,
      ),
    }))),
    /unrecognized_keys[\s\S]*clientDialectId/,
  );
  const projectionRegistry = testArtifact('projection-contract-registry.v1.json') as ProjectionContractRegistrySnapshot;
  assert.throws(
    () => ProjectionContractRegistrySnapshotSchema.parse({
      ...projectionRegistry,
      contracts: projectionRegistry.contracts.map((projection) => (
        projection.projectionContractId === 'gateway.openai-responses.v2'
          ? { ...projection, targetOperationIds: ['chat.completions', 'chat.completions'] }
          : projection
      )),
    }),
    /targetOperationIds.*unique/i,
  );
});



test('ProviderTenant activation graph rejects unknown and cross-provider endpoints before deployment use', () => {
  const catalogue = fixtureCatalogue();
  const tenant = fixtureTenant();
  const registry = fixtureAdapterRegistry();
  const behaviorContractRegistry = fixtureBehaviorContractRegistry();
  const { revision: _revision, contentDigest: _digest, ...tenantBody } = tenant;
  for (const endpointId of ['missing-endpoint', 'anthropic-endpoint']) {
    const invalidTenant = TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
      ...tenantBody,
      providerTenants: tenant.providerTenants.map((providerTenant) => ({
        ...providerTenant,
        enabledEndpointIds: [...providerTenant.enabledEndpointIds, endpointId],
      })),
    }));
    assert.throws(
      () => compileProviderConfiguration({
        catalogue,
        tenantConfiguration: invalidTenant,
        adapterRegistry: registry,
        behaviorContractRegistry,
    projectionContractRegistry: fixtureProjectionContractRegistry(),
    routingStrategyRegistry: fixtureRoutingStrategyRegistry(),
      }),
      /unknown endpoint|cross-provider endpoint/,
    );
  }
});

test('unknown policies, unreviewed degradations, and mandatory paths fail closed', () => {
  const catalogue = fixtureCatalogue();
  const tenantConfiguration = fixtureTenant();
  const adapterRegistry = fixtureAdapterRegistry();
  const behaviorContractRegistry = fixtureBehaviorContractRegistry();

  const { revision: _tenantRevision, contentDigest: _tenantDigest, ...tenantBody } = tenantConfiguration;
  const missingPolicy = TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
    ...tenantBody,
    deployments: [{ ...tenantConfiguration.deployments[0]!, fidelityPolicyId: 'missing' }],
  }));
  assert.throws(
    () => compileProviderConfiguration({
      catalogue,
      tenantConfiguration: missingPolicy,
      adapterRegistry,
      behaviorContractRegistry,
    projectionContractRegistry: fixtureProjectionContractRegistry(),
    routingStrategyRegistry: fixtureRoutingStrategyRegistry(),
    }),
    /unknown fidelity policy/,
  );

  const { revision: _catalogueRevision, contentDigest: _catalogueDigest, ...catalogueBody } = catalogue;
  const unknownRouteDegradation = CatalogueArtifactSchema.parse(sealArtifact('catalogue.v1', {
    ...catalogueBody,
    endpoints: catalogue.endpoints.map((endpoint) => endpoint.endpointId === 'openai-endpoint'
      ? {
          ...endpoint,
          routes: endpoint.routes.map((route) => ({
            ...route,
            degradationIds: [...route.degradationIds, 'unknown.route-rule'],
          })),
        }
      : endpoint),
  }));
  assert.throws(
    () => compileProviderConfiguration({
      catalogue: unknownRouteDegradation,
      tenantConfiguration,
      adapterRegistry,
      behaviorContractRegistry,
    projectionContractRegistry: fixtureProjectionContractRegistry(),
    routingStrategyRegistry: fixtureRoutingStrategyRegistry(),
    }),
    /exceeds adapter degradation ceiling/u,
  );

  const manifest = adapterRegistry.manifests.find((entry) => entry.adapterId === 'openai-adapter');
  assert.ok(manifest);
  const { revision: _registryRevision, contentDigest: _registryDigest, ...registryBody } = adapterRegistry;
  const unsafeRegistry = sealArtifact('adapter-registry-snapshot.v1', {
    ...registryBody,
    manifests: adapterRegistry.manifests.map((entry) =>
      entry.adapterId === 'openai-adapter'
        ? {
            ...entry,
            operations: entry.operations.map((operation) => ({
              ...operation,
              degradationRules: operation.degradationRules.map((rule) => ({
                ...rule,
                when: { ...rule.when, canonicalPath: '$.request.credentials_api_key' },
              })),
            })),
          }
        : entry,
    ),
  });
  assert.throws(
    () => compileProviderConfiguration({
      catalogue,
      tenantConfiguration,
      adapterRegistry: unsafeRegistry,
      behaviorContractRegistry,
    projectionContractRegistry: fixtureProjectionContractRegistry(),
    routingStrategyRegistry: fixtureRoutingStrategyRegistry(),
    }),
    /closed semantic feature authority/,
  );

  const wrongClassRegistry = sealArtifact('adapter-registry-snapshot.v1', {
    ...registryBody,
    manifests: adapterRegistry.manifests.map((entry) =>
      entry.adapterId === 'openai-adapter'
        ? {
            ...entry,
            operations: entry.operations.map((operation) => ({
              ...operation,
              degradationRules: operation.degradationRules.map((rule) => ({
                ...rule,
                semanticClass: 'operational' as const,
              })),
            })),
          }
        : entry,
    ),
  });
  assert.throws(
    () => compileProviderConfiguration({
      catalogue,
      tenantConfiguration,
      adapterRegistry: wrongClassRegistry,
      behaviorContractRegistry,
    projectionContractRegistry: fixtureProjectionContractRegistry(),
    routingStrategyRegistry: fixtureRoutingStrategyRegistry(),
    }),
    /semantic class conflicts/,
  );

  // Stop sequences an upstream refuses may be left out on Chat Completions,
  // under their own report code and no other.
  const stopRegistry = (reportCode: string) => sealArtifact('adapter-registry-snapshot.v1', {
    ...registryBody,
    manifests: adapterRegistry.manifests.map((entry) =>
      entry.adapterId === 'openai-adapter'
        ? {
            ...entry,
            operations: entry.operations.map((operation) => ({
              ...operation,
              degradationRules: operation.degradationRules.map((rule) => ({
                ...rule,
                when: { semanticFeatureId: 'operational.stop-sequences' as const, canonicalPath: '$.stop' },
                action: 'omit' as const,
                semanticClass: 'operational' as const,
                resultContract: { kind: 'reported-degradation' as const, reportCode },
              })),
            })),
          }
        : entry,
    ),
  });
  const compileWith = (registry: ReturnType<typeof stopRegistry>) => compileProviderConfiguration({
    catalogue, tenantConfiguration, adapterRegistry: registry, behaviorContractRegistry,
    projectionContractRegistry: fixtureProjectionContractRegistry(), routingStrategyRegistry: fixtureRoutingStrategyRegistry(),
  });
  assert.doesNotThrow(() => compileWith(stopRegistry('provider.degradation.output.stop_sequences_omitted')));
  assert.throws(() => compileWith(stopRegistry('provider.degradation.output.stop_sequences_unhonoured')), /closed unchanged-forward authority/);
});

test('a seed omission and the unchanged control forwards are closed rules on Chat Completions and Responses', () => {
  const { revision: _revision, contentDigest: _digest, ...adapters } = testArtifact('adapter-registry.v1.json') as AdapterRegistrySnapshot;
  type Rule = Omit<AdapterRegistrySnapshot['manifests'][number]['operations'][number]['degradationRules'][number], 'operationId'>;
  const seed: Rule = { degradationId: 'fixture-seed', when: { semanticFeatureId: 'operational.seed', canonicalPath: '$.seed' }, action: 'omit',
    semanticClass: 'operational', resultContract: { kind: 'reported-degradation', reportCode: 'provider.degradation.request.seed_omitted' } };
  const forwards = ([
    ['operational.parallel-tool-calls-false', '$.parallelToolCalls', 'provider.degradation.tools.parallel_false_unhonoured'],
    ['operational.json-object-format', '$.text.format.type', 'provider.degradation.output.json_object_unhonoured'],
    ['operational.json-schema-format', '$.text.format.type', 'provider.degradation.output.json_schema_unhonoured'],
    ['operational.json-schema-enforcement', '$.text.format.schema', 'provider.degradation.output.json_schema_unhonoured'],
  ] as const).map(([semanticFeatureId, canonicalPath, reportCode], index): Rule => ({ degradationId: `fixture-forward-${index}`, when: { semanticFeatureId, canonicalPath },
    action: 'forward_unhonoured', semanticClass: 'operational', resultContract: { kind: 'reported-degradation', reportCode } }));
  const compileWith = (rules: Readonly<Record<string, readonly Rule[]>>) => compileProviderConfiguration({
    catalogue: testArtifact('catalogue.v1.json') as CatalogueArtifact, tenantConfiguration: TenantConfigurationSchema.parse(testArtifact('tenant.v1.json')),
    adapterRegistry: sealArtifact('adapter-registry-snapshot.v1', { ...adapters, manifests: adapters.manifests.map((manifest) => ({ ...manifest,
      operations: manifest.operations.map((operation) => ({ ...operation, degradationRules: [...operation.degradationRules,
        ...(rules[operation.operationId] ?? []).map((rule) => ({ ...rule, operationId: operation.operationId }))] })) })) }),
    behaviorContractRegistry: testArtifact('behavior-contract-registry.v1.json'), projectionContractRegistry: testArtifact('projection-contract-registry.v1.json'),
    routingStrategyRegistry: testArtifact('routing-strategy-registry.v1.json'), modelGroupStrategyRegistry: testArtifact('model-group-strategy-registry.v1.json'),
    modelMetadata: testArtifact('model-metadata.v1.json'),
  });
  assert.doesNotThrow(() => compileWith({ 'chat.completions': [seed], responses: [seed, ...forwards] }));
  for (const wrong of [{ ...seed, action: 'approximate' as const }, { ...seed, resultContract: { ...seed.resultContract, reportCode: 'provider.degradation.request.seed_unhonoured' } }]) {
    assert.throws(() => compileWith({ responses: [wrong] }), /closed unchanged-forward authority/);
  }
  assert.throws(() => compileWith({ responses: [{ ...forwards[0]!, resultContract: seed.resultContract }] }), /closed unchanged-forward authority/);
});

test('no rule may forward or omit a required or named tool choice', () => {
  const { revision: _revision, contentDigest: _digest, ...adapters } = testArtifact('adapter-registry.v1.json') as AdapterRegistrySnapshot;
  type Rule = Omit<AdapterRegistrySnapshot['manifests'][number]['operations'][number]['degradationRules'][number], 'operationId'>;
  const compileWith = (rule: Rule, operationId: string) => compileProviderConfiguration({
    catalogue: testArtifact('catalogue.v1.json') as CatalogueArtifact, tenantConfiguration: TenantConfigurationSchema.parse(testArtifact('tenant.v1.json')),
    adapterRegistry: sealArtifact('adapter-registry-snapshot.v1', { ...adapters, manifests: adapters.manifests.map((manifest) => ({ ...manifest,
      operations: manifest.operations.map((operation) => operation.operationId !== operationId ? operation
        : { ...operation, degradationRules: [...operation.degradationRules, { ...rule, operationId }] }) })) }),
    behaviorContractRegistry: testArtifact('behavior-contract-registry.v1.json'), projectionContractRegistry: testArtifact('projection-contract-registry.v1.json'),
    routingStrategyRegistry: testArtifact('routing-strategy-registry.v1.json'), modelGroupStrategyRegistry: testArtifact('model-group-strategy-registry.v1.json'),
    modelMetadata: testArtifact('model-metadata.v1.json'),
  });
  // A caller who forces a tool call cannot be served by a model that may answer in text instead.
  for (const [semanticFeatureId, reportCode] of [
    ['operational.named-tool-choice', 'provider.degradation.tools.named_choice_unhonoured'],
    ['operational.required-tool-choice', 'provider.degradation.tools.required_choice_unhonoured'],
  ] as const) for (const operationId of ['chat.completions', 'responses']) for (const action of ['forward_unhonoured', 'omit'] as const) {
    assert.throws(() => compileWith({ degradationId: 'fixture-forced-choice', when: { semanticFeatureId, canonicalPath: '$.toolChoice' }, action,
      semanticClass: 'operational', resultContract: { kind: 'reported-degradation', reportCode } }, operationId), /closed semantic feature authority/);
  }
});

test('a Group\'s default reasoning summary compiles only when a member\'s Responses summary domain admits it', () => {
  const compileWith = (defaults: Readonly<Record<string, 'auto' | 'concise' | 'detailed'>>) => {
    const input = testFallbackFixture();
    for (const group of input.tenantConfiguration.deploymentGroups) {
      const summary = defaults[group.groupId];
      if (summary !== undefined) group.defaultReasoningSummary = summary;
    }
    return compileFallbackFixture(input);
  };
  const compiled = compileWith({ 'openai-chat-fixture-openai-responses-only': 'auto' });
  assert.equal(compiled.deploymentGroups.find((group) => group.groupId === 'openai-chat-fixture-openai-responses-only')?.defaultReasoningSummary, 'auto');
  // The xAI Chat fixture's member binds no summary; the namespace fixture's summary domain lacks concise.
  assert.throws(() => compileWith({ 'xai-fixture-xai-chat-responses': 'auto' }), /Group xai-fixture-xai-chat-responses default reasoning summary auto is admitted by no member/);
  assert.throws(() => compileWith({ 'openai-fixture-openai-responses-namespace-responses': 'concise' }), /default reasoning summary concise is admitted by no member/);
  const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(compiled);
  body.deploymentGroups.find((group) => group.groupId === 'xai-fixture-xai-chat-responses')!.defaultReasoningSummary = 'auto';
  assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body)),
    /Compiled Deployment Group xai-fixture-xai-chat-responses default reasoning summary auto is admitted by no member/);
});

test('Deployment Groups are explicit, derived, and reject unsafe membership or fallback authority', () => {
  const catalogue = fixtureCatalogue();
  const tenant = fixtureTenant();
  const adapterRegistry = fixtureAdapterRegistry();
  const behaviorContractRegistry = fixtureBehaviorContractRegistry();
  const { revision: _revision, contentDigest: _digest, ...tenantBody } = tenant;
  const groupTenant = TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
    ...tenantBody,
    deploymentGroups: [{
      groupId: 'openai-test-chat', clientDialectId: 'openai.chat-completions', publicModelId: 'openai-test-public',
      projectionContractRef: { projectionContractId: 'gateway.openai-test.v1', projectionContractVersion: '1.0.0' },
      enabled: true, discovery: { listed: true }, deploymentIds: ['openai-test-deployment'], operationId: 'chat.completions',
      behaviorSelections: [
        { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
        { behaviorContractId: 'behavior.chat.streaming.v1', parameterBindings: [] },
        { behaviorContractId: 'behavior.chat.tools.v1', parameterBindings: [] },
      ],
      routing: {
        routingStrategyRef: { routingStrategyId: 'routing.single.v1', routingStrategyVersion: '1.0.0' },
        maxTotalNativeAttempts: 1, withinGroupRetryableFailureClasses: ['provider-unavailable'], fallbackRules: [],
      },
    }],
  }));
  const projectionContractRegistry = sealArtifact('projection-contract-registry-snapshot.v1', {
    schemaVersion: 'projection-contract-registry-snapshot.v1' as const,
    revisionInputs: { authorityRevision: 'test-public-projection-v1' },
    contracts: [{
      projectionContractId: 'gateway.openai-test.v1', projectionContractVersion: '1.0.0', clientDialectId: 'openai.chat-completions', semanticOperationId: 'chat.completions',
      nativeProtocolId: 'openai.chat', nativeOperationId: 'openai.chat.create',
      requestContractId: 'anthropic.messages.request.v1', responseContractId: 'anthropic.messages.response.v1',
      streamContractId: 'anthropic.messages.stream.v1', replayContractId: 'anthropic.messages.replay.v1', errorContractId: 'anthropic.messages.error.v1',
      continuationDomainId: 'anthropic.messages.conversation', continuationPolicyId: 'canonical-history',
      trustedImplementationId: 'projection.openai-test', trustedImplementationVersion: '1.0.0',
      behaviorCeiling: [
        { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
        { behaviorContractId: 'behavior.chat.streaming.v1', parameterBindings: [] },
        { behaviorContractId: 'behavior.chat.tools.v1', parameterBindings: [] },
      ],
      fidelityCeiling: {
        allowedRequestModes: ['strict', 'best_effort'], allowedDegradationIds: ['omit-advisory-hint'],
        reportCarriers: [{ clientDialectId: 'openai.chat-completions', reportCarrierId: 'response-metadata', contractVersion: 'degradation-report.v1' as const }],
      },
    }],
  });
  const routingStrategyRegistry = sealArtifact('routing-strategy-registry-snapshot.v1', {
    schemaVersion: 'routing-strategy-registry-snapshot.v1' as const,
    revisionInputs: { authorityRevision: 'test-routing-strategy-v1' },
    strategies: [{
      routingStrategyId: 'routing.single.v1', routingStrategyVersion: '1.0.0', maximumNativeAttempts: 1,
      withinGroupRetryableFailureClasses: ['provider-unavailable'], fallbackEligibleFailureClasses: ['provider-unavailable'],
    }],
  });
  const { revision: _groupRevision, contentDigest: _groupDigest, ...groupTenantBody } = groupTenant;
  const compile = (tenantConfiguration: typeof tenant) => compileProviderConfiguration({
    catalogue, tenantConfiguration, adapterRegistry, behaviorContractRegistry,
    projectionContractRegistry, routingStrategyRegistry,
  });
  const compiled = compile(groupTenant);
  const { revision: _projectionRevision, contentDigest: _projectionDigest, ...projectionBody } = projectionContractRegistry;
  assert.throws(
    () => ProjectionContractRegistrySnapshotSchema.parse({
      ...projectionBody,
      contracts: projectionContractRegistry.contracts.map(({ nativeOperationId: _wireOperation, ...contract }) => contract),
    }),
    /nativeOperationId/,
  );
  assert.throws(
    () => ProjectionContractRegistrySnapshotSchema.parse({
      ...projectionBody,
      contracts: projectionContractRegistry.contracts.map((contract) => ({ ...contract, unexpected: true })),
    }),
    /unexpected/,
  );
  assert.deepEqual(compiled.deploymentGroups.map((group) => ({
    groupId: group.groupId,
    clientDialectId: group.clientDialectId,
    capabilities: group.capabilities,
    totalNativeAttemptCeiling: group.totalNativeAttemptCeiling,
  })), [{
    groupId: 'openai-test-chat',
    clientDialectId: 'openai.chat-completions',
    capabilities: ['conversation.history', 'streaming.lifecycle', 'tools.function-roundtrip'],
    totalNativeAttemptCeiling: 1,
  }]);
  const { revision: _compiledRevision, contentDigest: _compiledDigest, ...compiledBody } = compiled;
  const hostileResealedGroup = sealArtifact('compiled-provider-configuration.v1', {
    ...compiledBody,
    behaviorContractDefinitions: [...compiled.behaviorContractDefinitions, {
      behaviorContractId: 'behavior.hostile.widening.v1', capabilityId: 'hostile.widening',
      semanticOperationId: 'chat.completions', phase: 'request' as const, area: 'conversation' as const,
      parameterRequirements: [], requiredBehaviorContractIds: [],
    }],
    deploymentGroups: compiled.deploymentGroups.map((group) => ({
      ...group,
      capabilities: [...group.capabilities, 'hostile.widening'],
      operations: [{
        ...singleWireOperation(group),
        effectiveBehaviorBindings: [...singleWireOperation(group).effectiveBehaviorBindings, {
          behaviorContractId: 'behavior.hostile.widening.v1', parameterBindings: [],
        }],
      }],
    })),
  });
  assert.throws(() => validateCompiledProviderConfiguration(hostileResealedGroup), /behavior.*widen|exceeds behavior ceiling/i);
  const mismatchedNativeMember = sealArtifact('compiled-provider-configuration.v1', {
    ...compiledBody,
    deploymentGroups: compiled.deploymentGroups.map((group) => ({
      ...group,
      operations: [{ ...singleWireOperation(group), nativeOperationId: 'anthropic.messages.create' }],
    })),
  });
  assert.throws(
    () => validateCompiledProviderConfiguration(mismatchedNativeMember),
    /operation tuple is not derived from its members/,
    'the public projection may differ, but the selected native member operation may not',
  );
  const disabledMember = TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
    ...groupTenantBody,
    deployments: groupTenant.deployments.map((deployment) => ({ ...deployment, enabled: false })),
  }));
  assert.throws(() => compile(disabledMember), /references disabled deployment/);
  const unavailableOperation = TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
    ...groupTenantBody,
    deploymentGroups: groupTenant.deploymentGroups.map((group) => ({ ...group, operationId: 'responses' })),
  }));
  assert.throws(() => compile(unavailableOperation), /projection contract dialect or operation/);
  const cyclicFallback = TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
    ...groupTenantBody,
    deploymentGroups: groupTenant.deploymentGroups.map((group) => ({
      ...group,
      routing: { ...group.routing, fallbackRules: [{ failureClassId: 'provider-unavailable', fallbackGroupIds: [group.groupId] }], maxRequestNativeAttempts: 2 },
    })),
  }));
  assert.throws(() => compile(cyclicFallback), /fallback cycle/);
  const disabledExposure = TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
    ...groupTenantBody,
    deploymentGroups: groupTenant.deploymentGroups.map((group) => ({ ...group, enabled: false, discovery: { listed: false } })),
  }));
  assert.equal(compile(disabledExposure).deploymentGroups[0]?.enabled, false, 'disabled exposure remains compiled for administration');
  const disabledListedExposure = TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
    ...groupTenantBody,
    deploymentGroups: groupTenant.deploymentGroups.map((group) => ({ ...group, enabled: false })),
  }));
  assert.throws(() => compile(disabledListedExposure), /cannot be discoverable/);
  const crossTenantMember = TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
    ...groupTenantBody,
    providerTenants: [...groupTenant.providerTenants, {
      providerTenantId: 'openai-other-tenant', providerId: 'openai',
      credentialResolverRef: { kind: 'environment' as const, reference: 'OPENAI_OTHER_API_KEY' }, enabledEndpointIds: ['openai-endpoint'],
    }],
    deployments: [...groupTenant.deployments, {
      ...groupTenant.deployments[0]!, deploymentId: 'openai-other-deployment', providerTenantId: 'openai-other-tenant',
    }],
    deploymentGroups: groupTenant.deploymentGroups.map((group) => ({
      ...group, deploymentIds: [...group.deploymentIds, 'openai-other-deployment'],
    })),
  }));
  const crossTenantCompiled = compile(crossTenantMember);
  assert.equal(crossTenantCompiled.deploymentGroups[0]?.deploymentIds.length, 2);
  assert.deepEqual(
    crossTenantCompiled.deployments.map((deployment) => deployment.credentialResolverRef.reference).sort(),
    ['OPENAI_API_KEY', 'OPENAI_OTHER_API_KEY'],
  );
  assert.deepEqual(validateCompiledProviderConfiguration(crossTenantCompiled), crossTenantCompiled);
  const syntheticFourthProvider = TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
    ...tenantBody,
    providerTenants: [{
      providerTenantId: 'synthetic-one-test',
      providerId: 'synthetic-one',
      credentialResolverRef: { kind: 'environment', reference: 'SYNTHETIC_ONE_API_KEY' },
      enabledEndpointIds: ['synthetic-one-endpoint'],
    }],
    fidelityPolicies: [{ policyVersion: 'fidelity-admission-policy.v1', policyId: 'synthetic-strict', mode: 'strict' }],
    deployments: [{
      ...tenant.deployments[0]!,
      deploymentId: 'synthetic-one-test-deployment',
      endpointId: 'synthetic-one-endpoint',
      providerTenantId: 'synthetic-one-test',
      fidelityPolicyId: 'synthetic-strict',
      behaviorSelections: [{
        operationId: 'chat.completions',
        bindings: [
          { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
          { behaviorContractId: 'behavior.chat.streaming.v1', parameterBindings: [] },
        ],
      }],
    }],
    deploymentGroups: [{
      groupId: 'synthetic-one-public-chat',
      clientDialectId: 'synthetic.chat',
      publicModelId: 'synthetic-one-explicit-alias',
      projectionContractRef: { projectionContractId: 'gateway.synthetic.v1', projectionContractVersion: '1.0.0' },
      enabled: true,
      discovery: { listed: true },
      deploymentIds: ['synthetic-one-test-deployment'],
      operationId: 'chat.completions',
      behaviorSelections: [
        { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
        { behaviorContractId: 'behavior.chat.streaming.v1', parameterBindings: [] },
      ],
      routing: {
        routingStrategyRef: { routingStrategyId: 'routing.single.v1', routingStrategyVersion: '1.0.0' },
        maxTotalNativeAttempts: 1, withinGroupRetryableFailureClasses: ['provider-unavailable'], fallbackRules: [],
      },
    }],
  }));
  const { revision: _catalogueRevision, contentDigest: _catalogueDigest, ...catalogueBody } = catalogue;
  const syntheticCatalogue = CatalogueArtifactSchema.parse(sealArtifact('catalogue.v1', {
    ...catalogueBody,
    endpoints: catalogue.endpoints.map((endpoint) => endpoint.endpointId === 'synthetic-one-endpoint'
      ? {
          ...endpoint,
          routes: endpoint.routes.map((route) => ({
            ...route,
            behaviorBindings: route.behaviorBindings.filter((binding) => binding.behaviorContractId !== 'behavior.chat.tools.v1'),
          })),
        }
      : endpoint),
  }));
  const synthetic = compileProviderConfiguration({
    catalogue: syntheticCatalogue,
    tenantConfiguration: syntheticFourthProvider,
    adapterRegistry,
    behaviorContractRegistry,
    projectionContractRegistry: sealArtifact('projection-contract-registry-snapshot.v1', {
      schemaVersion: 'projection-contract-registry-snapshot.v1' as const,
      revisionInputs: { authorityRevision: 'synthetic-projection-v1' },
      contracts: [{
        projectionContractId: 'gateway.synthetic.v1', projectionContractVersion: '1.0.0', clientDialectId: 'synthetic.chat',
        semanticOperationId: 'chat.completions',
        nativeProtocolId: 'synthetic-one.chat', nativeOperationId: 'synthetic-one.chat.create',
        requestContractId: 'synthetic-one.request.v1', responseContractId: 'synthetic-one.response.v1',
        streamContractId: 'synthetic-one.stream.v1', replayContractId: 'synthetic-one.replay.v1', errorContractId: 'synthetic-one.error.v1',
        continuationDomainId: 'canonical-history', continuationPolicyId: 'caller-replay',
        trustedImplementationId: 'projection.synthetic-one', trustedImplementationVersion: '1.0.0',
        behaviorCeiling: [
          { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
          { behaviorContractId: 'behavior.chat.streaming.v1', parameterBindings: [] },
        ],
        fidelityCeiling: { allowedRequestModes: ['strict'], allowedDegradationIds: [], reportCarriers: [] },
      }],
    }),
    routingStrategyRegistry: sealArtifact('routing-strategy-registry-snapshot.v1', {
      schemaVersion: 'routing-strategy-registry-snapshot.v1' as const,
      revisionInputs: { authorityRevision: 'synthetic-routing-v1' },
      strategies: [{
        routingStrategyId: 'routing.single.v1', routingStrategyVersion: '1.0.0', maximumNativeAttempts: 1,
        withinGroupRetryableFailureClasses: ['provider-unavailable'], fallbackEligibleFailureClasses: ['provider-unavailable'],
      }],
    }),
  });
  assert.equal(synthetic.deploymentGroups[0]?.publicModelId, 'synthetic-one-explicit-alias');
  assert.equal(synthetic.deploymentGroups[0]?.clientDialectId, 'synthetic.chat');
});

test('strict schemas and final scan reject credential values and SDK options', () => {
  const tenant = fixtureTenant();
  assert.throws(
    () =>
      TenantConfigurationSchema.parse({
        ...tenant,
        providerTenants: [
          {
            ...tenant.providerTenants[0],
            credentialResolverRef: { kind: 'environment', reference: 'OPENAI_API_KEY', apiKey: 'sk-not-allowed' },
          },
        ],
      }),
    /unrecognized|Unrecognized|apiKey/,
  );
  assert.throws(() => assertSecretFreeArtifact({ apiKey: 'redacted' }), /Secret-bearing key/);
  assert.throws(() => assertSecretFreeArtifact({ harmless: 'Bearer abc' }), /Secret-like value/);
  assert.throws(
    () => assertSecretFreeArtifact({ harmless: 'aB3_5Nw9Xy2Qp7Lm4Rt8Vz1Ks6Jh0DfC' }),
    /Secret-like value/,
  );
  for (const upstreamModelId of [
    'Meta-Llama-3.1-405B-Instruct-Turbo',
    'nvidia/Llama-3.1-Nemotron-70B-Instruct-HF',
    'Qwen/Qwen2.5-72B-Instruct-Turbo-128K',
    'mistralai/Mixtral-8x7B-Instruct-v0.1',
    'deepseek-ai/DeepSeek-R1-Distill-Llama-70B',
  ]) {
    assert.doesNotThrow(() => assertSecretFreeArtifact({ upstreamModelId }));
  }
});

test('canonical JSON rejects non-I-JSON runtime shapes', () => {
  const sparse: unknown[] = [];
  sparse.length = 2;
  sparse[1] = 'present';
  assert.throws(() => canonicalJson(sparse as never), /sparse arrays/);
  assert.throws(() => canonicalJson('\ud800'), /unpaired surrogate/);
  const cyclic: { self?: unknown } = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalJson(cyclic as never), /cycles/);
  const accessor = Object.defineProperty({}, 'value', { enumerable: true, get: () => 1 });
  assert.throws(() => canonicalJson(accessor), /accessors/);
  const hidden = Object.defineProperty({}, 'hidden', { enumerable: false, value: 1 });
  assert.throws(() => canonicalJson(hidden), /hidden properties/);
});




test('endpoint variants are optional data with unique ids and never change an absent-variants digest', () => {
  const catalogue = fixtureCatalogue();
  const endpoint = catalogue.endpoints[0];
  assert.ok(endpoint);
  assert.equal('variants' in CatalogueArtifactSchema.parse(catalogue).endpoints[0]!, false);
  const withVariants = (variants: unknown) => ({
    ...catalogue,
    endpoints: catalogue.endpoints.map((entry, index) => (index === 0 ? { ...entry, variants } : entry)),
  });
  assert.throws(() => CatalogueArtifactSchema.parse(withVariants([])), /too_small|at least|>=1/iu);
  assert.throws(
    () => CatalogueArtifactSchema.parse(withVariants([{ variantId: 'high', displayName: 'High', reasoning: 'enabled', effort: 'ultra' }])),
    /effort|Invalid/u,
  );
  const duplicate = CatalogueArtifactSchema.parse(withVariants([
    { variantId: 'high', displayName: 'High', reasoning: 'enabled', effort: 'high' },
    { variantId: 'high', displayName: 'Also high', reasoning: 'enabled', effort: 'high' },
  ]));
  assert.throws(() => validateCatalogueGraph(duplicate), /Duplicate variantId/u);
  const { revision: _revision, contentDigest: _contentDigest, ...body } = catalogue;
  const resealed = sealArtifact('catalogue.v1', body);
  assert.equal(resealed.contentDigest, catalogue.contentDigest);
});

test('catalogue schemas reject dangling-resource payload shape changes', () => {
  const catalogue = fixtureCatalogue();
  assert.throws(
    () => CatalogueArtifactSchema.parse({ ...catalogue, sdk: { constructorOptions: {} } }),
    /unrecognized|Unrecognized|sdk/,
  );
  for (const origin of [
    'ftp://api.example.test',
    'https://user:password@api.example.test',
    'https://api.example.test?query=1',
    'https://api.example.test#fragment',
    'http://api.example.test',
  ]) {
    assert.throws(
      () => CatalogueArtifactSchema.parse({
        ...catalogue,
        providerApis: catalogue.providerApis.map((entry, index) => (index === 0 ? { ...entry, origin } : entry)),
      }),
      /Origin|URL|HTTPS/,
    );
  }
  assert.doesNotThrow(() => CatalogueArtifactSchema.parse({
    ...catalogue,
    providerApis: catalogue.providerApis.map((entry, index) =>
      index === 0 ? { ...entry, origin: 'http://127.0.0.1' } : entry,
    ),
  }));
  assert.doesNotThrow(() => CatalogueArtifactSchema.parse({
    ...catalogue,
    providerApis: catalogue.providerApis.map((entry, index) =>
      index === 0 ? { ...entry, origin: 'https://api.example.test/v1' } : entry,
    ),
  }));
});


// Two models, each with a DeploymentGroup on two dialects. OpenAI binds tools;
// Synthetic One's adapter ceiling does not.
function modelGroupFixture() {
  const chat = (tools: boolean) => [
    { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
    { behaviorContractId: 'behavior.chat.streaming.v1', parameterBindings: [] },
    ...(tools ? [{ behaviorContractId: 'behavior.chat.tools.v1', parameterBindings: [] }] : []),
  ];
  const { revision: _catalogueRevision, contentDigest: _catalogueDigest, ...catalogueSource } = fixtureCatalogue();
  const catalogue = CatalogueArtifactSchema.parse(sealArtifact('catalogue.v1', {
    ...catalogueSource,
    endpoints: catalogueSource.endpoints.map((endpoint) => (endpoint.endpointId !== 'synthetic-one-endpoint' ? endpoint : {
      ...endpoint, routes: endpoint.routes.map((route) => ({ ...route, behaviorBindings: chat(false) })),
    })),
  }));
  const tenant = fixtureTenant();
  const { revision: _revision, contentDigest: _digest, ...tenantBody } = tenant;
  const group = (groupId: string, clientDialectId: string, deploymentId: string, publicModelId: string, projectionContractId: string, tools: boolean) => ({
    groupId, clientDialectId, publicModelId,
    projectionContractRef: { projectionContractId, projectionContractVersion: '1.0.0' },
    enabled: true, discovery: { listed: true }, deploymentIds: [deploymentId], operationId: 'chat.completions',
    behaviorSelections: chat(tools),
    routing: {
      routingStrategyRef: { routingStrategyId: 'routing.single.v1', routingStrategyVersion: '1.0.0' },
      maxTotalNativeAttempts: 1, withinGroupRetryableFailureClasses: ['provider-unavailable' as const], fallbackRules: [],
    },
  });
  const deploymentGroups = [
    group('openai-chat', 'openai.chat', 'openai-test-deployment', 'openai-public', 'gateway.openai-test.v1', true),
    group('openai-test', 'test.chat', 'openai-test-deployment', 'openai-public', 'gateway.test-chat.v1', true),
    group('synthetic-one-chat', 'openai.chat', 'synthetic-one-test-deployment', 'synthetic-one-public', 'gateway.openai-test.v1', false),
    group('synthetic-one-test', 'test.chat', 'synthetic-one-test-deployment', 'synthetic-one-public', 'gateway.test-chat.v1', false),
    group('synthetic-one-chat-alt', 'openai.chat', 'synthetic-one-test-deployment', 'synthetic-one-alt-public', 'gateway.openai-test-alt.v1', false),
  ];
  const baseTenant = {
    ...tenantBody,
    providerTenants: [...tenant.providerTenants, {
      providerTenantId: 'synthetic-one-test', providerId: 'synthetic-one',
      credentialResolverRef: { kind: 'environment' as const, reference: 'SYNTHETIC_ONE_API_KEY' }, enabledEndpointIds: ['synthetic-one-endpoint'],
    }],
    fidelityPolicies: [...tenant.fidelityPolicies, { policyVersion: 'fidelity-admission-policy.v1' as const, policyId: 'strict', mode: 'strict' as const }],
    deployments: [...tenant.deployments, {
      deploymentId: 'synthetic-one-test-deployment', endpointId: 'synthetic-one-endpoint', providerTenantId: 'synthetic-one-test',
      operationIds: ['chat.completions'], fidelityPolicyId: 'strict',
      continuationPolicies: [{ operationId: 'chat.completions', continuationDomainId: 'canonical-history', continuationPolicyId: 'caller-replay' }],
      behaviorSelections: [{ operationId: 'chat.completions', bindings: chat(false) }],
      limits: { maxNativeAttempts: 1 as const }, enabled: true,
    }],
    deploymentGroups,
  };
  const projection = (projectionContractId: string, clientDialectId: string) => ({
    projectionContractId, projectionContractVersion: '1.0.0', clientDialectId,
    semanticOperationId: 'chat.completions',
    nativeProtocolId: clientDialectId, nativeOperationId: `${clientDialectId}.create`,
    requestContractId: 'test.request.v1', responseContractId: 'test.response.v1', streamContractId: 'test.stream.v1',
    replayContractId: 'test.replay.v1', errorContractId: 'test.error.v1',
    continuationDomainId: 'canonical-history', continuationPolicyId: 'caller-replay',
    trustedImplementationId: `projection.${projectionContractId}`, trustedImplementationVersion: '1.0.0',
    behaviorCeiling: chat(true),
    fidelityCeiling: { allowedRequestModes: ['strict' as const], allowedDegradationIds: [], reportCarriers: [] },
  });
  const projectionContractRegistry = sealArtifact('projection-contract-registry-snapshot.v1', {
    schemaVersion: 'projection-contract-registry-snapshot.v1' as const,
    revisionInputs: { authorityRevision: 'test-model-group-projections-v1' },
    contracts: [
      projection('gateway.openai-test.v1', 'openai.chat'),
      projection('gateway.openai-test-alt.v1', 'openai.chat'),
      projection('gateway.test-chat.v1', 'test.chat'),
    ],
  });
  const routingStrategyRegistry = sealArtifact('routing-strategy-registry-snapshot.v1', {
    schemaVersion: 'routing-strategy-registry-snapshot.v1' as const,
    revisionInputs: { authorityRevision: 'test-model-group-routing-v1' },
    strategies: [{
      routingStrategyId: 'routing.single.v1', routingStrategyVersion: '1.0.0', maximumNativeAttempts: 1,
      withinGroupRetryableFailureClasses: ['provider-unavailable' as const], fallbackEligibleFailureClasses: ['provider-unavailable' as const],
    }],
  });
  const allClasses = ['provider-unavailable', 'rate-limited', 'timeout', 'transport-error', 'context-length-exceeded'] as const;
  const strategy = (id: string, ranking: string, parameters: Record<string, unknown>, classes: readonly string[] = allClasses) => ({
    id, version: '2.0.0', language: 'strategy-tree.v1',
    strategy: { pipeline: ranking === 'cost' ? [{ sort: [{ price: 'asc' }] }] : ranking === 'quality' ? [{ sort: [{ intelligence: 'desc' }] }] : [] },
    facts: ranking === 'cost' ? { price: { source: 'token-blend', priceBlend: parameters['priceBlend'] } } : ranking === 'quality' ? { intelligence: { metric: parameters['qualityMetric'] } } : {},
    maximumNativeAttempts: 16, fallbackEligibleFailureClasses: classes,
  });
  const strategyBody = {
    schemaVersion: 'model-group-strategy-registry-snapshot.v1' as const,
    revisionInputs: { authorityRevision: 'test-model-group-strategies-v1' },
    strategies: [
      strategy('model-group.ordered.v1', 'ordered', {}),
      strategy('model-group.cost.v1', 'cost', { priceBlend: { inputWeight: 3, outputWeight: 1 } }),
      strategy('model-group.quality.v1', 'quality', { qualityMetric: 'aa-intelligence-index.v5' }),
      strategy('model-group.narrow.v1', 'ordered', {}, ['provider-unavailable']),
    ],
  };
  const modelGroupStrategyRegistry = sealArtifact('model-group-strategy-registry-snapshot.v1', strategyBody);
  const dialects = (chatGroup: string, testGroup: string) => [
    { clientDialectId: 'openai.chat', groupId: chatGroup },
    { clientDialectId: 'test.chat', groupId: testGroup },
  ];
  const modelGroup = {
    modelGroupId: 'test-fast', publicModelId: 'test/fast', enabled: true, discovery: { listed: true },
    strategyRef: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' },
    maxRequestNativeAttempts: 2,
    fallbackEligibleFailureClasses: ['provider-unavailable', 'context-length-exceeded'],
    models: [
      { modelId: 'openai-model', deploymentGroups: dialects('openai-chat', 'openai-test') },
      { modelId: 'synthetic-one-model', deploymentGroups: dialects('synthetic-one-chat', 'synthetic-one-test') },
    ],
  };
  const tenantWith = (overrides: Record<string, unknown>) => TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', { ...baseTenant, ...overrides }));
  const inputsFor = (
    tenantConfiguration: ReturnType<typeof tenantWith>,
    registry: unknown = modelGroupStrategyRegistry,
    source: CatalogueArtifact = catalogue,
  ) => ({
    catalogue: source, tenantConfiguration, adapterRegistry: fixtureAdapterRegistry(), behaviorContractRegistry: fixtureBehaviorContractRegistry(),
    projectionContractRegistry, routingStrategyRegistry,
    ...(registry === null ? {} : { modelGroupStrategyRegistry: registry }),
  });
  const compile = (...args: Parameters<typeof inputsFor>) => compileProviderConfiguration(inputsFor(...args));
  return { catalogue, deploymentGroups, modelGroup, strategyBody, modelGroupStrategyRegistry, tenantWith, inputsFor, compile };
}



test('standalone validation re-derives every ModelGroup and rejects a resealed widening', () => {
  const { modelGroup, tenantWith, compile } = modelGroupFixture();
  const compiled = compile(tenantWith({ modelGroups: [modelGroup] }));
  const { revision: _revision, contentDigest: _digest, ...body } = compiled;
  const reseal = (patch: Record<string, unknown>) => sealArtifact('compiled-provider-configuration.v1', { ...body, ...patch });
  const sealed = compiled.modelGroups![0]!;
  const tampered = [
    { ...sealed, clientDialects: sealed.clientDialects.map((dialect) => ({ ...dialect, capabilities: [...dialect.capabilities, 'tools.function-roundtrip'] })) },
    { ...sealed, clientDialects: sealed.clientDialects.map((dialect) => ({ ...dialect, candidates: [...dialect.candidates].reverse() })) },
    { ...sealed, clientDialects: sealed.clientDialects.map((dialect) => ({ ...dialect, contextWindowTokens: 1_000 })) },
    { ...sealed, clientDialects: sealed.clientDialects.map((dialect) => ({ ...dialect, totalNativeAttemptCeiling: 16 })) },
  ];
  for (const group of tampered) {
    assert.throws(() => validateCompiledProviderConfiguration(reseal({ modelGroups: [group] })), /not derived from their DeploymentGroups/);
  }
  assert.throws(() => validateCompiledProviderConfiguration(reseal({ modelGroups: [{ ...sealed, maxRequestNativeAttempts: 3 }] })), /budget exceeds/);
  const { modelGroupStrategyRegistryDigest: _pin, ...unpinned } = compiled.revisionInputs;
  assert.throws(() => validateCompiledProviderConfiguration(reseal({ revisionInputs: unpinned })), /need their strategies and their registry digest/);
  assert.throws(
    () => validateCompiledProviderConfiguration(reseal({ modelGroupStrategies: [{ ...compiled.modelGroupStrategies![0]!, maximumNativeAttempts: 1 }] })),
    /references an unsealed ModelGroup strategy/,
  );
});



test('the ModelGroup compiler refuses every unsafe authoring', () => {
  const { deploymentGroups, modelGroup, strategyBody, tenantWith, compile } = modelGroupFixture();
  const refuse = (groups: readonly unknown[], pattern: RegExp, registry?: unknown) => assert.throws(
    () => (registry === undefined ? compile(tenantWith({ modelGroups: groups })) : compile(tenantWith({ modelGroups: groups }), registry)),
    pattern,
  );
  const member = (index: number, groups: Readonly<Record<string, string>>) => ({
    ...modelGroup,
    models: modelGroup.models.map((entry, position) => (position === index
      ? { ...entry, deploymentGroups: Object.entries(groups).map(([clientDialectId, groupId]) => ({ clientDialectId, groupId })) }
      : entry)),
  });
  // The registry is required, and sealed under its own digest domain.
  assert.throws(() => compile(tenantWith({ modelGroups: [modelGroup] }), null), /require a ModelGroup strategy registry/);
  refuse([modelGroup], /model-group-strategy-registry-snapshot.v1 revision does not match/, sealArtifact('routing-strategy-registry-snapshot.v1', strategyBody));
  // Identity and uniqueness.
  refuse([modelGroup, modelGroup], /: ModelGroup test-fast is defined twice$/);
  refuse([{ ...modelGroup, modelGroupId: 'openai-chat' }], /reuses a Deployment Group id/);
  refuse([{ ...modelGroup, models: [modelGroup.models[0], modelGroup.models[0]] }], /lists member model openai-model twice/);
  // Member identity and dialect keys.
  refuse([member(0, { 'openai.chat': 'synthetic-one-chat-alt', 'test.chat': 'openai-test' })], /of another model/);
  refuse([member(0, { 'openai.chat': 'openai-test', 'test.chat': 'openai-chat' })], /under client dialect/);
  refuse([member(1, { 'openai.chat': 'synthetic-one-chat' })], /same client dialects/);
  refuse([member(1, { 'openai.chat': 'unknown-group', 'test.chat': 'synthetic-one-test' })], /unknown Deployment Group/);
  refuse([{ ...modelGroup, models: [modelGroup.models[0], { modelId: 'synthetic-one-model', deploymentGroups: [
    { clientDialectId: 'openai.chat', groupId: 'synthetic-one-chat' }, { clientDialectId: 'openai.chat', groupId: 'synthetic-one-chat-alt' },
  ] }] }], /member synthetic-one-model lists client dialect openai\.chat twice/);
  // One projection per client dialect.
  refuse([member(1, { 'openai.chat': 'synthetic-one-chat-alt', 'test.chat': 'synthetic-one-test' })], /share one projection contract/);
  // No nesting.
  refuse([modelGroup, { ...member(1, { 'openai.chat': 'test-fast', 'test.chat': 'synthetic-one-test' }), modelGroupId: 'test-nested', publicModelId: 'test/nested' }], /nests ModelGroup test-fast/);
  // Disabled members, and a disabled ModelGroup that is still listed.
  assert.throws(() => compile(tenantWith({
    modelGroups: [modelGroup],
    deploymentGroups: deploymentGroups.map((group) => (group.groupId === 'synthetic-one-chat' ? { ...group, enabled: false, discovery: { listed: false } } : group)),
  })), /references disabled Deployment Group synthetic-one-chat/);
  refuse([{ ...modelGroup, enabled: false }], /cannot be discoverable/);
  // Addresses.
  refuse([{ ...modelGroup, publicModelId: 'synthetic-one-public' }], /collides with a Deployment Group address/);
  refuse([modelGroup, { ...modelGroup, modelGroupId: 'test-other' }], /public model test\/fast is another ModelGroup's/);
  // Strategy, classes and budget.
  refuse([{ ...modelGroup, strategyRef: { modelGroupStrategyId: 'model-group.unknown.v1', modelGroupStrategyVersion: '2.0.0' } }], /references unknown ModelGroup strategy/);
  refuse([{ ...modelGroup, strategyRef: { modelGroupStrategyId: 'model-group.narrow.v1', modelGroupStrategyVersion: '2.0.0' } }], /widens its strategy/);
  refuse([{ ...modelGroup, fallbackEligibleFailureClasses: ['timeout', 'timeout'] }], /lists fallback class timeout twice/);
  refuse([{ ...modelGroup, maxRequestNativeAttempts: 3 }], /budget exceeds/);
  // Cost and quality need reviewed model facts that no compiler input carries yet.
  for (const id of ['model-group.cost.v1', 'model-group.quality.v1']) {
    refuse([{ ...modelGroup, strategyRef: { modelGroupStrategyId: id, modelGroupStrategyVersion: '2.0.0' } }], /no qualifying member/);
  }
  assert.doesNotThrow(() => compile(tenantWith({
    modelGroups: [{ ...modelGroup, strategyRef: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } }],
  })));
});

test('a DeploymentGroup without an address is reached only through a fallback rule or a ModelGroup member', () => {
  const { deploymentGroups, modelGroup, tenantWith, compile } = modelGroupFixture();
  const openAiChat = deploymentGroups.find((group) => group.groupId === 'openai-chat')!;
  // A second instance at openai-chat's own address, which only the ModelGroup reaches.
  const memberOnly = { ...openAiChat, groupId: 'openai-chat-member', addressable: false as const, discovery: { listed: false } };
  const { addressable: _addressable, ...addressed } = memberOnly;
  const through = (groupId: string) => ({
    ...modelGroup,
    models: modelGroup.models.map((member, index) => (index !== 0 ? member : {
      ...member,
      deploymentGroups: member.deploymentGroups.map((entry) => (entry.clientDialectId === 'openai.chat' ? { ...entry, groupId } : entry)),
    })),
  });
  const compiled = compile(tenantWith({ deploymentGroups: [...deploymentGroups, memberOnly], modelGroups: [through(memberOnly.groupId)] }));
  assert.equal(compiled.deploymentGroups.find((group) => group.groupId === memberOnly.groupId)?.addressable, false);
  assert.deepEqual(compiled.modelGroups?.[0]?.clientDialects.find((dialect) => dialect.clientDialectId === 'openai.chat')?.candidates[0], { modelId: 'openai-model', groupId: memberOnly.groupId });
  assert.equal(validateCompiledProviderConfiguration(compiled).contentDigest, compiled.contentDigest);
  assert.throws(
    () => compile(tenantWith({ deploymentGroups: [...deploymentGroups, addressed], modelGroups: [through(memberOnly.groupId)] })),
    /Duplicate public exposure address/,
  );
  const { revision: _revision, contentDigest: _digest, ...body } = compiled;
  const reseal = (groups: typeof compiled.deploymentGroups, patch: Record<string, unknown> = {}) => sealArtifact('compiled-provider-configuration.v1', { ...body, deploymentGroups: groups, ...patch });
  assert.throws(
    () => validateCompiledProviderConfiguration(reseal(compiled.deploymentGroups.map((group) => {
      if (group.groupId !== memberOnly.groupId) return group;
      const { addressable: _flag, ...rest } = group;
      return rest;
    }))),
    /Duplicate compiled public exposure address/,
  );

  // A ModelGroup may take a member-only Group's display name as its address.
  const named = { ...memberOnly, publicModelId: 'test/fast' };
  assert.doesNotThrow(() => compile(tenantWith({ deploymentGroups: [...deploymentGroups, named], modelGroups: [through(named.groupId)] })));
  assert.throws(
    () => compile(tenantWith({ deploymentGroups: [...deploymentGroups, { ...addressed, publicModelId: 'test/fast' }], modelGroups: [through(named.groupId)] })),
    /collides with a Deployment Group address/,
  );

  // A fallback rule reaches one as well.
  const reserve = { ...memberOnly, groupId: 'openai-chat-reserve' };
  const withFallback = deploymentGroups.map((group) => (group.groupId !== openAiChat.groupId ? group : {
    ...group,
    routing: { ...group.routing, maxRequestNativeAttempts: 2, fallbackRules: [{ failureClassId: 'provider-unavailable' as const, fallbackGroupIds: [reserve.groupId] }] },
  }));
  const fallback = compile(tenantWith({ deploymentGroups: [...withFallback, reserve] }));
  assert.equal(fallback.deploymentGroups.find((group) => group.groupId === reserve.groupId)?.addressable, false);

  // Nothing reaches an unreferenced one, and it is never listed.
  assert.throws(() => compile(tenantWith({ deploymentGroups: [...deploymentGroups, reserve] })), /Unreachable Deployment Group openai-chat-reserve/);
  const { revision: _fallbackRevision, contentDigest: _fallbackDigest, ...fallbackBody } = fallback;
  assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
    ...fallbackBody,
    deploymentGroups: fallbackBody.deploymentGroups.map((group) => {
      if (group.groupId !== openAiChat.groupId) return group;
      const { maxRequestNativeAttempts: _budget, ...routing } = group.routing;
      return { ...group, routing: { ...routing, fallbackRules: [] } };
    }),
  })), /Unreachable Deployment Group openai-chat-reserve/);
  assert.throws(
    () => compile(tenantWith({ deploymentGroups: [...withFallback, { ...reserve, discovery: { listed: true } }] })),
    /Deployment Group openai-chat-reserve without an address cannot be discoverable/,
  );
  assert.throws(() => validateCompiledProviderConfiguration(reseal(compiled.deploymentGroups.map((group) => (
    group.groupId === memberOnly.groupId ? { ...group, discovery: { listed: true } } : group
  )))), /without an address cannot be discoverable/);

  // The flag is absent unless authored, and only `false` is a value.
  assert.ok(compile(tenantWith({})).deploymentGroups.every((group) => !('addressable' in group)));
  assert.equal(DeploymentGroupSchema.safeParse({ ...openAiChat, addressable: true }).success, false);
});


test('a ModelGroup refusal names its ModelGroup in fields, and its text in one spelling', () => {
  const { modelGroup, tenantWith, compile } = modelGroupFixture();
  assert.throws(() => compile(tenantWith({ modelGroups: [{ ...modelGroup, maxRequestNativeAttempts: 3 }] })), (error: unknown) => (
    error instanceof ModelGroupError
    && error.modelGroupId === 'test-fast'
    && error.detail === 'request attempt budget exceeds its strategy or candidate capacity on client dialect openai.chat'
    && error.message === 'ModelGroup test-fast request attempt budget exceeds its strategy or candidate capacity on client dialect openai.chat'
  ));
  assert.throws(() => compile(tenantWith({ modelGroups: [modelGroup, modelGroup] })), (error: unknown) => (
    error instanceof ModelGroupError && error.modelGroupId === 'test-fast' && error.message === 'ModelGroup test-fast is defined twice'
  ));
});



describe('provider-managed fallback catalogue relations', () => {


  it('allows disabled fallback sources without an active target while keeping catalogue relations', () => {
    const input = testFallbackFixture();
    const disabled = new Set(input.tenantConfiguration.deployments.filter((deployment) => ['anthropic-messages--fixture-anthropic-named-fallback', 'anthropic-messages--fixture-anthropic-adaptive-only', 'anthropic-messages--fixture-anthropic-fallback-target'].includes(deployment.endpointId)).map((deployment) => deployment.deploymentId));
    for (const deployment of input.tenantConfiguration.deployments) if (disabled.has(deployment.deploymentId)) deployment.enabled = false;
    input.tenantConfiguration.deploymentGroups = input.tenantConfiguration.deploymentGroups.filter((group) => !group.deploymentIds.some((id) => disabled.has(id)));
    delete input.tenantConfiguration.modelGroups;
    assert.doesNotThrow(() => compileFallbackFixture(input));
    input.catalogue.endpoints = input.catalogue.endpoints.filter((endpoint) => endpoint.endpointId !== 'anthropic-messages--fixture-anthropic-fallback-target');
    assert.throws(() => compileFallbackFixture(input), /fallback target must resolve/);
  });

  it('requires a target deployment on the same tenant, operation and native tuple', () => {
    const input = testFallbackFixture();
    const compiled = compileFallbackFixture(input);
    const registry = { contracts: new Map(input.behaviorContractRegistry.behaviorContracts.map((contract) => [contract.behaviorContractId, contract])),
      domains: new Map(input.behaviorContractRegistry.parameterDomains.map((domain) => [domain.parameterDomainId, domain])) };
    assert.doesNotThrow(() => assertDeploymentFallbackTargets(input.catalogue, input.tenantConfiguration, compiled.deployments, registry));
    for (const field of ['providerTenantId', 'operationId', 'providerDialectId', 'nativeOperationId'] as const) {
      const deployments = compiled.deployments.map((deployment) => deployment.endpointId !== 'anthropic-messages--fixture-anthropic-fallback-target' ? deployment : field === 'providerTenantId'
        ? { ...deployment, providerTenantId: 'fixture-other-tenant' }
        : { ...deployment, operations: deployment.operations.map((operation) => ({ ...operation, [field]: 'fixture.other-operation' })) });
      assert.throws(() => assertDeploymentFallbackTargets(input.catalogue, input.tenantConfiguration, deployments, registry), /fallback target is inactive/, field);
    }
  });

  it('rejects malformed shared fallback authority inputs at their guard', () => {
    const parameterId = SHARED_FALLBACK_TARGET_PARAMETERS[0]!;
    const named = { behaviorContractId: 'fixture.named', parameterBindings: [{ parameterId, parameterDomainId: 'fixture.targets' }] };
    const duplicate = { ...named, behaviorContractId: 'fixture.named-duplicate' };
    const defaults = { behaviorContractId: 'fixture.default', parameterBindings: [] };
    const registry = { contracts: new Map([[named.behaviorContractId, { capabilityId: PROVIDER_MANAGED_NAMED_FALLBACK }], [duplicate.behaviorContractId, { capabilityId: PROVIDER_MANAGED_NAMED_FALLBACK }], [defaults.behaviorContractId, { capabilityId: PROVIDER_MANAGED_DEFAULT_FALLBACK }]]),
      domains: new Map([['fixture.targets', { parameterId, domain: { kind: 'enum', values: ['fixture.target'] } }]]) };
    const cases = [
      { label: 'duplicate named', selection: [named, duplicate], members: [[named]], error: /multiple named/ },
      { label: 'no members', selection: [named, defaults], members: [], error: /requires Group members/ },
    ];
    for (const entry of cases) assert.throws(() => providerManagedFallbackAuthority(entry.selection, entry.members, registry), entry.error, entry.label);
    // A member without a fallback never removes it: the Group keeps what some member offers.
    assert.deepEqual(providerManagedFallbackAuthority([named, defaults], [[named], [defaults]], registry), { bindings: [named, defaults], targetModelIds: ['fixture.target'], defaultEnabled: true });
    assert.deepEqual(providerManagedFallbackAuthority([named, defaults], [[]], registry), { bindings: [], targetModelIds: [], defaultEnabled: false });
    const malformedDomains = [
      { label: 'wrong parameter', parameterId: 'fixture.other-parameter', domain: { kind: 'enum', values: ['fixture.target'] } },
      { label: 'non-enum', parameterId, domain: { kind: 'integer-range', values: ['fixture.target'] } },
      { label: 'non-string', parameterId, domain: { kind: 'enum', values: [7] } },
      { label: 'empty enum', parameterId, domain: { kind: 'enum', values: [] } },
      { label: 'empty string', parameterId, domain: { kind: 'enum', values: [''] } },
      { label: 'duplicate values', parameterId, domain: { kind: 'enum', values: ['fixture.target', 'fixture.target'] } },
    ];
    for (const entry of malformedDomains) {
      const domains = new Map<string, { parameterId: string; domain: { kind: string; values?: readonly unknown[] } }>(registry.domains);
      domains.set('fixture.targets', entry);
      assert.throws(() => providerManagedFallbackAuthority([named], [[named]], { ...registry, domains }), /requires a distinct model-id enum/, entry.label);
    }
  });


  it('rejects same-size different member target sets under strict fidelity', () => {
    const input = twoMemberFallbackFixture(['fixture/fixture-anthropic-fallback-target', 'fixture/fixture-anthropic-adaptive'], ['fixture/fixture-anthropic-fallback-target', 'fixture-third-target'], 'strict');
    const registry = { contracts: new Map(input.behaviorContractRegistry.behaviorContracts.map((contract) => [contract.behaviorContractId, contract])),
      domains: new Map(input.behaviorContractRegistry.parameterDomains.map((domain) => [domain.parameterDomainId, domain])) };
    const group = input.tenantConfiguration.deploymentGroups.find((candidate) => candidate.groupId === FALLBACK_GROUP_ID)!;
    const members = group.deploymentIds.map((id) => input.tenantConfiguration.deployments.find((deployment) => deployment.deploymentId === id)!.behaviorSelections.find((operation) => operation.operationId === group.operationId)!.bindings);
    // Members may have different target sets: the Group offers their union.
    const authority = providerManagedFallbackAuthority(group.behaviorSelections, members, registry);
    assert.deepEqual(authority.targetModelIds, ['fixture/fixture-anthropic-fallback-target', 'fixture/fixture-anthropic-adaptive', 'fixture-third-target'].map((id) => id === 'fixture-third-target' ? id : fallbackModelId(id)).sort());
    assert.ok(authority.bindings.some((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID));
  });

  it('refuses an empty selected intersection under strict and drops it under best effort', () => {
    const input = twoMemberFallbackFixture(['fixture/fixture-anthropic-fallback-target'], ['fixture/fixture-anthropic-fallback-target'], 'strict');
    const registry = { contracts: new Map(input.behaviorContractRegistry.behaviorContracts.map((contract) => [contract.behaviorContractId, contract])),
      domains: new Map(input.behaviorContractRegistry.parameterDomains.map((domain) => [domain.parameterDomainId, domain])) };
    const domainId = 'domain.fixture.disjoint-selection.v1';
    registry.domains.set(domainId, { parameterDomainId: domainId, parameterId: 'routing.provider-managed-fallback.target-model', bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum', values: ['fixture-anthropic-adaptive'] } });
    const member = input.tenantConfiguration.deploymentGroups.find((group) => group.groupId === FALLBACK_GROUP_ID)!.behaviorSelections;
    const selection = structuredClone(member);
    selection.find((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID)!.parameterBindings[0]!.parameterDomainId = domainId;
    // A selection no member offers any target of is dropped, whatever the mode.
    const best = providerManagedFallbackAuthority(selection, [member, member], registry);
    assert.deepEqual(best.targetModelIds, []);
    assert.ok(!best.bindings.some((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID));
    assert.equal(best.defaultEnabled, true);
  });

  it('relaxes member domains only for the named fallback target parameter', () => {
    for (const [contractId, parameterId] of [
      ['behavior.anthropic.messages.adaptive-reasoning.v1', 'routing.provider-managed-fallback.target-model'],
      [FALLBACK_NAMED_ID, 'reasoning.effort'],
    ] as const) {
      const input = twoMemberFallbackFixture(['fixture/fixture-anthropic-fallback-target', 'fixture/fixture-anthropic-adaptive'], ['fixture/fixture-anthropic-fallback-target', 'fixture/fixture-anthropic-adaptive'], 'best_effort');
      const values = parameterId === 'reasoning.effort' ? ['high', 'low'] : ['fixture/fixture-anthropic-fallback-target', 'fixture/fixture-anthropic-adaptive'].map(fallbackModelId);
      const narrowId = 'domain.fixture.unshared-parameter.narrow.v1';
      const wideId = 'domain.fixture.unshared-parameter.wide.v1';
      input.behaviorContractRegistry.parameterDomains.push(
        { parameterDomainId: narrowId, parameterId: parameterId, bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum', values: [values[0]!] }  },
        { parameterDomainId: wideId, parameterId: parameterId, bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum', values } },
      );
      input.behaviorContractRegistry.behaviorContracts.find((contract) => contract.behaviorContractId === contractId)!.parameterRequirements.push({ parameterId: parameterId, required: false });
      const bind = (bindings: { behaviorContractId: string; parameterBindings: { parameterId: string; parameterDomainId: string }[] }[], parameterDomainId: string) => {
        bindings.find((binding) => binding.behaviorContractId === contractId)?.parameterBindings.push({ parameterId: parameterId, parameterDomainId });
      };
      for (const endpoint of input.catalogue.endpoints) for (const route of endpoint.routes) bind(route.behaviorBindings, narrowId);
      for (const deployment of input.tenantConfiguration.deployments) for (const operation of deployment.behaviorSelections) bind(operation.bindings, narrowId);
      for (const manifest of input.adapterRegistry.manifests) for (const operation of manifest.operations) bind(operation.behaviorCeiling, wideId);
      for (const projection of input.projectionContractRegistry.contracts) bind(projection.behaviorCeiling, wideId);
      for (const group of input.tenantConfiguration.deploymentGroups) bind(group.behaviorSelections, narrowId);
      const group = input.tenantConfiguration.deploymentGroups.find((candidate) => candidate.groupId === FALLBACK_GROUP_ID)!;
      group.behaviorSelections.find((binding) => binding.behaviorContractId === contractId)!.parameterBindings.find((parameter) => parameter.parameterId === parameterId)!.parameterDomainId = wideId;
      assert.throws(() => compileFallbackFixture(input), /incompatible or wider parameter domain/, parameterId);
    }
  });

  it('keeps target-domain relaxation out of both projection ceiling checks', () => {
    const input = twoMemberFallbackFixture(['fixture/fixture-anthropic-fallback-target', 'fixture/fixture-anthropic-adaptive'], ['fixture/fixture-anthropic-fallback-target', 'fixture/fixture-anthropic-adaptive'], 'best_effort');
    const narrowId = 'domain.fixture.narrow-projection-targets.v1';
    input.behaviorContractRegistry.parameterDomains.push({ parameterDomainId: narrowId, parameterId: 'routing.provider-managed-fallback.target-model', bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum', values: [fallbackModelId('fixture/fixture-anthropic-fallback-target')] } });
    input.projectionContractRegistry.contracts.find((projection) => projection.clientDialectId === 'anthropic.messages')!.behaviorCeiling.find((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID)!.parameterBindings[0]!.parameterDomainId = narrowId;
    assert.throws(() => compileFallbackFixture(input), /Public exposure Group.*projection.*incompatible or wider parameter domain/);
    input.tenantConfiguration.deploymentGroups.find((group) => group.groupId === FALLBACK_GROUP_ID)!.behaviorSelections.find((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID)!.parameterBindings[0]!.parameterDomainId = narrowId;
    const forged = compileFallbackFixture(input);
    singleWireOperation(forged.deploymentGroups.find((group) => group.groupId === FALLBACK_GROUP_ID)!).effectiveBehaviorBindings.find((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID)!.parameterBindings[0]!.parameterDomainId = FALLBACK_CEILING_DOMAIN;
    if (!forged.parameterDomainDefinitions.some((domain) => domain.parameterDomainId === FALLBACK_CEILING_DOMAIN)) forged.parameterDomainDefinitions.push(input.behaviorContractRegistry.parameterDomains.find((domain) => domain.parameterDomainId === FALLBACK_CEILING_DOMAIN)!);
    const { revision: _revision, contentDigest: _digest, ...body } = forged;
    assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body)), /projection.*incompatible or wider parameter domain/);
  });


  it('drops empty named intersections and requires default fallback in every best-effort member', () => {
    const input = twoMemberFallbackFixture(['fixture/fixture-anthropic-fallback-target'], ['fixture/fixture-anthropic-adaptive'], 'best_effort');
    // Members with disjoint targets leave the Group their union, not nothing.
    const disjoint = compileFallbackFixture(input).deploymentGroups.find((candidate) => candidate.groupId === FALLBACK_GROUP_ID)!;
    assert.equal(singleWireOperation(disjoint).fidelityAdmission.defaultMode, 'best_effort');
    assert.ok(singleWireOperation(disjoint).effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID));
    assert.ok(singleWireOperation(disjoint).effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === FALLBACK_DEFAULT_ID));
    // One member without the default fallback leaves it to the other.
    const peer = input.tenantConfiguration.deployments.at(-1)!;
    for (const selection of peer.behaviorSelections) selection.bindings = selection.bindings.filter((binding) => binding.behaviorContractId !== FALLBACK_DEFAULT_ID);
    const oneDefault = compileFallbackFixture(input).deploymentGroups.find((candidate) => candidate.groupId === FALLBACK_GROUP_ID)!;
    assert.ok(singleWireOperation(oneDefault).effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === FALLBACK_DEFAULT_ID));
  });
});

describe('Endpoint native wire authority', () => {
  it('compiled validation rejects absent or cross-adapter Messages native blocks', () => {
    const compiled = compileFallbackFixture(testFallbackFixture());
    for (const kind of ['absent', 'cross-adapter'] as const) {
      const forged = structuredClone(compiled);
      const messages = forged.deployments.find((deployment) => deployment.native !== undefined)!;
      if (kind === 'absent') delete messages.native;
      else forged.deployments.find((deployment) => deployment.adapterManifestRef.adapterId === 'openai.responses')!.native = structuredClone(messages.native!);
      const { revision: _revision, contentDigest: _digest, ...body } = forged;
      assert.throws(
        () => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body)),
        kind === 'absent' ? /Compiled Deployment .* has no reviewed native block for anthropic\.messages/ : /Compiled Deployment .* native adapter does not match its ProviderApi manifest/,
        kind,
      );
    }
  });

  it('compiled native validation refuses unknown fields, bad wire values and foreign discriminants', () => {
    const compiled = testArtifact('compiled.v1.json') as ReturnType<typeof compileFallbackFixture>;
    assert.doesNotThrow(() => CompiledDeploymentSchema.parse(compiled.deployments.find((deployment) => deployment.native !== undefined)));
    for (const kind of ['extra-block', 'extra-wire', 'wire-value', 'adapter'] as const) {
      const forged = structuredClone(compiled);
      const native = forged.deployments.find((deployment) => deployment.native !== undefined)!.native as MessagesNativeBlock;
      if (kind === 'extra-block') Object.assign(native, { other: true });
      if (kind === 'extra-wire') Object.assign(native.messagesWire, { other: true });
      if (kind === 'wire-value') Object.assign(native.messagesWire, { outputEffort: 'refused' });
      if (kind === 'adapter') Object.assign(native, { adapterId: 'openai.responses' });
      assert.throws(() => CompiledDeploymentSchema.parse(forged.deployments.find((deployment) => deployment.native === native)), kind.startsWith('extra') ? /Unrecognized key.*other/ : /Invalid input|Invalid option|Invalid discriminator value/, kind);
      const { revision: _revision, contentDigest: _digest, ...body } = forged;
      assert.throws(
        () => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body)),
        kind.startsWith('extra') ? /Unrecognized key.*other/ : /Invalid input|Invalid option|Invalid discriminator value/,
        kind,
      );
    }
  });


  it('refuses a native block for another manifest, even without tenant activation', () => {
    for (const activated of [true, false]) {
      const input = testFallbackFixture();
      const native = input.catalogue.endpoints.find((entry) => entry.native !== undefined)!.native!;
      const endpoint = input.catalogue.endpoints.find((entry) => entry.providerApiId === 'openai-responses')!;
      endpoint.native = structuredClone(native);
      if (!activated) { input.tenantConfiguration.deployments = []; input.tenantConfiguration.deploymentGroups = []; delete input.tenantConfiguration.modelGroups; }
      assert.throws(() => compileFallbackFixture(input), /Endpoint .* native adapter does not match its ProviderApi manifest/, String(activated));
    }
  });


  it('keeps distinct Endpoint wire records for two APIs serving one Model under narrowed selections', () => {
    const input = testFallbackFixture();
    const endpoint = input.catalogue.endpoints.find((entry) => entry.upstreamModelId === 'fixture-anthropic-named-fallback' && entry.native !== undefined)!;
    const api = input.catalogue.providerApis.find((entry) => entry.providerApiId === endpoint.providerApiId)!;
    const deployment = input.tenantConfiguration.deployments.find((entry) => entry.endpointId === endpoint.endpointId)!;
    const alternate = structuredClone(endpoint); alternate.endpointId += '--alternate'; alternate.providerApiId = 'fixture-messages';
    (alternate.native as MessagesNativeBlock).messagesWire.midConversationSystem = 'absent';
    for (const route of alternate.routes) route.behaviorBindings = route.behaviorBindings.filter((binding) => ![FALLBACK_NAMED_ID, FALLBACK_DEFAULT_ID].includes(binding.behaviorContractId));
    input.catalogue.providerApis.push({ ...api, providerApiId: alternate.providerApiId }); input.catalogue.endpoints.push(alternate);
    input.tenantConfiguration.providerTenants.find((entry) => entry.providerTenantId === deployment.providerTenantId)!.enabledEndpointIds.push(alternate.endpointId);
    const copy = structuredClone(deployment); copy.deploymentId += '--alternate'; copy.endpointId = alternate.endpointId;
    for (const selection of copy.behaviorSelections) selection.bindings = selection.bindings.filter((binding) => ![FALLBACK_NAMED_ID, FALLBACK_DEFAULT_ID].includes(binding.behaviorContractId));
    input.tenantConfiguration.deployments.push(copy);
    const group = input.tenantConfiguration.deploymentGroups.find((entry) => entry.groupId === FALLBACK_GROUP_ID)!;
    group.behaviorSelections = group.behaviorSelections.filter((binding) => ![FALLBACK_NAMED_ID, FALLBACK_DEFAULT_ID].includes(binding.behaviorContractId));
    const compiled = compileFallbackFixture(input);
    assert.deepEqual(compiled.deployments.find((entry) => entry.deploymentId === deployment.deploymentId)!.native, endpoint.native);
    assert.deepEqual(compiled.deployments.find((entry) => entry.deploymentId === copy.deploymentId)!.native, alternate.native);
    assert.notDeepEqual(endpoint.native, alternate.native);
  });

});

test('the Endpoint native union refuses unknown adapters, fields and wire values', () => {
  const native = testFallbackFixture().catalogue.endpoints.find((entry) => entry.native !== undefined)!.native!;
  assert.doesNotThrow(() => NativeBlockSchema.parse(native));
  for (const kind of ['adapter', 'extra-block', 'extra-wire', 'missing-wire', 'wire-value'] as const) {
    const forged = structuredClone(native) as MessagesNativeBlock;
    if (kind === 'adapter') Object.assign(forged, { adapterId: 'openai.responses' });
    if (kind === 'extra-block') Object.assign(forged, { other: true });
    if (kind === 'extra-wire') Object.assign(forged.messagesWire, { other: true });
    if (kind === 'missing-wire') Reflect.deleteProperty(forged, 'messagesWire');
    if (kind === 'wire-value') Object.assign(forged.messagesWire, { outputEffort: 'refused' });
    assert.throws(() => NativeBlockSchema.parse(forged), /Invalid input|Invalid option|Invalid discriminator value|Unrecognized key/, kind);
  }
});


test('published package tarball excludes tests and fixture helpers', () => {
  const destination = mkdtempSync(join(tmpdir(), 'provider-configuration-pack-'));
  try {
    // Inspect the built artifact without prepack deleting shared dist/ while
    // concurrent test workers are resolving package exports.
    execFileSync('pnpm', ['--config.ignore-scripts=true', 'pack', '--pack-destination', destination], {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
      stdio: 'pipe',
    });
    const tarball = readdirSync(destination).find((entry) => entry.endsWith('.tgz'));
    assert.ok(tarball);
    const entries = execFileSync('tar', ['-tf', join(destination, tarball)], { encoding: 'utf8' });
    assert.match(entries, /package\/dist\/index\.js/u);
    assert.doesNotMatch(entries, /(?:test|fixtures?)(?:\.|\/)/iu);
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
});
describe('reviewed degradation authority', () => {
  function source() {
    return {
      catalogue: fixtureCatalogue(), tenantConfiguration: fixtureTenant(), adapterRegistry: fixtureAdapterRegistry(),
      behaviorContractRegistry: fixtureBehaviorContractRegistry(), projectionContractRegistry: fixtureProjectionContractRegistry(),
      routingStrategyRegistry: fixtureRoutingStrategyRegistry(),
    };
  }
  function seal<T extends { revision: string; contentDigest: string; revisionInputs: object }>(domain: string, value: T): T {
    const { revision: _revision, contentDigest: _digest, ...body } = value;
    return sealArtifact(domain, body as never);
  }
  function compile(input: ReturnType<typeof source>) {
    return compileProviderConfiguration({ ...input,
      catalogue: seal('catalogue.v1', input.catalogue),
      tenantConfiguration: seal('tenant-configuration.v1', input.tenantConfiguration),
      adapterRegistry: seal('adapter-registry-snapshot.v1', input.adapterRegistry),
    });
  }
  it('allows strict-only fallbacks with different retained approvals but rejects different active admission', () => {
    const input = testFallbackFixture();
    for (const policy of input.tenantConfiguration.fidelityPolicies) if (policy.mode === 'best_effort') policy.defaultMode = 'strict';
    const group = input.tenantConfiguration.deploymentGroups.find((candidate) => candidate.clientDialectId === 'anthropic.messages'
      && candidate.deploymentIds.some((id) => id.startsWith('openai-chat-completions--')))!;
    const projection = input.projectionContractRegistry.contracts.find((candidate) => candidate.projectionContractId === group.projectionContractRef.projectionContractId)!;
    const allowedRequestModes = projection.fidelityCeiling.allowedRequestModes;
    projection.fidelityCeiling.allowedRequestModes = ['strict'];
    const member = input.tenantConfiguration.deployments.find((candidate) => candidate.deploymentId === group.deploymentIds[0])!;
    const sibling = { ...structuredClone(member), deploymentId: 'strict-fallback-member', fidelityPolicyId: 'no-reviewed-loss' };
    input.tenantConfiguration.fidelityPolicies.push({ policyId: 'no-reviewed-loss', policyVersion: 'fidelity-admission-policy.v1', mode: 'strict' });
    delete input.tenantConfiguration.modelGroups;
    input.tenantConfiguration.deployments = [member, sibling];
    const fallback = { ...structuredClone(group), groupId: 'strict-fallback-group', publicModelId: 'strict-fallback-public', deploymentIds: [sibling.deploymentId] };
    group.routing = { ...group.routing, maxTotalNativeAttempts: 1, maxRequestNativeAttempts: 2,
      fallbackRules: [{ failureClassId: 'provider-unavailable', fallbackGroupIds: [fallback.groupId] }] };
    input.tenantConfiguration.deploymentGroups = [group, fallback];
    const compiled = compileFallbackFixture(input);
    const primary = compiled.deploymentGroups.find((entry) => entry.groupId === group.groupId)!;
    const target = compiled.deploymentGroups.find((entry) => entry.groupId === fallback.groupId)!;
    assert.ok(singleWireOperation(primary).reviewedDegradationApprovals?.length);
    assert.equal(singleWireOperation(target).reviewedDegradationApprovals, undefined);
    assert.deepEqual(singleWireOperation(primary).fidelityAdmission, singleWireOperation(target).fidelityAdmission);
    assert.doesNotThrow(() => validateCompiledProviderConfiguration(compiled));
    const policy = input.tenantConfiguration.fidelityPolicies.find((entry) => entry.policyId === member.fidelityPolicyId)!;
    if (policy.mode !== 'best_effort') throw new Error('missing best effort fixture');
    projection.fidelityCeiling.allowedRequestModes = allowedRequestModes;
    assert.throws(() => compileFallbackFixture(input), /incompatible fallback/);
  });
  it('strict policy owns no approvals and best-effort permission is independent of its default', () => {
    for (const defaultMode of ['strict', undefined] as const) {
      const input = source();
      const policy = input.tenantConfiguration.fidelityPolicies[0]!;
      assert.equal(policy.mode, 'best_effort');
      if (policy.mode !== 'best_effort') throw new Error('missing best effort fixture');
      if (defaultMode === undefined) delete policy.defaultMode;
      else policy.defaultMode = defaultMode;
      const operation = compile(input).deployments[0]!.operations[0]!;
      assert.equal(operation.reviewedDegradationApprovals?.length, 1);
      assert.deepEqual(operation.fidelityAdmission, { defaultMode: defaultMode ?? 'best_effort', requestModes: ['strict', 'best_effort'], degradationDecisions: operation.reviewedDegradationApprovals });
      input.tenantConfiguration.fidelityPolicies = [{ policyId: policy.policyId, policyVersion: policy.policyVersion, mode: 'strict' }];
      assert.equal(compile(input).deployments[0]!.operations[0]!.reviewedDegradationApprovals, undefined);
    }
  });
  it('rejects resealed full-tuple forgeries, empty lists, extras, duplicates and noncanonical order', () => {
    const input = source();
    input.adapterRegistry.manifests.find((manifest) => manifest.adapterId === 'openai-adapter')!.operations[0]!.reportCarriers.push({
      clientDialectId: 'another.client', reportCarrierId: 'another-carrier', contractVersion: 'degradation-report.v1',
    });
    const policy = input.tenantConfiguration.fidelityPolicies[0]!;
    if (policy.mode !== 'best_effort') throw new Error('missing best effort fixture');
    policy.defaultMode = 'strict';
    policy.operationApprovals.push({ ...policy.operationApprovals[0]!, clientDialectId: 'another.client', reportCarrierId: 'another-carrier' });
    const compiled = compile(input);
    assert.equal(compiled.deployments[0]!.operations[0]!.reviewedDegradationApprovals?.length, 2);
    assert.doesNotThrow(() => validateCompiledProviderConfiguration(compiled));
    for (const edit of [
      { reportCarrierId: 'forged-carrier' }, { clientDialectId: 'forged.client' },
      { action: 'provider_default' }, { operationId: 'other.operation' },
      { when: { semanticFeatureId: 'operational.provider-preference', canonicalPath: '$.request.providerPreference' }, semanticClass: 'operational' },
      { resultContract: { kind: 'reported-degradation', reportCode: 'provider.degradation.forged' } },
      { extra: true },
    ]) {
      const forged = structuredClone(compiled);
      Object.assign(forged.deployments[0]!.operations[0]!.reviewedDegradationApprovals![0]!, edit);
      assert.throws(() => validateCompiledProviderConfiguration(seal('compiled-provider-configuration.v1', forged)), /installed rule|operation does not match|Unrecognized key|no identical reviewed approval/);
    }
    for (const kind of ['empty', 'duplicate', 'order'] as const) {
      const forged = structuredClone(compiled);
      const operation = forged.deployments[0]!.operations[0]!;
      const approvals = operation.reviewedDegradationApprovals!;
      if (kind === 'empty') operation.reviewedDegradationApprovals = [];
      if (kind === 'duplicate') approvals.push(approvals[0]!);
      if (kind === 'order') approvals.reverse();
      assert.throws(() => validateCompiledProviderConfiguration(seal('compiled-provider-configuration.v1', forged)), /Too small|Duplicate reviewed|Noncanonical/);
    }
  });
  it('projects retained dialect permissions and vetoes a missing static member permission', () => {
    const input = testFallbackFixture();
    for (const policy of input.tenantConfiguration.fidelityPolicies) if (policy.mode === 'best_effort') policy.defaultMode = 'strict';
    const group = input.tenantConfiguration.deploymentGroups.find((candidate) => candidate.clientDialectId === 'anthropic.messages'
      && candidate.deploymentIds.some((id) => id.startsWith('openai-chat-completions--')))!;
    const member = input.tenantConfiguration.deployments.find((candidate) => candidate.deploymentId === group.deploymentIds[0])!;
    const sibling = { ...structuredClone(member), deploymentId: 'reviewed-permission-sibling' };
    delete input.tenantConfiguration.modelGroups;
    input.tenantConfiguration.deployments = [member, sibling];
    input.tenantConfiguration.deploymentGroups = [group];
    group.deploymentIds = [member.deploymentId, sibling.deploymentId];
    group.routing.maxTotalNativeAttempts = 1;
    const compiled = compileFallbackFixture(input);
    const retained = singleWireOperation(compiled.deploymentGroups.find((candidate) => candidate.groupId === group.groupId)!).reviewedDegradationApprovals!;
    assert.ok(retained.length > 0);
    assert.ok(retained.every((decision) => decision.clientDialectId === group.clientDialectId));
    assert.deepEqual(singleWireOperation(compiled.deploymentGroups.find((candidate) => candidate.groupId === group.groupId)!).fidelityAdmission.degradationDecisions, retained);
    input.tenantConfiguration.fidelityPolicies.push({ policyId: 'no-reviewed-loss', policyVersion: 'fidelity-admission-policy.v1', mode: 'strict' });
    sibling.fidelityPolicyId = 'no-reviewed-loss';
    // A strict sibling does not narrow the Group: it keeps its best-effort
    // member's permissions, and the engine skips the sibling for a request
    // that needs them.
    const widened = compileFallbackFixture(input).deploymentGroups.find((candidate) => candidate.groupId === group.groupId)!;
    assert.deepEqual(singleWireOperation(widened).fidelityAdmission.degradationDecisions, retained);
    assert.deepEqual(singleWireOperation(widened).reviewedDegradationApprovals, retained);
    const forged = structuredClone(compiled);
    for (const deployment of forged.deployments) for (const operation of deployment.operations) {
      operation.fidelityAdmission = { defaultMode: 'strict', requestModes: ['strict'], degradationDecisions: [] };
    }
    singleWireOperation(forged.deploymentGroups[0]!).fidelityAdmission = { defaultMode: 'strict', requestModes: ['strict'], degradationDecisions: [] };
    // The Group's stored approvals must still come from some member.
    for (const deployment of forged.deployments) delete deployment.operations[0]!.reviewedDegradationApprovals;
    assert.throws(() => validateCompiledProviderConfiguration(seal('compiled-provider-configuration.v1', forged)), /not derived from its members/);
  });
});

test('a routing strategy\'s follow-up retry has one backoff between each pair of tries', () => {
  const strategy = { routingStrategyId: 'fixture.retrying', routingStrategyVersion: '1.0.0', maximumNativeAttempts: 16,
    withinGroupRetryableFailureClasses: [], fallbackEligibleFailureClasses: [] };
  const admits = (followUpRetry: unknown) => RoutingStrategySchema.safeParse({ ...strategy, followUpRetry }).success;
  assert.equal(admits({ attemptsPerDeployment: 3, backoffMs: [500, 1000], maxRetryAfterMs: 10000 }), true);
  assert.equal(admits({ attemptsPerDeployment: 2, backoffMs: [0], maxRetryAfterMs: 0 }), true);
  assert.equal(admits({ attemptsPerDeployment: 8, backoffMs: Array.from({ length: 7 }, () => 60000), maxRetryAfterMs: 60000 }), true);
  // One wait before each retry: attemptsPerDeployment - 1 of them.
  assert.equal(admits({ attemptsPerDeployment: 3, backoffMs: [500], maxRetryAfterMs: 10000 }), false);
  assert.equal(admits({ attemptsPerDeployment: 3, backoffMs: [500, 1000, 2000], maxRetryAfterMs: 10000 }), false);
  // A visit makes 2 to 8 calls, and each wait is at most a minute.
  assert.equal(admits({ attemptsPerDeployment: 1, backoffMs: [], maxRetryAfterMs: 0 }), false);
  assert.equal(admits({ attemptsPerDeployment: 9, backoffMs: Array.from({ length: 8 }, () => 0), maxRetryAfterMs: 0 }), false);
  assert.equal(admits({ attemptsPerDeployment: 2, backoffMs: [60001], maxRetryAfterMs: 0 }), false);
  assert.equal(admits({ attemptsPerDeployment: 2, backoffMs: [-1], maxRetryAfterMs: 0 }), false);
  assert.equal(admits({ attemptsPerDeployment: 2, backoffMs: [0], maxRetryAfterMs: 60001 }), false);
  assert.equal(admits({ attemptsPerDeployment: 2, backoffMs: [0], maxRetryAfterMs: 0, jitter: true }), false);
});

/** The test catalogue's multi-provider Group, its ordered strategy, and a compile that reseals the routing registry. */
function followUpRetryFixture() {
  const input = testFallbackFixture();
  const group = input.tenantConfiguration.deploymentGroups.find((entry) => entry.groupId === 'fixture-multi-host-chat')!;
  const strategy = input.routingStrategyRegistry.strategies.find((entry) => entry.routingStrategyId === group.routing.routingStrategyRef.routingStrategyId
    && entry.routingStrategyVersion === group.routing.routingStrategyRef.routingStrategyVersion)!;
  assert.ok(strategy.followUpRetry !== undefined, 'the test catalogue\'s ordered strategy retries follow-ups');
  const compile = () => {
    const { revision: _revision, contentDigest: _digest, ...registry } = input.routingStrategyRegistry;
    return compileFallbackFixture({ ...input, routingStrategyRegistry: sealArtifact('routing-strategy-registry-snapshot.v1', registry) });
  };
  return { input, group, strategy, followUpRetry: strategy.followUpRetry, compile };
}

test('a Group whose follow-up retries exceed its strategy\'s attempt maximum is refused', () => {
  const { group, strategy, followUpRetry, compile } = followUpRetryFixture();
  const compiled = compile();
  const fits = group.routing.maxTotalNativeAttempts * followUpRetry.attemptsPerDeployment;
  assert.ok(fits <= strategy.maximumNativeAttempts);
  // The compiled plan is held to the same bound when it is validated alone.
  const lowered = <T extends { routingStrategyId: string; maximumNativeAttempts: number }>(entry: T): T => (
    entry.routingStrategyId === strategy.routingStrategyId ? { ...entry, maximumNativeAttempts: fits - 1 } : entry);
  const forged = structuredClone(compiled);
  forged.routingStrategies = forged.routingStrategies.map(lowered);
  for (const entry of forged.deploymentGroups) entry.routingStrategy = lowered(entry.routingStrategy);
  const { revision: _revision, contentDigest: _digest, ...body } = forged;
  assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body)),
    { message: `Compiled Deployment Group ${group.groupId} retries follow-up turns beyond its routing strategy attempt maximum` });
  strategy.maximumNativeAttempts = fits - 1;
  assert.throws(compile, { message: `Public exposure Group ${group.groupId} retries follow-up turns beyond its routing strategy attempt maximum` });
});

test('a Group with follow-up retries and cross-group fallback is refused', () => {
  const { group, compile } = followUpRetryFixture();
  group.routing.fallbackRules = [{ failureClassId: 'provider-unavailable', fallbackGroupIds: ['fixture-follow-up-fallback'] }];
  group.routing.maxRequestNativeAttempts = 4;
  assert.throws(compile, { message: `Public exposure Group ${group.groupId} combines follow-up retries with cross-group fallback` });
});
