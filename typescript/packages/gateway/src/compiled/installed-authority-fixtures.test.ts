import assert from 'node:assert/strict';
import { describe, it, test } from 'vitest';
import type { StrategyTree, UpstreamCapabilityAuthority } from '@tokedex/provider-configuration';
import { createEngine } from '@tokedex/engine';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { builtInRouterTestAuthority, composeInstalledCompiledGatewayAuthority, defaultTestAuthority, reviewedSourceGroup, reviewedSourceGroupPair, reviewedSourceGroups, testCatalogueInstalledAuthority, testCatalogueInstalledSources } from './installed-authority.fixtures.js';
import { createAdminConfiguration } from './admin-configuration.js';
import { accessModels } from '../access/control-plane.fixtures.js';
// Tests testCatalogueInstalledAuthority() itself against the catalogue file it composes, so names it directly.

test('the test-catalogue installed authority admits the test catalogue and its authoring recompiles to it', () => {
  const installed = testCatalogueInstalledAuthority();
  assert.equal(testCatalogueInstalledAuthority(), installed);
  assert.equal((installed.authority.input as { contentDigest?: unknown }).contentDigest, testCatalogue().compiled.contentDigest);
  assert.equal(installed.initialAdminConfiguration.compiled.contentDigest, testCatalogue().compiled.contentDigest);
  assert.equal(installed.authority.modelMetadata?.modelMetadataContentDigest, testCatalogue().modelMetadata?.contentDigest);
  assert.doesNotThrow(() => installed.validate());
});

function assertDeepFrozen(value: unknown): void {
  if (value !== null && typeof value === 'object') {
    assert.equal(Object.isFrozen(value), true);
    for (const child of Object.values(value)) assertDeepFrozen(child);
  }
}

test('the default state authority keeps every dialect and ModelGroup with a smaller immutable source', () => {
  const small = defaultTestAuthority();
  const full = testCatalogueInstalledAuthority();
  const input = small.authority.input as ReturnType<typeof testCatalogue>['compiled'];
  const complete = testCatalogue().compiled;
  assert.equal(defaultTestAuthority(), small);
  assert.notEqual(small, full);
  assert.ok(input.deploymentGroups.length < complete.deploymentGroups.length / 2);
  assert.ok(input.deployments.length < complete.deployments.length);
  assert.deepEqual(input.modelGroups?.map((group) => group.modelGroupId), complete.modelGroups?.map((group) => group.modelGroupId));
  const dialects = new Set(complete.deploymentGroups.map((group) => group.clientDialectId));
  for (const dialect of dialects) assert.ok(reviewedSourceGroups(small, dialect).length >= 2, dialect);
  const { model, otherModel } = accessModels(small);
  assert.notEqual(model, otherModel, 'access tests retain two Google-wire models addressable on every dialect');
  assertDeepFrozen(small.authoring);
  assertDeepFrozen(input);
  assert.doesNotThrow(() => small.validate());
});

test('generic admission rechecks trusted callbacks and isolates caller-owned candidates', () => {
  const sources = testCatalogueInstalledSources();
  let validations = 0;
  const installed = composeInstalledCompiledGatewayAuthority({
    ...sources,
    composition() {
      const composition = sources.composition();
      return { ...composition, validator: { validate(input, authority) {
        validations++;
        return composition.validator.validate(input, authority);
      } } };
    },
  });
  const admitted = installed.authority;
  assertDeepFrozen(admitted.input);
  assert.equal(validations, 1);
  installed.validate();
  installed.validate();
  assert.equal(installed.admit(admitted.input).input, admitted.input);
  assert.equal(validations, 4, 'a generic validator may retain mutable state and must run for each admission');

  const mutable = structuredClone(sources.compiled);
  const first = installed.admit(mutable);
  const second = installed.admit(mutable);
  assert.notEqual(first.input, second.input);
  assert.notEqual(first.input, mutable);
  assert.equal(Object.isFrozen(mutable), false, 'admission does not freeze a caller-owned object');
  assertDeepFrozen(first.input);
  assert.equal(validations, 6);
  mutable.deployments[0]!.upstreamModelId = 'tampered-after-admission';
  assert.throws(() => installed.admit(mutable), /content digest/);
  assert.equal(validations, 6, 'canonical validation rejects the changed candidate before executable admission');

  const frozenCallerInput = Object.freeze(structuredClone(sources.compiled));
  assert.notEqual(installed.admit(frozenCallerInput).input, installed.admit(frozenCallerInput).input);
});

