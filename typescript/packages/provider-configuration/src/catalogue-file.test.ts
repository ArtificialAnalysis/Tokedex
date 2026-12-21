import { singleWireOperation } from './group-operations.js';
import { compileFixtureProviderConfiguration as compileProviderConfiguration } from './compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { sealArtifact } from './artifact-digests.js';
import { validateCompiledProviderConfiguration } from './compiler.js';
import { createUpstreamCapabilityAuthority } from './upstream-capabilities.js';

import {
  composeCatalogueFile,
  encodeCompiledSection,
  hydrateCompiledSection,
  readCatalogueRuntime,
  splitCatalogueFile,
  validateCatalogueFile,
  type CatalogueContents,
} from './catalogue-file.js';
import { fixtureArtifact, productionArtifact, testArtifact } from './catalogue-file.fixtures.js';
import { canonicalJson, type JsonValue } from './canonical-json.js';
// The runtime boundary resolves its validator through the package's import map, so its proofs are counted in the built module.
import { provenInFull } from '../dist/proof-cache.js';
import { type CompiledProviderConfiguration } from './schemas.js';

const fixture = (name: string): any => fixtureArtifact(name);

function generatedContents(artifact: (name: string) => unknown): CatalogueContents {
  const read = (name: string): any => artifact(name);
  return {
    compiled: read('compiled.v1.json'),
    registries: {
      adapter: read('adapter-registry.v1.json'),
      behaviorContract: read('behavior-contract-registry.v1.json'),
      projectionContract: read('projection-contract-registry.v1.json'),
      routingStrategy: read('routing-strategy-registry.v1.json'),
      modelGroupStrategy: read('model-group-strategy-registry.v1.json'),
    },
    modelMetadata: read('model-metadata.v1.json'),
    catalogue: read('catalogue.v1.json'),
    tenantConfiguration: read('tenant.v1.json'),
  };
}

const testContents = () => generatedContents(testArtifact);

test('public projection narrows admission without removing retained permission and rejects resealed widening', () => {
  const contents = testContents();
  const compiled = clone(contents.compiled);
  const group = compiled.deploymentGroups.find((candidate) => singleWireOperation(candidate).fidelityAdmission.defaultMode === 'best_effort'
    && singleWireOperation(candidate).reviewedDegradationApprovals?.length);
  assert.ok(group);
  const retained = clone(singleWireOperation(group).reviewedDegradationApprovals);
  const projection = clone(group.projectionContract);
  projection.projectionContractId += '.strict';
  projection.fidelityCeiling.allowedRequestModes = ['strict'];
  compiled.projectionContracts.push(projection);
  group.projectionContract = projection;
  singleWireOperation(group).fidelityAdmission = { defaultMode: 'strict', requestModes: ['strict'], degradationDecisions: [] };
  const authority = createUpstreamCapabilityAuthority(contents.registries.behaviorContract, { adapterRegistry: contents.registries.adapter });
  const validated = validateCompiledProviderConfiguration(reseal('compiled-provider-configuration.v1', compiled), authority);
  assert.deepEqual(singleWireOperation(validated.deploymentGroups.find((candidate) => candidate.groupId === group.groupId)!).reviewedDegradationApprovals, retained);
  const originalAdmission = singleWireOperation(contents.compiled.deploymentGroups.find((candidate) => candidate.groupId === group.groupId)!).fidelityAdmission;
  singleWireOperation(group).fidelityAdmission = clone(originalAdmission);
  assert.throws(() => validateCompiledProviderConfiguration(reseal('compiled-provider-configuration.v1', compiled), authority), /operation tuple is not derived from its members/u);
});

