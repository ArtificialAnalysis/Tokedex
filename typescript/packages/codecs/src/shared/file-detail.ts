import type { CanonicalResponseRequest, FidelityIssue } from '@tokedex/core/ir';
import { inputParts } from './input-parts.js';

/** Low and high select a PDF page resolution. Auto leaves it to the provider. */
export function unsupportedPdfDetailIssues(request: CanonicalResponseRequest, target: string): FidelityIssue[] {
  return inputParts(request).flatMap(({ part, path }) => {
    if (part.type !== 'input_file' || (part.detail !== 'low' && part.detail !== 'high')) return [];
    // A URL or file ID can name a PDF without declaring its type.
    const mediaType = part.source.mediaType?.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType && mediaType !== 'application/pdf' && mediaType !== 'application/octet-stream') return [];
    return [{ path: `${path}.detail`, feature: 'PDF detail', fidelity: 'unsupported' as const, reason: `${target} has no reviewed PDF detail control` }];
  });
}
