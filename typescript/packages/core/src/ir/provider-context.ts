import { SensitiveValueError } from './errors.js';
import type {
  ProviderEgressContext,
  ProviderProfile,
  SensitiveValueResolver,
  ValidatedProviderTarget,
} from './provider-contract.js';
import type { FidelityDecision } from './fidelity-types.js';

const unavailableResolver: SensitiveValueResolver = {
  resolve() {
    throw new SensitiveValueError('$', 'this request has no sensitive-value registry');
  },
};

/** Creates the explicit provider-egress boundary after transport target selection. */
export function providerEgressContext(
  profile: ProviderProfile,
  targetUrl: string | URL,
  sensitiveValues: SensitiveValueResolver | undefined,
  fidelity: FidelityDecision,
  maxOutputTokens?: number,
): ProviderEgressContext {
  const url = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new TypeError('provider target must use HTTP(S)');
  if (url.username !== '' || url.password !== '') throw new TypeError('provider target must not contain credentials');
  const target: ValidatedProviderTarget = {
    profileId: profile.id,
    origin: url.origin,
    endpoint: `${url.pathname}${url.search}`,
  };
  if (fidelity.providerProfileId !== profile.id) {
    throw new TypeError(`fidelity decision belongs to "${fidelity.providerProfileId}", not "${profile.id}"`);
  }
  return {
    profile,
    target,
    sensitiveValues: sensitiveValues ?? unavailableResolver,
    fidelity,
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  };
}
