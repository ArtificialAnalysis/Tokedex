import type { CompiledDeployment } from '@tokedex/provider-configuration';
import type { CredentialContext } from '../credentials/call-context.js';
import { withoutRequestProviderLayer, REQUEST_PROVIDER_SOURCE } from './provider-pin.js';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { providerAllowed } from '../contracts/provider-confinement.js';
import { CompiledProviderConfinementError, CompiledProviderNotServedError, CompiledFidelityRefusal } from './compiled-group-errors.js';
import { MESSAGES_SCHEMA, GOOGLE_SCHEMA, SCHEMA_REMEDIES } from '../contracts/request-behavior.js';

/** The providers and deployments a call excludes, as read once at its start. */
type ProviderExclusion = { readonly excludedProviders?: readonly string[] | undefined; readonly excludedDeployments?: readonly string[] | undefined };

export function excludesProvider(context: ProviderExclusion | undefined, deployment: CompiledDeployment): boolean {
  return context?.excludedProviders?.includes(deployment.providerId) === true || context?.excludedDeployments?.includes(deployment.deploymentId) === true;
}

/** The call's context without the request's own provider pin: the authority a pin narrows. */
export function withoutRequestPin<Context extends CredentialContext>(context: Context): Context {
  const layers = withoutRequestProviderLayer(context.providerConfinement);
  const { providerConfinement: _pinned, ...rest } = context;
  return (layers === undefined ? rest : { ...rest, providerConfinement: layers }) as Context;
}

/**
 * What a pin refusal may recommend in place of the pin: the deployments this
 * caller could dispatch to without it, and, when none qualifies, the refusal
 * of the pinned providers that are ready, which names what to change.
 */
export type PinAlternatives = {
  readonly servable: (deployment: CompiledDeployment) => boolean;
  readonly refusal?: () => unknown;
};

export function assertProviderConfinement(context: CredentialContext | undefined, deployments: readonly CompiledDeployment[], request?: CanonicalResponseRequest, alternatives?: PinAlternatives): void {
  const layers = context?.providerConfinement;
  if (layers === undefined || deployments.length === 0) return;
  let remaining = deployments;
  // The authority whose limit first left out each provider.
  const limitedBy = new Map<string, string>();
  for (const layer of layers) {
    const allowed = remaining.filter((deployment) => providerAllowed([layer], deployment.providerId));
    if (allowed.length === 0) {
      if (layer.source === REQUEST_PROVIDER_SOURCE) {
        // A pinned provider an authority's limit left out is that authority's refusal, as without the pin.
        const blocker = layer.providers.flatMap((provider) => limitedBy.get(provider) ?? [])[0];
        if (blocker !== undefined) throw new CompiledProviderConfinementError(blocker);
        // The request's own pin emptied what every authority allowed: name what
        // it left out that this caller could dispatch to instead. When nothing
        // qualifies, the pinned providers' own refusal names what to change,
        // so the caller is never sent to a provider that cannot serve.
        const servable = alternatives === undefined ? remaining : remaining.filter(alternatives.servable);
        const own = servable.length === 0 || request?.text?.format?.type === 'json_schema'
          ? alternatives?.refusal?.() : undefined;
        if (servable.length === 0 && own !== undefined) throw own;
        const refusal = new CompiledProviderNotServedError(layer.providers, servable.map((deployment) => deployment.providerId), 'unservable');
        // Keep the pin error and its alternatives. Other controls may also limit the request.
        if (own instanceof CompiledFidelityRefusal
          && (own.publicReason === 'schema-shape-unsupported' || own.publicReason === 'schema-guarantee-unavailable')) {
          const field = own.issues.find((issue) => issue.path === MESSAGES_SCHEMA || issue.path === GOOGLE_SCHEMA);
          if (field) refusal.message += ` ${field.path}: ${SCHEMA_REMEDIES[own.publicReason]}`;
        }
        if (request?.reasoning?.effort === 'none') refusal.message += ' This request requires reasoning to stay off ($.reasoning.effort = "none").';
        throw refusal;
      }
      throw new CompiledProviderConfinementError(layer.source);
    }
    for (const deployment of remaining) if (!allowed.includes(deployment) && !limitedBy.has(deployment.providerId)) limitedBy.set(deployment.providerId, layer.source);
    remaining = allowed;
  }
}
