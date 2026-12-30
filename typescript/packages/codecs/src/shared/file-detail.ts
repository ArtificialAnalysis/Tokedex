import type { CanonicalResponseRequest, FidelityIssue, InputContentPart } from '@tokedex/core/ir';
import { inputParts } from './input-parts.js';

/** Whether the file asks for a PDF page resolution. Auto leaves it to the provider. */
export function asksPdfDetail(part: InputContentPart): part is Extract<InputContentPart, { readonly type: 'input_file' }> {
  if (part.type !== 'input_file' || (part.detail !== 'low' && part.detail !== 'high')) return false;
  // A URL or file ID can name a PDF without declaring its type.
  const mediaType = part.source.mediaType?.split(';', 1)[0]?.trim().toLowerCase();
  return !mediaType || mediaType === 'application/pdf' || mediaType === 'application/octet-stream';
}

export function unsupportedPdfDetailIssues(request: CanonicalResponseRequest, target: string): FidelityIssue[] {
  return inputParts(request).flatMap(({ part, path }) => asksPdfDetail(part)
    ? [{ path: `${path}.detail`, feature: 'PDF detail', fidelity: 'unsupported' as const, reason: `${target} has no reviewed PDF detail control` }] : []);
}