test('a base read for comparison keeps a Group fidelity an older derivation stored', () => {
  // As an intersection stored it: strict, where its members now derive best effort.
  const contents = testContents();
  const compiled = clone(contents.compiled);
  const group = compiled.deploymentGroups.find((candidate) => singleWireOperation(candidate).fidelityAdmission.defaultMode === 'best_effort')!;
  singleWireOperation(group).fidelityAdmission = { ...singleWireOperation(group).fidelityAdmission, defaultMode: 'strict' };
  const authority = createUpstreamCapabilityAuthority(contents.registries.behaviorContract, { adapterRegistry: contents.registries.adapter });
  const sealed = reseal('compiled-provider-configuration.v1', compiled);
  assert.throws(() => validateCompiledProviderConfiguration(sealed, authority), /operation tuple is not derived from its members/u);
  const stored = validateCompiledProviderConfiguration(sealed, authority, undefined, { groupFidelity: 'stored' });
  assert.equal(singleWireOperation(stored.deploymentGroups.find((candidate) => candidate.groupId === group.groupId)!).fidelityAdmission.defaultMode, 'strict');
  // Everything else is still checked.
  const other = clone(compiled);
  other.deploymentGroups.find((candidate) => candidate.groupId === group.groupId)!.deploymentIds.push('fixture-unknown-deployment');
  assert.throws(() => validateCompiledProviderConfiguration(reseal('compiled-provider-configuration.v1', other), authority, undefined, { groupFidelity: 'stored' }), /references unknown deployment/u);
});

test('retained approval references preserve strict defaults, absence and exact sealed semantic tuples', () => {
  const contents = testContents();
  const compiled = clone(contents.compiled);
  for (const deployment of compiled.deployments) for (const operation of deployment.operations) {
    operation.fidelityAdmission = { defaultMode: 'strict', requestModes: ['strict'], degradationDecisions: [] };
  }
  const section = encodeCompiledSection(compiled, contents.registries);
  assert.deepEqual(hydrateCompiledSection(section, contents.registries), compiled);
  assert.equal((hydrateCompiledSection(section, contents.registries) as CompiledProviderConfiguration).contentDigest, compiled.contentDigest);
  for (const deployment of section.deployments) for (const operation of deployment.operations) {
    assert.equal(Reflect.has(operation, 'reviewedDegradationApprovals'), false);
    for (const ref of operation.reviewedDegradationApprovalRefs ?? []) {
      assert.equal(ref.length, 3);
      assert.ok(ref.every((part) => typeof part === 'string'));
    }
  }
});

test('active decision references preserve hydrated semantics and reject malformed or forged authority', () => {
  const contents = testContents();
  const encoded = encodeCompiledSection(contents.compiled, contents.registries);
  assert.deepEqual(hydrateCompiledSection(encoded, contents.registries), contents.compiled);
  const select = (section: typeof encoded) => section.deployments.flatMap((deployment) => deployment.operations)
    .find((operation) => operation.fidelityAdmission.degradationDecisions.length > 0)!.fidelityAdmission;
  assert.ok(select(encoded).degradationDecisions.every((ref) => ref.length === 3));
  for (const mutate of [
    (admission: any) => { admission.degradationDecisionRefs = []; },
    (admission: any) => { admission.degradationDecisions[0][0] = 'unknown'; },
    (admission: any) => { admission.degradationDecisions[0][1] = 'unknown'; },
    (admission: any) => { admission.degradationDecisions[0][2] = 'unknown'; },
    (admission: any) => { admission.degradationDecisions[0].push('extra'); },
    (admission: any) => { admission.degradationDecisions[0].action = 'omit'; },
  ]) {
    const forged = clone(encoded);
    mutate(select(forged));
    assert.throws(() => hydrateCompiledSection(forged, contents.registries));
  }
  const forged = clone(contents.compiled);
  const decision = forged.deployments.flatMap((deployment) => deployment.operations)
    .flatMap((operation) => operation.fidelityAdmission.degradationDecisions)[0]!;
  decision.when.canonicalPath += '.forged';
  assert.throws(() => encodeCompiledSection(forged, contents.registries), /differs from contextual authority/u);
  const file = composeCatalogueFile(contents) as any;
  select(file.compiled).degradationDecisions.pop();
  assert.throws(() => validateCatalogueFile(file));
});

