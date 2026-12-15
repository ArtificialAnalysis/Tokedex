import { decodeCompiledAnthropicRequest, encodeCompiledAnthropicResponse } from '@tokedex/codecs/anthropic';
import { decodeCompiledGoogleCountTokensRequest, decodeCompiledGoogleGenerateContentRequest, encodeCompiledGoogleGenerateContentResponse } from '@tokedex/codecs/google';
import { decodeChatSdkRequest, decodeRequest as decodeOpenAiChatRequest, encodeOpenAiChatPublicResponse, unsupportedProviderParamsError, withChatPublicIngress } from '@tokedex/codecs/openai-chat';
import { decodeCanonicalResponsesRequest, encodeCanonicalResponsesResponse } from '@tokedex/codecs/responses';
import { createInvocationSecretRegistry } from '@tokedex/core/ir';
import type { CompiledPublicCodec, CompiledRouteIngress, DialectBinding } from './dialect-bindings.js';

// The four installed public HTTP dialects. Each host adds its own public error
// encoding; these carry only what every host serves identically.

const SSE = Object.freeze({ contentType: 'text/event-stream; charset=utf-8' });

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

function containsSensitiveReference(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  if ((value as { type?: unknown }).type === 'sensitive_reference') return true;
  return Object.values(value).some(containsSensitiveReference);
}

function chatCodec(): CompiledPublicCodec {
  return {
    decode(body) {
      const decoded = decodeOpenAiChatRequest(body);
      if (decoded.providerParams !== undefined) throw unsupportedProviderParamsError(decoded.providerParams);
      return withChatPublicIngress(decodeChatSdkRequest(decoded.request), decoded.rawRequest);
    },
    encode(result, publicModel) {
      return encodeOpenAiChatPublicResponse(result, {
        id: result.responses[0]?.id ?? `chatcmpl_${crypto.randomUUID()}`,
        model: publicModel,
        created: nowSeconds(),
      });
    },
    stream: SSE,
  };
}

function anthropicCodec(): CompiledPublicCodec {
  return {
    decode(body, _ingress, headers, secrets) {
      return decodeCompiledAnthropicRequest(body, {
        clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2',
      }, headers, secrets);
    },
    encode(result, publicModel) {
      return encodeCompiledAnthropicResponse(result, {
        id: `msg_${crypto.randomUUID()}`,
        model: publicModel,
      });
    },
    stream: SSE,
    // A count_tokens body is a Messages body, so only the answer differs.
    count: { encode: ({ inputTokens }) => ({ input_tokens: inputTokens }) },
  };
}

function responsesCodec(): CompiledPublicCodec {
  return {
    decode(body, _ingress, _headers, sensitiveValues) {
      // Hosts keep the supplied scope alive until execution and projection end.
      // Standalone codec inspection may decode non-sensitive requests only.
      const local = sensitiveValues === undefined ? createInvocationSecretRegistry() : undefined;
      const secrets = sensitiveValues ?? local!;
      try {
        const decoded = decodeCanonicalResponsesRequest(body, {
          request: {
            dialect: 'openai.responses', clientProfile: 'generic', endpoint: '/v1/responses',
            transport: 'json', fidelityPolicy: 'strict',
          },
          sensitiveValues: secrets,
        }).value.request;
        // Never return an issued reference without an owner retaining its value.
        if (sensitiveValues === undefined && containsSensitiveReference(decoded)) throw new Error('Responses sensitive request fields require an invocation scope');
        // The ingress policy governs wire parsing only. The admitted Group,
        // not this binding, owns the reviewed request fidelity mode.
        const { fidelity: _fidelity, ...admitted } = decoded;
        return admitted;
      } finally {
        local?.dispose();
      }
    },
    encode(result, publicModel, request, providerDialectId) {
      const wire = encodeCanonicalResponsesResponse(result, {
        dialect: 'openai.responses', clientProfile: 'generic', endpoint: '/v1/responses',
        transport: 'json', fidelityPolicy: 'strict',
      }, { encryptedReasoningRequested: request?.include?.includes('reasoning.encrypted_content') === true,
        ...(providerDialectId === undefined ? {} : { providerDialectId }) });
      // Public identity is the exact admitted Group alias, not the native
      // provider model retained in canonical execution state.
      return { ...wire, model: publicModel };
    },
    stream: SSE,
  };
}

type GoogleIngress = CompiledRouteIngress & { readonly requestContractId: 'google.generate-content.request.v1' | 'google.generate-content.request.v2' };

function googleIngress(ingress: CompiledRouteIngress | undefined): GoogleIngress {
  if (ingress === undefined) throw new Error('Google native request requires admitted URL route metadata');
  if (ingress.requestContractId !== 'google.generate-content.request.v1' && ingress.requestContractId !== 'google.generate-content.request.v2') throw new Error('Google native request has an uninstalled request contract');
  return ingress as GoogleIngress;
}