test('reviewed immutable factories reuse complete plans and still observe public validator overrides', () => {
  const installed = composeInstalledCompiledGatewayAuthority(testCatalogueInstalledSources(), true);
  const admitted = installed.authority;
  assert.ok(admitted.composition.admittedPlan);
  assert.equal(Object.isFrozen(admitted.composition), true);
  const engine = (authority = admitted) => createEngine({ mode: 'compiled', compiled: {
    input: authority.input, composition: authority.composition,
    ports: { authentication: { resolve() { throw new Error('unexpected credentials'); }, isReady: () => false }, continuationStore: createInMemoryContinuationLeaseStore() },
  } });
  const group = testCatalogue().compiled.deploymentGroups.find((entry) => entry.enabled && entry.addressable !== false)!;
  const address = { tenantId: admitted.tenantId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId };
  const first = engine();
  installed.validate();
  installed.validate();
  const next = installed.admit(admitted.input);
  assert.equal(next.input, admitted.input);
  assert.notEqual(next.composition, admitted.composition);
  assert.equal(first.resolve(address), engine(next).resolve(address));
  const { modelMetadata: _modelMetadata, ...withoutMetadata } = next.composition;
  assert.notEqual(first.resolve(address), engine({ ...next, composition: withoutMetadata }).resolve(address),
    'removing the admitted metadata port requires a fresh admission');
  admitted.composition.validator.validate = () => { throw new Error('public validator override'); };
  assert.throws(() => installed.validate(), (error: unknown) => {
    assert.ok(error instanceof Error && error.cause instanceof Error);
    assert.match(error.cause.message, /public validator override/);
    return true;
  });
  assert.doesNotThrow(() => engine(next), 'one authority wrapper cannot change another admitted wrapper');
});

test('private canonical receipts accept only owned snapshots and the exact immutable capability authority', () => {
  const sources = testCatalogueInstalledSources();
  let validations = 0;
  const installed = composeInstalledCompiledGatewayAuthority({ ...sources, composition() {
    const composition = sources.composition();
    return Object.freeze({ ...composition, validator: Object.freeze({ validate(input: unknown, authority: UpstreamCapabilityAuthority) {
      validations++;
      return composition.validator.validate(input, authority);
    } }) });
  } }, true);
  const admitted = installed.authority;
  assert.equal(validations, 1, 'the complete source validator runs once before Engine binding admission');
  assertDeepFrozen(admitted.input);
  installed.validate();
  assert.equal(installed.admit(admitted.input).input, admitted.input);
  assert.equal(validations, 1);
  // A copy of the installed document is compared with it in full on every admission and takes the snapshot and
  // plan already admitted; the caller's own object is never the receipt.
  const caller = structuredClone(sources.compiled);
  const first = installed.admit(caller);
  const second = installed.admit(caller);
  assert.equal(first.input, admitted.input);
  assert.equal(second.input, admitted.input);
  assert.equal(first.composition.admittedPlan, admitted.composition.admittedPlan);
  assert.notEqual(first.input, caller);
  assert.equal(Object.isFrozen(caller), false);
  assert.equal(validations, 1, 'the content proved once is not proved again');
  caller.deployments[0]!.upstreamModelId = 'fixture-tampered-after-private-proof';
  assert.throws(() => installed.admit(caller), /content digest does not match/);
  assert.equal(validations, 2, 'the changed copy is proved, not matched by the digest it still declares');
  // A document that is not the installed one stays its caller's: each admission proves it and takes a snapshot
  // of its own, so a later change to the caller's object is proved too.
  const source = reviewedSourceGroup(sources, 'openai.chat-completions');
  const other = structuredClone(createAdminConfiguration(sources.authoring, {
    sourceEdits: { [source.groupId]: { listed: !source.discovery.listed } }, addresses: {},
  }).compiled);
  assert.notEqual(other.contentDigest, sources.compiled.contentDigest);
  const owned = [installed.admit(other).input, installed.admit(other).input] as (typeof other)[];
  assert.notEqual(owned[0], owned[1]);
  for (const snapshot of owned) {
    assert.notEqual(snapshot, other);
    assert.equal(snapshot.contentDigest, other.contentDigest);
    assertDeepFrozen(snapshot);
  }
  assert.equal(Object.isFrozen(other), false);
  assert.equal(validations, 4, 'a caller-owned document is proved on every admission');
  other.deployments[0]!.upstreamModelId = 'fixture-tampered-between-admissions';
  assert.throws(() => installed.admit(other), /content digest does not match/);
  assert.equal(validations, 5);
  const foreign = Object.freeze({ ...admitted.composition.behaviors, getBehaviorContract: () => undefined });
  assert.throws(() => admitted.composition.validator.validate(admitted.input, foreign), /does not own|contract|capabilit/);
});

