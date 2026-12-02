import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { contentDigest, type JsonValue } from '@tokedex/provider-configuration';
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
const compiled = getCompiledProviderConfiguration();
import { createCallBudget } from '../framework/call-budget.js';
import { planInstalledScenariosV2 as planScenarios } from './installed-plan-v2.js';
import { authorizationForPlan } from '../framework/testing/harness.js';
import { createPostSdkRunBindingV2, createPostSdkV2Authorization } from './binding-v2.js';
import { createFinalEvidenceDestinationV2, persistFinalEvidenceV2 } from './evidence-persistence-v2.js';
import { parseFinalEvidenceV2 } from './evidence-schema-v2.js';
import { createPostSdkAnthropicHistoryDiagnosticManifestV2 } from './history-diagnostic-manifest-v2.js';
import { POST_SDK_ANTHROPIC_HISTORY_DIAGNOSTIC_V2 as anthropic } from './history-diagnostic-v2.js';
import { createNativeTransportPortV2, createPreparedExecutorPortV2, createPrerequisitePortV2 } from './ports-v2.js';
import { createFinalEvidenceV2, createRunControllerV2 } from './run-controller-v2.js';

const descriptor = anthropic;

test(`${descriptor.caseId} persisted completion cannot be re-digested as ordinary qualification`, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aa-diagnostic-qualification-'));
  try {
    // Synthetic source authority: no live checkout, provider, or retained paid artifact.
    const manifest = createPostSdkAnthropicHistoryDiagnosticManifestV2({
      compiled,
      reviewId: 'review.diagnostic-qualification.synthetic',
      implementationClosureDigest: contentDigest('test.synthetic-implementation', { caseId: descriptor.caseId }),
    });
    const plan = planScenarios(manifest, compiled);
    const authorization = authorizationForPlan(plan);
    const budget = createCallBudget({ budgetId: 'budget.diagnostic-qualification.synthetic', authorization });
    const authority = plan.orderedCases[0]!;
    const binding = createPostSdkRunBindingV2({
      plan, authorization, budget, compiled,
      v2Authorization: createPostSdkV2Authorization({
        plan, authorization, compiled,
        selections: [{ caseId: descriptor.caseId, groupId: descriptor.groupId }],
      }),
      cases: [{ authority, groupId: descriptor.groupId, deploymentId: authority.scenario.route.deploymentId, operationId: authority.scenario.route.operationId }],
    });
    const port = {
      compiledConfigurationDigest: plan.source.compiledConfigurationDigest,
      compiledConfigurationRevision: plan.source.compiledConfigurationRevision,
      implementationId: authority.scenario.route.trustedImplementationId,
      revision: authority.executorContractRevision,
      implementationClosureDigest: authority.implementationClosureDigest,
      groupId: descriptor.groupId,
      groupAuthorityDigest: binding.cases[0]!.groupAuthorityDigest!,
    };
    const controller = createRunControllerV2({
      binding, diagnosticContract: descriptor,
      prerequisites: [createPrerequisitePortV2({ binding: port, acquire: () => true })],
      transport: [createNativeTransportPortV2({ binding: port, dispatch: async () => new Response('{}') })],
      executors: [createPreparedExecutorPortV2({ binding: port, execute: async ({ resolvePrerequisite, nativeTransport }) => {
        resolvePrerequisite();
        await nativeTransport();
        return 'passed';
      } })],
    });
    const destination = await createFinalEvidenceDestinationV2({ directory, binding });
    await assert.rejects(controller.run({ caseId: descriptor.caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal, timeoutMs: 1000 }), /diagnostic-observed/);
    controller.finalize();
    const path = await persistFinalEvidenceV2({ destination, evidence: createFinalEvidenceV2(controller) });
    const serialized = await readFile(path, 'utf8');
    const receipt = parseFinalEvidenceV2(JSON.parse(serialized));
    assert.equal(receipt.status, 'diagnostic-completed');
    assert.equal(receipt.reason, 'diagnostic-observed');
    assert.deepEqual([receipt.reservedCalls, receipt.attemptedCalls, receipt.settledCalls], [1, 1, 1]);
    assert.deepEqual(receipt.sourceRevision, authorization.sourceRevision);
    assert.equal(receipt.identity.authorizationDigest, authorization.contentDigest);
    assert.equal(receipt.identity.v2AuthorityDigest, binding.v2AuthorizationDigest);
    assert.equal(receipt.diagnostic, undefined);

    // Anthropic history has no observation field; its sealed case identity is sufficient.
    const { contentDigest: _digest, ...body } = structuredClone(receipt);
    body.status = 'passed';
    body.reason = 'case-passed';
    for (const row of body.rows) if (row.phase === 'terminal') row.reason = 'case-passed';
    const forged = { ...body, contentDigest: contentDigest('live-conformance-evidence.v3', body as unknown as JsonValue) };
    assert.throws(() => parseFinalEvidenceV2(forged), /history diagnostic must not accept ordinary case-passed terminal/);
    assert.equal(await readFile(path, 'utf8'), serialized, 'forgery checks do not alter the persisted receipt');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
