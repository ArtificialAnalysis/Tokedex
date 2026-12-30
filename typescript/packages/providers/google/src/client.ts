import { compiledClientOptions, type CompiledRequestGuard } from '@tokedex/codecs/internal/compiled-request-guard';
import { declaredInputModalities, refuseUnsupportedInput, withInputModalityIssues, type InputModality, type InputModalityPolicy } from '@tokedex/codecs/internal/input-admission';
import { withProviderErrorOwner } from '@tokedex/core/internal/provider-error-owner';
import { rawEncoding, sentRequest } from '@tokedex/codecs/internal/input-modalities';
import type { CanonicalRequestContext, ChatDelta, ChatRequest, ChatResponse, FidelityPolicy, RequestContext } from '@tokedex/core';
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
  FidelityError,
  encodingProviderRequest,
  providerEgressContext,
  type CanonicalResponseRequest,
  type JsonObject,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type ProviderProfile,
} from '@tokedex/core/ir';
import {
  analyzeGeminiRequest,
  assertGeminiRequestContract,
  createGeminiStreamDecoder,
  decodeGeminiResponse,
  encodeGeminiRequest,
  GEMINI_PROFILE,
  type GeminiIngressContext,
  type GeminiRequestContract,
  geminiCustomToolNames,
} from '@tokedex/codecs/google';
import { canonicalResponseFault, isRetainedRedirect, networkErrorSubkind, parseProviderJsonResponse, parseRetryAfterMs, readBoundedResponseBody, readNotFoundBody, snapshotHeaders, requestAuthorization, staticRequestAuthorizer, nativeRequestUrl, type NativeTransport, type RequestAuthorizer, type RequestAuthorization, throwIfRequestEnded } from '@tokedex/core/provider-utils';
import { chatThroughCanonical, streamThroughCanonical } from '@tokedex/codecs/openai-chat';
import { GoogleSseDecodingError, GoogleSseRecordTooLargeError, parseSse } from './streaming/parse-sse.js';

export type ApiKeyResolver = () => string | Promise<string>;

export interface GoogleOptions {
  // Same lazy-resolver shape as the other providers: lets users wire
  // secret-managers / runtime env reads without restarts. AI Studio key.
  /** Explicit credentials take precedence over Google API key environment variables. */
  readonly apiKey?: string | ApiKeyResolver;
  readonly authorize?: RequestAuthorizer;
  readonly nativeTransport?: NativeTransport;
  readonly modelPathSegments?: readonly string[];
  // Default targets AI Studio (generativelanguage). Override for a proxy or
  // a future Vertex base. Vertex OAuth auth itself is DEFERRED in v1.
  readonly baseUrl?: string;
  readonly defaultArgs?: Readonly<Record<string, unknown>>;
  readonly headers?: Readonly<Record<string, string>>;
  // For tests: inject a custom fetch (msw, undici MockAgent, etc.).
  readonly fetch?: typeof fetch;
  readonly keepRaw?: boolean;
  // Outbound metadata-lane namespace (mechanism A). Accepted so composition
  // callers can configure it uniformly across providers; the Google-specific populate
  // (safetyRatings/citationMetadata/finishReason) is a deferred per-provider
  // follow-on — currently accepted-and-ignored.
  readonly metadataNamespace?: string;
  /**
   * The input kinds a model the catalogue does not review accepts. A model it
   * reviews takes exactly the kinds the catalogue admits for it. Absent, a
   * request carrying image, document, audio or video input to an unreviewed
   * model is refused before dispatch.
   */
  readonly inputModalities?: readonly InputModality[];
}

/**
 * Create a Google client for a sealed compiled request contract.  The public
 * `google()` constructor deliberately remains on v1; compiled composition is
 * the only place that selects v2.
 */
