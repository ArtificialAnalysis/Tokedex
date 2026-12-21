import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { fixtureCapabilityAuthority } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { contentDigest} from '@tokedex/provider-configuration';
import { testArtifact } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { createCallBudget } from '../framework/call-budget.js';
import { planScenarios } from '../framework/plan.js';
import { authorizationForPlan } from '../framework/testing/harness.js';
import { createPostSdkRunBindingV2 as createRunBinding, createPostSdkV2Authorization as createAuthorization } from './binding-v2.js';
import { createPostSdkCurrentConfigManifestV2 } from './manifest-v2.js';
import { createPrerequisitePortV2 } from './ports-v2.js';
import { createFinalEvidenceV2, createRunControllerV2 } from './run-controller-v2.js';
import { createControlledClientRequestPortsV2 } from './controlled-client-request-v2.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => { resolve = yes; });
  return { promise, resolve };
}

function fixture(maxCalls: number) {
  const compiled = validateCompiledProviderConfiguration(testArtifact('compiled.v1.json'));
  const group = compiled.deploymentGroups.find((item) => item.clientDialectId === 'openai.responses'
    && item.deploymentIds.length === 1 && item.totalNativeAttemptCeiling === 1
    && singleWireOperation(item).effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === 'behavior.responses.history.v1'));
  assert.ok(group, 'the test catalogue needs a single-deployment Responses Group with Responses history');
  const groupId = group.groupId;
  const manifest = createPostSdkCurrentConfigManifestV2({ compiled, reviewId: 'review.client-lifetime.test',
    implementationClosureDigest: contentDigest('test', { closure: 'client-lifetime' }),
    caseId: 'post-sdk.client-lifetime.test', groupId, minCalls: 3, maxCalls,
    behaviorContractIds: ['behavior.responses.history.v1'] });
  const plan = planScenarios(manifest, compiled, fixtureCapabilityAuthority(compiled));
  const authorization = authorizationForPlan(plan);
  const budget = createCallBudget({ budgetId: 'budget.client-lifetime.test', authorization });
  const v2Authorization = createPostSdkV2Authorization({ plan, authorization, compiled,
    selections: [{ caseId: plan.orderedCases[0]!.scenario.caseId, groupId }] });
  const binding = createPostSdkRunBindingV2({ plan, authorization, budget, compiled, v2Authorization,
    cases: plan.orderedCases.map((authority) => ({ authority, groupId, deploymentId: authority.scenario.route.deploymentId, operationId: authority.scenario.route.operationId })) });
  const caseBinding = binding.cases[0]!;
  const portBinding = Object.freeze({ implementationId: caseBinding.authority.scenario.route.trustedImplementationId,
    revision: caseBinding.authority.executorContractRevision, implementationClosureDigest: caseBinding.authority.implementationClosureDigest,
    compiledConfigurationDigest: compiled.contentDigest, compiledConfigurationRevision: compiled.revision,
    groupId, groupAuthorityDigest: caseBinding.groupAuthorityDigest! });
  return { compiled, binding, caseBinding, portBinding };
}

test('real controller accounts each delivered request and requires all three client oracles', async () => {
  const f = fixture(4);
  const delivered = [deferred(), deferred(), deferred()];
  const abort = new AbortController();
  let credentialReads = 0;
  let nativeCalls = 0;
  const ports = createControlledClientRequestPortsV2<number>({ compiled: f.compiled, capabilityAuthority: fixtureCapabilityAuthority(f.compiled), caseBinding: f.caseBinding,
    binding: f.portBinding, signal: abort.signal, timeoutMs: 5000,
    validatePublicRequest: (number) => assert.ok(number >= 1 && number <= 3),
    assertNativeRequest: (request) => assert.equal(request.url, 'https://api.openai.com/v1/responses'),
    rawFetch: async () => { nativeCalls++; return new Response('synthetic'); },
    deliverPublicRequest: async (number, { fetchImpl, afterDelivery }) => {
      const response = await fetchImpl('https://api.openai.com/v1/responses');
      assert.equal(await response.text(), 'synthetic');
      const outcome = afterDelivery();
      delivered[number - 1]!.resolve();
      return outcome;
    },
  });
  const controller = createRunControllerV2({ binding: f.binding,
    prerequisites: [createPrerequisitePortV2({ binding: f.portBinding, acquire: () => { credentialReads++; return true; } })],
    transport: [ports.transport], executors: [ports.executor] });
  ports.attachController(controller);
  for (let turn = 1; turn <= 3; turn++) {
    const request = ports.submit(turn);
    await delivered[turn - 1]!.promise;
    assert.equal(ports.completed, false);
    await ports.finishTurn(turn, () => undefined);
    await request;
  }
  controller.finalize();
  const evidence = createFinalEvidenceV2(controller);
  assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [3, 3, 3]);
  assert.equal(ports.completed, true);
  await assert.rejects(ports.submit(4), /closed/);
  assert.deepEqual([credentialReads, nativeCalls], [3, 3]);
});

