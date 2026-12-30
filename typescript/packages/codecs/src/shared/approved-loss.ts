import { applyProviderDegradations, mergeFidelityReports, type FidelityIssue, type FidelityPolicy, type ProviderProfile, type ProviderRequestAnalysis, type ProviderRequestFeature } from '@tokedex/core/ir';

/** An analysis of the request a target is sent, with what was left out of it before that. */
export function withLoss(analysis: ProviderRequestAnalysis, profile: ProviderProfile, policy: FidelityPolicy, feature: ProviderRequestFeature, issue: FidelityIssue): ProviderRequestAnalysis {
  const loss = applyProviderDegradations(profile, new Set([feature]), [{ ...issue, providerProfileId: profile.id }], policy);
  return { ...mergeFidelityReports(loss, analysis), features: new Set([feature, ...analysis.features]) };
}
