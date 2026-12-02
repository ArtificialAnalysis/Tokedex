// Who a `/v1` call is attributed to while user management is on: the
// inference key `authenticate` verified, its owner principal, its container
// and its owner kind, exactly as the access snapshot projected them.
//
// Attribution is taken from the authenticated principal and from nothing a
// caller sends: the `x-tokedex-*` headers name a trajectory, a project or tags,
// and a report that trusted them would let any key holder bill its usage to
// someone else. It is on the request path, so it imports only the request
// path's own types.

import { InferenceKeyDeniedError, isInferenceKeyDenial, type AccessAuthResult, type KeyAttribution } from '../auth/access-types.js';
import type { OtelAttribution, OtelGatewayRequestOutcome } from './otel.js';

/** The key a request was attributed to. */
export interface AttributedKey {
  readonly keyId: string;
  readonly attribution: KeyAttribution;
}

/** The verified inference key, if `authenticate` resolved one; without user management it never does. */
export function attributedKeyOf(auth: AccessAuthResult | undefined): AttributedKey | undefined {
  return auth?.kind === 'inference' ? { keyId: auth.keyId, attribution: auth.attribution } : undefined;
}

/**
 * The key a refusal names: one whose secret matched but whose own state
 * refused it (disabled, expired, suspended) was identified all the same, so
 * its refusal is its holder's to see in their reports.
 */
export function refusedKeyOf(error: unknown): AttributedKey | undefined {
  return error instanceof InferenceKeyDeniedError ? error.key : undefined;
}

/** Span attributes: a missing owner or container is left out rather than written as null. */
export function otelAttributionOf(key: AttributedKey): OtelAttribution {
  const { userId, workspaceId, principalKind } = key.attribution;
  return {
    keyId: key.keyId,
    ...(userId === null ? {} : { userId }),
    ...(workspaceId === null ? {} : { workspaceId }),
    principalKind,
  };
}

/** A refusal outcome carrying the attribution of the key it refused, when one was identified. */
export function attributedOutcome(
  outcome: Omit<OtelGatewayRequestOutcome, keyof OtelAttribution>,
  attribution: OtelAttribution | undefined,
): OtelGatewayRequestOutcome {
  return attribution === undefined ? outcome : { ...outcome, ...attribution };
}

/**
 * A refusal's code as its outcome records it, in the stores' closed code
 * vocabulary: a key's own state refusal is the permission denial it is.
 */
export function refusalOutcomeCode(code: string): string {
  return isInferenceKeyDenial(code) ? 'permission_denied' : code;
}
