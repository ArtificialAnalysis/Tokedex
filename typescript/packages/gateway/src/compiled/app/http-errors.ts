import { type CompiledPublicError, compiledOpenAiErrorBody, compiledPublicError } from '../errors.js';
import { RequestBodyTooLargeError } from '../../config/request-body-limit.js';
import type { DialectErrorEncoding } from '../standard-bindings.js';
import { PublicError, GOOGLE_V1BETA_REFUSAL } from '@tokedex/engine';

export function openAiError(error: CompiledPublicError): unknown {
  return compiledOpenAiErrorBody(error);
}

export function compiledStreamAuthenticationError(event: { readonly event?: { readonly type?: unknown; readonly error?: { readonly code?: unknown }; readonly response?: { readonly error?: { readonly code?: unknown } | null } } }): CompiledPublicError | undefined {
  const code = event.event?.type === 'error' ? event.event.error?.code : event.event?.type === 'response.failed' ? event.event.response?.error?.code : undefined;
  if (code !== 'authentication_error' && code !== 'permission_error' && code !== 'invalid_api_key' && code !== 'insufficient_permissions' && code !== 'Authentication' && code !== 'PermissionDenied') return undefined;
  return { status: 502, code: 'provider_configuration_error', message: 'upstream provider credentials are not accepted' };
}

export function enforceBodyLimit(header: string | undefined, maximum: number): void {
  if (maximum <= 0 || header === undefined) return;
  const declared = Number(header);
  if (Number.isFinite(declared) && declared > maximum) throw new RequestBodyTooLargeError(maximum);
}

// `cause` is the failure behind `error`: its upstream provider body, if any,
// reaches the operator log while the public vocabulary stays closed.
// Gemini is served only at /v1. A /v1beta request is answered in Google's
// envelope with the setting to change, when this gateway serves Gemini at all.
export function geminiV1betaRefusal(errors: ReadonlyMap<string, DialectErrorEncoding>, path: string): { readonly error: CompiledPublicError; readonly body: unknown } | undefined {
  const google = path.startsWith('/v1beta/') ? errors.get('google.generate-content') : undefined;
  if (google?.encode === undefined) return undefined;
  const error = compiledPublicError(new PublicError('not_found', GOOGLE_V1BETA_REFUSAL));
  return { error, body: google.encode(error) };
}
