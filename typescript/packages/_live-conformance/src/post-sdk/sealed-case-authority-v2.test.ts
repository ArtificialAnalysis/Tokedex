import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { fixtureCapabilityAuthority } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { CompiledProviderConfigurationSchema, contentDigest, sealArtifact} from '@tokedex/provider-configuration';
import { testArtifact } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { createCallBudget } from '../framework/call-budget.js';
import { planScenarios } from '../framework/plan.js';
import { authorizationForPlan } from '../framework/testing/harness.js';
import { createPostSdkRunBindingV2 as createRunBinding, createPostSdkV2Authorization as createAuthorization, type PostSdkCaseBindingV2 } from './binding-v2.js';
import { createPostSdkCurrentConfigManifestV2 } from './manifest-v2.js';
import type { PortBindingV2 } from './ports-v2.js';
import { resolveSealedCaseAuthorityV2 as resolveAuthority } from './sealed-case-authority-v2.js';

const REFUSAL = 'test refusal';

function fixture() {
  const compiled = validateCompiledProviderConfiguration(testArtifact('compiled.v1.json'));
  const group = compiled.deploymentGroups.find((item) => item.clientDialectId === 'openai.chat-completions'
    && item.deploymentIds.length === 1 && item.totalNativeAttemptCeiling === 1
    && singleWireOperation(item).effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === 'behavior.chat.history.v1'));
  assert.ok(group, 'the test catalogue needs a single-deployment Chat Group with Chat history');
  const groupId = group.groupId;
  const manifest = createPostSdkCurrentConfigManifestV2({ compiled, reviewId: 'review.post-sdk.sealed-authority.test', implementationClosureDigest: contentDigest('test', { closure: 'sealed-authority' }), caseId: 'post-sdk.current-config.openai-chat.v2', groupId, behaviorContractIds: ['behavior.chat.history.v1'] });
  const plan = planScenarios(manifest, compiled, fixtureCapabilityAuthority(compiled));
  const authorization = authorizationForPlan(plan);
  const budget = createCallBudget({ budgetId: 'budget.post-sdk.sealed-authority', authorization });
  const v2Authorization = createPostSdkV2Authorization({ plan, authorization, compiled, selections: [{ caseId: plan.orderedCases[0]!.scenario.caseId, groupId }] });
  const binding = createPostSdkRunBindingV2({ plan, authorization, budget, compiled, v2Authorization, cases: plan.orderedCases.map((authority) => ({ authority, groupId, deploymentId: authority.scenario.route.deploymentId, operationId: authority.scenario.route.operationId })) });
  const caseBinding = binding.cases[0]!;
  const portBinding: PortBindingV2 = Object.freeze({ implementationId: caseBinding.authority.scenario.route.trustedImplementationId, revision: caseBinding.authority.executorContractRevision, implementationClosureDigest: caseBinding.authority.implementationClosureDigest, compiledConfigurationDigest: compiled.contentDigest, compiledConfigurationRevision: compiled.revision, groupId: caseBinding.groupId, groupAuthorityDigest: caseBinding.groupAuthorityDigest! });
  return { compiled, caseBinding, portBinding };
}

function withRoute(caseBinding: PostSdkCaseBindingV2, route: Partial<PostSdkCaseBindingV2['authority']['scenario']['route']>): PostSdkCaseBindingV2 {
  const { authority } = caseBinding;
  return { ...caseBinding, authority: { ...authority, scenario: { ...authority.scenario, route: { ...authority.scenario.route, ...route } } } };
}

test('a sealed case resolves to the Deployment, operation and Group it names', () => {
  const f = fixture();
  const resolved = resolveSealedCaseAuthorityV2({ compiled: f.compiled, caseBinding: f.caseBinding, binding: f.portBinding }, REFUSAL);
  assert.equal(resolved.deployment.deploymentId, f.caseBinding.deploymentId);
  assert.equal(resolved.operation.operationId, f.caseBinding.operationId);
  assert.equal(resolved.group.groupId, f.caseBinding.groupId);
});

