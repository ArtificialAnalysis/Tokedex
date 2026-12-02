import assert from 'node:assert/strict';
import { test } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentDigest } from '@tokedex/provider-configuration';
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
const compiled = getCompiledProviderConfiguration();
import { createCallBudget } from '../framework/call-budget.js';
import { planInstalledScenariosV2 as planScenarios } from './installed-plan-v2.js';
import { authorizationForPlan } from '../framework/testing/harness.js';
import { createPostSdkRunBindingV2, createPostSdkV2Authorization } from './binding-v2.js';
import { createPostSdkAdaptiveDiagnosticManifestV2, POST_SDK_ADAPTIVE_DIAGNOSTIC_CASE_ID_V2 as caseId, POST_SDK_ADAPTIVE_DIAGNOSTIC_CONTRACT_V2 } from './adaptive-diagnostic-manifest-v2.js';
import { createNativeTransportPortV2, createPreparedExecutorPortV2, createPrerequisitePortV2 } from './ports-v2.js';
import { createFinalEvidenceV2, createRunControllerV2 } from './run-controller-v2.js';
import { createFinalEvidenceDestinationV2, persistFinalEvidenceV2 } from './evidence-persistence-v2.js';
import { parseFinalEvidenceV2 } from './evidence-schema-v2.js';

const success = { reachedStage: 'reasoning-content', engineReturned: true, positiveUsage: true, nativeReasoningPresent: true, reasoningPresent: true, toolPresent: true, associatedSignedReasoningPresent: true, reasoningPartsValid: true, visibleNoToolMessagePresent: 'not-observed' } as const;
type Execute = Parameters<typeof createPreparedExecutorPortV2>[0]['execute'];
function fixture(execute: Execute, diagnostic = true) {
  const plan = planScenarios(createPostSdkAdaptiveDiagnosticManifestV2({ compiled, reviewId: 'review.diagnostic.test', implementationClosureDigest: contentDigest('test', { closure: 1 }) }), compiled);
  const authorization = authorizationForPlan(plan);
  const budget = createCallBudget({ budgetId: 'budget.diagnostic.test', authorization });
  const authority = plan.orderedCases[0]!;
  const groupId = 'anthropic-claude-sonnet-5-messages';
  const binding = createPostSdkRunBindingV2({ plan, authorization, budget, compiled, v2Authorization: createPostSdkV2Authorization({ plan, authorization, compiled, selections: [{ caseId, groupId }] }), cases: [{ authority, groupId, deploymentId: authority.scenario.route.deploymentId, operationId: authority.scenario.route.operationId }] });
  const item = binding.cases[0]!;
  const port = { compiledConfigurationDigest: plan.source.compiledConfigurationDigest, compiledConfigurationRevision: plan.source.compiledConfigurationRevision, implementationId: authority.scenario.route.trustedImplementationId, revision: authority.executorContractRevision, implementationClosureDigest: authority.implementationClosureDigest, groupId, groupAuthorityDigest: item.groupAuthorityDigest! };
  const controller = createRunControllerV2({ binding, ...(diagnostic ? { diagnosticContract: { caseId, ...POST_SDK_ADAPTIVE_DIAGNOSTIC_CONTRACT_V2 } } : {}), prerequisites: [createPrerequisitePortV2({ binding: port, acquire: () => true })], transport: [createNativeTransportPortV2({ binding: port, dispatch: async () => new Response('{}') })], executors: [createPreparedExecutorPortV2({ binding: port, execute })] });
  return { controller, binding };
}
function run(signal = new AbortController().signal) { return { caseId, callNumber: 1, validateRequest: () => undefined, signal, timeoutMs: 1000 }; }

test('diagnostic observer is immutable, one-shot and expires after executor and finalization', async () => {
  let retained: ((value: unknown) => void) | undefined;
  const { controller } = fixture(async ({ resolvePrerequisite, nativeTransport, observeDiagnostic }) => {
    retained = observeDiagnostic;
    assert.ok(retained);
    assert.throws(() => retained!(success), /no longer active/);
    resolvePrerequisite(); await nativeTransport();
    const candidate = { ...success };
    retained(candidate);
    Object.assign(candidate, { reasoningPartsValid: false });
    assert.throws(() => retained!(success), /already recorded/);
    return 'passed';
  });
  await assert.rejects(controller.run(run()), /diagnostic-observed/);
  assert.throws(() => retained!(success), /no longer active/);
  controller.finalize();
  assert.throws(() => retained!(success), /no longer active/);
  const evidence = createFinalEvidenceV2(controller);
  assert.equal(evidence.status, 'diagnostic-completed');
  assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1]);
  assert.deepEqual(evidence.diagnostic?.observation, success);
  assert.ok(!evidence.rows.some(row => row.reason === 'case-passed'));
});

