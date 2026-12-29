import { staticRequestAuthorizer, type StaticAuthProfile } from '@tokedex/core/provider-utils';
import { staticAuthProfiles } from '@tokedex/provider-configuration';
import { OPENAI_COMPATIBLE_HOSTS } from '../../providers/openai-compatible/src/hosts.js';
import type { CompiledAuthenticationResolver, CompiledBindingIdentity, CompiledCredentialCandidate, CompiledCredentialCandidates } from './bindings/compiled-bindings.js';

const profiles: ReadonlyMap<string, StaticAuthProfile> = new Map(Object.entries(staticAuthProfiles));

/** Static credentials for offline compiled composition tests, selected by the admitted profile. */
export function testStaticAuthentication(
  read: (identity: CompiledBindingIdentity) => () => string = () => () => 'fixture-key',
  isReady: CompiledAuthenticationResolver['isReady'] = () => true,
): CompiledAuthenticationResolver {
  return { resolve: (identity, operation) => (request, context) => {
    const profile = operation.authProfile ?? profiles.get(operation.authProfileId)
      ?? (OPENAI_COMPATIBLE_HOSTS.some((host) => operation.authProfileId === `${host.providerId}.bearer`) ? staticAuthProfiles['openai.bearer'] : undefined);
    if (profile === undefined || (profile.type !== 'bearer' && profile.type !== 'api-key')) throw new Error('Unsupported fixture authorization profile');
    return staticRequestAuthorizer(profile, read(identity))(request, context);
  }, isReady };
}

/** One key of an invented pool. It is enabled, global and at generation zero unless it says otherwise. */
export type TestCredentialKey = Pick<CompiledCredentialCandidate, 'candidateId'> & Partial<Pick<CompiledCredentialCandidate, 'enabled' | 'origin' | 'healthGeneration' | 'credentialVersion'>>;

/** An invented pool: fill-first unless it names a strategy, pooled when it lists more than one key unless it says otherwise. */
export interface TestCredentialPool {
  readonly strategy?: CompiledCredentialCandidates['strategy'];
  readonly pooled?: boolean;
  readonly keys: readonly TestCredentialKey[];
}

/** What a test observes of listed keys: every listing, and which key signed each provider call, as `deployment:key`. */
export interface TestCredentialLog {
  readonly listed: { readonly deploymentId: string; readonly credentialScope: string | undefined }[];
  readonly signed: string[];
}

/** The header a listed key signs with, so a synthetic provider can tell which key sent its request. */
export const TEST_CANDIDATE_HEADER = 'x-test-candidate';

/** The value each listed key registers as sensitive. No record a test reads may contain it. */
export function testCandidateSecret(candidateId: string): string {
  return `test-candidate-secret:${candidateId}`;
}

/**
 * A host that lists keys from an invented inventory. Its authorizers hold no
 * credential. `resolve` throws unless supplied: a host that lists keys signs
 * through them alone.
 */
export function testCandidateAuthentication(
  pool: (identity: CompiledBindingIdentity, credentialScope: string | undefined) => TestCredentialPool,
  log: TestCredentialLog = { listed: [], signed: [] },
  resolve: CompiledAuthenticationResolver['resolve'] = () => { throw new Error('a host that lists credential candidates signs through them'); },
  isReady: CompiledAuthenticationResolver['isReady'] = () => true,
): CompiledAuthenticationResolver {
  return {
    resolve, isReady,
    candidates: (identity, credentialScope) => {
      const { deploymentId } = identity.deployment;
      log.listed.push({ deploymentId, credentialScope });
      const { strategy = 'fill-first', keys, pooled = keys.length > 1 } = pool(identity, credentialScope);
      return {
        strategy, pooled,
        candidates: keys.map(({ candidateId, enabled = true, origin = 'global', healthGeneration = 0, credentialVersion }): CompiledCredentialCandidate => enabled
          ? {
              candidateId, origin, healthGeneration, enabled, ...(credentialVersion === undefined ? {} : { credentialVersion }),
              authorizer: () => async (request, context) => {
                context.registerSensitiveValues(testCandidateSecret(candidateId));
                log.signed.push(`${deploymentId}:${candidateId}`);
                return { ...request.headers, [TEST_CANDIDATE_HEADER]: candidateId };
              },
            }
          : { candidateId, origin, healthGeneration, enabled, ...(credentialVersion === undefined ? {} : { credentialVersion }) }),
      };
    },
  };
}