test('an extra queued request at the reviewed cap cannot acquire a credential or fetch', async () => {
  const f = fixture(3);
  const delivered = [deferred(), deferred(), deferred()];
  let credentialReads = 0;
  let nativeCalls = 0;
  const ports = createControlledClientRequestPortsV2<number>({ compiled: f.compiled, capabilityAuthority: fixtureCapabilityAuthority(f.compiled), caseBinding: f.caseBinding,
    binding: f.portBinding, signal: new AbortController().signal, timeoutMs: 5000,
    validatePublicRequest: () => undefined, assertNativeRequest: () => undefined,
    rawFetch: async () => { nativeCalls++; return new Response('synthetic'); },
    deliverPublicRequest: async (number, { fetchImpl, afterDelivery }) => {
      await (await fetchImpl('https://api.openai.com/v1/responses')).text();
      const outcome = afterDelivery();
      delivered[number - 1]!.resolve();
      return outcome;
    },
  });
  const controller = createRunControllerV2({ binding: f.binding,
    prerequisites: [createPrerequisitePortV2({ binding: f.portBinding, acquire: () => { credentialReads++; return true; } })],
    transport: [ports.transport], executors: [ports.executor] });
  ports.attachController(controller);
  for (let turn = 1; turn <= 2; turn++) {
    const request = ports.submit(turn);
    await delivered[turn - 1]!.promise;
    await ports.finishTurn(turn, () => undefined);
    await request;
  }
  const last = assert.rejects(ports.submit(3));
  await delivered[2]!.promise;
  await assert.rejects(ports.submit(4));
  await last;
  controller.finalize();
  assert.equal(ports.completed, false);
  assert.deepEqual([credentialReads, nativeCalls], [3, 3]);
  const evidence = createFinalEvidenceV2(controller);
  assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [3, 3, 3]);
  assert.ok(evidence.rows.some((row) => row.reason === 'max-calls-without-pass'));
});

test('HTTP delivery cannot mint a pass without the lifecycle outcome or override continue', async () => {
  for (const mode of ['omitted', 'overridden'] as const) {
    const f = fixture(4);
    const delivered = [deferred(), deferred(), deferred()];
    let nativeCalls = 0;
    const ports = createControlledClientRequestPortsV2<number>({ compiled: f.compiled, capabilityAuthority: fixtureCapabilityAuthority(f.compiled), caseBinding: f.caseBinding,
      binding: f.portBinding, signal: new AbortController().signal, timeoutMs: 5000,
      validatePublicRequest: () => undefined, assertNativeRequest: () => undefined,
      rawFetch: async () => { nativeCalls++; return new Response('synthetic'); },
      deliverPublicRequest: async (number, { fetchImpl, afterDelivery }) => {
        await (await fetchImpl('https://api.openai.com/v1/responses')).text();
        if (number === 3 && mode === 'omitted') { delivered[2]!.resolve(); return 'passed'; }
        const outcome = afterDelivery();
        delivered[number - 1]!.resolve();
        const approved = await outcome;
        return number === 3 ? 'passed' : approved;
      },
    });
    const controller = createRunControllerV2({ binding: f.binding,
      prerequisites: [createPrerequisitePortV2({ binding: f.portBinding, acquire: () => true })],
      transport: [ports.transport], executors: [ports.executor] });
    ports.attachController(controller);
    for (let turn = 1; turn <= 2; turn++) {
      const request = ports.submit(turn);
      await delivered[turn - 1]!.promise;
      await ports.finishTurn(turn, () => undefined);
      await request;
    }
    const last = assert.rejects(ports.submit(3));
    await delivered[2]!.promise;
    if (mode === 'overridden') await assert.rejects(ports.submit(4));
    await last;
    controller.finalize();
    const evidence = createFinalEvidenceV2(controller);
    assert.equal(evidence.rows.some((row) => row.reason === 'case-passed'), false);
    assert.ok(evidence.rows.some((row) => row.reason === 'executor-rejected'));
    assert.equal(nativeCalls, 3);
    assert.equal(ports.completed, false);
  }
});

function createPostSdkRunBindingV2(input: Parameters<typeof createRunBinding>[0]) { return createRunBinding(input, fixtureCapabilityAuthority(input.compiled)); }
function createPostSdkV2Authorization(input: Parameters<typeof createAuthorization>[0]) { return createAuthorization(input, fixtureCapabilityAuthority(input.compiled)); }