test('any mismatch between the port binding, the sealed case and the compiled configuration is refused with the caller message', () => {
  const f = fixture();
  const route = f.caseBinding.authority.scenario.route;
  const cases: readonly [string, PostSdkCaseBindingV2, PortBindingV2][] = [
    ['unknown Deployment', { ...f.caseBinding, deploymentId: 'deployment.unknown' }, f.portBinding],
    ['unknown operation', { ...f.caseBinding, operationId: 'operation.unknown' }, f.portBinding],
    ['unknown Group', { ...f.caseBinding, groupId: 'group.unknown' }, f.portBinding],
    ['configuration revision', f.caseBinding, { ...f.portBinding, compiledConfigurationRevision: 'other' }],
    ['configuration digest', f.caseBinding, { ...f.portBinding, compiledConfigurationDigest: 'other' }],
    ['implementation', f.caseBinding, { ...f.portBinding, implementationId: 'other' }],
    ['executor revision', f.caseBinding, { ...f.portBinding, revision: 'other' }],
    ['implementation closure', f.caseBinding, { ...f.portBinding, implementationClosureDigest: 'other' }],
    ['route Deployment', withRoute(f.caseBinding, { deploymentId: 'other' }), f.portBinding],
    ['route operation', withRoute(f.caseBinding, { operationId: 'other' }), f.portBinding],
    ['route provider dialect', withRoute(f.caseBinding, { providerDialectId: `${route.providerDialectId}.other` }), f.portBinding],
    ['route auth profile', withRoute(f.caseBinding, { authProfileId: 'other' }), f.portBinding],
    ['port Group', f.caseBinding, { ...f.portBinding, groupId: 'other' }],
    ['port Group digest', f.caseBinding, { ...f.portBinding, groupAuthorityDigest: 'other' }],
    ['case Group digest', { ...f.caseBinding, groupAuthorityDigest: 'other' }, f.portBinding],
  ];
  for (const [name, caseBinding, binding] of cases) {
    assert.throws(() => resolveSealedCaseAuthorityV2({ compiled: f.compiled, caseBinding, binding }, REFUSAL), { message: REFUSAL }, name);
  }
});

test('a valid Group that does not list the case Deployment is refused', () => {
  const f = fixture();
  const group = f.compiled.deploymentGroups.find((item) => !item.deploymentIds.includes(f.caseBinding.deploymentId) && singleWireOperation(item).operationId === f.caseBinding.operationId);
  assert.ok(group);
  const groupAuthorityDigest = contentDigest('live-conformance-v2-selected-group.v1', group as never);
  const caseBinding = { ...f.caseBinding, groupId: group.groupId, groupAuthorityDigest };
  const binding = { ...f.portBinding, groupId: group.groupId, groupAuthorityDigest };
  assert.throws(() => resolveSealedCaseAuthorityV2({ compiled: f.compiled, caseBinding, binding }, REFUSAL), { message: REFUSAL });
});

test('an undeclared second operation on the same Deployment cannot stand in for the operation the Group selects', () => {
  const f = fixture();
  const input = structuredClone(f.compiled);
  const deployment = input.deployments.find((item) => item.deploymentId === f.caseBinding.deploymentId)!;
  const alternate = input.deployments.flatMap((item) => item.operations).find((item) => item.operationId !== f.caseBinding.operationId);
  assert.ok(alternate);
  deployment.operations.push(structuredClone(alternate));
  const { contentDigest: _digest, ...body } = input;
  const compiled = CompiledProviderConfigurationSchema.parse(sealArtifact('compiled-provider-configuration.v1', body));
  const caseBinding = { ...withRoute(f.caseBinding, { operationId: alternate.operationId, providerDialectId: alternate.providerDialectId, authProfileId: alternate.authProfileId }), operationId: alternate.operationId };
  const binding = { ...f.portBinding, compiledConfigurationDigest: compiled.contentDigest, compiledConfigurationRevision: compiled.revision };
  assert.throws(() => resolveSealedCaseAuthorityV2({ compiled, caseBinding, binding }, REFUSAL), {
    message: `Deployment ${deployment.deploymentId} has 2 operations; it serves exactly one`,
  });
});

function createPostSdkRunBindingV2(input: Parameters<typeof createRunBinding>[0]) { return createRunBinding(input, fixtureCapabilityAuthority(input.compiled)); }
function createPostSdkV2Authorization(input: Parameters<typeof createAuthorization>[0]) { return createAuthorization(input, fixtureCapabilityAuthority(input.compiled)); }
function resolveSealedCaseAuthorityV2(input: Parameters<typeof resolveAuthority>[0], refusal: string) { return resolveAuthority(input, refusal, fixtureCapabilityAuthority(input.compiled)); }
