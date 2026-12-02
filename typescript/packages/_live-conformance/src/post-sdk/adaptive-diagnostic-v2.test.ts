import assert from "node:assert/strict";
import { test } from "vitest";
import {
  validateAdaptiveDiagnosticObservationV2,
} from "./adaptive-diagnostic-v2.js";

const noTool = Object.freeze({ reachedStage: "no-tool-visible", engineReturned: true, positiveUsage: true, nativeReasoningPresent: true, reasoningPresent: true, toolPresent: false, associatedSignedReasoningPresent: "not-observed", reasoningPartsValid: "not-observed", visibleNoToolMessagePresent: true });

test("adaptive diagnostic observation is strict, ordered, and branch closed", () => {
  assert.deepEqual(validateAdaptiveDiagnosticObservationV2(noTool), noTool);
  assert.throws(() => validateAdaptiveDiagnosticObservationV2({ ...noTool, associatedSignedReasoningPresent: true }), /no-tool/);
  assert.throws(() => validateAdaptiveDiagnosticObservationV2({ ...noTool, reachedStage: "reasoning" }), /no-tool/);
  assert.throws(() => validateAdaptiveDiagnosticObservationV2({ reachedStage: "reasoning-content", engineReturned: true, positiveUsage: true, nativeReasoningPresent: true, reasoningPresent: true, toolPresent: true, associatedSignedReasoningPresent: true, reasoningPartsValid: "not-observed", visibleNoToolMessagePresent: "not-observed" }), /incomplete/);
  const signedMissing = { reachedStage: "signed-state", engineReturned: true, positiveUsage: true, nativeReasoningPresent: true, reasoningPresent: true, toolPresent: true, associatedSignedReasoningPresent: false, reasoningPartsValid: "not-observed", visibleNoToolMessagePresent: "not-observed" } as const;
  assert.deepEqual(validateAdaptiveDiagnosticObservationV2(signedMissing), signedMissing);
  assert.throws(() => validateAdaptiveDiagnosticObservationV2({ ...signedMissing, reachedStage: "reasoning-content" }), /signed-state/);
});

test("adaptive diagnostic usage frontier is required, ordered and value-free", () => {
  const usageFailure = { reachedStage: "usage", engineReturned: true, positiveUsage: false, nativeReasoningPresent: true, reasoningPresent: "not-observed", toolPresent: "not-observed", associatedSignedReasoningPresent: "not-observed", reasoningPartsValid: "not-observed", visibleNoToolMessagePresent: "not-observed" };
  assert.deepEqual(validateAdaptiveDiagnosticObservationV2(usageFailure), usageFailure);
  for (const extra of [{ reasoningPresent: true }, { reachedStage: "reasoning" }, { inputTokens: 0 }]) assert.throws(() => validateAdaptiveDiagnosticObservationV2({ ...usageFailure, ...extra }));
  for (const positiveUsage of [false, "not-observed", undefined]) assert.throws(() => validateAdaptiveDiagnosticObservationV2({ ...noTool, positiveUsage }));
  assert.deepEqual(validateAdaptiveDiagnosticObservationV2({ ...noTool, nativeReasoningPresent: "not-observed" }), { ...noTool, nativeReasoningPresent: "not-observed" });
  const engineFailure = { ...usageFailure, reachedStage: "engine-return", engineReturned: false, positiveUsage: "not-observed" };
  assert.deepEqual(validateAdaptiveDiagnosticObservationV2(engineFailure), engineFailure);
  assert.throws(() => validateAdaptiveDiagnosticObservationV2({ ...engineFailure, positiveUsage: false }));
});
