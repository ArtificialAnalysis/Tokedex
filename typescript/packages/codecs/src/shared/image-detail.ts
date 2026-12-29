import type { CanonicalResponseRequest, FidelityIssue, ProviderDegradationRule, ProviderRequestFeature } from '@tokedex/core/ir';
import { inputParts } from './input-parts.js';

// OpenAI documents an image's `detail: "original"`, which asks for the image
// at full resolution. A target not reviewed for it is refused the image rather
// than sent it at a detail the caller did not ask for, under either policy.

export function originalImageDetailIssues(request: CanonicalResponseRequest, target: string): FidelityIssue[] {
  return inputParts(request).flatMap(({ part, path }) => part.type === 'input_image' && part.detail === 'original'
    ? [{ path: `${path}.detail`, feature: 'original image detail', fidelity: 'unsupported' as const, reason: `${target} is not reviewed for image detail "original"` }]
    : []);
}

const IMAGE_DETAIL_FEATURE: ProviderRequestFeature = 'image.detail';
type OmittedCode = `provider.degradation.${string}.image_detail_omitted`;

// Auto leaves the resolution to the provider, so it loses nothing.
function imageDetailPaths(request: CanonicalResponseRequest): string[] {
  return inputParts(request).flatMap(({ part, path }) => part.type === 'input_image' && (part.detail === 'low' || part.detail === 'high') ? [`${path}.detail`] : []);
}

export function asksImageDetail(request: CanonicalResponseRequest): boolean {
  return imageDetailPaths(request).length > 0;
}

/** The profile feature an image asking for low or high detail selects, so a reviewed rule can omit it. */
export function imageDetailFeatures(request: CanonicalResponseRequest): ProviderRequestFeature[] {
  return asksImageDetail(request) ? [IMAGE_DETAIL_FEATURE] : [];
}

// Reported at the input, the one path a compiled degradation decision can name.
export function imageDetailIssues(request: CanonicalResponseRequest, code: OmittedCode, reason: string): FidelityIssue[] {
  const relatedPaths = imageDetailPaths(request);
  return relatedPaths.length === 0 ? [] : [{ code, path: '$.input', relatedPaths, feature: 'image detail', fidelity: 'unsupported', reason }];
}

export function imageDetailDegradation(code: OmittedCode, reason: string): ProviderDegradationRule {
  return {
    code, when: { all: [IMAGE_DETAIL_FEATURE] }, path: '$.input', feature: 'image detail',
    action: 'omit', semantic: 'operational', source: IMAGE_DETAIL_FEATURE, target: 'provider_default', reason,
  };
}
