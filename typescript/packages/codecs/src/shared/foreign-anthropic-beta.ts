import type { CanonicalResponseRequest, FidelityIssue, ProviderDegradationRule } from '@tokedex/core/ir';

// Anthropic beta values addressed to a target that is not Anthropic. A beta
// only negotiates Anthropic features, so no other target has a carrier for
// one: best-effort routing drops every value and reports the drop, and strict
// routing refuses the target. Other Anthropic options stay fail-closed.

const FEATURE = 'request.anthropic_beta';
const PATH = '$.providerOptions.anthropic.betas';

export function hasForeignAnthropicBetas(request: CanonicalResponseRequest): boolean {
  return (request.providerOptions?.anthropic?.betas?.length ?? 0) > 0;
}

/** Whether Anthropic options other than betas are present. */
export function hasOtherAnthropicOptions(request: CanonicalResponseRequest): boolean {
  const options = request.providerOptions?.anthropic;
  return options !== undefined && Object.keys(options).some((key) => key !== 'betas');
}

export function foreignAnthropicBetaIssue(code: ProviderDegradationRule['code'], target: string): FidelityIssue {
  return {
    code,
    path: PATH,
    feature: 'Anthropic beta header',
    fidelity: 'unsupported',
    reason: `${target} has no carrier for an anthropic-beta value.`,
  };
}

export function foreignAnthropicBetaFeature(request: CanonicalResponseRequest): readonly string[] {
  return hasForeignAnthropicBetas(request) ? [FEATURE] : [];
}

export function foreignAnthropicBetaDegradation(code: ProviderDegradationRule['code'], target: string): ProviderDegradationRule {
  return {
    code,
    when: { all: [FEATURE] },
    path: PATH,
    feature: 'Anthropic beta header',
    action: 'omit',
    semantic: 'advisory',
    source: FEATURE,
    target: 'provider_default',
    reason: `${target} has no carrier for any anthropic-beta value, so every requested value is dropped.`,
  };
}
