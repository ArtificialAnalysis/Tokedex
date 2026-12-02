import type { ContentPart, BinarySource } from './types.js';

// Helper constructors for the v0.1 surface — text + image only.
// Audio + file ContentPart variants are typed in `./types.ts` (so the
// canonical wire shape is stable across v0.2 when Anthropic/Google ship
// multimodal), but no provider package supports them yet, so we don't
// ship helper functions for them either. The helpers come back with the
// providers that consume them.

/** Builds a text content part. */
export function text(value: string): ContentPart {
  return { type: 'text', text: value };
}

/** Builds an image part that points at a URL. */
export function imageUrl(url: string, mediaType?: string): ContentPart {
  const source: BinarySource = mediaType === undefined ? { type: 'url', url } : { type: 'url', url, mediaType };
  return { type: 'image', source };
}

/** Builds an image part from base64 data. */
export function imageBase64(data: string, mediaType: string): ContentPart {
  return { type: 'image', source: { type: 'base64', mediaType, data } };
}

/** Builds an image part from raw bytes. */
export function imageBytes(data: Uint8Array, mediaType: string): ContentPart {
  return { type: 'image', source: { type: 'bytes', mediaType, data } };
}