test('encoding refuses forged retained tuples rather than repairing them from authority', () => {
  for (const field of ['action', 'operationId', 'semanticClass', 'clientDialectId', 'reportCarrierId', 'path', 'feature', 'code']) {
    const contents = testContents();
    const approval = contents.compiled.deployments.flatMap((deployment) => deployment.operations).find((operation) => operation.reviewedDegradationApprovals)?.reviewedDegradationApprovals![0] as any;
    if (field === 'path') approval.when.canonicalPath += '.forged';
    else if (field === 'feature') approval.when.semanticFeatureId = approval.when.semanticFeatureId === 'advisory.provider-hint' ? 'advisory.prompt-cache-hint' : 'advisory.provider-hint';
    else if (field === 'code') approval.resultContract.reportCode = 'forged';
    else if (field === 'action') approval.action = approval.action === 'omit' ? 'approximate' : 'omit';
    else if (field === 'semanticClass') approval.semanticClass = approval.semanticClass === 'advisory' ? 'operational' : 'advisory';
    else approval[field] = 'forged';
    assert.throws(() => encodeCompiledSection(contents.compiled, contents.registries), Error, field);
  }
});

test('encoded retained references fail closed on ambiguous, unknown and mixed representations', () => {
  const contents = testContents();
  const original = encodeCompiledSection(contents.compiled, contents.registries);
  const select = (section: any) => section.deployments.flatMap((deployment: any) => deployment.operations).find((operation: any) => operation.reviewedDegradationApprovalRefs?.length > 1);
  for (const mutate of [
    (operation: any) => { operation.reviewedDegradationApprovalRefs = []; },
    (operation: any) => { operation.reviewedDegradationApprovalRefs[0].action = 'omit'; },
    (operation: any) => { operation.reviewedDegradationApprovals = []; },
    (operation: any) => { operation.reviewedDegradationApprovalRefs[0][0] = 'unknown'; },
    (operation: any) => { operation.reviewedDegradationApprovalRefs[0][1] = 'unknown'; },
    (operation: any) => { operation.reviewedDegradationApprovalRefs[0][2] = 'unknown'; },
    (operation: any) => { operation.reviewedDegradationApprovalRefs[0].pop(); },
    (operation: any) => { operation.reviewedDegradationApprovalRefs[0].push('extra'); },
    (operation: any) => { delete operation.reviewedDegradationApprovalRefs[0][1]; },
    (operation: any) => { operation.reviewedDegradationApprovalRefs[0][1] = ''; },
    (operation: any) => { operation.reviewedDegradationApprovalRefs[0][1] = 7; },
    (operation: any) => { operation.reviewedDegradationApprovalRefs[0] = { degradationId: 'unknown', clientDialectId: 'unknown', reportCarrierId: 'unknown' }; },
  ]) {
    const section = clone(original);
    mutate(select(section));
    assert.throws(() => hydrateCompiledSection(section, contents.registries));
  }
  for (const mutate of [
    (operation: any) => { operation.reviewedDegradationApprovalRefs.push(operation.reviewedDegradationApprovalRefs[0]); },
    (operation: any) => { operation.reviewedDegradationApprovalRefs.reverse(); },
    (operation: any) => { operation.reviewedDegradationApprovalRefs.pop(); },
  ]) {
    const section = clone(original);
    mutate(select(section));
    const file = composeCatalogueFile(contents) as any;
    file.compiled = section;
    assert.throws(() => validateCatalogueFile(file));
  }
  for (const field of ['adapterId', 'adapterVersion']) {
    const section = clone(original);
    const deployment = section.deployments.find((deployment) => deployment.operations.some((operation) => operation.reviewedDegradationApprovalRefs));
    deployment!.adapterManifestRef[field as 'adapterId'] = 'unknown';
    assert.throws(() => hydrateCompiledSection(section, contents.registries));
  }
  const semantic = clone(contents.compiled) as any;
  semantic.deployments[0].operations[0].reviewedDegradationApprovalRefs = [{ degradationId: 'unknown', clientDialectId: 'unknown', reportCarrierId: 'unknown' }];
  assert.throws(() => encodeCompiledSection(semantic, contents.registries));
  assert.throws(() => validateCompiledProviderConfiguration(semantic, createUpstreamCapabilityAuthority(contents.registries.behaviorContract, { adapterRegistry: contents.registries.adapter })));
});