export function createCompiledGoogleClient(
  requestContract: GeminiRequestContract,
  opts: Omit<GoogleOptions, 'apiKey'> & { readonly authorize: RequestAuthorizer; readonly providerId?: string },
  requestGuard: CompiledRequestGuard,
) {
  if (typeof opts.authorize !== 'function') throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'Compiled requests require authorization' });
  const client = createGoogleClient(compiledClientOptions(opts, ['authorize', 'nativeTransport', 'modelPathSegments', 'baseUrl', 'headers', 'fetch', 'keepRaw', 'metadataNamespace'], requestGuard), assertGeminiRequestContract(requestContract), requestGuard, opts.providerId);
  if (opts.providerId === undefined || opts.providerId === GEMINI_PROFILE.provider) return client;
  return withProviderErrorOwner(client, opts.providerId);
}

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
// Preserve the gateway's established primary + alias order, then accept the
// additional official Google client-library variable.
const GOOGLE_API_KEY_ENV_VARS = ['GEMINI_API_KEY', 'GOOGLE_AI_API_KEY', 'GOOGLE_API_KEY'] as const;

// Honest capability list for the AI Studio generateContent surface:
//   • streaming         — :streamGenerateContent?alt=sse
//   • toolCalling        — functionDeclarations + functionCall/Response parts
//   • structuredOutput   — responseMimeType:'application/json' (+ responseJsonSchema);
//                          the model returns the JSON as a text part, so it
//                          satisfies the JSON-in-text contract natively.
//   • reasoning          — thinkingConfig + signed `thought:true` text parts.
//   • vision             — image bytes/url via inlineData/fileData parts.
// NOT declared in v1: parallelToolCalls (the parser handles multiple calls
// fine, but we leave the contract undeclared until exercised), and
// multipleSystemMessages / cacheControlHints (Gemini caching is implicit,
// not breakpoint-driven).
// Exported (as data) so in-repo build tooling — the docs model-catalog
// generator — can read this provider's declared capability set without
// re-typing it. The package's public surface (index.ts) is unchanged.
export const GOOGLE_CAPABILITIES = ['streaming', 'toolCalling', 'structuredOutput', 'reasoning', 'vision'] as const;

export function google(opts: GoogleOptions = {}) {
  return createGoogleClient(opts, 'google.generate-content.request.v1');
}

