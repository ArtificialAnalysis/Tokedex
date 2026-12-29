// Qualification uses an ordinary, short-lived inference key in a real
// workspace. Its bearer stays inside this closure and is never a control DTO.

import type { OperatorProtocol } from '@tokedex/custom-models';
import { GatewayError } from '@tokedex/engine';
import { generateKeyId } from '../auth/key-id.js';
import { parsePublicModelId } from '../compiled/public-model-id.js';
import {
  AccessApiError,
  isEntityId,
  isInteractiveSession,
  parseUsdAmount,
  principalAllows,
  stepUpDecision,
  type ControlPrincipal,
  type KeyOwner,
} from './contract/index.js';
import type { AccessService } from './service.js';

export const QUALIFICATION_MAX_CAP_NANO_USD = 100_000_000;
export const QUALIFICATION_MAX_CALLS = 4;
export const QUALIFICATION_MAX_OUTPUT_TOKENS = 128;
export const QUALIFICATION_MAX_BODY_BYTES = 16_384;
const KEY_TTL_MS = 5 * 60_000;

/** A cap is explicit on every run: never default, round or escalate it. */
export function qualificationCapNanoUsd(value: unknown): number {
  const nano = typeof value === 'string' ? parseUsdAmount(value) : undefined;
  if (nano === undefined || nano <= 0 || nano > QUALIFICATION_MAX_CAP_NANO_USD) {
    throw new AccessApiError('validation_failed', 'enter a positive canonical USD decimal with at most 9 decimal places, no greater than USD 0.10', { param: 'capUsd' });
  }
  return nano;
}

/** The same install/session rights are required before spending and activation. */
export function assertQualificationPrincipal(principal: ControlPrincipal, now: number): void {
  if (!isInteractiveSession(principal)) throw new AccessApiError('session_required', 'custom model qualification requires an interactive administrator session');
  if (!principalAllows(principal, { allOf: ['catalogue.manage', 'credentials.manage', 'pricing.manage', 'inference_keys.manage', 'budgets.manage'] }, {})) {
    throw new AccessApiError('permission_denied', 'custom model qualification requires install-level catalogue, credential, pricing, inference-key and budget management rights');
  }
  const step = stepUpDecision(principal, { rule: 'admin_grade_target', adminGradeTarget: true }, now);
  if (step !== 'ok') throw new AccessApiError(step, 'sign in again before testing or enabling a custom model');
}

export interface QualificationIdentityOptions {
  readonly service: AccessService;
  /** The gate-authorized object, retaining its access-service reauthorization binding. */
  readonly principal: ControlPrincipal;
  readonly workspaceId: string;
  readonly publicModelId: string;
  readonly protocol: OperatorProtocol;
  readonly capUsd: unknown;
  readonly sessionIdleDeadline: number;
  /** Re-resolves this original gate-authorized session and its row against current access state. */
  readonly stillAuthorized: () => Promise<boolean>;
  readonly signal: AbortSignal;
  readonly now?: () => number;
  /** Allocated in the durable shared ownership claim before the access mutation. */
  readonly durableKeyId?: string;
  /** Shared execution/accounting cleanup must finish before revocation, even on failure. */
  readonly beforeRevoke?: () => Promise<void>;
  /** An unpublished compiled candidate with normal authentication, limits and observation. */
  readonly handler: (request: Request) => Response | Promise<Response>;
}

/**
 * Run the fixed suite through normal inference auth, with one ordinary total
 * budget created in the SAME transaction as the key. This is not a suite cost
 * preflight or a cross-process spend reservation; the caller must do the
 * conservative whole-suite declared-price preflight before invoking it.
 */
