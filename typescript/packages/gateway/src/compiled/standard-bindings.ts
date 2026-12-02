import {
  anthropicMessagesDialectBinding,
  GatewayError,
  googleGenerateContentDialectBinding,
  openAiChatDialectBinding,
  openAiResponsesDialectBinding,
  PUBLIC_ERRORS,
  type DialectBinding,
} from '@tokedex/engine';
import type { FidelityDecision } from '@tokedex/core/ir';
import { isInferenceKeyDenial } from '../auth/access-types.js';
import { compiledAnthropicErrorType, compiledOpenAiErrorBody, type CompiledPublicError } from './errors.js';

/** How this gateway writes one dialect's public errors; the shared binding carries none. */
export interface DialectErrorEncoding {
  /** The buffered error body. Without one the gateway sends OpenAI's envelope. */
  encode?(error: CompiledPublicError): unknown;
  /** Exact preframed SSE terminal records. A binding that streams needs one. */
  stream?(error: CompiledPublicError, context?: { readonly sequenceNumber: number; readonly responseProjectionReport?: FidelityDecision }): readonly string[];
}

/** An installed dialect as this gateway serves it: the shared binding and its own error encoding. */
export type GatewayDialectBinding = DialectBinding & { readonly errors?: DialectErrorEncoding };

/**
 * Each installed dialect's error encoding, captured once like the binding's
 * codec, so replacing a caller's methods later changes nothing.
 */
export function dialectErrorEncodings(bindings: readonly GatewayDialectBinding[]): ReadonlyMap<string, DialectErrorEncoding> {
  const encodings = new Map<string, { readonly source: DialectErrorEncoding | undefined; readonly captured: DialectErrorEncoding }>();
  for (const binding of bindings) {
    const errors = binding.errors;
    const encode = errors?.encode;
    const stream = errors?.stream;
    if ((encode !== undefined && typeof encode !== 'function') || (stream !== undefined && typeof stream !== 'function')
      || (binding.codec.stream !== undefined && stream === undefined)) {
      throw new GatewayError('Configuration', 'gateway binding errors must provide callable encoders, and a streaming binding a stream encoder');
    }
    const existing = encodings.get(binding.clientDialectId);
    if (existing !== undefined) {
      // The captured encoders run against the first binding's receiver, so a
      // second one with its own state, even over the same methods, is refused.
      if (existing.source !== errors) {
        throw new GatewayError('Configuration', 'gateway bindings for one dialect must share one error encoding');
      }
      continue;
    }
    const captured: DialectErrorEncoding = Object.freeze({
      ...(encode === undefined ? {} : { encode: Object.freeze((error: CompiledPublicError) => Reflect.apply(encode, errors, [error])) }),
      ...(stream === undefined ? {} : {
        stream: Object.freeze((error: CompiledPublicError, context?: { readonly sequenceNumber: number; readonly responseProjectionReport?: FidelityDecision }) => Reflect.apply(stream, errors, [error, context]) as readonly string[]),
      }),
    });
    encodings.set(binding.clientDialectId, { source: errors, captured });
  }
  return new Map([...encodings].map(([dialect, { captured }]) => [dialect, captured]));
}

const chatErrors: DialectErrorEncoding = Object.freeze({
  stream(error: CompiledPublicError, context?: { readonly responseProjectionReport?: FidelityDecision }) {
    return Object.freeze([
      `data: ${JSON.stringify({ ...compiledOpenAiErrorBody(error), ...(context?.responseProjectionReport === undefined ? {} : { 'x-tokedex-fidelity-v1': context.responseProjectionReport }) })}\n\n`,
      'data: [DONE]\n\n',
    ]);
  },
});

function anthropicError(error: CompiledPublicError) {
  const limit = error.limit === undefined || Object.keys(error.limit).length === 0 ? {} : { limit: error.limit };
  return { code: error.code, type: compiledAnthropicErrorType(error), message: error.message, ...limit, ...(error.providers === undefined ? {} : { providers: error.providers }) };
}

/** The buffered error envelope both Messages and model lookup use. */
export function compiledAnthropicErrorBody(error: CompiledPublicError) {
  return { type: 'error', error: anthropicError(error) };
}

const anthropicErrors: DialectErrorEncoding = Object.freeze({
  encode: compiledAnthropicErrorBody,
  stream(error: CompiledPublicError, context?: { readonly responseProjectionReport?: FidelityDecision }) {
    return Object.freeze([
      `event: error\ndata: ${JSON.stringify({ type: 'error', error: anthropicError(error), ...(context?.responseProjectionReport === undefined ? {} : { 'x-tokedex-fidelity-v1': context.responseProjectionReport }) })}\n\n`,
    ]);
  },
});

const responsesErrors: DialectErrorEncoding = Object.freeze({
  stream(error: CompiledPublicError, context: { readonly sequenceNumber: number } = { sequenceNumber: 0 }) {
    return Object.freeze([
      `event: error\ndata: ${JSON.stringify({ type: 'error', sequence_number: context.sequenceNumber, code: error.code, message: error.message, param: error.param ?? null })}\n\n`,
    ]);
  },
});

// Google's envelope has no string code of its own: a key's state refusal,
// a limit refusal and a refused provider pin travel as the standard ErrorInfo
// detail, reason in Google's upper case. A limit's scope kind, window and
// reset, or the providers that can serve a pinned request (comma-separated),
// are its metadata (whose values are strings). Every Gemini answer the gateway gives,
// served or not, takes this shape.
export function compiledGoogleErrorBody(error: CompiledPublicError) {
  const metadata = error.providers !== undefined
    ? { providers: error.providers.join(',') }
    : error.limit === undefined ? undefined : Object.fromEntries(Object.entries(error.limit).map(([name, value]) => [name, value === null ? 'never' : String(value)]));
  const detail = isInferenceKeyDenial(error.code) || error.limit !== undefined || error.providers !== undefined
    ? [{
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: error.code.toUpperCase(), domain: 'tokedex',
        ...(metadata === undefined || Object.keys(metadata).length === 0 ? {} : { metadata }),
      }]
    : undefined;
  return {
    error: {
      code: error.status, status: PUBLIC_ERRORS[error.code].googleStatus, message: error.message,
      ...(detail === undefined ? {} : { details: detail }),
    },
  };
}

const googleErrors: DialectErrorEncoding = Object.freeze({
  encode(error: CompiledPublicError) {
    return compiledGoogleErrorBody(error);
  },
  stream(error: CompiledPublicError) {
    return Object.freeze([`data: ${JSON.stringify(compiledGoogleErrorBody(error))}\n\n`]);
  },
});

/** Explicit native Chat installation; calling this factory is what publishes the route. */
export function compiledOpenAiChatBinding(): GatewayDialectBinding {
  return Object.freeze({ ...openAiChatDialectBinding(), errors: chatErrors });
}

/** Explicit native Responses installation; no Chat bridge is introduced. */
export function compiledResponsesBinding(): GatewayDialectBinding {
  return Object.freeze({ ...openAiResponsesDialectBinding(), errors: responsesErrors });
}

/** Explicit native Anthropic Messages installation, with its `count_tokens` route. */
export function compiledAnthropicMessagesBinding(): GatewayDialectBinding {
  return Object.freeze({ ...anthropicMessagesDialectBinding(), errors: anthropicErrors });
}

/** Explicit Google GenerateContent installation with closed buffered/SSE URL facts, and its `:countTokens` route. */
export function compiledGoogleGenerateContentBinding(): GatewayDialectBinding {
  return Object.freeze({ ...googleGenerateContentDialectBinding(), errors: googleErrors });
}