function createGoogleClient(
  opts: GoogleOptions,
  requestContract: GeminiRequestContract,
  requestGuard?: CompiledRequestGuard,
  providerId = GEMINI_PROFILE.provider,
) {
  const apiKeyOption = opts.apiKey;
  if (typeof apiKeyOption === 'string' && apiKeyOption.trim() === '') {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'google(): apiKey is required',
    });
  }
  const baseUrl = validateBaseUrl(opts.baseUrl ?? DEFAULT_BASE_URL);
  // Every value this client sends besides the credential is scrubbed from the
  // upstream error body alongside the key.
  const { headers: extraHeaders, secrets: headerSecrets } = snapshotHeaders('google', opts.headers, [
    'x-goog-api-key',
    'authorization',
    'content-type',
  ]);
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const keepRaw = opts.keepRaw ?? false;
  const profile: ProviderProfile = providerId === GEMINI_PROFILE.provider ? GEMINI_PROFILE : { ...GEMINI_PROFILE, provider: providerId };
  // A compiled client's guard already holds its deployment's input authority.
  const declared = declaredInputModalities(opts.inputModalities, 'google()');
  const inputPolicy: InputModalityPolicy | undefined = requestGuard !== undefined ? undefined : {
    providerId: 'google',
    providerDialectId: 'google.generate-content',
    other: providerId,
    ...(declared !== undefined ? { declared } : {}),
    unreviewed: 'refuse',
  };

  const readApiKey = async (): Promise<string> => {
    if (apiKeyOption !== undefined) {
      const key = typeof apiKeyOption === 'function' ? await apiKeyOption() : apiKeyOption;
      if (key.trim() === '') {
        throw new ConfigurationError({
          kind: 'Configuration',
          subkind: 'InvalidConfig',
          message: 'google(): apiKey resolver returned an empty string',
        });
      }
      return key;
    }
    return requireEnvironmentApiKey('google', GOOGLE_API_KEY_ENV_VARS);
  };

  const resolveApiKey = async () => {
    return requestAuthorization(opts.authorize ?? staticRequestAuthorizer({ type: 'api-key', header: 'x-goog-api-key' }, readApiKey), baseUrl, headerSecrets);
  };
  // Google puts the model + action in the URL path, not the body.
  function urlFor(model: string, action: 'generateContent' | 'streamGenerateContent' | 'countTokens'): string {
    if (opts.nativeTransport !== undefined) return nativeRequestUrl(baseUrl, opts.nativeTransport, opts.modelPathSegments ?? [model], action === 'streamGenerateContent');
    const path = `${baseUrl}/models/${encodeURIComponent(model)}:${action}`;
    return action === 'streamGenerateContent' ? `${path}?alt=sse` : path;
  }

  // The adapter, rather than caller-supplied static headers, owns request
  // authentication and content type.
  function makeHeaders(): Record<string, string> {
    const headers: Record<string, string> = { ...extraHeaders };
    headers['Content-Type'] = 'application/json';
    return headers;
  }

  async function postWithTransportClassification(
    apiKey: RequestAuthorization,
    url: string,
    serializedBody: string,
    request: Pick<ChatRequest, 'model'>,
    ctx: RequestContext
  ): Promise<Response> {
    // Keep Vertex exchange failures distinct from failures of the inference transport.
    let authorizing = true;
    try {
      const headers = await apiKey.headers({ method: 'POST', url, headers: makeHeaders(), body: serializedBody }, ctx.signal);
      authorizing = false;
      throwIfRequestEnded(ctx);
      return await fetchImpl(url, {
        method: 'POST',
        headers,
        body: serializedBody,
        signal: ctx.signal,
        // `manual` is supported by both Node and workerd and prevents automatic
        // credential forwarding across redirects; the non-2xx path then owns
        // the safe classification.
        redirect: 'manual',
      });
    } catch (e) {
      if (authorizing && (e instanceof ProviderError || e instanceof NetworkError)) throw e;
      // A configuration fault, or a reviewed binding refusing the request's content, is not a transport failure.
      if (e instanceof ConfigurationError || (e instanceof FidelityError && e.phase === 'request')) throw e;
      const subkind: NetworkErrorSubkind = networkErrorSubkind(e, ctx.signal);
      throw new NetworkError({
        kind: 'Network',
        subkind,
        provider: 'google',
        model: request.model,
        message: subkind === 'Abort' ? 'google: request aborted' : 'google: network request failed',
      });
    }
  }

  // The Chat lane lets a provider option or default replace a field the
  // encoder writes, as the legacy translator did; `invoke` refuses that.
  // Admission reads the whole request; the encoder is handed only the items
  // a replaced field does not drop.
  function canonicalBody(request: CanonicalResponseRequest, ctx: CanonicalRequestContext, targetUrl: string, chatLane = false) {
    const merged = mergeCanonicalRequestDefaults(request, opts.defaultArgs);
    requestGuard?.(merged);
    if (inputPolicy !== undefined) refuseUnsupportedInput(merged, inputPolicy, { conversation: chatLane });
    return encodingProviderRequest(() => encodeGeminiRequest(sentOnLane(merged, chatLane, providerId), providerEgressContext(profile, targetUrl, ctx.secrets, ctx.fidelity), { requestContract, ...(chatLane ? { passthroughWins: true } : {}) }));
  }

  async function postChecked(
    targetUrl: string,
    serializedBody: string,
    request: Pick<ChatRequest, 'model'>,
    ctx: RequestContext,
  ) {
    const apiKey = await resolveApiKey();
    const res = await postWithTransportClassification(apiKey, targetUrl, serializedBody, request, ctx);
    if (!res.ok) throw await googleHttpError(res, request.model, apiKey.secrets);
    return { res, apiKey };
  }

  async function invoke(request: CanonicalResponseRequest, ctx: CanonicalRequestContext, chatLane = false): Promise<ModelInvocationResult> {
    const targetUrl = urlFor(request.model, 'generateContent');
    const body = canonicalBody(request, ctx, targetUrl, chatLane);
    const serializedBody = serializeGoogleRequest(body);
    const { res, apiKey } = await postChecked(targetUrl, serializedBody, request, ctx);
    const raw = await parseProviderJsonResponse(res, 'google', request.model, ctx.signal);
    ctx.captureRaw?.(redactSecretsInValue(raw, apiKey.secrets));
    try { return redactSecretsInInvocation(decodeGeminiResponse(raw, providerIngressContext(profile, request)), apiKey.secrets); }
    catch (error) { throw malformedCanonicalResponse(request.model, error); }
  }

  // countTokens takes the whole generateContent request, so the count covers
  // the system instruction and tools as well as the contents.
  async function countInputTokens(request: CanonicalResponseRequest, ctx: CanonicalRequestContext): Promise<number> {
    const targetUrl = urlFor(request.model, 'countTokens');
    const body = canonicalBody(request, ctx, urlFor(request.model, 'generateContent'));
    const serializedBody = serializeGoogleRequest({ generateContentRequest: { model: `models/${request.model}`, ...body } });
    const { res } = await postChecked(targetUrl, serializedBody, request, ctx);
    const raw = await parseProviderJsonResponse(res, 'google', request.model, ctx.signal);
    const totalTokens = isRecord(raw) ? raw['totalTokens'] : undefined;
    if (typeof totalTokens !== 'number' || !Number.isSafeInteger(totalTokens) || totalTokens < 0) {
      throw new ProviderError({ kind: 'Provider', subkind: 'ServerError', provider: 'google', model: request.model, invalidResponse: true, message: 'google: countTokens response has no totalTokens' });
    }
    return totalTokens;
  }

  async function* streamEvents(request: CanonicalResponseRequest, ctx: CanonicalRequestContext, chatLane = false): AsyncIterable<ModelStreamEvent> {
    const targetUrl = urlFor(request.model, 'streamGenerateContent');
    const body = canonicalBody({ ...request, stream: true }, ctx, targetUrl, chatLane);
    const serializedBody = serializeGoogleRequest(body);
    const { res, apiKey } = await postChecked(targetUrl, serializedBody, request, ctx);
    if (res.body === null) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: 'google', model: request.model, message: 'google: streaming response has no body' });
    const decoder = createGeminiStreamDecoder(providerIngressContext(profile, request));
    const seenCandidates = new Set<number>();
    const terminalCandidates = new Set<number>();
    let frames = 0;
    for await (const event of safeGoogleSse(res.body, request.model, ctx.signal)) {
      frames += 1;
      if (ctx.signal.aborted) throw new NetworkError({ kind: 'Network', subkind: networkErrorSubkind(ctx.signal.reason, ctx.signal), provider: 'google', model: request.model, message: 'google stream aborted' });
      let raw: unknown;
      try { raw = JSON.parse(event.data); }
      catch { throw new ProviderError({ kind: 'Provider', subkind: 'ServerError', provider: 'google', model: request.model, invalidResponse: true, clientSafeDetail: 'malformed JSON in SSE data', message: 'google stream: upstream returned malformed JSON in SSE data' }); }
      if (typeof raw === 'object' && raw !== null && 'error' in raw) throw new ProviderError({ kind: 'Provider', subkind: 'ServerError', provider: 'google', model: request.model, message: 'google stream: upstream sent an error payload' });
      ctx.captureRawEvent?.(redactSecretsInValue(raw, apiKey.secrets));
      if (typeof raw === 'object' && raw !== null && Array.isArray((raw as Record<string, unknown>)['candidates'])) {
        ((raw as Record<string, unknown>)['candidates'] as unknown[]).forEach((candidate, fallbackIndex) => {
          if (typeof candidate !== 'object' || candidate === null) return;
          const candidateValue = candidate as Record<string, unknown>;
          const candidateIndex = typeof candidateValue['index'] === 'number' && Number.isInteger(candidateValue['index']) ? candidateValue['index'] : fallbackIndex;
          seenCandidates.add(candidateIndex);
          if (candidateValue['finishReason'] !== undefined) terminalCandidates.add(candidateIndex);
        });
      }
      try { for (const decoded of decoder.decode(raw)) yield redactSecretsInStreamEvent(decoded, apiKey.secrets); }
      catch (error) { throw malformedCanonicalResponse(request.model, error); }
    }
    if (ctx.signal.aborted) throw new NetworkError({ kind: 'Network', subkind: networkErrorSubkind(ctx.signal.reason, ctx.signal), provider: 'google', model: request.model, message: 'google stream aborted' });
    if (frames === 0) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: 'google', model: request.model, message: 'google stream closed without a frame' });
    if (seenCandidates.size > 0 && [...seenCandidates].some((candidateIndex) => !terminalCandidates.has(candidateIndex))) {
      throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: 'google', model: request.model, message: 'google stream: connection closed before every candidate had a finish reason' });
    }
    try { for (const decoded of decoder.finish()) yield redactSecretsInStreamEvent(decoded, apiKey.secrets); }
    catch (error) { throw malformedCanonicalResponse(request.model, error); }
  }

  function analyzeRequest(request: CanonicalResponseRequest, policy?: FidelityPolicy, chatLane = false) {
    const merged = mergeCanonicalRequestDefaults(request, opts.defaultArgs);
    const analysis = analyzeGeminiRequest(sentOnLane(merged, chatLane, providerId), profile, policy, { requestContract, ...(chatLane ? { passthroughWins: true } : {}) });
    return withInputModalityIssues(analysis, merged, inputPolicy, { conversation: chatLane });
  }

  // The Chat lane runs on the same encoder and decoders. A ChatResponse has no
  // shape for a prompt Gemini blocked before any candidate, so it stays an error.
  const chatLane = {
    name: providerId,
    profile,
    analyzeRequest: (request: CanonicalResponseRequest, policy?: FidelityPolicy) => analyzeRequest(request, policy, true),
    withDefaults: (request: CanonicalResponseRequest) => mergeCanonicalRequestDefaults(request, opts.defaultArgs),
    async invoke(request: CanonicalResponseRequest, ctx: CanonicalRequestContext): Promise<ModelInvocationResult> {
      const result = await invoke(request, ctx, true);
      if (result.responses.length === 0) throw promptBlocked(request.model);
      return result;
    },
    async *streamEvents(request: CanonicalResponseRequest, ctx: CanonicalRequestContext): AsyncIterable<ModelStreamEvent> {
      for await (const event of streamEvents(request, ctx, true)) {
        if (event.event.type === 'invocation.completed' && event.event.result.responses.length === 0) throw promptBlocked(request.model, true);
        yield event;
      }
    },
  };

  return defineProvider({
    name: providerId,
    capabilities: GOOGLE_CAPABILITIES,
    profile,
    analyzeRequest: (request: CanonicalResponseRequest, policy?: FidelityPolicy) => analyzeRequest(request, policy),
    withDefaults: (request: CanonicalResponseRequest) => mergeCanonicalRequestDefaults(request, opts.defaultArgs),
    chat: (request: ChatRequest, ctx: RequestContext): Promise<ChatResponse> => chatThroughCanonical(chatLane, request, ctx, { keepRaw }),
    stream: (request: ChatRequest, ctx: RequestContext): AsyncIterable<ChatDelta> => streamThroughCanonical(chatLane, request, ctx),
    invoke: (request: CanonicalResponseRequest, ctx: CanonicalRequestContext) => invoke(request, ctx),
    streamEvents: (request: CanonicalResponseRequest, ctx: CanonicalRequestContext) => streamEvents(request, ctx),
    ...(opts.nativeTransport === undefined ? { countInputTokens } : {}),
  });
}

