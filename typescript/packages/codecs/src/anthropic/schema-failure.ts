import { FidelityError, type FidelityDecision, type FidelityDegradation } from '@tokedex/core/ir';

const SCHEMA_ENFORCEMENT_FAILED = 'schema_enforcement_failed';
const FEATURE = 'Anthropic schema_enforcement_failed';

/**
 * Whether the turn's output never matched the caller's schema. Anthropic
 * requires the caller to discard such a turn whole: its completed calls are
 * not safe to run and it must stay out of the history.
 */
export function isSchemaFailure(nativeReason: unknown): boolean {
  return nativeReason === SCHEMA_ENFORCEMENT_FAILED;
}

/** The endings after which Anthropic can leave an unfinished strict call's block open. */
export function canLeaveCallOpen(nativeReason: unknown): boolean {
  return isSchemaFailure(nativeReason) || nativeReason === 'max_tokens';
}

export const schemaFailureMessage = "schema_enforcement_failed: the output never matched the request's schema. Discard this reply and leave it out of the conversation.";

export const schemaFailureAsLength: FidelityDegradation = Object.freeze({
  code: 'provider.degradation.anthropic.schema_enforcement_failed_as_length',
  path: '$.termination',
  feature: FEATURE,
  action: 'approximate',
  source: SCHEMA_ENFORCEMENT_FAILED,
  target: 'length',
  reason: "The output never matched the request's schema. Discard this reply and leave it out of the conversation: it is not an answer that was cut short.",
});

export function reportsSchemaFailure(report: FidelityDecision | undefined): boolean {
  return report?.degradations.some((loss) => loss.code === schemaFailureAsLength.code) === true;
}

/** For a caller on another API, which has no stop reason that says to discard the turn. */
export function schemaFailureError(): FidelityError {
  return new FidelityError([{
    path: '$.termination',
    feature: FEATURE,
    fidelity: 'unsupported',
    reason: "The output never matched the request's schema, so the whole turn must be discarded, including any tool call in it. The turn was billed.",
  }]);
}

export function isSchemaFailureError(error: unknown): boolean {
  return error instanceof FidelityError && error.issues.some((issue) => issue.feature === FEATURE);
}
