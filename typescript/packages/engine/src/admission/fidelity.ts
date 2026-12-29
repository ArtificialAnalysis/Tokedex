import type { FidelityDecision, FidelityPolicy } from '@tokedex/core/ir';
import { PublicError } from '../contracts/public-errors.js';

// The endpoint-owned fidelity policy header and the structured decision
// header every gateway variant emits the same way.

export const FIDELITY_POLICY_HEADER = 'x-tokedex-fidelity-policy';
export const FIDELITY_POLICY_ECHO_HEADER = 'x-tokedex-fidelity-policy';
export const FIDELITY_REPORT_HEADER = 'x-tokedex-fidelity-v1';
const FIDELITY_REPORT_HEADER_LIMIT_BYTES = 8_000;

/**
 * Resolve the caller's fidelity policy from the request header exactly once
 * at ingress. A value that is not a policy name is treated as absent: the
 * self-host gateway never read this header before the engine, so an unknown
 * value keeps the default rather than becoming a new rejection on its frozen
 * wire. The managed worker parses the header itself and fails closed.
 */
export function fidelityPolicyFromHeader(value: string | null | undefined): FidelityPolicy | undefined {
  if (value === null || value === undefined) return undefined;
  const policy = value.trim();
  if (policy === 'strict' || policy === 'best_effort') return policy;
  return undefined;
}

/** A gateway's refusal of a header value that names no policy. */
export const FIDELITY_HEADER_REFUSAL = `${FIDELITY_POLICY_HEADER} must be strict or best_effort`;

/**
 * A gateway's public refusal of a request or a response it cannot
 * represent without losing required state. The wording names the phase that
 * refused, which is how a caller tells a refusal before provider dispatch
 * from one after it, so every gateway variant and reader takes it from here.
 */
export const REQUEST_REPRESENTATION_REFUSAL = 'request cannot be represented by this deployment without losing required state';
export const RESPONSE_REPRESENTATION_REFUSAL = 'response cannot be represented without losing required state';

/** The request-phase refusal, naming the refused fields when there are any. */
export function requestRepresentationRefusal(fields: readonly string[]): string {
  return fields.length === 0 ? REQUEST_REPRESENTATION_REFUSAL : `${REQUEST_REPRESENTATION_REFUSAL}: ${fields.join(', ')}`;
}

/** A gateway's refusal of a header value that names no policy. */
export class FidelityPolicyHeaderError extends Error {
  readonly status = 400;
  readonly code = 'invalid_request';

  constructor() {
    super(FIDELITY_HEADER_REFUSAL);
    this.name = 'FidelityPolicyHeaderError';
  }
}

/**
 * The gateway variants' parse of the same header: blank reads as absent, and
 * any other value that names no policy fails closed.
 */
export function strictFidelityPolicyFromHeader(value: string | null | undefined): FidelityPolicy | undefined {
  if (value === null || value === undefined || value.trim() === '') return undefined;
  const policy = fidelityPolicyFromHeader(value);
  if (policy === undefined) throw new FidelityPolicyHeaderError();
  return policy;
}

/**
 * The bounded, structured fidelity decision for a response header. Contains
 * paths and profile-owned descriptors only, never prompts, outputs or
 * secrets. A best-effort response is not valid unless the caller receives the
 * complete decision, so an oversized report fails closed.
 */
export function fidelityReportHeader(decision: FidelityDecision): string {
  const serialized = JSON.stringify({
    degradations: decision.degradations,
    fidelity: decision.fidelity,
    ...(decision.issues === undefined || decision.issues.length === 0 ? {} : { issues: decision.issues }),
    policy: decision.policy,
    providerProfileId: decision.providerProfileId,
  });
  if (new TextEncoder().encode(serialized).byteLength > FIDELITY_REPORT_HEADER_LIMIT_BYTES) {
    throw new PublicError('fidelity_report_unavailable', `The fidelity decision exceeds the ${FIDELITY_REPORT_HEADER_LIMIT_BYTES}-byte response-header limit.`);
  }
  return serialized;
}

/**
 * Whether a decision is worth disclosing: best-effort requests, any non-native
 * or degraded outcome, or any admitted issue. A native-fidelity issue still
 * changes what went upstream, so it is disclosed even to a strict caller whose
 * promised fidelity it never lowers.
 */
export function fidelityReportWarranted(decision: FidelityDecision | undefined, policy: FidelityPolicy | undefined): decision is FidelityDecision {
  return decision !== undefined && (
    policy !== 'strict'
    || decision.fidelity !== 'native'
    || decision.degradations.length > 0
    || (decision.issues?.length ?? 0) > 0
  );
}
