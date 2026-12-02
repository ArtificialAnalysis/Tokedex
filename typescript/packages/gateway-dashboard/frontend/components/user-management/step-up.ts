// The step-up a sensitive change may need, apart from React so a test holds
// every action to it. The gateway refuses such a change with
// `reauthentication_required` until the person confirms it is them, which
// `UserManagementProvider`'s "Confirm it's you" dialog asks.

import type { AuthMethodView, PrincipalKind, ProfileView } from '../../../src/user-management/shared-dto.js';
import { needsStepUp } from '../gateway.js';
import type { UserManagementValue } from './features.js';

/**
 * Run a change; when the gateway asks for a fresh sign-in, wait for the
 * person to confirm it is them (`confirm`) and run it once more. A cancelled
 * confirmation rejects `confirm`, and that is the change's error; any other
 * refusal is the change's own.
 */
export async function retryAfterStepUp<T>(run: () => Promise<T>, confirm: () => Promise<void>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!needsStepUp(error)) throw error;
    await confirm();
    return run();
  }
}

/**
 * One change from a button or a form (`useAction`), stepped up when the
 * gateway asks, so a button needs no `withStepUp` of its own. A gateway
 * without user management never asks.
 */
export function runChange(um: Pick<UserManagementValue, 'withStepUp'> | null, change: () => Promise<unknown>): Promise<unknown> {
  return um === null ? change() : um.withStepUp(change);
}

type OidcMethod = Extract<AuthMethodView, { readonly type: 'oidc' }>;

/**
 * How a person can confirm it is them: their password, when it can still sign
 * them in, and otherwise only the configured providers they are linked to. A
 * profile that could not be read offers everything, as the gateway decides.
 */
export function stepUpMethods(profile: ProfileView | null, methods: readonly AuthMethodView[]): { readonly password: boolean; readonly providers: readonly OidcMethod[] } {
  const providers = methods.filter((method): method is OidcMethod => method.type === 'oidc');
  if (profile?.kind !== 'user' || profile.stepUpByPassword || profile.user.identities === null) return { password: true, providers };
  const linked = new Set(profile.user.identities.filter((identity) => identity.status === 'linked').map((identity) => identity.providerId));
  return { password: false, providers: providers.filter((provider) => linked.has(provider.id)) };
}

export const STEP_UP_PENDING_KEY = 'tokedex-step-up-pending';

/**
 * A step-up round trip this tab started: the session and person it was for,
 * the provider it went to, and that session's step-up window when it left.
 * The fragment it comes back with is not proof of anything (the callback acts
 * on the session that started it, whatever cookie arrives with it), so the
 * page says what came back only to that same session.
 */
export interface PendingStepUp {
  readonly sessionId: string;
  readonly principalKind: PrincipalKind;
  readonly principalId: string | null;
  readonly provider: string;
  readonly stepUpUntil: string | null;
  readonly startedAt: number;
}

export type PendingStepUpStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function tabStorage(): PendingStepUpStorage | undefined {
  try {
    return sessionStorage;
  } catch {
    return undefined;
  }
}

export function rememberStepUpPending(pending: PendingStepUp, storage: PendingStepUpStorage | undefined = tabStorage()): void {
  try {
    storage?.setItem(STEP_UP_PENDING_KEY, JSON.stringify(pending));
  } catch {
    /* Whatever comes back is then shown to nobody. */
  }
}

/** The round trip `rememberStepUpPending` noted, once: read and forgotten, whatever it holds. */
export function takeStepUpPending(storage: PendingStepUpStorage | undefined = tabStorage()): PendingStepUp | null {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(STEP_UP_PENDING_KEY) ?? null;
  } catch {
    raw = null;
  }
  clearStepUpPending(storage);
  if (raw === null) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    const { sessionId, principalKind, principalId, provider, stepUpUntil, startedAt } = o;
    if (typeof sessionId !== 'string' || sessionId === '' || (principalKind !== 'user' && principalKind !== 'master' && principalKind !== 'management_key')) return null;
    if ((principalId !== null && typeof principalId !== 'string') || typeof provider !== 'string' || (stepUpUntil !== null && typeof stepUpUntil !== 'string') || typeof startedAt !== 'number') return null;
    return { sessionId, principalKind, principalId, provider, stepUpUntil, startedAt };
  } catch {
    return null;
  }
}

export function clearStepUpPending(storage: PendingStepUpStorage | undefined = tabStorage()): void {
  try {
    storage?.removeItem(STEP_UP_PENDING_KEY);
  } catch {
    /* Nothing more to do. */
  }
}
