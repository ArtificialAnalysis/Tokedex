import assert from "node:assert/strict";
import { test } from "vitest";
import { contentDigest } from "@tokedex/provider-configuration";
import { getCompiledProviderConfiguration } from "@tokedex/provider-runtime-assets/compiled-runtime-authority";
const compiled = getCompiledProviderConfiguration();
import { createCallBudget } from "../framework/call-budget.js";
import { planInstalledScenariosV2 as planScenarios } from './installed-plan-v2.js';
import { authorizationForPlan } from "../framework/testing/harness.js";
import { createPostSdkRunBindingV2, createPostSdkV2Authorization } from "./binding-v2.js";
import { createPostSdkAnthropicHistoryDiagnosticManifestV2 } from "./history-diagnostic-manifest-v2.js";
import { HISTORY_DIAGNOSTIC_FAILURE_KINDS_V2, historyTextMismatchKindV2, HistoryDiagnosticErrorV2, POST_SDK_ANTHROPIC_HISTORY_DIAGNOSTIC_V2 as descriptor } from "./history-diagnostic-v2.js";
import { createNativeTransportPortV2, createPreparedExecutorPortV2, createPrerequisitePortV2 } from "./ports-v2.js";
import { createFinalEvidenceV2, createRunControllerV2 } from "./run-controller-v2.js";

type Execute = Parameters<typeof createPreparedExecutorPortV2>[0]["execute"];
function fixture(execute: Execute, contract = true) {
  const plan = planScenarios(createPostSdkAnthropicHistoryDiagnosticManifestV2({ compiled, reviewId: "review.history-diagnostic.test", implementationClosureDigest: contentDigest("test", { closure: 1 }) }), compiled);
  const authorization = authorizationForPlan(plan); const budget = createCallBudget({ budgetId: "budget.history-diagnostic.test", authorization }); const authority = plan.orderedCases[0]!;
  const binding = createPostSdkRunBindingV2({ plan, authorization, budget, compiled, v2Authorization: createPostSdkV2Authorization({ plan, authorization, compiled, selections: [{ caseId: descriptor.caseId, groupId: descriptor.groupId }] }), cases: [{ authority, groupId: descriptor.groupId, deploymentId: authority.scenario.route.deploymentId, operationId: authority.scenario.route.operationId }] });
  const item = binding.cases[0]!; const port = { compiledConfigurationDigest: plan.source.compiledConfigurationDigest, compiledConfigurationRevision: plan.source.compiledConfigurationRevision, implementationId: authority.scenario.route.trustedImplementationId, revision: authority.executorContractRevision, implementationClosureDigest: authority.implementationClosureDigest, groupId: descriptor.groupId, groupAuthorityDigest: item.groupAuthorityDigest! };
  return { binding, controller: createRunControllerV2({ binding, ...(contract ? { diagnosticContract: descriptor } : {}), prerequisites: [createPrerequisitePortV2({ binding: port, acquire: () => true })], transport: [createNativeTransportPortV2({ binding: port, dispatch: async () => new Response("{}") })], executors: [createPreparedExecutorPortV2({ binding: port, execute })] }) };
}
function run() { return { caseId: descriptor.caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal, timeoutMs: 1000 }; }

test("history diagnostic requires its sealed contract", () => assert.throws(() => fixture(async () => "passed", false), /requires its sealed observation contract/));
test("history diagnostic records exact success without an adaptive receipt", async () => { const { controller } = fixture(async ({ resolvePrerequisite, nativeTransport }) => { resolvePrerequisite(); await nativeTransport(); return "passed"; }); await assert.rejects(controller.run(run()), /diagnostic-observed/); controller.finalize(); const evidence = createFinalEvidenceV2(controller); assert.equal(evidence.status, "diagnostic-completed"); assert.equal(evidence.reason, "diagnostic-observed"); assert.equal(evidence.diagnostic, undefined); assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1]); assert.ok(!evidence.rows.some((row) => row.reason === "case-passed")); });
test("history diagnostic preserves closed typed failures", async () => { for (const kind of HISTORY_DIAGNOSTIC_FAILURE_KINDS_V2) { const { controller } = fixture(async ({ resolvePrerequisite, nativeTransport }) => { resolvePrerequisite(); await nativeTransport(); throw new HistoryDiagnosticErrorV2(kind); }); await assert.rejects(controller.run(run())); controller.finalize(); const evidence = createFinalEvidenceV2(controller); assert.equal(evidence.reason, kind); assert.equal(evidence.status, "failed"); assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1]); } });


test("history mismatch labels preserve exact acceptance and bounded formatting grammar", () => {
  for (const finishReason of ["stop", "length", "tool_calls", "unknown"]) {
    assert.equal(historyTextMismatchKindV2(" \nalpha\t", finishReason), undefined);
    assert.equal(historyTextMismatchKindV2(" \n ", finishReason), finishReason === "length" ? "history-text-mismatch-length" : "history-text-mismatch-empty");
    for (const text of ["ALPHA", "**Alpha**", "'alpha'", '\"alpha\"', "`alpha`", "__alpha__", "~~alpha~~"]) {
      assert.equal(historyTextMismatchKindV2(text, finishReason), finishReason === "length" ? "history-text-mismatch-length" : "history-text-mismatch-formatting");
    }
    for (const text of ["alpha.", "the code is alpha", "al*pha", "** alpha **", "“alpha”", "beta"]) {
      assert.equal(historyTextMismatchKindV2(text, finishReason), finishReason === "length" ? "history-text-mismatch-length" : "history-text-mismatch");
    }
  }
});