test('retained reference hydration uses exact contextual authority and rejects duplicate authority identities', () => {
  const contents = testContents();
  const original = encodeCompiledSection(contents.compiled, contents.registries);
  for (const field of ['operationId', 'trustedImplementationId']) {
    const section = clone(original);
    const deployment = section.deployments.find((deployment) => deployment.operations.some((operation) => operation.reviewedDegradationApprovalRefs));
    if (field === 'operationId') deployment!.operations[0]!.operationId = 'unknown';
    else deployment!.trustedImplementationId = 'unknown';
    assert.throws(() => hydrateCompiledSection(section, contents.registries));
  }
  for (const duplicate of ['manifest', 'operation', 'rule']) {
    const registries = clone(contents.registries);
    const used = new Set(original.deployments.map((deployment) => deployment.adapterManifestRef.adapterId));
    const manifest = registries.adapter.manifests.find((manifest) => used.has(manifest.adapterId) && manifest.operations.some((operation) => operation.degradationRules.length));
    if (duplicate === 'manifest') registries.adapter.manifests.push(clone(manifest!));
    else if (duplicate === 'operation') manifest!.operations.push(clone(manifest!.operations[0]!));
    else manifest!.operations[0]!.degradationRules.push(clone(manifest!.operations[0]!.degradationRules[0]!));
    assert.throws(() => hydrateCompiledSection(original, registries), Error, duplicate);
  }
  for (const missing of ['member', 'operation', 'approval']) {
    const section = clone(original);
    const group = section.deploymentGroups.find((group) => singleWireOperation(group).reviewedDegradationApprovalRefs)!;
    if (missing === 'member') group.deploymentIds[0] = 'missing-member';
    else if (missing === 'operation') singleWireOperation(group).operationId = 'unknown';
    else {
      const member = section.deployments.find((deployment) => deployment.deploymentId === group.deploymentIds[0])!;
      const operation = member.operations.find((operation) => operation.operationId === singleWireOperation(group).operationId)!;
      assert.ok(operation.fidelityAdmission.degradationDecisions.length);
      delete operation.reviewedDegradationApprovalRefs;
    }
    assert.throws(() => hydrateCompiledSection(section, contents.registries), Error, missing);
  }
});

test('recomputed compiled seals do not turn reference dictionaries into route or projection authorization', () => {
  const contents = testContents();
  for (const kind of ['route', 'projection']) {
    const file = clone(composeCatalogueFile(contents)) as any;
    if (kind === 'route') {
      const deployment = file.compiled.deployments.find((deployment: any) => deployment.operations.some((operation: any) => operation.reviewedDegradationApprovalRefs));
      deployment.endpointId = 'unreviewed-endpoint';
    } else if (kind === 'projection') {
      const group = file.compiled.deploymentGroups.find((group: any) => singleWireOperation<any>(group).reviewedDegradationApprovalRefs && contents.compiled.deployments.find((deployment) => deployment.deploymentId === group.deploymentIds[0])?.operations.find((operation) => operation.operationId === singleWireOperation<any>(group).operationId)?.reviewedDegradationApprovals?.some((approval) => approval.clientDialectId !== group.clientDialectId));
      assert.ok(group);
      const member = contents.compiled.deployments.find((deployment) => deployment.deploymentId === group.deploymentIds[0])!;
      const other = member.operations.find((operation) => operation.operationId === singleWireOperation<any>(group).operationId)!.reviewedDegradationApprovals!.find((approval) => approval.clientDialectId !== group.clientDialectId)!;
      assert.ok(other);
      singleWireOperation<any>(group).reviewedDegradationApprovalRefs[0] = [other.degradationId, other.clientDialectId, other.reportCarrierId];
    }
    const hydrated = hydrateCompiledSection(file.compiled, contents.registries) as CompiledProviderConfiguration;
    const sealed = reseal('compiled-provider-configuration.v1', hydrated);
    file.compiled.contentDigest = sealed.contentDigest;
    file.compiled.revision = sealed.revision;
    assert.throws(() => validateCatalogueFile(file), Error, kind);
  }
});

