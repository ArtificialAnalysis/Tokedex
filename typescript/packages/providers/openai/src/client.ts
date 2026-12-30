import { compiledClientOptions, hasStoredResponsesControls, type CompiledRequestGuard } from '@tokedex/codecs/internal/compiled-request-guard';
import { declaredInputModalities, refuseUnsupportedInput, withInputModalityIssues, type InputModality, type InputModalityPolicy } from '@tokedex/codecs/internal/input-admission';
import { rawEncoding, sentRequest } from '@tokedex/codecs/internal/input-modalities';
import type { CanonicalRequestContext, ChatDelta, ChatRequest, ChatResponse, FidelityPolicy, ProviderClient, RequestContext } from '@tokedex/core';
import { withProviderErrorOwner } from '@tokedex/core/internal/provider-error-owner';
import { canonicalResponseFault, promptCacheAffinity, throwIfRequestEnded } from '@tokedex/core/provider-utils';
import {
  ConfigurationError,
  defineProvider,
  NetworkError,
  ProviderError,
  redactSecretsInInvocation,
  redactSecretsInProviderError,
  redactSecretsInStreamEvent,
  redactSecretsInValue,
  upstreamErrorBody,
  type NetworkErrorSubkind,
  type ProviderErrorData,
  type ProviderErrorSubkind,
} from '@tokedex/core';
import {
  canonicalJson,
  createCanonicalIdGenerator,
  encodingProviderRequest,
  providerEgressContext,
  type CanonicalResponseRequest,
  type JsonObject,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type ProviderIngressContext,
  type ProviderProfile,
} from '@tokedex/core/ir';
import { isRetainedRedirect, networkErrorSubkind, parseProviderJsonResponse, readNotFoundBody, parseRetryAfterMs, snapshotHeaders, requestAuthorization, staticRequestAuthorizer, nativeRequestUrl, prepareDocumentParts, withFetchedDocumentPlaceholders, type NativeTransport, type RequestAuthorizer, type RequestAuthorization } from '@tokedex/core/provider-utils';
import { chatThroughCanonical, parseSse, streamThroughCanonical } from '@tokedex/codecs/openai-chat';
import {
  analyzeCompiledResponsesRequest,
  analyzeResponsesRequest,
  createResponsesStreamDecoder,
  type ResponsesStreamHost,
  decodeResponsesResponse,
  encodeCompiledResponsesRequest,
  encodeResponsesRequest,
  type CompiledResponsesCacheBreakpointPolicy,
  OPENAI_RESPONSES_PROFILE,
} from '@tokedex/codecs/responses';
import {
  analyzeOpenAiChatRequest,
  createOpenAiChatStreamDecoder,
  decodeOpenAiChatResponse,
  encodeOpenAiChatRequest,
  openAiChatCustomToolNames,
  OPENAI_CHAT_PROFILE,
  type OpenAiChatHostConventions,
} from '@tokedex/codecs/openai-chat';
import OpenAI, { type ClientOptions as OpenAiSdkClientOptions } from 'openai';

export type ApiKeyResolver = () => string | Promise<string>;

export interface OpenAiOptions {
  // Lazy-resolver shape matches the core `Endpoint.apiKey?` contract. The
  // function form lets users plug in secret managers (Doppler, Vault,
  // AWS Secrets Manager), runtime env reads on Vercel/Workers, and —
  // more importantly — short-lived AA-minted tokens for a future
  // hosted-gateway tier. Resolved per-request,
  // so token rotation is invisible to the call site.
  /** Explicit credentials take precedence over the `OPENAI_API_KEY` environment variable. */
  readonly apiKey?: string | ApiKeyResolver;
  readonly authorize?: RequestAuthorizer;
  readonly nativeTransport?: NativeTransport;
  readonly modelPathSegments?: readonly string[];
  readonly baseUrl?: string;
  readonly defaultArgs?: Readonly<Record<string, unknown>>;
  readonly headers?: Readonly<Record<string, string>>;
  // For tests: inject a custom fetch (msw, undici MockAgent, etc.).
  readonly fetch?: typeof fetch;
  readonly keepRaw?: boolean;
  /**
   * Which OpenAI API the canonical (IR) execution path calls. `responses`
   * (default) posts the Responses API. `chat_completions` posts the Chat
   * Completions API through the same encoders the openai-compatible provider
   * uses, for hosts that must keep their upstream wire on Chat Completions.
   * The Chat-lane `chat()`/`stream()` methods always use Chat Completions,
   * through the same encoder.
   */
  readonly api?: 'responses' | 'chat_completions';
  /**
   * Fetches a document URL for Chat Completions, whose file part carries a
   * PDF only inline: the fetched PDF is sent in the URL's place. Without one a
   * document URL is refused there. Responses takes the URL itself.
   */
  readonly fetchDocument?: typeof fetch;
  // Outbound metadata-lane namespace (mechanism A). Accepted so composition
  // callers can configure it uniformly across providers; the OpenAI-direct populate
  // (system_fingerprint/service_tier) is a deferred per-provider follow-on
  // — currently accepted-and-ignored.
  readonly metadataNamespace?: string;
  /**
   * The input kinds a model the catalogue does not review accepts, on either
   * API. A model it reviews takes exactly the kinds the catalogue admits for it
   * on the API the request uses. Absent, a request carrying image, document,
   * audio or video input to an unreviewed model is refused before dispatch.
   */
  readonly inputModalities?: readonly InputModality[];
}

/**
 * Internal compiled-route authority for native Responses cache breakpoints.
 * It is constructed only by the trusted composition root; `openai()` remains
 * intentionally cache-denying.
 */