test('an authority with built-in routers admits its installed document once, and proves anything that differs from it', () => {
  const installed = builtInRouterTestAuthority();
  const admitted = installed.authority;
  const plan = admitted.composition.admittedPlan!;
  assert.ok(plan.installedRouters.length > 0);
  // Its own initial compilation is the admitted snapshot, shared frozen with every reader.
  const initial = installed.initialAdminConfiguration;
  assert.equal(installed.initialAdminConfiguration, initial);
  assert.equal(initial.compiled, admitted.input);
  assertDeepFrozen(initial);
  for (const again of [installed.admit(initial.compiled, installed.authoring), installed.admit(structuredClone(admitted.input), structuredClone(installed.authoring))]) {
    assert.equal(again.input, admitted.input);
    assert.equal(again.composition.admittedPlan, plan);
  }

  // The installed content is its own proof only under the capability authority it was admitted with.
  const foreign = Object.freeze({ ...admitted.composition.behaviors, getBehaviorContract: () => undefined });
  for (const installedContent of [admitted.input, structuredClone(admitted.input)]) {
    assert.throws(() => admitted.composition.validator.validate(installedContent, foreign), /does not own|contract|capabilit/);
  }

  // Altered content under the installed digest is refused as any altered document is.
  const altered = structuredClone(admitted.input) as typeof admitted.input & { deploymentGroups: { discovery: { listed: boolean } }[] };
  altered.deploymentGroups[0]!.discovery.listed = !altered.deploymentGroups[0]!.discovery.listed;
  assert.throws(() => installed.admit(altered, installed.authoring), /content digest does not match/);

  // A different document, honestly sealed, is admitted in full: its own snapshot and plan, with the routers resolved for it.
  const member = installed.memberRoots!.members[0]!;
  const edited = createAdminConfiguration(installed.authoring, { sourceEdits: { [member]: { enabled: false } }, addresses: {} }, undefined, installed.memberRoots);
  const other = installed.admit(edited.compiled, edited.compiledAuthoring);
  assert.notEqual(other.input, admitted.input);
  assert.equal((other.input as { contentDigest: string }).contentDigest, edited.compiled.contentDigest);
  const otherPlan = other.composition.admittedPlan!;
  assert.notEqual(otherPlan, plan);
  assert.notDeepEqual(otherPlan.detachedRouterReview, plan.detachedRouterReview);
});

test('private immutable factories deeply freeze selected values even when their roots were already frozen', () => {
  const sources = testCatalogueInstalledSources();
  const composition = sources.composition();
  const installed = composeInstalledCompiledGatewayAuthority({ ...sources, composition: () => composition }, true);
  const group = sources.compiled.deploymentGroups[0]!;
  const source = composition.routingStrategies.get(group.routingStrategy.routingStrategyId, group.routingStrategy.routingStrategyVersion)!;
  assert.equal(Object.isFrozen(source), true);
  const admitted = installed.authority;
  const selected = admitted.composition.routingStrategies.get(group.routingStrategy.routingStrategyId, group.routingStrategy.routingStrategyVersion);
  assert.equal(selected, source);
  assertDeepFrozen(selected);
  assert.throws(() => source.withinGroupRetryableFailureClasses.push('timeout'), TypeError);
  assert.doesNotThrow(() => installed.validate());
});

