// A conservative input estimate, sized from what the attempt
// sent upstream rather than from what the caller sent.
//
// An attempt that ends without a usage report (cancelled, cut off before its
// usage frame, a provider that never reports) is charged an estimate.
// The caller's body alone cannot size that: a continuation sends the
// stored conversation the gateway replays, a native continuation or a stored
// prompt makes the provider read state only it holds, and a URL or file id
// makes the provider fetch content the body only names. So the meter sizes
// the request each attempt dispatched (its lifecycle's `pre-submit` request,
// canonical or Chat-shaped, with any history the gateway replayed into it) and
// takes the larger of that and the body:
//
//   text, arguments, inline data  a token per UTF-8 byte (binary counts
//                                 as the base64 it is sent as)
//   an image named by URL or id   REFERENCED_IMAGE_INPUT_TOKENS
//   a file, audio or video named  DEFAULT_UNREPORTED_CONTEXT_TOKENS: its
//     by URL or id                size is the provider's to know
//   upstream-held state (a native DEFAULT_UNREPORTED_CONTEXT_TOKENS
//     `previous_response_id`, a
//     `conversation`, a stored
//     `prompt`)
//
// Reference allowances stop at the policy context allowance; visible bytes
// remain a floor. A provider that reports input before the stream ends (Anthropic's
// `message_start`) replaces all of this with its own count.

/**
 * Policy allowance for input the gateway cannot see. Charged only to an
 * attempt that reported no usage; this is not a provider context limit.
 */
export const DEFAULT_UNREPORTED_CONTEXT_TOKENS = 1_000_000;

/**
 * Policy allowance for an image the provider fetches itself, by URL or file
 * id, since the gateway never sees its pixels.
 */
export const REFERENCED_IMAGE_INPUT_TOKENS = 10_000;

const encoder = new TextEncoder();
const IMAGE_PARTS: ReadonlySet<string> = new Set(['image', 'input_image']);
const CONTEXT_PARTS: ReadonlySet<string> = new Set(['file', 'input_file', 'audio', 'input_audio', 'video', 'input_video']);
const REFERENCED_SOURCES: ReadonlySet<string> = new Set(['url', 'file_id']);

export interface DispatchedInput {
  /** Conservative input-token estimate for an attempt with no reported usage. */
  readonly tokens: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether the provider holds state this request makes it read: a native continuation, a conversation, a stored prompt. */
function readsUpstreamState(request: Record<string, unknown>): boolean {
  const previous = request['previousResponseId'];
  return (typeof previous === 'string' && previous !== '')
    || (request['conversation'] !== undefined && request['conversation'] !== null)
    || (request['prompt'] !== undefined && request['prompt'] !== null);
}

/**
 * Sizes what one attempt sent: a canonical or Chat-shaped request. Iterative,
 * so no depth a caller sends can exhaust the stack.
 */
export function dispatchedInput(request: unknown): DispatchedInput {
  let bytes = 0;
  let referenced = isRecord(request) && readsUpstreamState(request) ? DEFAULT_UNREPORTED_CONTEXT_TOKENS : 0;
  const pending: unknown[] = [request];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === 'string') {
      bytes += encoder.encode(value).byteLength;
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      bytes += String(value).length;
    } else if (value instanceof Uint8Array) {
      // Sent as base64: four characters for every three bytes.
      bytes += Math.ceil(value.byteLength / 3) * 4;
    } else if (Array.isArray(value)) {
      for (const item of value) pending.push(item);
    } else if (isRecord(value)) {
      const type = value['type'];
      const source = value['source'];
      if (typeof type === 'string' && isRecord(source) && typeof source['type'] === 'string' && REFERENCED_SOURCES.has(source['type'])) {
        if (IMAGE_PARTS.has(type)) referenced += REFERENCED_IMAGE_INPUT_TOKENS;
        else if (CONTEXT_PARTS.has(type)) referenced += DEFAULT_UNREPORTED_CONTEXT_TOKENS;
      }
      for (const [field, child] of Object.entries(value)) {
        bytes += encoder.encode(field).byteLength;
        pending.push(child);
      }
    }
  }
  const tokens = Math.max(bytes, Math.min(bytes + referenced, DEFAULT_UNREPORTED_CONTEXT_TOKENS));
  return { tokens };
}