function fixtureContents(): CatalogueContents {
  return {
    compiled: fixture('compiled.golden.v1.json'),
    registries: {
      adapter: fixture('adapter-registry.v1.json'),
      behaviorContract: fixture('behavior-contract-registry.v1.json'),
      projectionContract: fixture('projection-contract-registry.v1.json'),
      routingStrategy: fixture('routing-strategy-registry.v1.json'),
    },
    catalogue: fixture('catalogue.v1.json'),
    tenantConfiguration: fixture('tenant.v1.json'),
  };
}

const json = (value: unknown) => canonicalJson(value as JsonValue);
const clone = <T>(value: T): T => structuredClone(value);
const reseal = <T extends { revisionInputs: object }>(domain: string, document: T & { revision?: string; contentDigest?: string }) => {
  const { revision: _revision, contentDigest: _digest, ...body } = document;
  return sealArtifact(domain, body as T & { revisionInputs: Record<string, never> });
};

test('the test, fixture and shipped production catalogues round-trip through the one file to the compiled document they were composed from', () => {
  for (const contents of [testContents(), fixtureContents(), generatedContents(productionArtifact)]) {
    const file = composeCatalogueFile(contents);
    const read = validateCatalogueFile(JSON.parse(JSON.stringify(file)));
    assert.equal(json(read.compiled), json(contents.compiled));
    assert.equal(read.compiled.contentDigest, contents.compiled.contentDigest);
    assert.equal(json(read.catalogue), json(contents.catalogue));
    assert.equal(json(read.tenantConfiguration), json(contents.tenantConfiguration));
    assert.equal(json(read.registries), json(contents.registries));
    assert.equal(read.modelMetadata === undefined ? undefined : json(read.modelMetadata), contents.modelMetadata === undefined ? undefined : json(contents.modelMetadata));
  }
});





test('operator strategies round-trip in the compiled section without becoming reviewed registry entries', () => {
  const contents = testContents();
  const tree = {
    language: 'strategy-tree.v1' as const, strategy: { pipeline: [] }, facts: {}, maximumNativeAttempts: 2,
    fallbackEligibleFailureClasses: ['provider-unavailable' as const],
  };
  const tenant = reseal('tenant-configuration.v1', {
    ...contents.tenantConfiguration,
    modelGroupStrategies: { 'operator-ordered': tree },
    modelGroups: [...contents.tenantConfiguration.modelGroups!, {
      ...contents.tenantConfiguration.modelGroups![0]!,
      modelGroupId: 'operator-ordered', publicModelId: 'operator-ordered',
      strategyRef: { operator: 'operator-ordered' }, maxRequestNativeAttempts: 2,
      fallbackEligibleFailureClasses: ['provider-unavailable' as const],
    }],
  });
  const compiled = compileProviderConfiguration({
    catalogue: contents.catalogue, tenantConfiguration: tenant,
    adapterRegistry: contents.registries.adapter, behaviorContractRegistry: contents.registries.behaviorContract,
    projectionContractRegistry: contents.registries.projectionContract, routingStrategyRegistry: contents.registries.routingStrategy,
    modelGroupStrategyRegistry: contents.registries.modelGroupStrategy, modelMetadata: contents.modelMetadata,
  });
  const section = encodeCompiledSection(compiled, contents.registries);
  const operator = section.modelGroups!.find((group) => group.modelGroupId === 'operator-ordered')!;
  assert.equal(operator.strategySource, 'operator');
  assert.equal('modelGroupStrategyRef' in operator, false);
  assert.ok('modelGroupStrategy' in operator);
  assert.ok(section.closure.modelGroupStrategies!.some((strategy) => 'language' in strategy && strategy.modelGroupStrategyId === 'operator-ordered'));
  assert.ok(contents.registries.modelGroupStrategy!.strategies.every((strategy) => strategy.id !== 'operator-ordered'));
  const file = composeCatalogueFile({ ...contents, compiled, tenantConfiguration: tenant });
  assert.deepEqual(validateCatalogueFile(JSON.parse(JSON.stringify(file))).compiled, compiled);
  const foreignReviewed = clone(section) as Record<string, any>;
  const altered = foreignReviewed.modelGroups.find((group: { modelGroupId: string }) => group.modelGroupId === 'operator-ordered');
  altered.strategySource = 'reviewed';
  assert.throws(() => hydrateCompiledSection(foreignReviewed, contents.registries));
});