function providerIngressContext(profile: ProviderProfile, request: CanonicalResponseRequest): GeminiIngressContext {
  const ids = createCanonicalIdGenerator();
  const byCoordinate = new Map<string, string>();
  return {
    profile,
    requestModel: request.model,
    customToolNames: geminiCustomToolNames(request),
    translateWebSearch: request.tools?.some((tool) => tool.type === 'web_search') === true,
    publicResponseIdFor(coordinate) {
      const key = `${coordinate.inputIndex}:${coordinate.candidateIndex}`;
      const existing = byCoordinate.get(key);
      if (existing !== undefined) return existing;
      const id = ids.next('response');
      byCoordinate.set(key, id);
      return id;
    },
  };
}

/** The request the Chat-lane encoder sends, without the items a winning raw field replaces. */
function sentOnLane(request: CanonicalResponseRequest, chatLane: boolean, host: string): CanonicalResponseRequest {
  return chatLane ? sentRequest(request, rawEncoding('google.generate-content', { conversation: true, other: host })) : request;
}

function mergeCanonicalRequestDefaults(
  request: CanonicalResponseRequest,
  defaults: GoogleOptions['defaultArgs'],
): CanonicalResponseRequest {
  if (defaults === undefined) return request;
  // A per-call Google option replaces the default of the same body field, as
  // it always has, rather than colliding with it.
  const google = request.providerOptions?.google;
  const callerFields = new Set([
    ...(google === undefined ? [] : Object.entries(google).flatMap(([field, value]) => value == null ? [] : [field])),
    ...Object.keys(request.providerOptions?.other?.['google'] ?? {}),
  ]);
  const canonicalDefaults = Object.fromEntries(Object.entries(canonicalJson(defaults) as JsonObject).filter(([field]) => !callerFields.has(field)));
  return {
    ...request,
    extensions: {
      ...request.extensions,
      'google.gemini': { ...canonicalDefaults, ...request.extensions?.['google.gemini'] },
    },
  };
}