export interface CompiledOpenAiResponsesPolicy extends CompiledResponsesCacheBreakpointPolicy {
  readonly deploymentModel: string;
  readonly origin: string;
  readonly nativeOperationId: 'openai.responses.create';
  readonly requestContractId: 'openai.responses.request.v1';
  readonly behaviorContractId: 'behavior.openai.responses.explicit-cache-breakpoints.v1';
}

const DEFAULT_BASE_URL = 'https://api.openai.com';

// Honest capability list. `audioInput` is absent because only Chat
// Completions takes audio, not the default Responses API. `logprobs` is pass-through-via-
// providerOptions only — declared once the response parser actually
// surfaces logprob data. Adding a capability here requires its matching
// strategy method on the returned object — enforced by `defineProvider`.
// Exported (as data) so in-repo build tooling — the docs model-catalog
// generator — can read this provider's declared capability set without
// re-typing it. The package's public surface (index.ts) is unchanged.
export const OPENAI_CAPABILITIES = [
  'streaming',
  'toolCalling',
  'parallelToolCalls',
  'structuredOutput',
  'vision',
  'reasoning',
  'multipleSystemMessages',
] as const;

export function openai(opts: OpenAiOptions = {}): ProviderClient {
  return createOpenAiClient(opts);
}

export function createCompiledOpenAiClient(opts: Omit<OpenAiOptions, 'apiKey'> & { readonly authorize: RequestAuthorizer; readonly providerId?: string; readonly statelessResponses?: boolean; readonly streamHost?: ResponsesStreamHost }, requestGuard: CompiledRequestGuard): ProviderClient {
  if (typeof opts.authorize !== 'function') throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'Compiled requests require authorization' });
  const client = createOpenAiClient(compiledClientOptions(opts, ['authorize', 'nativeTransport', 'modelPathSegments', 'baseUrl', 'headers', 'fetch', 'keepRaw', 'metadataNamespace', 'api', 'fetchDocument'], requestGuard), undefined, requestGuard, opts.providerId, opts.statelessResponses, opts.streamHost);
  if (opts.providerId === undefined || opts.providerId === 'openai') return client;
  return withProviderErrorOwner(client, opts.providerId);
}

/** The trusted compiled route's narrow native Responses constructor. */
export function createCompiledOpenAiResponsesClient(
  policy: CompiledOpenAiResponsesPolicy,
  opts: Omit<OpenAiOptions, 'api' | 'defaultArgs' | 'apiKey'> & { readonly authorize: RequestAuthorizer },
  requestGuard: CompiledRequestGuard,
): ProviderClient {
  if (typeof opts.authorize !== 'function') throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'Compiled requests require authorization' });
  if (Object.hasOwn(opts, 'api') || Object.hasOwn(opts, 'defaultArgs')) {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'openai: compiled Responses construction does not accept caller defaults or API selection' });
  }
  opts = compiledClientOptions(opts, ['authorize', 'nativeTransport', 'modelPathSegments', 'baseUrl', 'headers', 'fetch', 'keepRaw', 'metadataNamespace'], requestGuard);
  if (
    policy.nativeOperationId !== 'openai.responses.create'
    || policy.requestContractId !== 'openai.responses.request.v1'
    || policy.behaviorContractId !== 'behavior.openai.responses.explicit-cache-breakpoints.v1'
  ) {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'openai: compiled Responses policy has an uninstalled operation contract' });
  }
  if (policy.mode !== 'explicit' || policy.ttl !== '30m' || policy.maxBreakpoints !== 4) {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'openai: compiled Responses policy has an unreviewed cache domain' });
  }
  if (
    policy.placements.length !== 3
    || !policy.placements.includes('message.input_text')
    || !policy.placements.includes('message.input_image')
    || !policy.placements.includes('function_call_output.input_text')
  ) {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'openai: compiled Responses policy has unreviewed cache placements' });
  }
  return createOpenAiClient({ ...opts, api: 'responses' }, Object.freeze({
    ...policy,
    placements: Object.freeze([...policy.placements]),
  }), requestGuard);
}