test('hydration refuses a reference the registries cannot resolve', () => {
  const contents = testContents();
  const section = encodeCompiledSection(contents.compiled, contents.registries) as Record<string, any>;
  section.deploymentGroups[0].routingStrategyRef.routingStrategyVersion = '0.0.0-missing';
  assert.throws(() => hydrateCompiledSection(section, contents.registries), /references routing strategy .* which the registries lack/);
  const closure = encodeCompiledSection(contents.compiled, contents.registries) as Record<string, any>;
  closure.closure.behaviorContractIds.push('behavior.missing.v1');
  assert.throws(() => hydrateCompiledSection(closure, contents.registries), /references behavior contract behavior\.missing\.v1/);
});

test('the full-file boundary refuses an edited section, a resealed foreign registry, a build ledger and broken metadata links', () => {
  const file = () => JSON.parse(JSON.stringify(composeCatalogueFile(testContents())));

  const ledger = file();
  ledger.generation = {};
  assert.throws(() => validateCatalogueFile(ledger), /generation/u);

  const tampered = file();
  tampered.registries.routingStrategy.strategies[0].maximumNativeAttempts += 1;
  assert.throws(() => validateCatalogueFile(tampered), /routing-strategy-registry-snapshot\.v1 content digest/);

  const foreign = file();
  foreign.registries.adapter = reseal('adapter-registry-snapshot.v1', {
    ...foreign.registries.adapter,
    revisionInputs: { authorityRevision: 'foreign-authority' },
  });
  assert.throws(() => validateCatalogueFile(foreign), /compiled adapter registry digest does not match/);

  const tenant = file();
  tenant.authoring.tenantConfiguration = reseal('tenant-configuration.v1', {
    ...tenant.authoring.tenantConfiguration,
    revisionInputs: { authorityRevision: 'foreign-authority' },
  });
  assert.throws(() => validateCatalogueFile(tenant), /compiled tenant digest does not match/);

  const projection = file();
  projection.modelMetadata = reseal('model-metadata.v3', {
    ...projection.modelMetadata,
    revisionInputs: { ...projection.modelMetadata.revisionInputs, projectionDigest: `sha256:${'2'.repeat(64)}` },
  });
  assert.throws(() => validateCatalogueFile(projection), /model metadata projection digest does not match/);

  const selector = file();
  const compiled = hydrateCompiledSection(selector.compiled, selector.registries) as any;
  const resealedCompiled = reseal('compiled-provider-configuration.v1', {
    ...compiled,
    revisionInputs: { ...compiled.revisionInputs, selectorDigest: `sha256:${'3'.repeat(64)}` },
  }) as unknown as CompiledProviderConfiguration;
  selector.compiled = encodeCompiledSection(resealedCompiled, selector.registries);
  delete selector.modelMetadata;
  assert.throws(() => validateCatalogueFile(selector), /compiled selector digest does not match/);

  const catalogue = file();
  catalogue.authoring.catalogue.models[0].displayName += ' (altered)';
  catalogue.authoring.catalogue = reseal('catalogue.v1', catalogue.authoring.catalogue);
  assert.throws(() => validateCatalogueFile(catalogue), /compiled catalogue digest does not match/);

  const missing = file();
  delete missing.authoring;
  assert.throws(() => validateCatalogueFile(missing));
});

