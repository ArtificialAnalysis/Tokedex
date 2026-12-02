// The file URIs a request names on a reviewed file origin (the catalogue's
// `providerFileUrlOrigins`, such as Gemini's API origin), by path. A gateway
// that keeps files in a provider project its callers share checks each one
// against the caller's own files before anything is routed.

import { providerFileUrlOwner, requestedFileReferences } from '@tokedex/codecs/internal/input-modalities';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';

export interface ProviderFileUri {
  /** Where the request names it, as fidelity issues name a path. */
  readonly path: string;
  readonly url: string;
}

const MAX_SCANNED_NODES = 1_000_000;

function onFileOrigin(url: string): boolean {
  return /^https:/iu.test(url) && providerFileUrlOwner(url) !== undefined;
}

/** Every file URI on a reviewed file origin that a canonical request sends to a provider. */
export function requestedProviderFileUris(request: CanonicalResponseRequest): readonly ProviderFileUri[] {
  return requestedFileReferences(request).flatMap((reference) => (
    reference.carrier === 'url' && reference.url !== undefined && onFileOrigin(reference.url) ? [{ path: reference.path, url: reference.url }] : []
  ));
}

/**
 * Every `fileUri` on a reviewed file origin in a native Gemini body sent as
 * given, such as a Native Batch item, wherever it is nested. A body too large
 * to scan is refused rather than passed unchecked.
 */
export function nativeProviderFileUris(body: unknown): readonly ProviderFileUri[] {
  const found: ProviderFileUri[] = [];
  const pending: [unknown, string][] = [[body, '$']];
  let scanned = 0;
  while (pending.length > 0) {
    const [value, path] = pending.pop()!;
    if ((scanned += 1) > MAX_SCANNED_NODES) throw new RangeError('request body is too large to scan for file references');
    if (Array.isArray(value)) {
      value.forEach((item, index) => pending.push([item, `${path}[${index}]`]));
    } else if (value !== null && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        const at = `${path}.${key}`;
        if ((key === 'fileUri' || key === 'file_uri') && typeof item === 'string' && onFileOrigin(item)) found.push({ path: at, url: item });
        else pending.push([item, at]);
      }
    }
  }
  return found;
}