function createOpenAiClient(
  opts: OpenAiOptions,
  compiledResponsesPolicy?: CompiledOpenAiResponsesPolicy,
  requestGuard?: CompiledRequestGuard,
  providerId = 'openai',
  statelessResponses = false,
  streamHost: ResponsesStreamHost = {},
): ProviderClient {
  if (typeof opts.apiKey === 'string' && opts.apiKey.trim() === '') {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'openai(): apiKey is required',
    });
  }
  const baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  if (compiledResponsesPolicy !== undefined && baseUrl !== compiledResponsesPolicy.origin) {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'openai: compiled Responses policy origin does not match the configured target' });
  }
  // Every value this client sends besides the credential is scrubbed from the
  // upstream error body alongside the key.
  const { headers: extraHeaders, secrets: headerSecrets } = snapshotHeaders('openai', opts.headers, ['authorization', 'content-type']);
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const keepRaw = opts.keepRaw ?? false;

  const readApiKey = async (): Promise<string> => {
    if (opts.apiKey !== undefined) {
      const key = typeof opts.apiKey === 'function' ? await opts.apiKey() : opts.apiKey;
      if (key.trim() === '') {
        throw new ConfigurationError({
          kind: 'Configuration',
          subkind: 'InvalidConfig',
          message: 'openai(): apiKey resolver returned an empty string',
        });
      }
      return key;
    }
    return requireEnvironmentApiKey('openai', ['OPENAI_API_KEY']);
  };

  const resolveApiKey = async () => {
    return requestAuthorization(opts.authorize ?? staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, readApiKey), baseUrl, headerSecrets);
  };
  const requestUrl = (fallback: string, streaming = false) => opts.nativeTransport === undefined ? `${baseUrl}${fallback}`
    : nativeRequestUrl(baseUrl, opts.nativeTransport, opts.modelPathSegments ?? [], streaming);
  const url = requestUrl('/v1/chat/completions');
  const responsesUrl = requestUrl('/v1/responses');
  const api = opts.api ?? 'responses';
  if (compiledResponsesPolicy !== undefined && api !== 'responses') {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'openai: compiled Responses policy requires the Responses API' });
  }
  // Chat Completions keeps its own profile: the Chat lane is served on it
  // whichever API `invoke` uses. Another provider's Chat on this client (Bedrock
  // Runtime's) is that provider's OpenAI-compatible Chat, and reports the id every
  // SDK gives one, whichever client class serves it.
  const chatProfile: ProviderProfile = {
    ...OPENAI_CHAT_PROFILE,
    id: providerId === 'openai' ? 'openai:chat_completions' : `${providerId}:openai-chat`,
    provider: providerId,
  };
  // A compiled client's guard already holds its deployment's input authority.
  const declared = declaredInputModalities(opts.inputModalities, 'openai()');
  const inputPolicy = (providerDialectId: string, imagePartsHoldImages = false): InputModalityPolicy | undefined => requestGuard !== undefined ? undefined : {
    providerId: 'openai',
    providerDialectId,
    ...(declared !== undefined ? { declared } : {}),
    unreviewed: 'refuse',
    ...(imagePartsHoldImages ? { imagePartsHoldImages } : {}),
  };
  const responsesInput = inputPolicy('openai.responses');
  // OpenAI's Chat wire reads an `image_url` only as an image; a PDF goes in a `file` part.
  const chatInput = inputPolicy('openai.chat-completions', true);
  const profile: ProviderProfile = api === 'chat_completions' ? chatProfile : { ...OPENAI_RESPONSES_PROFILE, id: `${providerId}:responses`, provider: providerId };

  function assertCompiledResponsesRequest(request: CanonicalResponseRequest): void {
    if (compiledResponsesPolicy === undefined) return;
    if (request.model !== compiledResponsesPolicy.deploymentModel) {
      throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'openai: compiled Responses request model is outside the selected deployment' });
    }
  }

  function rejectCompiledLegacyOperation(): never {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'openai: compiled Responses route does not admit legacy Chat Completions operations',
    });
  }

  // Takes the already-resolved credential: one resolution per request, so the
  // value transmitted is the value the caller's resolver minted for it.
  function makeHeaders(): Record<string, string> {
    const headers: Record<string, string> = { ...extraHeaders };
    // Authentication is deliberately applied last. Caller-supplied headers
    // cannot replace the credential resolved for this request.
    headers.Authorization = 'Bearer router-owned-authorization';
    headers['Content-Type'] = 'application/json';
    return headers;
  }

  // Scope the final body, not just canonical controls: defaults and native
  // pass-through options can supply or replace the key too.
  async function scopedPromptCacheBody(body: unknown, request: Pick<ChatRequest, 'model'>, ctx: RequestContext): Promise<unknown> {
    const wire = body as Record<string, unknown>;
    const key = wire['prompt_cache_key'];
    if (key == null) return body;
    if (ctx.promptCacheScope === undefined || typeof key !== 'string') {
      throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'openai: a provider prompt-cache key requires a string key and a cache scope' });
    }
    return { ...wire, prompt_cache_key: await promptCacheAffinity(providerId, typeof wire['model'] === 'string' ? wire['model'] : request.model, ctx.promptCacheScope, key) };
  }

  async function postWithTransportClassification(
    apiKey: RequestAuthorization,
    body: unknown,
    request: Pick<ChatRequest, 'model'>,
    ctx: RequestContext,
    targetUrl = requestUrl('/v1/chat/completions', (body as { stream?: boolean }).stream === true),
  ): Promise<Response> {
    body = await scopedPromptCacheBody(body, request, ctx);
    const headers = makeHeaders();
    const serializedBody = JSON.stringify(body);
    let rejectedResponse: Response | undefined;
    let invariantViolation: ConfigurationError | undefined;
    let authorizationFailure: unknown;

    // The SDK is transport machinery only. Its custom fetch seam is the trust
    // boundary: verify what it constructed, then dispatch the router-owned
    // destination, bytes, headers, signal, and redirect policy exactly once.
    const sdkFetch: NonNullable<OpenAiSdkClientOptions['fetch']> = async (input, init) => {
      const sdkUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const sdkHeaders = new Headers(init?.headers);
      const sdkBody = init?.body;
      let sdkSerializedBody: string | undefined;
      if (typeof sdkBody === 'string') {
        try {
          sdkSerializedBody = JSON.stringify(JSON.parse(sdkBody));
        } catch {
          // Handled by the invariant check below.
        }
      }
      const method = init?.method?.toUpperCase();
      const constructedCorrectly =
        sdkUrl === targetUrl &&
        method === 'POST' &&
        sdkSerializedBody === serializedBody &&
        sdkHeaders.get('authorization') === headers.Authorization &&
        sdkHeaders.get('content-type') === headers['Content-Type'];
      if (!constructedCorrectly) {
        invariantViolation = new ConfigurationError({
          kind: 'Configuration',
          subkind: 'InvalidConfig',
          message: 'openai: SDK transport violated the compiled request boundary',
        });
        throw invariantViolation;
      }

      const { Authorization: _sdkAuthorization, ...unsignedHeaders } = headers;
      const authorizedHeaders = await apiKey.headers({ method: 'POST', url: targetUrl, headers: unsignedHeaders, body: serializedBody }, ctx.signal)
        .catch((error: unknown) => { authorizationFailure = error; throw error; });
      throwIfRequestEnded(ctx);
      const response = await fetchImpl(targetUrl, {
        method: 'POST',
        headers: authorizedHeaders,
        body: serializedBody,
        signal: ctx.signal,
        // Workerd does not implement `error`; `manual` leaves every 3xx at
        // this trust boundary for the existing non-2xx classification path,
        // so credentials are never forwarded to a redirect target.
        redirect: 'manual',
      });
      // The SDK consumes error bodies while creating its typed exception. Keep
      // a byte-faithful clone so the existing router-owned error decoder remains
      // authoritative for provider status, headers, and body semantics.
      if (!response.ok) rejectedResponse = response.clone();
      return response;
    };

    const sdk = new OpenAI({
      apiKey: 'router-owned-authorization',
      adminAPIKey: null,
      baseURL: baseUrl,
      organization: null,
      project: null,
      webhookSecret: null,
      maxRetries: 0,
      logLevel: 'off',
      fetch: sdkFetch,
    });
    try {
      ctx.signal.throwIfAborted();
      return await sdk.post<unknown>(targetUrl, {
        body,
        headers,
        maxRetries: 0,
        signal: ctx.signal,
      }).asResponse();
    } catch (e) {
      if (invariantViolation !== undefined) throw invariantViolation;
      if (authorizationFailure !== undefined && !ctx.signal.aborted) throw authorizationFailure;
      if (rejectedResponse !== undefined) return rejectedResponse;
      const subkind: NetworkErrorSubkind = openaiNetworkSubkind(e, ctx.signal);
      const message = subkind === 'Abort'
        ? 'openai: request aborted'
        : isTestNetworkEgressGuard(e)
          ? 'openai: Blocked live network egress during tests'
          : 'openai: network request failed';
      throw new NetworkError({
        kind: 'Network',
        subkind,
        provider: 'openai',
        model: request.model,
        message,
      });
    }
  }

  // Responses keeps its own direct transport: it has a separately reviewed
  // transport/fidelity contract and must not inherit a Chat Completions change
  // as a side effect of sharing a helper.
  async function postResponsesDirect(
    apiKey: RequestAuthorization,
    body: unknown,
    request: Pick<ChatRequest, 'model'>,
    ctx: RequestContext,
  ): Promise<Response> {
    body = await scopedPromptCacheBody(body, request, ctx);
    const serializedBody = JSON.stringify(body);
    const { Authorization: _sdkAuthorization, ...unsignedHeaders } = makeHeaders();
    const targetUrl = requestUrl('/v1/responses', (body as { stream?: boolean }).stream === true);
    let authorized = false;
    try {
      const headers = await apiKey.headers({ method: 'POST', url: targetUrl, headers: unsignedHeaders, body: serializedBody }, ctx.signal);
      authorized = true;
      throwIfRequestEnded(ctx);
      return await fetchImpl(targetUrl, {
        method: 'POST',
        headers,
        body: serializedBody,
        signal: ctx.signal,
        // As on Chat: a 3xx stays at this boundary and the credential never follows it.
        redirect: 'manual',
      });
    } catch (error) {
      // An authorization failure keeps its own type (a refused token exchange is the credential's), as on Chat.
      if (error instanceof ConfigurationError || (!authorized && !ctx.signal.aborted)) throw error;
      const subkind: NetworkErrorSubkind = openaiNetworkSubkind(error, ctx.signal);
      const message = subkind === 'Abort'
        ? 'openai: request aborted'
        : isTestNetworkEgressGuard(error)
          ? 'openai: Blocked live network egress during tests'
          : 'openai: network request failed';
      throw new NetworkError({
        kind: 'Network',
        subkind,
        provider: 'openai',
        model: request.model,
        message,
      });
    }
  }

  // The wire body: defaults first, the encoded request over them, so the
  // request's own value for any knob is the one sent.
  function chatBodyWithDefaults(encoded: Record<string, unknown>): Record<string, unknown> {
    const defaults = opts.defaultArgs === undefined ? {} : (canonicalJson(opts.defaultArgs) as JsonObject);
    return { ...defaults, ...encoded };
  }

  // On the Chat lane the defaults ride beneath the caller's own options and,
  // like them, replace a field the encoder writes, as the legacy translator
  // let them; elsewhere they sit beneath the encoded body. A replaced field's
  // items are never sent, so they are neither fetched nor encoded.
  function chatLaneDefaults(request: CanonicalResponseRequest, chatLane: boolean): CanonicalResponseRequest {
    return chatLane ? sentRequest(mergeCanonicalChatDefaults(request, opts.defaultArgs), CHAT_LANE_ENCODING) : request;
  }

  function fetchedDocuments(request: CanonicalResponseRequest, ctx: CanonicalRequestContext): Promise<CanonicalResponseRequest> | CanonicalResponseRequest {
    return opts.fetchDocument === undefined ? request : prepareDocumentParts(request, { fetchDocument: opts.fetchDocument, signal: ctx.signal });
  }

  // Refused before a document URL is fetched for the request.
  function refuseUnsupportedChatInput(request: CanonicalResponseRequest, chatLane: boolean): void {
    if (chatInput !== undefined) refuseUnsupportedInput(mergeCanonicalChatDefaults(request, opts.defaultArgs), chatInput, { conversation: chatLane });
  }

  async function invokeChatCompletions(received: CanonicalResponseRequest, ctx: CanonicalRequestContext, chatLane = false): Promise<ModelInvocationResult> {
    refuseUnsupportedChatInput(received, chatLane);
    const request = await fetchedDocuments(chatLaneDefaults(received, chatLane), ctx);
    requestGuard?.(mergeCanonicalChatDefaults(request, opts.defaultArgs));
    const conventions = chatConventions(ctx, chatLane);
    const body = encodingProviderRequest(() => ({ ...chatBodyWithDefaults(encodeOpenAiChatRequest(request, providerEgressContext(chatProfile, url, ctx.secrets, ctx.fidelity), conventions)), stream: false }));
    const apiKey = await resolveApiKey();
    const res = await postWithTransportClassification(apiKey, body, request, ctx, url);
    if (!res.ok) throw await openAiHttpError(res, request.model, apiKey.secrets);
    const raw = await parseProviderJsonResponse(res, 'openai', request.model, ctx.signal);
    ctx.captureRaw?.(redactSecretsInValue(raw, apiKey.secrets));
    try {
      return redactSecretsInInvocation(decodeOpenAiChatResponse(raw, providerIngressContext(chatProfile, request.model, conventions.customToolsAsStringFunctions === true ? openAiChatCustomToolNames(request) : undefined), conventions), apiKey.secrets);
    } catch (error) {
      throw malformedCanonicalResponse(request.model, error);
    }
  }

  async function* streamChatCompletionEvents(received: CanonicalResponseRequest, ctx: CanonicalRequestContext, chatLane = false): AsyncIterable<ModelStreamEvent> {
    refuseUnsupportedChatInput(received, chatLane);
    const request = await fetchedDocuments(chatLaneDefaults(received, chatLane), ctx);
    const streaming = { ...request, stream: true, streamOptions: { ...request.streamOptions, includeUsage: request.streamOptions?.includeUsage ?? true } };
    requestGuard?.(mergeCanonicalChatDefaults(streaming, opts.defaultArgs));
    const conventions = chatConventions(ctx, chatLane);
    // Set last, so a passthrough or default `stream` cannot change the transport mode.
    const body = encodingProviderRequest(() => ({ ...chatBodyWithDefaults(encodeOpenAiChatRequest(streaming, providerEgressContext(chatProfile, url, ctx.secrets, ctx.fidelity), conventions)), stream: true }));
    const apiKey = await resolveApiKey();
    const res = await postWithTransportClassification(apiKey, body, request, ctx);
    if (!res.ok) throw await openAiHttpError(res, request.model, apiKey.secrets);
    if (res.body === null) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: 'openai', model: request.model, message: 'openai: streaming response has no body' });
    const decoder = createOpenAiChatStreamDecoder(providerIngressContext(chatProfile, request.model, conventions.customToolsAsStringFunctions === true ? openAiChatCustomToolNames(request) : undefined), conventions);
    let terminal = false;
    // Chat uses the same raw SSE ownership as Responses. A reader failure is provider-controlled transport detail,
    // so it must not escape as the platform's raw exception.
    for await (const event of safeOpenAiSse(res.body, request.model, ctx)) {
      if (event.data === '[DONE]') {
        if (!terminal) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: 'openai', model: request.model, message: 'openai stream: [DONE] arrived before a terminal finish reason' });
        try { for (const decoded of decoder.finish()) yield redactSecretsInStreamEvent(decoded, apiKey.secrets); }
        catch (error) { throw malformedCanonicalResponse(request.model, error); }
        return;
      }
      let raw: unknown;
      try { raw = JSON.parse(event.data); }
      catch {
        throw new ProviderError({ kind: 'Provider', subkind: 'ServerError', provider: 'openai', model: request.model, invalidResponse: true, clientSafeDetail: 'malformed JSON in SSE data', message: 'openai stream: upstream returned malformed JSON in SSE data' });
      }
      const upstreamError = isObject(raw) && isObject(raw['error']) ? raw['error'] : undefined;
      const subkind = upstreamError?.['type'] === 'authentication_error' || upstreamError?.['code'] === 'authentication_error' || upstreamError?.['code'] === 'invalid_api_key'
          ? 'Authentication'
          : upstreamError?.['type'] === 'permission_error' || upstreamError?.['code'] === 'permission_error' || upstreamError?.['code'] === 'insufficient_permissions'
            ? 'PermissionDenied'
            : undefined;
      if (subkind !== undefined) {
        throw new ProviderError({
          kind: 'Provider', subkind, provider: 'openai', model: request.model,
          message: 'openai stream: upstream returned an authentication or permission error',
        });
      }
      ctx.captureRawEvent?.(redactSecretsInValue(raw, apiKey.secrets));
      // Any other error the provider sends ends its response, as Python and Rust raise it.
      if (isObject(raw) && raw['error'] != null) {
        throw new ProviderError({ kind: 'Provider', subkind: 'ServerError', provider: 'openai', model: request.model, message: 'openai stream: upstream sent an error event' });
      }
      try {
        if (isObject(raw) && Array.isArray(raw['choices'])) {
          terminal ||= raw['choices'].some((choice) => isObject(choice) && choice['finish_reason'] != null);
        }
        for (const decoded of decoder.decode(raw)) yield redactSecretsInStreamEvent(decoded, apiKey.secrets);
      } catch (error) {
        throw malformedCanonicalResponse(request.model, error);
      }
    }
    if (ctx.signal.aborted) throw new NetworkError({ kind: 'Network', subkind: networkErrorSubkind(ctx.signal.reason, ctx.signal), provider: 'openai', model: request.model, message: 'openai stream aborted' });
    if (!terminal) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: 'openai', model: request.model, message: 'openai stream: connection closed before [DONE] terminator' });
    try { for (const decoded of decoder.finish()) yield redactSecretsInStreamEvent(decoded, apiKey.secrets); }
    catch (error) { throw malformedCanonicalResponse(request.model, error); }
  }

  function responsesBody(request: CanonicalResponseRequest, ctx: CanonicalRequestContext, streaming: boolean) {
    const merged = mergeCanonicalDefaults(streaming ? { ...request, stream: true } : request, opts.defaultArgs);
    if (statelessResponses && hasStoredResponsesControls(merged)) {
      throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'This Responses deployment requires explicit history without stored state' });
    }
    requestGuard?.(merged);
    if (responsesInput !== undefined) refuseUnsupportedInput(merged, responsesInput);
    assertCompiledResponsesRequest(merged);
    return encodingProviderRequest(() => {
      const encoded = compiledResponsesPolicy === undefined
        ? encodeResponsesRequest(merged, providerEgressContext(profile, responsesUrl, ctx.secrets, ctx.fidelity))
        : encodeCompiledResponsesRequest(merged, providerEgressContext(profile, responsesUrl, ctx.secrets, ctx.fidelity), compiledResponsesPolicy);
      return { ...encoded, ...(statelessResponses ? { store: false } : {}), ...(!streaming ? { stream: false } : {}) };
    });
  }

  async function invokeResponses(request: CanonicalResponseRequest, ctx: CanonicalRequestContext): Promise<ModelInvocationResult> {
    const body = responsesBody(request, ctx, false);
    const apiKey = await resolveApiKey();
    const res = await postResponsesDirect(apiKey, body, request, ctx);
    if (!res.ok) throw await openAiHttpError(res, request.model, apiKey.secrets, true);
    const raw = await parseProviderJsonResponse(res, 'openai', request.model, ctx.signal);
    ctx.captureRaw?.(redactSecretsInValue(raw, apiKey.secrets));
    try {
      return redactSecretsInInvocation(decodeResponsesResponse(raw, providerIngressContext(profile, request.model)), apiKey.secrets);
    } catch (error) {
      throw malformedCanonicalResponse(request.model, error);
    }
  }

  async function* streamResponsesEvents(request: CanonicalResponseRequest, ctx: CanonicalRequestContext): AsyncIterable<ModelStreamEvent> {
    const body = responsesBody(request, ctx, true);
    const apiKey = await resolveApiKey();
    const res = await postResponsesDirect(apiKey, body, request, ctx);
    if (!res.ok) throw await openAiHttpError(res, request.model, apiKey.secrets, true);
    if (res.body === null) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: 'openai', model: request.model, message: 'openai: streaming response has no body' });
    const decoder = createResponsesStreamDecoder(providerIngressContext(profile, request.model), streamHost);
    let terminal = false;
    for await (const event of safeOpenAiSse(res.body, request.model, ctx)) {
      if (event.data === '[DONE]') {
        if (!terminal) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: 'openai', model: request.model, message: 'openai Responses stream: [DONE] arrived before a terminal response event' });
        try { for (const decoded of decoder.finish()) yield redactSecretsInStreamEvent(decoded, apiKey.secrets); }
        catch (error) { throw malformedCanonicalResponse(request.model, error); }
        return;
      }
      let raw: unknown;
      try { raw = JSON.parse(event.data); }
      catch {
        throw new ProviderError({ kind: 'Provider', subkind: 'ServerError', provider: 'openai', model: request.model, invalidResponse: true, clientSafeDetail: 'malformed JSON in SSE data', message: 'openai stream: upstream returned malformed JSON in SSE data' });
      }
      const upstreamError = isObject(raw) && (raw['type'] === 'error' || isObject(raw['error']))
        ? (isObject(raw['error']) ? raw['error'] : raw)
        : undefined;
      const subkind = upstreamError?.['type'] === 'authentication_error' || upstreamError?.['code'] === 'authentication_error' || upstreamError?.['code'] === 'invalid_api_key'
          ? 'Authentication'
          : upstreamError?.['type'] === 'permission_error' || upstreamError?.['code'] === 'permission_error' || upstreamError?.['code'] === 'insufficient_permissions'
            ? 'PermissionDenied'
            : undefined;
      if (subkind !== undefined) {
        throw new ProviderError({
          kind: 'Provider', subkind, provider: 'openai', model: request.model,
          message: 'openai Responses stream: upstream returned an authentication or permission error',
        });
      }
      ctx.captureRawEvent?.(redactSecretsInValue(raw, apiKey.secrets));
      try {
        const decodedEvents = decoder.decode(raw);
        terminal ||= decodedEvents.some(({ event: decoded }) => decoded.type === 'response.completed' || decoded.type === 'response.incomplete' || decoded.type === 'response.failed' || decoded.type === 'error');
        for (const decoded of decodedEvents) yield redactSecretsInStreamEvent(decoded, apiKey.secrets);
      } catch (error) {
        throw malformedCanonicalResponse(request.model, error);
      }
    }
    if (ctx.signal.aborted) throw new NetworkError({ kind: 'Network', subkind: networkErrorSubkind(ctx.signal.reason, ctx.signal), provider: 'openai', model: request.model, message: 'openai Responses stream aborted' });
    if (!terminal) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: 'openai', model: request.model, message: 'openai Responses stream: connection closed before a terminal response event' });
    try { for (const decoded of decoder.finish()) yield redactSecretsInStreamEvent(decoded, apiKey.secrets); }
    catch (error) { throw malformedCanonicalResponse(request.model, error); }
  }

  function chatConventions(ctx: CanonicalRequestContext, chatLane: boolean): OpenAiChatHostConventions {
    // A compiled constructor is necessary, but only this request's admitted
    // loss authorizes the carrier. Analysis alone cannot grant execution.
    // OpenAI's own request options ride every `openai()` client; compiled
    // clients keep refusing them, so the gateway is unchanged.
    // The Chat lane lets a passthrough option replace a field the encoder
    // writes, as the legacy translator did.
    return { imageDetailOriginal: true, fileReferences: 'openai', audioInput: 'input-audio', openAiRequestOptions: requestGuard === undefined, omitPromptCacheHint: requestGuard !== undefined, ...(chatLane ? { passthroughWins: true } : {}), customToolsAsStringFunctions: requestGuard !== undefined && ctx.fidelity.degradations.some((loss) =>
      loss.code === 'provider.degradation.openai.custom_tool_as_string_function' && loss.feature === 'custom tool') };
  }

  function analyzeChatCompletions(request: CanonicalResponseRequest, policy?: FidelityPolicy, chatLane = false) {
    const merged = mergeCanonicalChatDefaults(request, opts.defaultArgs);
    const sent = chatLane ? sentRequest(merged, CHAT_LANE_ENCODING) : merged;
    // A document URL it will fetch is judged as the inline PDF it becomes.
    const analysis = analyzeOpenAiChatRequest(opts.fetchDocument === undefined ? sent : withFetchedDocumentPlaceholders(sent), chatProfile, policy, { imageDetailOriginal: true, fileReferences: 'openai', audioInput: 'input-audio', openAiRequestOptions: requestGuard === undefined, omitPromptCacheHint: requestGuard !== undefined, customToolsAsStringFunctions: requestGuard !== undefined });
    return withInputModalityIssues(analysis, merged, chatInput, { conversation: chatLane });
  }

  // The Chat lane stays on Chat Completions, through the same encoder and
  // decoders `invoke` uses there.
  const chatLane = {
    name: providerId,
    profile: chatProfile,
    analyzeRequest: (request: CanonicalResponseRequest, policy?: FidelityPolicy) => analyzeChatCompletions(request, policy, true),
    withDefaults: (request: CanonicalResponseRequest) => chatLaneDefaults(request, true),
    invoke: (request: CanonicalResponseRequest, ctx: CanonicalRequestContext) => invokeChatCompletions(request, ctx, true),
    streamEvents: (request: CanonicalResponseRequest, ctx: CanonicalRequestContext) => streamChatCompletionEvents(request, ctx, true),
  };

  return defineProvider({
    name: providerId,
    capabilities: OPENAI_CAPABILITIES,
    profile,
    analyzeRequest(request: CanonicalResponseRequest, policy?: FidelityPolicy) {
      if (api === 'chat_completions') return analyzeChatCompletions(request, policy);
      const merged = mergeCanonicalDefaults(request, opts.defaultArgs);
      assertCompiledResponsesRequest(merged);
      return compiledResponsesPolicy === undefined
        ? withInputModalityIssues(analyzeResponsesRequest(merged, profile, policy), merged, responsesInput)
        : analyzeCompiledResponsesRequest(merged, compiledResponsesPolicy, profile, policy);
    },
    withDefaults: (request: CanonicalResponseRequest) => api === 'chat_completions' ? mergeCanonicalChatDefaults(request, opts.defaultArgs) : mergeCanonicalDefaults(request, opts.defaultArgs),
    async chat(request: ChatRequest, ctx: RequestContext): Promise<ChatResponse> {
      if (compiledResponsesPolicy !== undefined) return rejectCompiledLegacyOperation();
      return chatThroughCanonical(chatLane, request, ctx, { keepRaw });
    },
    stream(request: ChatRequest, ctx: RequestContext): AsyncIterable<ChatDelta> {
      if (compiledResponsesPolicy !== undefined) return rejectCompiledLegacyOperation();
      return streamThroughCanonical(chatLane, request, ctx);
    },
    invoke: api === 'chat_completions' ? (request: CanonicalResponseRequest, ctx: CanonicalRequestContext) => invokeChatCompletions(request, ctx) : invokeResponses,
    streamEvents: api === 'chat_completions' ? (request: CanonicalResponseRequest, ctx: CanonicalRequestContext) => streamChatCompletionEvents(request, ctx) : streamResponsesEvents,
  });
}