function malformedCanonicalResponse(model: string, error: unknown): ProviderError {
  return new ProviderError({
    kind: 'Provider', subkind: 'ServerError', provider: 'google', model, invalidResponse: true,
    clientSafeDetail: 'malformed provider response',
    message: `google: upstream returned malformed canonical response (${canonicalResponseFault(error)})`,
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
    message: `${provider}(): apiKey is required; pass apiKey or set ${names.join(', ')}`,
  });
}

function validateBaseUrl(value: string): string {
  const normalized = value.replace(/\/+$/, '');
  try {
    if (normalized === '' || value.includes('?') || value.includes('#')) throw new TypeError('invalid Google base URL');
    const url = new URL(normalized);
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:')
      || url.username !== ''
      || url.password !== ''
      || url.search !== ''
      || url.hash !== ''
    ) throw new TypeError('invalid Google base URL');
  } catch {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'google(): baseUrl must be an HTTP(S) URL without credentials, query, or fragment',
    });
  }
  return normalized;
}

function serializeGoogleRequest(body: unknown): string {
  try {
    const serialized = JSON.stringify(body);
    if (typeof serialized !== 'string') throw new TypeError('request did not serialize');
    return serialized;
  } catch {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'google: request could not be serialized',
    });
  }
}

async function* safeGoogleSse(
  body: ReadableStream<Uint8Array>,
  model: string,
  signal: AbortSignal,
): AsyncIterable<{ readonly data: string }> {
  try {
    yield* parseSse(body, signal);
    if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  } catch (error) {
    if (error instanceof GoogleSseDecodingError || error instanceof GoogleSseRecordTooLargeError) {
      throw new ProviderError({
        kind: 'Provider',
        subkind: 'ServerError',
        provider: 'google',
        model,
        invalidResponse: true,
        clientSafeDetail: 'malformed provider stream chunk',
        message: 'google stream: upstream sent an error payload',
      });
    }
    const subkind: NetworkErrorSubkind = networkErrorSubkind(error, signal);
    throw new NetworkError({
      kind: 'Network',
      subkind,
      provider: 'google',
      model,
      message: subkind === 'Abort' ? 'google stream aborted' : 'google: streaming response read failed',
    });
  }
}

