import { GatewayError } from '@tokedex/engine';
import { parseGatewayBearerAuthorization } from '@tokedex/ports/gateway-credentials';
import type { GatewayConfig, VirtualKey } from '../config/types.js';
import { classifyAccessToken, matchKeySecret } from './access-token.js';
import { InferenceKeyDeniedError, keyDecision, type AccessAuthResult, type InferenceAuthContext, type InferenceKeyAuth } from './access-types.js';
import { verifyMasterKey } from './master-key.js';
import { verifyAgainstRecords, type VerifiableKeyRecord } from './virtual-key-verifier.js';

export type AuthResult =
  | { readonly kind: 'master' }
  | { readonly kind: 'virtual'; readonly keyId: string; readonly allowedModels?: ReadonlyArray<string> };

// THE `TOKEDEX_VIRTUAL_KEY_VERIFIER` FLAG IS GONE.
//
// It gated the verifier path during Phase 2 development, which meant the
// plaintext comparison below it was the DEFAULT and a store of legacy keys kept
// working with the flag unset. Both halves of that are now wrong: the legacy
// path is deleted, so there is nothing to fall back to, and a flag that could
// re-enable a plaintext credential path is itself the defect — an environment
// variable is not a thing you want standing between an install and its security
// posture. The verifier path is the only path, always on, not configurable.

function extractBearer(authHeader: string | undefined): string {
  if (authHeader === undefined) {
    throw new GatewayError('Unauthorized', 'missing Authorization header');
  }
  const token = parseGatewayBearerAuthorization(authHeader);
  if (token === undefined) {
    throw new GatewayError('Unauthorized', 'Authorization header must be of the form "Bearer <key>"');
  }
  return token;
}

interface VerifierEntry extends VerifiableKeyRecord {
  readonly entry: VirtualKey;
}

function verifierRecords(config: GatewayConfig): ReadonlyArray<VerifierEntry> {
  const out: VerifierEntry[] = [];
  for (const entry of config.virtualKeys ?? []) {
    if (entry.keyId !== undefined && entry.verifier !== undefined) {
      out.push({ keyId: entry.keyId, verifier: entry.verifier, entry });
    }
  }
  return out;
}

function scoped(entry: VirtualKey, keyId: string): AuthResult {
  return {
    kind: 'virtual',
    keyId,
    ...(entry.allowedModels === undefined ? {} : { allowedModels: entry.allowedModels }),
  };
}

/**
 * Master key grants full access; a virtual key grants access scoped by
 * `allowedModels`. Unknown tokens are rejected. Keys are compared in full and
 * never echoed in error messages.
 *
 * ONE ENTRY SHAPE: `keyId` + `verifier`. The token names a public
 * id, the record is looked up by it, and the secret is checked with a
 * constant-time keyed comparison. There is no plaintext arm — a virtual key's
 * token is not stored anywhere, so there is nothing to compare it against.
 *
 * Every rejection is the SAME error regardless of which shape was consulted or
 * how far the check got — a caller must not be able to distinguish "no such
 * keyId" from "right keyId, wrong secret" from "malformed token".
 *
 * `access` is present only while user management is on, and then replaces the
 * master-key and config-key checks below with `authenticateInferenceKey`.
 * Absent, the body below is the whole function.
 */
export function authenticate(
  authHeader: string | undefined,
  config: GatewayConfig,
  env: Readonly<Record<string, string | undefined>>
): AuthResult;
export function authenticate(
  authHeader: string | undefined,
  config: GatewayConfig,
  env: Readonly<Record<string, string | undefined>>,
  access: InferenceAuthContext | undefined
): AccessAuthResult;
export function authenticate(
  authHeader: string | undefined,
  config: GatewayConfig,
  env: Readonly<Record<string, string | undefined>>,
  access?: InferenceAuthContext
): AccessAuthResult {
  const token = extractBearer(authHeader);
  if (access !== undefined) return authenticateInferenceKey(token, config, env, access);

  // MASTER KEY — checked against a stored VERIFIER, never a stored token.
  // Same construction and same install-local root as the virtual
  // keys below; `verifyStored` is constant-time and answers only yes/no.
  if (verifyMasterKey(token, config.server.masterKeyVerifier, env)) {
    return { kind: 'master' };
  }

  const matched = verifyAgainstRecords(token, verifierRecords(config), env);
  if (matched !== undefined) return scoped(matched.entry, matched.keyId);

  throw new GatewayError('Unauthorized', 'invalid API key');
}