function providerIngressContext(profile: ProviderProfile, requestModel: string, customToolNames?: ReadonlySet<string>): ProviderIngressContext {
  const ids = createCanonicalIdGenerator();
  let responseId: string | undefined;
  return {
    profile,
    requestModel,
    ...(customToolNames === undefined ? {} : { customToolNames }),
    publicResponseIdFor() {
      responseId ??= ids.next('response');
      return responseId;
    },
  };
}

// The Chat lane's encoder reads OpenAI's own options, as `chatProfile` names it.
const CHAT_LANE_ENCODING = rawEncoding('openai.chat-completions', { conversation: true });

function mergeCanonicalDefaults(request: CanonicalResponseRequest, defaults: OpenAiOptions['defaultArgs']): CanonicalResponseRequest {
  if (defaults === undefined) return request;
  const value = canonicalJson(defaults) as JsonObject;
  return { ...request, extensions: { ...request.extensions, 'openai.responses': { ...value, ...request.extensions?.['openai.responses'] } } };
}

// Chat Completions mode: for analysis, defaults ride the Chat encoder's
// passthrough bag (`providerOptions.other.openai`) so the profile sees them;
// for the wire body they are merged beneath the encoded request
// (`chatBodyWithDefaults`), so a canonical field the request sets always
// wins and never collides with a default for the same knob.
function mergeCanonicalChatDefaults(request: CanonicalResponseRequest, defaults: OpenAiOptions['defaultArgs']): CanonicalResponseRequest {
  if (defaults === undefined) return request;
  // The decoder lifts these per-call options out of the passthrough bag into
  // typed fields, so a default for the same body field is left out here
  // rather than spread over the caller's value.
  const options = request.providerOptions?.openai;
  const callerFields = new Set([
    ...(request.promptCache?.key != null ? ['prompt_cache_key', 'promptCacheKey'] : []),
    ...(request.promptCache?.retention != null ? ['prompt_cache_retention', 'promptCacheRetention'] : []),
    ...(options?.safetyIdentifier != null ? ['safety_identifier', 'safetyIdentifier'] : []),
    ...(options?.prediction != null ? ['prediction'] : []),
  ]);
  const value = Object.fromEntries(Object.entries(canonicalJson(defaults) as JsonObject).filter(([field]) => !callerFields.has(field)));
  return {
    ...request,
    providerOptions: {
      ...request.providerOptions,
      other: { ...request.providerOptions?.other, openai: { ...value, ...request.providerOptions?.other?.['openai'] } },
    },
  };
}

