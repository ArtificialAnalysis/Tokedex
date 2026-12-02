import * as z from "zod";

export const AdaptiveDiagnosticValueV2Schema = z.union([
  z.boolean(),
  z.literal("not-observed"),
]);
export type AdaptiveDiagnosticValueV2 = z.infer<typeof AdaptiveDiagnosticValueV2Schema>;

export const AdaptiveDiagnosticObservationV2Schema = z.strictObject({
  reachedStage: z.enum([
    "engine-return",
    "usage",
    "reasoning",
    "reasoning-state",
    "tool-selection",
    "signed-state",
    "reasoning-content",
    "no-tool-visible",
  ]),
  engineReturned: AdaptiveDiagnosticValueV2Schema,
  positiveUsage: AdaptiveDiagnosticValueV2Schema,
  nativeReasoningPresent: AdaptiveDiagnosticValueV2Schema,
  reasoningPresent: AdaptiveDiagnosticValueV2Schema,
  toolPresent: AdaptiveDiagnosticValueV2Schema,
  associatedSignedReasoningPresent: AdaptiveDiagnosticValueV2Schema,
  reasoningPartsValid: AdaptiveDiagnosticValueV2Schema,
  visibleNoToolMessagePresent: AdaptiveDiagnosticValueV2Schema,
});
export type AdaptiveDiagnosticObservationV2 = z.infer<typeof AdaptiveDiagnosticObservationV2Schema>;

/** Closed, value-free observation contract for the one-call adaptive probe. */
export function validateAdaptiveDiagnosticObservationV2(input: unknown): AdaptiveDiagnosticObservationV2 {
  const value = AdaptiveDiagnosticObservationV2Schema.parse(input);
  const absent = "not-observed" as const;
  if (value.engineReturned === false) {
    if (value.reachedStage !== "engine-return" || [value.positiveUsage, value.reasoningPresent, value.toolPresent, value.associatedSignedReasoningPresent, value.reasoningPartsValid, value.visibleNoToolMessagePresent].some(entry => entry !== absent)) throw new Error("adaptive diagnostic engine-return observation is not closed");
    return value;
  }
  if (value.engineReturned !== true) throw new Error("adaptive diagnostic must observe engine return or its absence");
  if (value.positiveUsage === false) {
    if (value.reachedStage !== "usage" || value.reasoningPresent !== absent || value.toolPresent !== absent || value.associatedSignedReasoningPresent !== absent || value.reasoningPartsValid !== absent || value.visibleNoToolMessagePresent !== absent) throw new Error("adaptive diagnostic usage observation is not closed");
    return value;
  }
  if (value.positiveUsage !== true) throw new Error("adaptive diagnostic usage observation is unordered");
  if (value.reasoningPresent === false) {
    if (value.associatedSignedReasoningPresent !== absent || value.reasoningPartsValid !== absent || (value.toolPresent === true ? value.reachedStage !== "tool-selection" || value.visibleNoToolMessagePresent !== absent : value.toolPresent !== false || value.reachedStage !== "no-tool-visible" || value.visibleNoToolMessagePresent === absent)) throw new Error("adaptive diagnostic absent reasoning cannot claim signed coverage");
    return value;
  }
  if (value.reasoningPresent !== true) throw new Error("adaptive diagnostic reasoning observation is unordered");
  if (value.reachedStage === "reasoning-state") {
    if (typeof value.toolPresent !== "boolean" || value.visibleNoToolMessagePresent !== absent || (value.reasoningPartsValid !== false && value.reasoningPartsValid !== absent) || (value.toolPresent === false && value.associatedSignedReasoningPresent !== absent)) throw new Error("adaptive diagnostic reasoning-state failure is not closed");
    return value;
  }
  if (value.toolPresent === true) {
    if (value.associatedSignedReasoningPresent === false && !((value.reachedStage === "signed-state" && value.reasoningPartsValid === absent) || (value.reachedStage === "reasoning-content" && value.reasoningPartsValid === true))) throw new Error("adaptive diagnostic signed-state failure stage mismatch");
    if (value.associatedSignedReasoningPresent === true && value.reasoningPartsValid === false && value.reachedStage !== "reasoning-content") throw new Error("adaptive diagnostic reasoning-content failure stage mismatch");
    if (value.associatedSignedReasoningPresent === true && value.reasoningPartsValid === true && value.reachedStage !== "reasoning-content") throw new Error("adaptive diagnostic signed reasoning completion stage mismatch");
    if (value.visibleNoToolMessagePresent !== absent) throw new Error("adaptive diagnostic tool observation includes no-tool predicate");
    if (value.associatedSignedReasoningPresent === absent || (value.associatedSignedReasoningPresent === true && value.reasoningPartsValid === absent)) throw new Error("adaptive diagnostic tool observation is incomplete");
    return value;
  }
  if (value.toolPresent === false) {
    if (value.associatedSignedReasoningPresent !== absent || value.reasoningPartsValid !== absent) throw new Error("adaptive diagnostic no-tool observation includes signed-state predicates");
    if (value.visibleNoToolMessagePresent === absent || value.reachedStage !== "no-tool-visible") throw new Error("adaptive diagnostic no-tool observation is incomplete");
    return value;
  }
  throw new Error("adaptive diagnostic tool observation is unordered");
}