function googleCodec(): CompiledPublicCodec {
  return {
    decode(body, ingress) {
      const admitted = googleIngress(ingress);
      return decodeCompiledGoogleGenerateContentRequest(body, admitted, admitted.requestContractId);
    },
    encode(result) {
      return encodeCompiledGoogleGenerateContentResponse(result);
    },
    stream: SSE,
    count: {
      decode(body, ingress) {
        const admitted = googleIngress(ingress);
        return decodeCompiledGoogleCountTokensRequest(body, admitted, admitted.requestContractId);
      },
      encode: ({ inputTokens }) => ({ totalTokens: inputTokens }),
    },
  };
}

/** Explicit native Chat installation; calling this factory is what publishes the route. */
export function openAiChatDialectBinding(): DialectBinding {
  return Object.freeze({ clientDialectId: 'openai.chat-completions', projectionContractId: 'gateway.openai-chat.v5', projectionContractVersion: '5.0.0', trustedProjectionImplementationId: 'projection.gateway.openai-chat.v5', trustedProjectionImplementationVersion: '5.0.0', projectionVariants: Object.freeze([
    Object.freeze({ projectionContractId: 'gateway.openai-chat.strict.v5', projectionContractVersion: '5.0.0', trustedProjectionImplementationId: 'projection.gateway.openai-chat.strict.v5', trustedProjectionImplementationVersion: '5.0.0' }),
    Object.freeze({ projectionContractId: 'gateway.openai-chat.custom.v5', projectionContractVersion: '5.0.0', trustedProjectionImplementationId: 'projection.gateway.openai-chat.custom.v5', trustedProjectionImplementationVersion: '5.0.0' }),
  ]), method: 'POST', path: '/v1/chat/completions', codec: Object.freeze(chatCodec()) });
}

/** Explicit native Responses installation; no Chat bridge is introduced. */
export function openAiResponsesDialectBinding(): DialectBinding {
  return Object.freeze({ clientDialectId: 'openai.responses', projectionContractId: 'gateway.openai-responses.v2', projectionContractVersion: '2.0.0', trustedProjectionImplementationId: 'projection.gateway.openai-responses.v2', trustedProjectionImplementationVersion: '2.0.0', method: 'POST', path: '/v1/responses', codec: Object.freeze(responsesCodec()), continuation: Object.freeze({ kind: 'responses' as const }) });
}

/** Explicit native Anthropic Messages installation, with its `count_tokens` route. */
export function anthropicMessagesDialectBinding(): DialectBinding {
  return Object.freeze({ clientDialectId: 'anthropic.messages', projectionContractId: 'gateway.anthropic-messages.v4', projectionContractVersion: '4.0.0', trustedProjectionImplementationId: 'projection.gateway.anthropic-messages.v4', trustedProjectionImplementationVersion: '4.0.0', method: 'POST', path: '/v1/messages', authentication: 'authorization-bearer-or-x-api-key', countTokens: true, codec: Object.freeze(anthropicCodec()) });
}

/**
 * What a host answers, in Google's envelope, to a `/v1beta` request. Gemini is
 * served at `/v1` only, and Google's SDKs call `/v1beta` unless set otherwise.
 */
export const GOOGLE_V1BETA_REFUSAL = "this gateway serves the Gemini API under /v1, not /v1beta: set the Google SDK's apiVersion to 'v1'";

/**
 * Explicit Google GenerateContent installation with closed buffered/SSE URL
 * facts, and `:countTokens` beside the buffered route.
 */
export function googleGenerateContentDialectBinding(): DialectBinding {
  return Object.freeze({
    clientDialectId: 'google.generate-content',
    projectionContractId: 'gateway.google-generate-content.v3', projectionContractVersion: '3.0.0',
    trustedProjectionImplementationId: 'projection.gateway.google-generate-content.v3', trustedProjectionImplementationVersion: '3.0.0',
    method: 'POST', authentication: 'x-goog-api-key',
    routes: Object.freeze([
      Object.freeze({
        kind: 'single-model-segment' as const, prefix: '/v1/models/', suffix: ':generateContent', query: 'none' as const, stream: false, semanticOperationId: 'chat.completions', nativeOperationId: 'google.generate-content.create',
        countSuffix: ':countTokens',
      }),
      Object.freeze({ kind: 'single-model-segment' as const, prefix: '/v1/models/', suffix: ':streamGenerateContent', query: 'alt-sse' as const, stream: true, semanticOperationId: 'chat.completions', nativeOperationId: 'google.generate-content.create' }),
    ]),
    codec: Object.freeze(googleCodec()),
  });
}