function readEnvironmentVariable(name: string): string | undefined {
  const runtime = globalThis as typeof globalThis & {
    readonly process?: { readonly env?: Readonly<Record<string, string | undefined>> };
  };
  return runtime.process?.env?.[name];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function promptBlocked(model: string, stream = false): ProviderError {
  return new ProviderError({
    kind: 'Provider',
    subkind: 'SafetyBlocked',
    provider: 'google',
    model,
    statusCode: 400,
    clientSafeDetail: 'provider blocked the prompt',
    message: stream ? 'google stream: provider blocked the prompt' : 'google: provider blocked the prompt',
  });
}

// Provider-owned prose classifies the failure and rides on `upstream` for
// operator diagnosis, scrubbed of every value in `secrets` — the
// credential and static headers this client sent. `message` stays our own.
async function googleHttpError(res: Response, model: string, secrets: ReadonlyArray<string | undefined>): Promise<ProviderError> {
  const { text, complete } = res.status === 404 ? await readNotFoundBody(res) : await readBoundedResponseBody(res, {
    maximumBytes: MAX_GOOGLE_ERROR_BODY_BYTES,
    deadlineMs: GOOGLE_ERROR_BODY_READ_DEADLINE_MS,
  });
  let parsedMessage = text;
  let status: string | undefined;
  let retryDelayMs: number | undefined;
  let credentialFault = false;
  try {
    const body: unknown = text === '' ? undefined : JSON.parse(text);
    if (
      typeof body === 'object' &&
      body !== null &&
      'error' in body &&
      typeof body.error === 'object' &&
      body.error !== null
    ) {
      const errObj = body.error;
      if ('message' in errObj && typeof errObj.message === 'string') parsedMessage = errObj.message;
      if ('status' in errObj && typeof errObj.status === 'string') status = errObj.status;
      if ('details' in errObj && !isRetainedRedirect(res.status)) {
        credentialFault = hasCredentialReason(errObj.details);
      }
      if ('details' in errObj) retryDelayMs = googleRetryDelayMs(errObj.details);
    }
  } catch {
    // leave parsedMessage as raw text
  }

  const providerType = knownGoogleStatus(status);
  const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after')) ?? retryDelayMs;
  const subkind = isRetainedRedirect(res.status) ? 'ServerError' : classifyHttpStatus(res.status, parsedMessage, providerType);
  const signedStateRejected = res.status === 400 && status === 'INVALID_ARGUMENT' && FOREIGN_THOUGHT_SIGNATURE.test(parsedMessage);
  const data: ProviderErrorData = {
    kind: 'Provider',
    subkind,
    provider: 'google',
    model,
    statusCode: res.status,
    clientSafeDetail: `provider returned HTTP ${res.status}`,
    message: 'google: provider request failed',
    ...(res.status !== 404 || complete ? { upstream: upstreamErrorBody(res.status, text, secrets, model) } : {}),
    ...(credentialFault ? { credentialFault: true as const } : {}),
    ...(signedStateRejected ? { signedStateRejected: true as const } : {}),
    // Google's structured category is the canonical `error.status` gRPC string
    // (e.g. RESOURCE_EXHAUSTED). Its numeric `error.code` is the HTTP status, NOT
    // a code string, so it is deliberately NOT lifted into `providerCode`.
    ...(providerType !== undefined ? { providerType } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
  return new ProviderError(redactSecretsInProviderError(data, secrets));
}

const GOOGLE_RETRY_DELAY = /^(\d+)(?:\.(\d{1,9}))?s$/u;

// Google sends a 429's wait in the body's `google.rpc.RetryInfo`, not a Retry-After header.
function googleRetryDelayMs(details: unknown): number | undefined {
  if (!Array.isArray(details)) return undefined;
  for (const detail of details) {
    if (typeof detail !== 'object' || detail === null || (detail as Record<string, unknown>)['@type'] !== 'type.googleapis.com/google.rpc.RetryInfo') continue;
    const delay = (detail as Record<string, unknown>)['retryDelay'];
    const match = typeof delay === 'string' ? GOOGLE_RETRY_DELAY.exec(delay) : null;
    if (match === null) continue;
    const nanos = Number((match[2] ?? '').padEnd(9, '0'));
    return Number(match[1]) * 1000 + Math.floor((nanos + 500_000) / 1_000_000);
  }
  return undefined;
}

// Gemini on Google AI Studio and on Vertex each refuse a thought signature the
// other issued, with HTTP 400 INVALID_ARGUMENT: AI Studio says "Corrupted
// thought signature." and Vertex "Invalid thought signature." A signature that
// is missing altogether ("missing a thought_signature") is not another host's,
// so it is left out: no member could serve that request.
const FOREIGN_THOUGHT_SIGNATURE = /\b(?:corrupted|invalid) thought signature\b/iu;

// Gemini answers a bad or expired key with HTTP 400 INVALID_ARGUMENT, naming
// the fault only in an `ErrorInfo` detail's `reason`. The subkind stays Google's
// own (BadRequest, see `classifyHttpStatus`); the marker keeps the provider's
// prose, which quotes the key problem, out of the client envelope.
const GOOGLE_CREDENTIAL_REASONS = new Set(['API_KEY_INVALID', 'API_KEY_EXPIRED']);

function hasCredentialReason(details: unknown): boolean {
  return Array.isArray(details) && details.some((detail: unknown) =>
    typeof detail === 'object' && detail !== null && 'reason' in detail &&
    typeof detail.reason === 'string' && GOOGLE_CREDENTIAL_REASONS.has(detail.reason));
}

const MAX_GOOGLE_ERROR_BODY_BYTES = 8 * 1024;
const GOOGLE_ERROR_BODY_READ_DEADLINE_MS = 250;

function knownGoogleStatus(status: string | undefined): string | undefined {
  if (status === undefined) return undefined;
  const statuses = new Set([
    'OK',
    'CANCELLED',
    'UNKNOWN',
    'INVALID_ARGUMENT',
    'DEADLINE_EXCEEDED',
    'NOT_FOUND',
    'ALREADY_EXISTS',
    'PERMISSION_DENIED',
    'RESOURCE_EXHAUSTED',
    'FAILED_PRECONDITION',
    'ABORTED',
    'OUT_OF_RANGE',
    'UNIMPLEMENTED',
    'INTERNAL',
    'UNAVAILABLE',
    'DATA_LOSS',
    'UNAUTHENTICATED',
  ]);
  return statuses.has(status) ? status : undefined;
}

function classifyHttpStatus(httpStatus: number, message: string, status: string | undefined): ProviderErrorSubkind {
  // Google surfaces a canonical `error.status` string (gRPC code) we respect
  // when present. See https://cloud.google.com/apis/design/errors.
  if (status !== undefined) {
    switch (status) {
      case 'UNAUTHENTICATED':
        return 'Authentication';
      case 'PERMISSION_DENIED':
        return 'PermissionDenied';
      case 'RESOURCE_EXHAUSTED':
        return 'RateLimit';
      case 'UNAVAILABLE':
        return 'ServiceUnavailable';
      case 'INTERNAL':
      case 'UNKNOWN':
      case 'DEADLINE_EXCEEDED':
        return 'ServerError';
      case 'NOT_FOUND':
      case 'FAILED_PRECONDITION':
        return 'BadRequest';
      case 'INVALID_ARGUMENT':
        return isContextOverflow(message) ? 'ContextWindowExceeded' : 'BadRequest';
      default:
        break;
    }
  }
  // NOTE: a bad AI Studio key is frequently surfaced as HTTP 400
  // INVALID_ARGUMENT (reason API_KEY_INVALID) or 403 — which map to
  // BadRequest / PermissionDenied here, NOT Authentication. That's accepted
  // for v1 (we honor Google's own status code); the API_KEY_INVALID and
  // API_KEY_EXPIRED reasons set `credentialFault` instead (see
  // `hasCredentialReason`), which withholds the upstream prose from callers.
  //
  // Fallback to HTTP-status-based classification.
  if (httpStatus === 401) return 'Authentication';
  if (httpStatus === 403) return 'PermissionDenied';
  if (httpStatus === 429) return 'RateLimit';
  if (httpStatus === 400) return isContextOverflow(message) ? 'ContextWindowExceeded' : 'BadRequest';
  if (httpStatus === 503) return 'ServiceUnavailable';
  if (httpStatus >= 500) return 'ServerError';
  return 'BadRequest';
}

function isContextOverflow(message: string): boolean {
  return /token count|exceeds the maximum|input token count|context length|too long/i.test(message);
}