test('the runtime half refuses model metadata resealed over another projection than the compiled selector', () => {
  const { runtime } = splitCatalogueFile(composeCatalogueFile(testContents())) as { runtime: any };
  assert.doesNotThrow(() => readCatalogueRuntime(runtime));
  const projection = clone(runtime);
  projection.modelMetadata = reseal('model-metadata.v3', {
    ...projection.modelMetadata,
    revisionInputs: { ...projection.modelMetadata.revisionInputs, projectionDigest: `sha256:${'2'.repeat(64)}` },
  });
  assert.throws(() => readCatalogueRuntime(projection), /model metadata projection digest does not match/);
});

test('the runtime half reads the document a build validated on its seal alone, and validates any other document in full', () => {
  const contents = testContents();
  const { runtime } = splitCatalogueFile(composeCatalogueFile(contents)) as { runtime: any };
  const buildValidated = { buildValidatedCompiledDigest: contents.compiled.contentDigest };
  let proofs = provenInFull();
  const read = readCatalogueRuntime(clone(runtime), buildValidated);
  assert.equal(provenInFull(), proofs, 'the build-validated read ran no complete validation');
  assert.deepEqual(read, readCatalogueRuntime(clone(runtime)));

  // A stale seal is refused by the seal check, with no proof attempted.
  const stale = clone(runtime);
  stale.compiled.deploymentGroups[0].enabled = !stale.compiled.deploymentGroups[0].enabled;
  proofs = provenInFull();
  assert.throws(() => readCatalogueRuntime(stale, buildValidated), /compiled-provider-configuration\.v1 content digest/);
  assert.equal(provenInFull(), proofs);

  // An honest reseal carries another digest, so the build's validation does not stand for it.
  const hydrated = hydrateCompiledSection(runtime.compiled, contents.registries) as CompiledProviderConfiguration;
  const forged = clone(runtime);
  forged.compiled = encodeCompiledSection(reseal('compiled-provider-configuration.v1', { ...hydrated, deploymentGroups: [
    { ...hydrated.deploymentGroups[0]!, canonicalModelId: 'fixture-forged-model' }, ...hydrated.deploymentGroups.slice(1),
  ] }), contents.registries);
  proofs = provenInFull();
  assert.throws(() => readCatalogueRuntime(forged, buildValidated), /inconsistent canonical model identity/);
  assert.equal(provenInFull() - proofs, 1);
  // The same forgery under its own digest is what the option trusts a build to have refused.
  assert.doesNotThrow(() => readCatalogueRuntime(forged, { buildValidatedCompiledDigest: forged.compiled.contentDigest }));
});

test('the compiled section has no seal of its own on disk, so an edit to it fails the hydrated digest check', () => {
  const { runtime } = splitCatalogueFile(composeCatalogueFile(testContents())) as { runtime: any };
  const deployment = clone(runtime);
  deployment.compiled.deployments[0].providerApiOrigin = 'https://altered.example';
  assert.throws(() => readCatalogueRuntime(deployment), /compiled-provider-configuration\.v1 content digest/);
  const group = clone(runtime);
  group.compiled.deploymentGroups[0].enabled = !group.compiled.deploymentGroups[0].enabled;
  assert.throws(() => readCatalogueRuntime(group), /compiled-provider-configuration\.v1 content digest/);
  const ref = clone(runtime);
  const other = ref.registries.routingStrategy.strategies.find((strategy: any) =>
    strategy.routingStrategyId !== ref.compiled.deploymentGroups[0].routingStrategyRef.routingStrategyId);
  ref.compiled.deploymentGroups[0].routingStrategyRef = { routingStrategyId: other.routingStrategyId, routingStrategyVersion: other.routingStrategyVersion };
  assert.throws(() => readCatalogueRuntime(ref), /compiled-provider-configuration\.v1 content digest/);
  const digest = clone(runtime);
  digest.compiled.modelGroups[0].modelGroupStrategyRef.strategyDigest = `sha256:${'0'.repeat(64)}`;
  assert.throws(() => readCatalogueRuntime(digest), /compiled-provider-configuration\.v1 content digest/);
  const missing = clone(runtime);
  delete missing.compiled.modelGroups[0].modelGroupStrategyRef.strategyDigest;
  assert.throws(() => readCatalogueRuntime(missing), 'compiled references must carry a digest');
});
