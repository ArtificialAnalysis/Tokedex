import type { JsonObject } from '@tokedex/core/ir';

// Gemini's per-clip controls on a video Part: the frames it samples per
// second, and the window it reads, as protobuf Duration strings ("12.5s").
// Gemini owns their defaults and ranges; the router checks only their shape,
// so a value Gemini would misread is refused before dispatch.

const DURATION = /^\d+(?:\.\d{1,9})?s$/u;

/** The first malformed field of a Gemini `videoMetadata`, as a path suffix and reason. */
export function videoMetadataProblem(value: JsonObject): { readonly at: string; readonly reason: string } | undefined {
  for (const [key, field] of Object.entries(value)) {
    if (key === 'fps') {
      if (typeof field !== 'number' || !(field > 0)) return { at: '.fps', reason: 'expected a positive number' };
    } else if (key === 'startOffset' || key === 'endOffset') {
      if (typeof field !== 'string' || !DURATION.test(field)) return { at: `.${key}`, reason: 'expected a duration in seconds such as "12.5s"' };
    } else {
      return { at: `.${key}`, reason: 'is not a Gemini video control' };
    }
  }
  return undefined;
}
