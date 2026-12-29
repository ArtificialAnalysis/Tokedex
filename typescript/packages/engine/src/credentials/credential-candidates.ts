import type { CompiledCredentialCandidate, CompiledCredentialCandidates, CompiledAuthenticationResolver } from '../bindings/compiled-bindings.js';
import { captureMethod } from '../groups/capture-method.js';

export type EnabledCredentialCandidate = Extract<CompiledCredentialCandidate, { readonly enabled: true }>;

const KEY_STRATEGIES: readonly unknown[] = ['fill-first', 'rotate'] satisfies readonly CompiledCredentialCandidates['strategy'][];

const CANDIDATE_ORIGINS: readonly unknown[] = ['workspace', 'global', 'environment'] satisfies readonly CompiledCredentialCandidate['origin'][];

/**
 * A frozen copy of the keys a host listed for one deployment. A malformed
 * listing fails closed: the engine does not guess which key the host meant.
 */
export function snapshotCredentialCandidates(value: unknown): CompiledCredentialCandidates {
  const malformed = (): never => { throw new TypeError('authentication.candidates must return a key strategy, a pooled flag and a list of distinct credential candidates'); };
  if (value === null || typeof value !== 'object') malformed();
  const { strategy, pooled, candidates } = value as { readonly [Field in keyof CompiledCredentialCandidates]?: unknown };
  // Copy before validating, so a hole or a getter cannot change what was checked.
  const copy: unknown[] = Array.isArray(candidates) ? Array.from(candidates as unknown[]) : malformed();
  if (!KEY_STRATEGIES.includes(strategy) || typeof pooled !== 'boolean' || (copy.length > 1 && !pooled)) malformed();
  const seen = new Set<string>();
  let ownEnded = false;
  const listed = copy.map((entry): CompiledCredentialCandidate => {
    if (entry === null || typeof entry !== 'object') malformed();
    const { candidateId, healthGeneration, credentialVersion, origin, enabled, authorizer } = entry as { readonly [Field in keyof EnabledCredentialCandidate]?: unknown };
    if (
      typeof candidateId !== 'string' || candidateId.length === 0 || seen.has(candidateId)
      || !Number.isSafeInteger(healthGeneration) || (healthGeneration as number) < 0
      || (credentialVersion !== undefined && (typeof credentialVersion !== 'string' || credentialVersion.length === 0 || credentialVersion.length > 128))
      || !CANDIDATE_ORIGINS.includes(origin) || (origin === 'workspace' && ownEnded)
      || typeof enabled !== 'boolean' || (enabled && typeof authorizer !== 'function')
    ) malformed();
    seen.add(candidateId as string);
    ownEnded ||= origin !== 'workspace';
    const identity = { candidateId, healthGeneration, origin,
      ...(credentialVersion === undefined ? {} : { credentialVersion }),
    } as Pick<CompiledCredentialCandidate, 'candidateId' | 'healthGeneration' | 'origin' | 'credentialVersion'>;
    return Object.freeze(enabled === true
      ? { ...identity, enabled, authorizer: captureMethod(entry as object, authorizer as EnabledCredentialCandidate['authorizer'], 'credential candidate.authorizer') }
      : { ...identity, enabled: false as const });
  });
  return Object.freeze({ strategy, pooled, candidates: Object.freeze(listed) } as CompiledCredentialCandidates);
}

/** One listed key as the resolver a compiled route signs with. */
export function candidateAuthentication(candidate: EnabledCredentialCandidate): CompiledAuthenticationResolver {
  return { resolve: (_identity, operation) => candidate.authorizer(operation), isReady: () => true };
}

/**
 * A resolver that asks which key signs only when its route signs a request.
 * A follow-up turn's retry in place picks its key again, so each signing asks
 * again, and a key's authorizer is resolved once for as long as it signs.
 */
export function firstSigningAuthentication(candidate: () => EnabledCredentialCandidate): CompiledAuthenticationResolver {
  return {
    resolve: (_identity, operation) => {
      let signing: { readonly key: EnabledCredentialCandidate; readonly authorize: ReturnType<EnabledCredentialCandidate['authorizer']> } | undefined;
      return (request, context) => {
        const key = candidate();
        if (signing?.key !== key) signing = { key, authorize: key.authorizer(operation) };
        return signing.authorize(request, context);
      };
    },
    isReady: () => true,
  };
}

/**
 * How many `rotate` positions one engine remembers. This is a memory bound,
 * not routing policy: a pool whose position was dropped starts again at its
 * first key.
 */
export const ROTATE_CURSOR_LIMIT = 4096;