function unauthenticated(): never {
  throw new GatewayError('Unauthorized', 'invalid API key');
}

/** What the master key is told on `/v1` while user management is on, so a client that still sends it learns what to send instead. */
export const MASTER_KEY_ON_V1_REFUSAL = 'the master key is not accepted on /v1; mint an inference key (POST /control/v1/inference-keys or the dashboard)';

/**
 * That 401. Only the master key's holder can earn it, so the gateway answers it
 * in its own words where every other 401 says only "authentication failed".
 */
export class MasterKeyOnInferenceError extends GatewayError {
  constructor() {
    super('Unauthorized', MASTER_KEY_ON_V1_REFUSAL);
    this.name = 'MasterKeyOnInferenceError';
  }
}

/**
 * `/v1` while user management is on: inference keys only, from the access
 * snapshot, and never the master key.
 *
 * For a known inference key the order is lookup, ONE HMAC against every live
 * generation, then the key's state. Everything that fails before a secret
 * matches (an unknown or mistyped id, a bad checksum, a wrong secret, a grace
 * window that has ended) is the one 401 above, so nobody without the secret
 * learns whether a key exists or what state it is in. Only the holder of a
 * matching secret learns why their own key is refused, as a 403. Routing is by
 * prefix: a management key, a session, invite or reset secret, and an
 * unknown key id cost no HMAC. A bearer with no access-token prefix costs
 * one, against the master key's verifier: the master key is never spelled
 * like an access token, and only its holder is told it is refused here.
 */
function authenticateInferenceKey(
  token: string,
  config: GatewayConfig,
  env: Readonly<Record<string, string | undefined>>,
  access: InferenceAuthContext
): InferenceKeyAuth {
  const nowMs = access.now();
  const matched = matchKeySecret(token, access.authority.current().keys, ['ik'], env, nowMs);
  if (matched === undefined) {
    if (classifyAccessToken(token) === 'other' && verifyMasterKey(token, config.server.masterKeyVerifier, env)) {
      throw new MasterKeyOnInferenceError();
    }
    unauthenticated();
  }
  const { key, secret } = matched;
  const decision = keyDecision(key, nowMs);
  if (decision.outcome === 'unauthenticated') unauthenticated();
  if (decision.outcome === 'denied') throw new InferenceKeyDeniedError(decision.code, { keyId: key.keyId, attribution: key.attribution });
  // Noting a use never changes how a request is served.
  try {
    access.authority.usage?.record(key.keyId, secret.generation, nowMs);
  } catch {
    // A recorder that throws loses one coarse last-use note, not the request.
  }
  return {
    kind: 'inference',
    keyId: key.keyId,
    generation: secret.generation,
    modelLayers: key.modelLayers,
    ...(key.providerConfinement === undefined ? {} : { providerConfinement: key.providerConfinement }),
    deniedModels: key.deniedModels,
    deniedProviders: key.deniedProviders,
    rateLimits: key.rateLimits,
    limitSubject: key.limitSubject,
    attribution: key.attribution,
  };
}

// `constantTimeEquals` LIVED HERE and is gone with the plaintext arm it served.
// Both remaining credential comparisons — the master key and the
// virtual keys — now run through `credential-verifier.ts`, which owns the one
// surviving copy. That is the point of removing rather than keeping it "just in
// case": a spare constant-time compare in the auth module is an invitation to
// add a second comparison site, and one comparison site is the whole reason this
// file can state its contract in a paragraph.
