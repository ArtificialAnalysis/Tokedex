import type { SourceRecord } from '../../observability/request-context.js';
import { decodePublicModelPath, type DialectBinding, GatewayError } from '@tokedex/engine';

const AUDIT_ENDPOINTS: ReadonlyMap<string, SourceRecord['endpoint']> = new Map([
  ['openai.chat-completions', 'chat_completions'],
  ['openai.responses', 'responses'],
  ['anthropic.messages', 'messages'],
  ['google.generate-content', 'generate_content'],
]);

export const GOOGLE_DIALECT = 'google.generate-content';

export const ANTHROPIC_DIALECT = 'anthropic.messages';

/**
 * Whether a path has the shape of a Gemini model method, `/v1/models/{model}:{method}`,
 * such as `:embedContent`; an unserved one is refused in Google's envelope, as
 * is any unserved path a Gemini client calls.
 */
export function geminiMethodPath(path: string): boolean {
  const prefix = '/v1/models/';
  const colon = path.lastIndexOf(':');
  return path.startsWith(prefix) && colon > prefix.length
    && /^[A-Za-z]+$/u.test(path.slice(colon + 1))
    && decodePublicModelPath(path.slice(prefix.length, colon)) !== undefined;
}

/** The Gemini SDK sends its key only in `x-goog-api-key`; no other client does. */
export function geminiClient(request: Request): boolean {
  return request.headers.get('x-goog-api-key') !== null;
}

export function modelLookupId(path: string): string | undefined {
  // Shared discovery includes operator IDs beyond Gemini's URL-model grammar.
  // Decode once and match the exact ID returned in the list.
  try { return decodeURIComponent(path); } catch { return undefined; }
}

export function auditEndpointFor(binding: DialectBinding): SourceRecord['endpoint'] {
  const endpoint = AUDIT_ENDPOINTS.get(binding.clientDialectId);
  if (endpoint === undefined) throw new GatewayError('Configuration', `compiled audit has no endpoint for public protocol ${binding.clientDialectId}`);
  return endpoint;
}