function malformedCanonicalResponse(model: string, error: unknown): ProviderError {
  return new ProviderError({
    kind: 'Provider', subkind: 'ServerError', provider: 'openai', model, invalidResponse: true,
    clientSafeDetail: 'malformed canonical provider response shape',
    message: `openai: provider returned a malformed canonical response (${canonicalResponseFault(error)})`,
  });
}

function requireEnvironmentApiKey(provider: string, names: ReadonlyArray<string>): string {
  for (const name of names) {
    const value = readEnvironmentVariable(name);
    if (value !== undefined && value.trim() !== '') return value;
  }
  throw new ConfigurationError({
    kind: 'Configuration',
    subkind: 'InvalidConfig',
    message: `${provider}(): apiKey is required; pass apiKey or set ${names.join(' or ')}`,
  });
}

function isTestNetworkEgressGuard(error: unknown): boolean {
  // Preserve the suite's hermeticity alarm without republishing its URL-bearing
  // message or cause. The name is authored by our test preload, not upstream.
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (current.name === 'TestNetworkEgressError') return true;
    const cause = (current as Error & { readonly cause?: unknown }).cause;
    if (cause === current) break;
    current = cause;
  }
  return false;
}

function readEnvironmentVariable(name: string): string | undefined {
  const runtime = globalThis as typeof globalThis & {
    readonly process?: { readonly env?: Readonly<Record<string, string | undefined>> };
  };
  return runtime.process?.env?.[name];
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function openaiNetworkSubkind(error: unknown, signal: AbortSignal): NetworkErrorSubkind {
  if (!signal.aborted && error instanceof OpenAI.APIConnectionTimeoutError) return 'Timeout';
  return networkErrorSubkind(error, signal);
}

async function* safeOpenAiSse(
  body: ReadableStream<Uint8Array>,
  model: string,
  ctx: RequestContext,
) {
  const iterator = parseSse(body)[Symbol.asyncIterator]();
  try {
    while (true) {
      let next: Awaited<ReturnType<typeof iterator.next>>;
      try {
        next = await iterator.next();
      } catch (error) {
        const subkind: NetworkErrorSubkind = openaiNetworkSubkind(error, ctx.signal);
        throw new NetworkError({
          kind: 'Network',
          subkind,
          provider: 'openai',
          model,
          message: subkind === 'Abort'
            ? 'openai: streaming response aborted'
            : 'openai: streaming response read failed',
        });
      }
      if (next.done) return;
      yield next.value;
    }
  } finally {
    try {
      await iterator.return?.();
    } catch {
      // Cleanup failures are provider-controlled transport detail and cannot
      // replace the authored result of the stream operation.
    }
  }
}

// The upstream body rides on `upstream` for operator diagnosis, scrubbed of
// every value in `secrets` (the credential and static headers this client
// sent). `message` stays our own phrase.
async function openAiHttpError(res: Response, model: string, secrets: ReadonlyArray<string | undefined>, responses = false): Promise<ProviderError> {
  const { text, complete } = res.status === 404 ? await readNotFoundBody(res) : { text: await res.text().catch(() => ''), complete: true };
  let parsedMessage = text;
  let code: unknown;
  try {
    const body: unknown = text === '' ? undefined : JSON.parse(text);
    if (typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'object' && body.error !== null) {
      const errObj = body.error as Record<string, unknown>;
      if (typeof errObj['message'] === 'string') parsedMessage = errObj['message'];
      code = errObj['code'];
    }
  } catch {
    // leave parsedMessage as raw text
  }
  // OpenAI and Azure OpenAI each refuse a Responses reasoning item the other
  // encrypted (its own tampered items too) with this 400. A Group serving both
  // hosts retries it on a member of the other continuation domain.
  const signedStateRejected = responses && res.status === 400 && code === 'invalid_encrypted_content';

  const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
  const subkind = isRetainedRedirect(res.status) ? 'ServerError' : classifyHttpStatus(res.status, parsedMessage);
  const data: ProviderErrorData = {
    kind: 'Provider',
    subkind,
    provider: 'openai',
    model,
    statusCode: res.status,
    clientSafeDetail: `provider returned HTTP ${res.status}`,
    ...(complete ? { upstream: upstreamErrorBody(res.status, text, secrets, model) } : {}),
    message: 'openai: provider request failed',
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(signedStateRejected ? { signedStateRejected: true as const } : {}),
  };
  return new ProviderError(redactSecretsInProviderError(data, secrets));
}

function classifyHttpStatus(status: number, message: string): ProviderErrorSubkind {
  if (status === 401) return 'Authentication';
  if (status === 403) return 'PermissionDenied';
  if (status === 429) return 'RateLimit';
  if (status === 400) {
    // Heuristic: OpenAI surfaces context-window failures as 400 with a
    // recognizable message body. This is the local fallback signal.
    if (/context length|maximum context|tokens? exceed|max_tokens? .* (exceed|too)/i.test(message)) {
      return 'ContextWindowExceeded';
    }
    if (/safety|content policy|content_policy/i.test(message)) {
      return 'ContentRisk';
    }
    return 'BadRequest';
  }
  if (status === 503) return 'ServiceUnavailable';
  if (status >= 500) return 'ServerError';
  return 'BadRequest';
}