test('diagnostic observer rejects malformed stages and preserves signed-state failure', async () => {
  const failure = { ...success, reachedStage: 'signed-state', associatedSignedReasoningPresent: false, reasoningPartsValid: 'not-observed' };
  const { controller, binding } = fixture(async ({ resolvePrerequisite, nativeTransport, observeDiagnostic }) => {
    resolvePrerequisite(); await nativeTransport(); assert.ok(observeDiagnostic);
    assert.throws(() => observeDiagnostic({ ...failure, reachedStage: 'no-tool-visible' }), /stage mismatch/);
    observeDiagnostic(failure);
    throw new Error('synthetic assertion failure');
  });
  await assert.rejects(controller.run(run()), /executor-rejected/);
  controller.finalize();
  const evidence = createFinalEvidenceV2(controller);
  assert.equal(evidence.reason, 'executor-rejected');
  assert.equal(evidence.status, 'failed');
  assert.deepEqual(evidence.diagnostic?.observation, failure);
  assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1]);
  const directory = await mkdtemp(join(tmpdir(), 'aa-diagnostic-signed-failure-'));
  try {
    const destination = await createFinalEvidenceDestinationV2({ directory, binding });
    const path = await persistFinalEvidenceV2({ destination, evidence });
    const persisted = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(persisted.diagnostic.observation, failure);
    assert.equal(persisted.reason, 'executor-rejected');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('diagnostic observer expires on cancellation', async () => {
  const abort = new AbortController();
  let retained: ((value: unknown) => void) | undefined;
  const { controller } = fixture(async ({ resolvePrerequisite, nativeTransport, observeDiagnostic }) => {
    resolvePrerequisite(); await nativeTransport(); retained = observeDiagnostic;
    abort.abort();
    assert.throws(() => retained!(success), /no longer active/);
    return 'passed';
  });
  await assert.rejects(controller.run(run(abort.signal)), /cancelled/);
  controller.finalize();
  assert.throws(() => retained!(success), /no longer active/);
  assert.equal(createFinalEvidenceV2(controller).reason, 'cancelled');
});

test('diagnostic cannot pass without an observation', async () => {
  const { controller } = fixture(async ({ resolvePrerequisite, nativeTransport }) => { resolvePrerequisite(); await nativeTransport(); return 'passed'; });
  await assert.rejects(controller.run(run()), /executor-rejected/);
  controller.finalize();
  assert.equal(createFinalEvidenceV2(controller).status, 'failed');
});

test('sealed diagnostic binding cannot omit its observation contract', () => {
  assert.throws(
    () => fixture(async ({ resolvePrerequisite, nativeTransport }) => {
      resolvePrerequisite(); await nativeTransport(); return 'passed';
    }, false),
    /requires its sealed observation contract/,
  );
});

test('parser rejects re-digested ordinary-pass and failed-frontier diagnostic completion', async () => {
  const { controller } = fixture(async ({ resolvePrerequisite, nativeTransport, observeDiagnostic }) => {
    resolvePrerequisite(); await nativeTransport(); assert.ok(observeDiagnostic); observeDiagnostic(success); return 'passed';
  });
  await assert.rejects(controller.run(run()), /diagnostic-observed/);
  controller.finalize();
  const evidence = createFinalEvidenceV2(controller);
  const reseal = (body: Record<string, unknown>) => ({ ...body, contentDigest: contentDigest('live-conformance-evidence.v3', body as never) });
  const ordinary = structuredClone(evidence) as Record<string, unknown>;
  delete ordinary.contentDigest; delete ordinary.diagnostic;
  ordinary.status = 'passed'; ordinary.reason = 'case-passed';
  (ordinary.rows as { phase: string; reason?: string }[]).find((row) => row.phase === 'terminal')!.reason = 'case-passed';
  assert.throws(() => parseFinalEvidenceV2(reseal(ordinary)), /diagnostic case cannot be reported/u);
  const failed = structuredClone(evidence) as Record<string, unknown>;
  delete failed.contentDigest;
  ((failed.diagnostic as { observation: Record<string, unknown> }).observation).associatedSignedReasoningPresent = false;
  ((failed.diagnostic as { observation: Record<string, unknown> }).observation).reachedStage = 'signed-state';
  ((failed.diagnostic as { observation: Record<string, unknown> }).observation).reasoningPartsValid = 'not-observed';
  assert.throws(() => parseFinalEvidenceV2(reseal(failed)), /successful sealed observation/u);
});

test('a failed diagnostic frontier cannot become successful completion', async () => {
  const { controller } = fixture(async ({ resolvePrerequisite, nativeTransport, observeDiagnostic }) => {
    resolvePrerequisite(); await nativeTransport(); assert.ok(observeDiagnostic);
    observeDiagnostic({ ...success, reachedStage: 'signed-state', associatedSignedReasoningPresent: false, reasoningPartsValid: 'not-observed' });
    return 'passed';
  });
  await assert.rejects(controller.run(run()), /executor-rejected/);
  controller.finalize();
  const evidence = createFinalEvidenceV2(controller);
  assert.equal(evidence.status, 'failed');
  assert.equal(evidence.diagnostic?.observation.associatedSignedReasoningPresent, false);
});

test('usage failure cannot become diagnostic success in controller or re-digested receipt', async () => {
  const usageFailure = { reachedStage: 'usage', engineReturned: true, positiveUsage: false, nativeReasoningPresent: true, reasoningPresent: 'not-observed', toolPresent: 'not-observed', associatedSignedReasoningPresent: 'not-observed', reasoningPartsValid: 'not-observed', visibleNoToolMessagePresent: 'not-observed' } as const;
  const { controller } = fixture(async ({ resolvePrerequisite, nativeTransport, observeDiagnostic }) => {
    resolvePrerequisite(); await nativeTransport(); assert.ok(observeDiagnostic); observeDiagnostic(usageFailure); return 'passed';
  });
  await assert.rejects(controller.run(run()), /executor-rejected/);
  controller.finalize();
  const evidence = createFinalEvidenceV2(controller);
  assert.equal(evidence.status, 'failed');
  assert.deepEqual(evidence.diagnostic?.observation, usageFailure);
  const forged = structuredClone(evidence) as Record<string, unknown>;
  delete forged.contentDigest;
  forged.status = 'diagnostic-completed'; forged.reason = 'diagnostic-observed';
  for (const row of forged.rows as { phase: string; reason?: string; executor?: string }[]) {
    if (row.executor === 'rejected') row.executor = 'completed';
    if (row.phase === 'terminal') row.reason = 'diagnostic-observed';
  }
  assert.throws(() => parseFinalEvidenceV2({ ...forged, contentDigest: contentDigest('live-conformance-evidence.v3', forged as never) }), /successful sealed observation/);
});