test('private immutable metadata getters expose frozen prices, sources, schedules, quality facts and variants', () => {
  const installed = composeInstalledCompiledGatewayAuthority(testCatalogueInstalledSources(), true);
  const authority = installed.authority;
  const metadata = testCatalogue().modelMetadata!;
  const endpoint = metadata.endpoints[0]!;
  const price = authority.modelMetadata!.price(endpoint.endpointId);
  const sources = authority.modelMetadata!.sources(endpoint.endpointId);
  assert.ok(price && sources);
  assertDeepFrozen(price);
  assertDeepFrozen(sources);
  assert.equal(Reflect.set(price, 'input', '999999'), false);
  const schedule = authority.modelMetadata!.schedule(endpoint.endpointId);
  assert.ok(schedule && schedule.length > 0);
  assert.deepEqual(schedule, endpoint.schedule);
  assertDeepFrozen(schedule);
  assert.equal(Reflect.set(schedule[0]!.prices, 'input', '999999'), false);
  assert.equal(authority.modelMetadata!.schedule('unknown-endpoint'), undefined);
  assert.ok(metadata.rankingAsOf);
  assert.equal(authority.modelMetadata!.rankingAsOf, metadata.rankingAsOf);
  const ranked = metadata.models.flatMap((model) => model.variants
    .filter((variant) => variant.intelligenceIndex !== null)
    .map((variant) => ({ modelId: model.modelId, variantId: variant.variantId })))[0]!;
  assert.ok(ranked);
  const quality = authority.modelMetadata!.intelligence(ranked.modelId, ranked.variantId);
  assert.ok(quality);
  assertDeepFrozen(quality);
  assert.equal(Reflect.set(quality, 'value', -1), false);
  const model = metadata.models[0]!;
  const variants = authority.modelMetadata!.variants(model.modelId);
  assert.deepEqual(variants, model.variants);
  assertDeepFrozen(variants);
  assert.equal(Reflect.set(variants![0]!, 'reasoning', !variants![0]!.reasoning), false);
  assert.equal(authority.modelMetadata!.variants('unknown-model'), undefined);
  assert.equal(authority.composition.modelMetadata!.price(endpoint.endpointId), price);
  assert.doesNotThrow(() => installed.validate());
});

test('generic validators observe mutable receiver state and replacement receivers with the same function', () => {
  const sources = testCatalogueInstalledSources();
  const original = sources.composition();
  function validate(this: { allowed: boolean }, input: unknown, authority: UpstreamCapabilityAuthority) {
    if (!this.allowed) throw new Error('mutable validator receiver refused');
    return original.validator.validate(input, authority);
  }
  const composition = { ...original, validator: { allowed: true, validate } };
  const installed = composeInstalledCompiledGatewayAuthority({ ...sources, composition: () => composition });
  const admitted = installed.authority;
  composition.validator.allowed = false;
  assert.throws(() => admitted.composition.validator.validate(admitted.input, composition.behaviors), /mutable validator receiver refused/);
  composition.validator = { allowed: false, validate };
  assert.throws(() => admitted.composition.validator.validate(admitted.input, composition.behaviors), /mutable validator receiver refused/);
  composition.validator.allowed = true;
  assert.doesNotThrow(() => installed.validate());
});

test('cached installed validation still checks replacement capability authorities and executable registries', () => {
  const sources = testCatalogueInstalledSources();
  const composition = sources.composition();
  const installed = composeInstalledCompiledGatewayAuthority({ ...sources, composition: () => composition });
  const admitted = installed.authority;
  const foreign = Object.freeze({ ...composition.behaviors, getBehaviorContract: () => undefined });
  assert.throws(() => admitted.composition.validator.validate(admitted.input, foreign), /does not own|contract|capabilit/);

  composition.adapters.get = () => undefined;
  assert.throws(() => installed.validate(), /compiled deployment bindings are not admitted/);
});

test('cached installed validation observes a replaced trusted validator', () => {
  const sources = testCatalogueInstalledSources();
  const composition = sources.composition();
  const installed = composeInstalledCompiledGatewayAuthority({ ...sources, composition: () => composition });
  const admitted = installed.authority;
  composition.validator.validate = () => { throw new Error('replacement validator refused'); };
  assert.throws(() => admitted.composition.validator.validate(admitted.input, composition.behaviors), /replacement validator refused/);
});