export async function withQualificationInferenceKey<T>(
  options: QualificationIdentityOptions,
  run: (send: (body: Readonly<Record<string, unknown>>) => Promise<Response>, identity: { readonly keyId: string; readonly userId?: string }) => Promise<T>,
): Promise<T> {
  const now = options.now ?? Date.now;
  assertQualificationPrincipal(options.principal, now());
  const cap = qualificationCapNanoUsd(options.capUsd);
  if (!await options.stillAuthorized()) throw new AccessApiError('permission_denied', 'the qualification administrator session is no longer authorized');
  if (!isEntityId('ws', options.workspaceId)) throw new AccessApiError('validation_failed', 'qualification requires an explicit workspace', { param: 'workspaceId' });
  if (!parsePublicModelId(options.publicModelId).success) throw new AccessApiError('validation_failed', 'invalid qualification model ID');
  const expiresAt = Math.min(now() + KEY_TTL_MS, options.sessionIdleDeadline);
  if (!Number.isFinite(expiresAt) || expiresAt <= now()) throw new AccessApiError('session_required', 'the qualification session has expired');
  options.signal.throwIfAborted();
  const path = options.protocol === 'openai.chat-completions' ? '/v1/chat/completions'
    : options.protocol === 'openai.responses' ? '/v1/responses' : options.protocol === 'anthropic.messages' ? '/v1/messages' : undefined;
  if (path === undefined) throw new AccessApiError('validation_failed', 'qualification requires an explicit native protocol');
  const owner: KeyOwner = options.principal.kind === 'user'
    ? { kind: 'personal', userId: options.principal.userId, workspaceId: options.workspaceId }
    : { kind: 'none', userId: null, workspaceId: options.workspaceId };
  const keyId = options.durableKeyId ?? generateKeyId(now());
  let calls = 0;
  let minted = false;
  try {
    const token = await options.service.mutate(options.principal, {
      action: 'inference_key.create', resource: { type: 'inference_key', id: keyId }, scope: { workspaceId: options.workspaceId },
      plan: (tx) => {
        if (tx.actor.kind === 'system') throw new AccessApiError('permission_denied', 'qualification needs an administrator');
        assertQualificationPrincipal(tx.actor, tx.now);
        const minted = tx.keys.create({ type: 'inference', name: 'Custom model qualification', owner, expiresAt,
          allowedModels: [options.publicModelId], tags: ['custom-model-qualification'] }, { keyId });
        tx.budgets.put({ target: { kind: 'key', id: keyId }, window: 'total', limitNanoUsd: cap,
          unknownPrice: 'block', alertThresholds: [], note: null });
        return minted.token;
      },
    });
    minted = true;
    if (token === null) throw new GatewayError('Configuration', 'qualification inference key did not receive a secret');
    return await run(async (body) => {
      options.signal.throwIfAborted();
      if (now() >= expiresAt) throw new AccessApiError('session_required', 'the qualification session has expired');
      if (!await options.stillAuthorized()) throw new AccessApiError('permission_denied', 'the qualification administrator session is no longer authorized');
      options.signal.throwIfAborted();
      if (calls >= QUALIFICATION_MAX_CALLS) throw new GatewayError('BadRequest', 'qualification has exhausted its four native calls');
      if (body['model'] !== options.publicModelId) throw new GatewayError('BadRequest', 'qualification may call only its named candidate');
      const output = options.protocol === 'openai.responses' ? body['max_output_tokens'] : body['max_tokens'];
      if (typeof output !== 'number' || !Number.isSafeInteger(output) || output < 1 || output > QUALIFICATION_MAX_OUTPUT_TOKENS) {
        throw new GatewayError('BadRequest', 'qualification requires at most 128 output tokens per call');
      }
      const encoded = JSON.stringify(body);
      if (new TextEncoder().encode(encoded).byteLength > QUALIFICATION_MAX_BODY_BYTES) throw new GatewayError('BadRequest', 'qualification input exceeds its fixed byte bound');
      // Count BEFORE admission: a failed or refused request never earns a retry.
      calls++;
      return options.handler(new Request(`http://qualification.invalid${path}`, { method: 'POST', signal: options.signal,
        // One session for the whole run, for a server that requires a stable one.
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-session-id': keyId }, body: encoded }));
    }, { keyId, ...(owner.userId === null ? {} : { userId: owner.userId }) });
  } finally {
    // A rights change must not strand a testing key. The service still enforces
    // the system's policy-revocation-only invariant, scoped to this minted id.
    try { await options.beforeRevoke?.(); }
    finally {
      if (options.durableKeyId !== undefined) await revokeDurableQualificationKey(options.service, keyId, options.workspaceId, !minted);
      else if (minted) await options.service.mutate({ kind: 'system' }, {
        action: 'inference_key.revoke', resource: { type: 'inference_key', id: keyId }, scope: { workspaceId: options.workspaceId },
        plan: (tx) => tx.keys.revoke(keyId, 'policy'),
      });
    }
  }
}

/** Read-back resolves a lost revoke acknowledgement, never a lost mint bearer. */
export async function revokeDurableQualificationKey(service: AccessService, keyId: string, workspaceId: string, allowAbsent = false): Promise<void> {
  let refusal: unknown;
  try {
    await service.mutate({ kind: 'system' }, { action: 'inference_key.revoke', resource: { type: 'inference_key', id: keyId }, scope: { workspaceId },
      plan: (tx) => tx.keys.revoke(keyId, 'policy') });
  } catch (error) { refusal = error; }
  const after = await service.store.getKey(keyId);
  if (allowAbsent && after === undefined) return;
  if (after?.status !== 'revoked') throw refusal ?? new GatewayError('ServiceUnavailable', 'qualification key revocation could not be confirmed');
}
