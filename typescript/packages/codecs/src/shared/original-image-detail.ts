import type { CanonicalResponseRequest, FidelityIssue } from '@tokedex/core/ir';
import { inputParts } from './input-parts.js';

// OpenAI documents an image's `detail: "original"`, which asks for the image
// at full resolution. A target not reviewed for it is refused the image rather
// than sent it at a detail the caller did not ask for, under either policy.

export function originalImageDetailIssues(request: CanonicalResponseRequest, target: string): FidelityIssue[] {
  return inputParts(request).flatMap(({ part, path }) => part.type === 'input_image' && part.detail === 'original'
    ? [{ path: `${path}.detail`, feature: 'original image detail', fidelity: 'unsupported' as const, reason: `${target} is not reviewed for image detail "original"` }]
    : []);
}