test('mutable capability authorities cannot reuse an installed proof', () => {
  const sources = testCatalogueInstalledSources();
  const original = sources.composition();
  const behaviors = { ...original.behaviors };
  const installed = composeInstalledCompiledGatewayAuthority({ ...sources, composition: () => ({ ...original, behaviors }) });
  const admitted = installed.authority;
  behaviors.getBehaviorContract = () => undefined;
  assert.throws(() => installed.admit(admitted.input), /does not own|contract|capabilit/);
});

test('a frozen capability wrapper with mutable lookup state cannot reuse an installed proof', () => {
  const sources = testCatalogueInstalledSources();
  const original = sources.composition();
  let refused = false;
  const behaviors = Object.freeze({ ...original.behaviors,
    getBehaviorContract: (id: string) => refused ? undefined : original.behaviors.getBehaviorContract(id),
  });
  const installed = composeInstalledCompiledGatewayAuthority({ ...sources, composition: () => ({ ...original, behaviors }) });
  const admitted = installed.authority;
  refused = true;
  assert.throws(() => installed.admit(admitted.input), /does not own|contract|capabilit/);
});

test('admission isolates unknown strategy predicates before freezing its cached snapshot', () => {
  const sources = testCatalogueInstalledSources();
  const installed = composeInstalledCompiledGatewayAuthority(sources);
  const filter = Object.freeze({ price: { '>=': 0 } });
  const tree: StrategyTree = { language: 'strategy-tree.v1', strategy: { pipeline: [{ filter }] },
    facts: { price: { source: 'token-blend', priceBlend: { inputWeight: 3, outputWeight: 1 } } },
    maximumNativeAttempts: 1, fallbackEligibleFailureClasses: [],
  };
  const candidate = createAdminConfiguration(sources.authoring, {
    sourceEdits: {}, addresses: { 'openai.chat-completions': { 'test/filter': { target: { modelGroupId: 'filtered' }, replaces: null } } },
    modelGroupStrategies: { measured: tree },
    modelGroups: { filtered: {
      strategy: { operator: 'measured' }, members: [{ sourceGroupIds: { 'openai.chat-completions': 'openai-fixture-openai-chat-none-tools-chat' } }],
      maxRequestNativeAttempts: 1, fallbackEligibleFailureClasses: [], enabled: true, listed: true,
    } },
  }).compiled;
  for (const strategy of [...candidate.modelGroupStrategies!, ...candidate.modelGroups!.map((group) => group.modelGroupStrategy)]) {
    strategy.strategy = { pipeline: strategy.strategy.pipeline.map((step) => 'filter' in step ? { filter } : step) };
  }
  const admitted = installed.admit(candidate);
  assert.equal(Object.isFrozen(filter.price), false, 'admission does not freeze caller-owned unknown subtrees');
  assertDeepFrozen(admitted.input);
  filter.price['>='] = 100;
  assert.equal(installed.admit(admitted.input).input, admitted.input, 'the immutable admitted predicate is independent of its source');
  assert.throws(() => installed.admit(candidate), /content digest/);
});

describe('reviewed source Group fixtures', () => {
  const installed = testCatalogueInstalledAuthority();

  it('returns the first one or two sources, distinct by public id', () => {
    const [first, second] = reviewedSourceGroupPair(installed, 'openai.responses');
    assert.deepEqual(reviewedSourceGroup(installed, 'openai.responses'), first);
    assert.notEqual(first.publicModelId, second.publicModelId);
  });

  it('refuses, naming the dialect and the count, when there are too few', () => {
    assert.throws(() => reviewedSourceGroup(installed, 'unknown.dialect'), /installs 0 reviewed source Groups on unknown\.dialect; the test needs 1/);
    const tenant = installed.authoring.tenantConfiguration as { deploymentGroups: unknown[] };
    const one = reviewedSourceGroups(installed, 'openai.responses').slice(0, 1);
    const narrowed = { authoring: { ...installed.authoring, tenantConfiguration: { ...tenant, deploymentGroups: one } } } as typeof installed;
    assert.throws(() => reviewedSourceGroupPair(narrowed, 'openai.responses'), /installs 1 reviewed source Groups on openai\.responses; the test needs 2/);
  });
});
