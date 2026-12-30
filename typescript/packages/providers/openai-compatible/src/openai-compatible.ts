import type { CompiledRequestGuard } from '@tokedex/codecs/internal/compiled-request-guard';
import { canonicalResponseFault, promptCacheAffinity, throwIfRequestEnded } from '@tokedex/core/provider-utils';
import { declaredInputModalities, refuseUnsupportedInput, withInputModalityIssues, type InputModality, type InputModalityPolicy } from '@tokedex/codecs/internal/input-admission';
import { rawEncoding, sentRequest } from '@tokedex/codecs/internal/input-modalities';
import { REASONING_EFFORTS } from '@tokedex/core';
import type { CanonicalRequestContext, ChatDelta, ChatRequest, ChatResponse, FidelityPolicy, ProviderClient, RequestContext } from '@tokedex/core';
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
  type ProviderErrorData,
  type ProviderErrorSubkind,
} from '@tokedex/core';
import {
  createCanonicalIdGenerator,
  canonicalJson,
  encodingProviderRequest,
  providerEgressContext,
  type CanonicalResponse,
  type CanonicalResponseRequest,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type JsonObject,
  type ProviderIngressContext,
  type ProviderProfile,
} from '@tokedex/core/ir';
import { isRetainedRedirect, networkErrorSubkind, parseProviderJsonResponse, notFoundTarget, readNotFoundBody, parseRetryAfterMs, snapshotHeaders, requestAuthorization, staticRequestAuthorizer, nativeRequestUrl, prepareDocumentParts, withFetchedDocumentPlaceholders, type NativeTransport, type RequestAuthorizer, type RequestAuthorization, type ProviderCapability } from '@tokedex/core/provider-utils';
import {
  analyzeOpenAiChatRequest,
  chatThroughCanonical,
  promptCacheHeaderKey,
  parseSse,
  extractProviderMetadata,
  streamThroughCanonical,
  createOpenAiChatStreamDecoder,
  decodeOpenAiChatResponse,
  encodeOpenAiChatRequest,
  OPENAI_CHAT_PROFILE,
  encryptedReasoningRequested,
  openAiChatCustomToolNames,
  type OpenAiChatHostConventions,
} from '@tokedex/codecs/openai-chat';

import { OPENAI_COMPATIBLE_HOSTS, openAiCompatibleHost, reviewedHostConventions, type OpenAiCompatibleHostId } from './hosts.js';

// ── Public surface ────────────────────────────────────────────────────

// The effort vocabulary an OpenAI-shaped upstream is expected to understand.
// The named tiers all ride the Chat Completions wire verbatim, so the caller's
// choice is carried through: `xhigh` and `max` are what hosted reasoning models
// behind this adapter actually take (xAI Grok, a Fireworks-served GLM), and
// refusing them here would have the gateway answering for an upstream it
// cannot know. `none` is carried on the same reasoning — asking an upstream to
// turn reasoning OFF is a request it is entitled to answer for itself.
const OPENAI_COMPATIBLE_NAMED_EFFORTS = REASONING_EFFORTS;

// Declarative-only capabilities that are safe to advertise for OpenAI-
// compatible providers. `streaming` is always declared (and the stream()
// method is always provided) and is therefore not part of this opt-in
// set. Method-bearing capabilities (`cacheControlHints`, etc.) and
// `audioInput` / `logprobs` are excluded because the Chat lane either
// refuses them (audio) or doesn't surface them (logprobs) — declaring
// would be a lie.
// The runtime array backing the union below (its `[number]` derives the type,
// so the two can't drift). Exported as data so in-repo build tooling — the docs
// model-catalog generator — can enumerate the opt-in capability vocabulary
// without re-typing it.
export const LOCAL_LLM_DECLARATIVE_CAPABILITIES = [
  'toolCalling',
  'parallelToolCalls',
  'structuredOutput',
  'vision',
  'reasoning',
  'multipleSystemMessages',
] as const;

export type LocalLlmDeclarativeCapability = (typeof LOCAL_LLM_DECLARATIVE_CAPABILITIES)[number];

// The base capability set the factory ALWAYS advertises, before per-model
// opt-in widening. `streaming` is unconditional (stream() is always provided).
// The gateway descriptor's `defaultCapabilities` for the openai-compatible kind
// mirrors this set; the docs model-catalog generator drift-gates the two.
export const OPENAI_COMPATIBLE_BASE_CAPABILITIES = ['streaming'] as const;

export type ApiKeyResolver = () => string | Promise<string>;

export interface OpenAiCompatibleOptions {
  /**
   * Base URL of the OpenAI-compatible HTTP host, sans trailing slash. The
   * `/chat/completions` (or `/v1/chat/completions`) suffix is appended
   * automatically based on `pathPrefix`.
   */
  readonly baseUrl: string;

  /**
   * Provider name surfaced in `ChatResponse.provider`, error data, and
   * lifecycle observer events. Defaults to `'openai-compatible'`. Set
   * to a stable identifier (e.g. `'lm-studio'`, `'ollama'`, `'localai'`)
   * so downstream consumers can route on it.
   */
  readonly name?: string;

  /**
   * Optional API key. Most local model servers (LM Studio, Ollama) ignore
   * authentication. Pass a string or async resolver for hosts
   * that do require one. When omitted, no `Authorization` header is sent.
   */
  readonly apiKey?: string | ApiKeyResolver;
  readonly authorize?: RequestAuthorizer;
  readonly nativeTransport?: NativeTransport;
  readonly modelPathSegments?: readonly string[];

  /**
   * Path prefix appended to `baseUrl` before `/chat/completions`. Defaults
   * to `'/v1'`. Most OpenAI-compatible hosts use `/v1`; some (notably
   * Ollama's native API) do not — but the OpenAI-compat mode for Ollama
   * lives under `/v1` so the default is fine.
   */
  readonly pathPrefix?: string;

  /**
   * Additional declarative capabilities to advertise. `streaming` is
   * always declared. Capabilities beyond streaming depend on the local model.
   * Most small models do not reliably support tool calling or structured output.
   * Advertise the capabilities the model you're routing to supports.
   */
  readonly capabilities?: ReadonlyArray<LocalLlmDeclarativeCapability>;

  /**
   * Provider-level argument defaults merged into every request through
   * the `providerOptions.openai` slot — temperature, top_p, etc.
   */
  readonly defaultArgs?: Readonly<Record<string, unknown>>;

  /**
   * Extra HTTP headers attached to every request.
   */
  readonly headers?: Readonly<Record<string, string>>;

  /**
   * Override the fetch implementation. Useful in tests (msw, undici
   * MockAgent) and in browser contexts that need a custom fetch.
   */
  readonly fetch?: typeof fetch;

  /**
   * Attach the raw OpenAI-shaped response on `ChatResponse.raw`. Useful
   * for debugging local model output that doesn't quite match the
   * canonical shape.
   */
  readonly keepRaw?: boolean;

  /**
   * Namespace under which to key the outbound provider-metadata lane
   * (`ChatResponse.providerMetadata[namespace]`). Mechanism (A): the caller
   * supplies the effective provider namespace (for example, 'custom-provider');
   * the decoder keys the captured extras under this exact string and decides
   * nothing about routing (route-blind). Independent of `keepRaw` — metadata
   * capture is the small, always-on structured set, not the verbatim raw body.
   */
  readonly metadataNamespace?: string;

  /** How the upstream reads documents. A document then needs no `vision` capability. */
  readonly documentInput?: OpenAiCompatibleDocumentInput;

  /**
   * A host the router reviewed, by its id in `OPENAI_COMPATIBLE_HOSTS` (for
   * example `kimi`): the client then speaks to it as the gateway does, such as
   * sending Moonshot a named tool choice as `required` over that tool alone.
   * `baseUrl` must be the host's reviewed origin. Only this option does it: a
   * `name` or `baseUrl` that matches a reviewed host leaves the client generic.
   */
  readonly reviewedHost?: OpenAiCompatibleHostId;

  /**
   * The input kinds the host's models accept, for a model the catalogue does
   * not review. On a reviewed host, a model the catalogue reviews takes exactly
   * the kinds it admits, and an unreviewed model is refused image, document,
   * audio or video input this does not declare. A host that is not reviewed
   * is sent only the kinds this declares; absent, it is sent what the
   * request carries, as `capabilities` and `documentInput` allow.
   */
  readonly inputModalities?: readonly InputModality[];
}

export interface OpenAiCompatibleDocumentInput {
  /** `native`: the upstream takes a PDF as a Chat file part. */
  readonly mode: 'native';
  /**
   * Fetches a document URL, which the Chat wire cannot carry, so the fetched
   * PDF is sent inline. Without one a document URL is refused.
   */
  readonly fetchDocument?: typeof fetch;
}

const DEFAULT_PATH_PREFIX = '/v1';
const DEFAULT_NAME = 'openai-compatible';

/**
 * Build an OpenAI-compatible provider client. Use for any local or
 * hosted endpoint that speaks OpenAI Chat Completions on the wire.
 *
 * For LM Studio and Ollama, prefer the named factories `lmStudio()` and
 * `ollama()` — they wire the right defaults.
 *
 * @example
 * ```ts
 * createRouter({
 *   routes: [{
 *     provider: openAiCompatible({
 *       baseUrl: 'http://192.168.1.10:8080',
 *       name: 'my-local-server',
 *       capabilities: ['toolCalling', 'structuredOutput'],
 *     }),
 *     model: 'qwen2.5-coder-7b-instruct',
 *   }],
 * });
 * ```
 */
export function openAiCompatible(opts: OpenAiCompatibleOptions): ProviderClient {
  const declared = declaredInputModalities(opts.inputModalities, 'openAiCompatible()');
  const declaredPolicy = declared !== undefined ? { declared } : {};
  if (opts.reviewedHost === undefined) {
    return createOpenAiCompatibleClient(opts, { omitPromptCacheHint: true }, undefined, { providerDialectId: 'openai.chat-completions', other: opts.name ?? DEFAULT_NAME, ...declaredPolicy, unreviewed: 'encoder' });
  }
  const host = openAiCompatibleHost(opts.reviewedHost);
  if (host === undefined) {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: `openAiCompatible(): reviewedHost must be one of ${OPENAI_COMPATIBLE_HOSTS.map((row) => row.providerId).join(', ')}` });
  }
  // This client sends its key as a bearer token; a signing host's credential is half a key pair.
  if (host.authProfile !== undefined) {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: `openAiCompatible(): reviewedHost ${host.providerId} signs its requests and is served only through the compiled catalogue` });
  }
  const pathPrefix = opts.pathPrefix ?? host.pathPrefix;
  if (opts.nativeTransport !== undefined || opts.baseUrl.replace(/\/+$/u, '') !== host.origin || pathPrefix.replace(/\/+$/u, '') !== host.pathPrefix) {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: `openAiCompatible(): reviewedHost ${host.providerId} is served at ${host.origin}${host.pathPrefix}` });
  }
  // The compiled gateway decides which deployments may translate custom
  // tools and web search. It also scopes a cache-key header to its owner.
  const { customToolsAsStringFunctions: _approximated, webSearchTool: _search, promptCacheKeyHeader: _ownerScoped, ...conventions } = reviewedHostConventions(host);
  const name = opts.name ?? host.providerId;
  // The host's own audio and video parts; the input policy below admits
  // either only for a model reviewed to read it.
  const media = {
    ...(host.mediaInput?.audio === undefined ? {} : { audioInput: host.mediaInput.audio }),
    ...(host.mediaInput?.video === undefined ? {} : { videoInput: host.mediaInput.video }),
  };
  return createOpenAiCompatibleClient({ ...opts, name, pathPrefix }, { ...conventions, ...media }, undefined, {
    providerId: host.providerId, providerDialectId: 'openai.chat-completions', other: name, ...declaredPolicy, unreviewed: 'refuse',
  });
}

/**
 * `openAiCompatible` with the wire conventions a trusted host adapter opts
 * into. A compiled client's guard holds its deployment's input authority, so
 * only a direct client is given an input policy.
 */
export function createOpenAiCompatibleClient(opts: OpenAiCompatibleOptions, hostConventions: OpenAiChatHostConventions = {}, requestGuard?: CompiledRequestGuard, inputPolicy?: InputModalityPolicy): ProviderClient {
  if (opts.baseUrl === '') {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'openAiCompatible(): baseUrl is required',
    });
  }
  const providerName = opts.name ?? DEFAULT_NAME;
  let baseUrl: string;
  try {
    const parsed = new URL(opts.baseUrl);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || /[?#]/u.test(parsed.href)) throw new Error('Invalid base URL');
    baseUrl = parsed.href.replace(/\/+$/, '');
  } catch {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'openAiCompatible(): baseUrl must be an absolute HTTP(S) URL without credentials, query or fragment' });
  }
  const pathPrefix = (opts.pathPrefix ?? DEFAULT_PATH_PREFIX).replace(/\/+$/, '');
  const documentInput = opts.documentInput;
  const conventions: OpenAiChatHostConventions = documentInput === undefined ? hostConventions : { ...hostConventions, documentInput: documentInput.mode };
  const encoderConventions = (chatLane: boolean): OpenAiChatHostConventions => chatLane ? { ...conventions, passthroughWins: true } : conventions;
  // Every value this client sends besides the credential is scrubbed from the
  // upstream error body alongside the key.
  const { headers: extraHeaders, secrets: headerSecrets } = snapshotHeaders(providerName, opts.headers);
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const keepRaw = opts.keepRaw ?? false;

  const readApiKey = async (): Promise<string> => {
    if (opts.apiKey === undefined) throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'Request authorization is unavailable' });
    const key = typeof opts.apiKey === 'function' ? await opts.apiKey() : opts.apiKey;
    if (key === '') {
      throw new ConfigurationError({
        kind: 'Configuration',
        subkind: 'InvalidConfig',
        message: `${providerName}(): apiKey resolver returned an empty string`,
      });
    }
    return key;
  };

  const resolveApiKey = async () => {
    const authorize = opts.authorize ?? (opts.apiKey === undefined ? async (request: Parameters<RequestAuthorizer>[0]) => request.headers
      : staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, readApiKey));
    return requestAuthorization(authorize, baseUrl, headerSecrets);
  };
  const url = opts.nativeTransport === undefined ? `${baseUrl}${pathPrefix}/chat/completions` : nativeRequestUrl(baseUrl, opts.nativeTransport, opts.modelPathSegments ?? []);
  const declares = (capability: LocalLlmDeclarativeCapability) => opts.capabilities === undefined || opts.capabilities.includes(capability);
  const profile: ProviderProfile = {
    ...OPENAI_CHAT_PROFILE,
    id: `${providerName}:openai-chat`,
    provider: providerName,
    reasoningEffort: { named: [...OPENAI_COMPATIBLE_NAMED_EFFORTS] },
    // A client that declares no capabilities sends what it is asked to, as the
    // translator it replaced did, and lets the host decide; declared
    // capabilities gate the request before it is sent.
    capabilities: {
      text: 'native',
      multimodal: declares('vision') ? 'native' : 'unsupported',
      reasoning: declares('reasoning') ? 'lossless_transform' : 'unsupported',
      function_tools: declares('toolCalling') ? 'native' : 'unsupported',
      structured_output: declares('structuredOutput') ? 'native' : 'unsupported',
      streaming: 'native',
      // Nor is its replayed reasoning sent back, as the translator never did.
      ...(opts.capabilities === undefined ? { reasoning_replay: 'unsupported' as const } : {}),
    },
  };

  // Takes the ALREADY-RESOLVED credential. Resolution happens once per
  // request at the entry point so the value we transmit is the same value we
  // hand to `redactSecrets` on the error path — see `httpError`. `undefined` is
  // a first-class case here (this provider supports unauthenticated hosts) and
  // is carried through unchanged: there is simply nothing to scrub.
  function makeHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    for (const [name, value] of Object.entries(extraHeaders)) {
      headers[name === 'content-type' ? 'Content-Type' : name === 'authorization' ? 'Authorization' : name] = value;
    }
    return headers;
  }

  async function postWithTransportClassification(
    apiKey: RequestAuthorization,
    body: unknown,
    request: Pick<ChatRequest, 'model'>,
    ctx: RequestContext,
    requestHeaders: Readonly<Record<string, string>> = {},
  ): Promise<Response> {
    const serializedBody = JSON.stringify(body);
    const targetUrl = opts.nativeTransport === undefined ? url : nativeRequestUrl(baseUrl, opts.nativeTransport, opts.modelPathSegments ?? [], (body as { stream?: boolean }).stream === true);
    // Issuer refusals and throttling must retain their retry classification.
    let authorizing = true;
    try {
      const headers = await apiKey.headers({ method: 'POST', url: targetUrl, headers: { ...makeHeaders(), ...requestHeaders }, body: serializedBody }, ctx.signal);
      authorizing = false;
      throwIfRequestEnded(ctx);
      return await fetchImpl(targetUrl, {
        method: 'POST',
        headers,
        body: serializedBody,
        signal: ctx.signal,
        // As the first-party clients do: a 3xx stays at this boundary as an
        // error, so the credential never follows a redirect.
        redirect: 'manual',
      });
    } catch (e) {
      if (authorizing && (e instanceof ProviderError || e instanceof NetworkError)) throw e;
      if (e instanceof ConfigurationError) throw e;
      const subkind = networkErrorSubkind(e, ctx.signal);
      throw new NetworkError({
        kind: 'Network',
        subkind,
        provider: providerName,
        model: request.model,
        message: `${providerName}: network request failed`,
      });
    }
  }

  const fetchDocument = documentInput?.fetchDocument;

  // A URL the client will fetch is judged as the inline PDF it becomes.
  function documentsAsSent(request: CanonicalResponseRequest): CanonicalResponseRequest {
    return fetchDocument === undefined ? request : withFetchedDocumentPlaceholders(request);
  }

  function preparedDocuments(request: CanonicalResponseRequest, ctx: CanonicalRequestContext): Promise<CanonicalResponseRequest> | CanonicalResponseRequest {
    return fetchDocument === undefined ? request : prepareDocumentParts(request, { fetchDocument, signal: ctx.signal });
  }

  // Refused before a document URL is fetched for the request.
  function refuseUnsupportedChatInput(request: CanonicalResponseRequest, chatLane: boolean): void {
    if (inputPolicy !== undefined) refuseUnsupportedInput(mergeCanonicalDefaults(request, opts.defaultArgs, providerName), inputPolicy, { conversation: chatLane });
  }

  // The encoder reads this host's options, else OpenAI's.
  const chatLaneEncoding = rawEncoding('openai.chat-completions', { conversation: true, other: providerName });
  // With its defaults; on the Chat lane, without the items a winning raw
  // field replaces, which are then neither fetched nor encoded.
  function sentCanonical(request: CanonicalResponseRequest, chatLane: boolean): CanonicalResponseRequest {
    const merged = mergeCanonicalDefaults(request, opts.defaultArgs, providerName);
    return chatLane ? sentRequest(merged, chatLaneEncoding) : merged;
  }

  async function invoke(received: CanonicalResponseRequest, ctx: CanonicalRequestContext, chatLane = false): Promise<ModelInvocationResult> {
    refuseUnsupportedChatInput(received, chatLane);
    const request = await preparedDocuments(sentCanonical(received, chatLane), ctx);
    const canonicalRequest = mergeCanonicalDefaults(request, opts.defaultArgs, providerName);
    requestGuard?.(canonicalRequest);
    const body = encodingProviderRequest(() => ({ ...encodeOpenAiChatRequest(canonicalRequest, providerEgressContext(profile, url, ctx.secrets, ctx.fidelity), encoderConventions(chatLane)), stream: false }));
    const apiKey = await resolveApiKey();
    const res = await postWithTransportClassification(apiKey, body, request, ctx, await scopePromptCache(body, providerName, canonicalRequest, ctx, conventions));
    if (!res.ok) throw await httpError(res, providerName, request.model, apiKey.secrets);
    const raw = await parseProviderJsonResponse(res, providerName, request.model, ctx.signal);
    ctx.captureRaw?.(redactSecretsInValue(raw, apiKey.secrets));
    let decoded: ModelInvocationResult;
    try {
      decoded = decodeOpenAiChatResponse(raw, providerIngressContext(profile, request.model, customToolNames(canonicalRequest, conventions)), responseConventions(canonicalRequest, conventions));
    } catch (error) {
      throw malformedCanonicalResponse(providerName, request.model, error);
    }
    if (decoded.responses.some(failedTurn)) throw failedTurnError(providerName, request.model);
    return redactSecretsInInvocation(decoded, apiKey.secrets);
  }

  async function* streamEvents(received: CanonicalResponseRequest, ctx: CanonicalRequestContext, chatLane = false): AsyncIterable<ModelStreamEvent> {
    refuseUnsupportedChatInput(received, chatLane);
    const request = await preparedDocuments(sentCanonical(received, chatLane), ctx);
    const canonicalRequest = mergeCanonicalDefaults({
      ...request,
      stream: true,
      streamOptions: { ...request.streamOptions, includeUsage: request.streamOptions?.includeUsage ?? true },
    }, opts.defaultArgs, providerName);
    requestGuard?.(canonicalRequest);
    // Set last, so a passthrough or default `stream` cannot change the transport mode.
    const body = encodingProviderRequest(() => ({ ...encodeOpenAiChatRequest(canonicalRequest, providerEgressContext(profile, url, ctx.secrets, ctx.fidelity), encoderConventions(chatLane)), stream: true }));
    const apiKey = await resolveApiKey();
    const res = await postWithTransportClassification(apiKey, body, request, ctx, await scopePromptCache(body, providerName, canonicalRequest, ctx, conventions));
    if (!res.ok) throw await httpError(res, providerName, request.model, apiKey.secrets);
    if (res.body === null) {
      throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: providerName, model: request.model, message: `${providerName}: streaming response has no body` });
    }
    const decoder = createOpenAiChatStreamDecoder(providerIngressContext(profile, request.model, customToolNames(canonicalRequest, conventions)), responseConventions(canonicalRequest, conventions));
    let terminal = false;
    const served = (decoded: ModelStreamEvent): ModelStreamEvent => {
      if (decoded.event.type === 'response.failed' && failedTurn(decoded.event.response)) throw failedTurnError(providerName, request.model);
      return redactSecretsInStreamEvent(decoded, apiKey.secrets);
    };
    function* finishedEvents(): Iterable<ModelStreamEvent> {
      let finished: readonly ModelStreamEvent[];
      try { finished = decoder.finish(); }
      catch (error) { throw malformedCanonicalResponse(providerName, request.model, error); }
      for (const decoded of finished) yield served(decoded);
    }
    for await (const event of classifiedSse(res.body, providerName, request.model, ctx.signal)) {
      if (event.data === '[DONE]') {
        if (!terminal) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: providerName, model: request.model, message: `${providerName} stream: [DONE] arrived before a terminal finish reason` });
        yield* finishedEvents();
        return;
      }
      let raw: unknown;
      try { raw = JSON.parse(event.data); }
      catch {
        throw new ProviderError({ kind: 'Provider', subkind: 'ServerError', provider: providerName, model: request.model, invalidResponse: true, clientSafeDetail: 'malformed JSON in SSE data', message: `${providerName} stream: upstream returned malformed JSON in SSE data` });
      }
      const upstreamError = isObject(raw) && isObject(raw['error']) ? raw['error'] : undefined;
      const subkind = upstreamError?.['type'] === 'authentication_error' || upstreamError?.['code'] === 'authentication_error' || upstreamError?.['code'] === 'invalid_api_key'
          ? 'Authentication'
          : upstreamError?.['type'] === 'permission_error' || upstreamError?.['code'] === 'permission_error' || upstreamError?.['code'] === 'insufficient_permissions'
            ? 'PermissionDenied'
            : undefined;
      if (subkind !== undefined) {
        throw new ProviderError({
          kind: 'Provider', subkind, provider: providerName, model: request.model,
          message: `${providerName} stream: upstream returned an authentication or permission error`,
        });
      }
      // Any event can echo the credential, not only an authentication error.
      ctx.captureRawEvent?.(redactSecretsInValue(raw, apiKey.secrets));
      // Any other error the provider sends ends its response, as Python and Rust raise it.
      if (isObject(raw) && raw['error'] != null) {
        throw new ProviderError({ kind: 'Provider', subkind: 'ServerError', provider: providerName, model: request.model, message: `${providerName} stream: upstream sent an error event` });
      }
      let decodedEvents: readonly ModelStreamEvent[];
      try {
        if (typeof raw === 'object' && raw !== null && Array.isArray((raw as Record<string, unknown>)['choices'])) {
          terminal ||= ((raw as Record<string, unknown>)['choices'] as unknown[]).some((choice) => typeof choice === 'object' && choice !== null && (choice as Record<string, unknown>)['finish_reason'] != null);
        }
        decodedEvents = decoder.decode(raw);
      } catch (error) {
        throw malformedCanonicalResponse(providerName, request.model, error);
      }
      for (const decoded of decodedEvents) yield served(decoded);
    }
    if (ctx.signal.aborted) throw new NetworkError({ kind: 'Network', subkind: networkErrorSubkind(ctx.signal.reason, ctx.signal), provider: providerName, model: request.model, message: `${providerName} stream aborted` });
    if (!terminal) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: providerName, model: request.model, message: `${providerName} stream: connection closed before a terminal finish reason` });
    yield* finishedEvents();
  }

  // Build the provider via `defineProvider` so the type-level linkage
  // between `streaming` and the `stream()` method is enforced. Then
  // merge in user-supplied declarative capabilities at runtime — the
  // capability Set is the source of truth used by hooks + the runtime
  // backstop, and ordering doesn't matter because declarative
  // capabilities don't require any methods.
  function analyzeRequest(request: CanonicalResponseRequest, policy?: FidelityPolicy, chatLane = false) {
    const merged = mergeCanonicalDefaults(request, opts.defaultArgs, providerName);
    return withInputModalityIssues(analyzeOpenAiChatRequest(documentsAsSent(sentCanonical(request, chatLane)), profile, policy, conventions), merged, inputPolicy, { conversation: chatLane });
  }

  // The Chat lane runs on the same encoder and decoders as `invoke`, except
  // that a passthrough option or default may replace a field the encoder
  // writes, as the legacy translator let it.
  const canonical = {
    name: providerName, profile,
    analyzeRequest: (request: CanonicalResponseRequest, policy?: FidelityPolicy) => analyzeRequest(request, policy, true),
    withDefaults: (request: CanonicalResponseRequest) => mergeCanonicalDefaults(request, opts.defaultArgs, providerName),
    invoke: (request: CanonicalResponseRequest, ctx: CanonicalRequestContext) => invoke(request, ctx, true),
    streamEvents: (request: CanonicalResponseRequest, ctx: CanonicalRequestContext) => streamEvents(request, ctx, true),
  };
  const metadataNamespace = opts.metadataNamespace;
  const chatOptions = {
    keepRaw,
    ...(metadataNamespace !== undefined ? { responseMetadata: (raw: unknown) => extractProviderMetadata(raw, metadataNamespace) } : {}),
  };

  const base = defineProvider({
    name: providerName,
    capabilities: OPENAI_COMPATIBLE_BASE_CAPABILITIES,
    profile,
    analyzeRequest: (request: CanonicalResponseRequest, policy?: FidelityPolicy) => analyzeRequest(request, policy),
    withDefaults: canonical.withDefaults,
    chat: (request: ChatRequest, ctx: RequestContext): Promise<ChatResponse> => chatThroughCanonical(canonical, request, ctx, chatOptions),
    stream: (request: ChatRequest, ctx: RequestContext): AsyncIterable<ChatDelta> => streamThroughCanonical(canonical, request, ctx),
    invoke: (request: CanonicalResponseRequest, ctx: CanonicalRequestContext) => invoke(request, ctx),
    streamEvents: (request: CanonicalResponseRequest, ctx: CanonicalRequestContext) => streamEvents(request, ctx),
  });
  const merged = new Set<ProviderCapability>(base.capabilities);
  if (opts.capabilities !== undefined) {
    for (const c of opts.capabilities) merged.add(c);
  }
  return { ...base, capabilities: merged };
}

// The host is never sent the caller's key itself. It gets the SHA-256 of the
// key together with the scope it may be shared in, the provider and the
// upstream model, so equal keys in two scopes never look alike. Each part is
// framed as its length and then its UTF-16 code units, so no two different
// sets of parts hash the same. UTF-8 would not do: it turns every unpaired
// surrogate into the same replacement character.
async function scopePromptCache(
  body: Record<string, unknown>,
  provider: string,
  request: CanonicalResponseRequest,
  ctx: CanonicalRequestContext,
  conventions: OpenAiChatHostConventions,
): Promise<Readonly<Record<string, string>>> {
  const inBody = conventions.promptCacheKeyBody === true;
  const key = inBody ? body['prompt_cache_key'] : promptCacheHeaderKey(request, conventions);
  if (key == null) return {};
  if (typeof key !== 'string' || ctx.promptCacheScope === undefined) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: `${provider}: a prompt-cache key cannot be sent in ${conventions.promptCacheKeyHeader ?? 'prompt_cache_key'} without a cache scope and a string key`,
    });
  }
  const digest = await promptCacheAffinity(provider, String(body['model'] ?? request.model), ctx.promptCacheScope, key);
  if (inBody) body['prompt_cache_key'] = digest;
  return conventions.promptCacheKeyHeader === undefined ? {} : { [conventions.promptCacheKeyHeader]: digest };
}

/** Interpret hosted search evidence and carry reasoning only when requested. */
function responseConventions(request: CanonicalResponseRequest, conventions: OpenAiChatHostConventions): OpenAiChatHostConventions {
  if (conventions.webSearchTool !== undefined && !request.tools?.some((tool) => tool.type === 'web_search')) {
    const { webSearchTool: _search, ...remaining } = conventions;
    conventions = remaining;
  }
  return conventions.plainReasoningEnvelope === true && !encryptedReasoningRequested(request)
    ? { ...conventions, plainReasoningEnvelope: false }
    : conventions;
}

/** The custom tools a host that carries them as string functions must map back. */
function customToolNames(request: CanonicalResponseRequest, conventions: OpenAiChatHostConventions): ReadonlySet<string> {
  return conventions.customToolsAsStringFunctions === true ? openAiChatCustomToolNames(request) : new Set();
}

function providerIngressContext(profile: ProviderProfile, requestModel: string, customToolNames: ReadonlySet<string> = new Set()): ProviderIngressContext {
  const ids = createCanonicalIdGenerator();
  const byCoordinate = new Map<string, string>();
  return {
    profile,
    requestModel,
    customToolNames,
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

// Defaults sit beneath the caller's own options. The encoder reads one bag,
// the provider's own before `openai`, so a caller's `openai` options join the
// defaults there rather than being shadowed by them.
function mergeCanonicalDefaults(request: CanonicalResponseRequest, defaults: OpenAiCompatibleOptions['defaultArgs'], providerName: string): CanonicalResponseRequest {
  const { openai: callerOptions, ...other } = request.providerOptions?.other ?? {};
  // The encoder reads one namespace, so a caller's `openai` options join this
  // host's whenever there is something to join them to, defaults or not.
  if (defaults === undefined && (callerOptions === undefined || other[providerName] === undefined || providerName === 'openai')) return request;
  const defaultsJson = defaults === undefined ? {} : canonicalJson(defaults) as JsonObject;
  return {
    ...request,
    providerOptions: {
      ...request.providerOptions,
      other: {
        ...other,
        [providerName]: { ...defaultsJson, ...callerOptions, ...request.providerOptions?.other?.[providerName] },
      },
    },
  };
}

// A host that documents a failed-turn finish reason (Mistral's `error`) failed upstream, so a Group may retry or fall back.
function failedTurn(response: CanonicalResponse): boolean {
  return response.status === 'failed' && response.termination?.reason === 'error';
}

function failedTurnError(provider: string, model: string): ProviderError {
  return new ProviderError({ kind: 'Provider', subkind: 'ServerError', provider, model, message: `${provider}: upstream ended the turn with an error` });
}

function malformedCanonicalResponse(provider: string, model: string, error: unknown): ProviderError {
  return new ProviderError({
    kind: 'Provider', subkind: 'ServerError', provider, model, invalidResponse: true,
    message: `${provider}: upstream returned a malformed canonical response (${canonicalResponseFault(error)})`,
  });
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * The SSE events, with a body read failure classified and its transport
 * detail withheld: a connection dropped mid-body is a network failure the
 * router may retry, not an unclassified error.
 */
export async function* classifiedSse(body: ReadableStream<Uint8Array>, provider: string, model: string, signal: AbortSignal): AsyncIterable<{ readonly data: string }> {
  const iterator = parseSse(body)[Symbol.asyncIterator]();
  try {
    while (true) {
      let next: IteratorResult<{ readonly data: string }>;
      try {
        next = await iterator.next();
      } catch (error) {
        const subkind = networkErrorSubkind(error, signal);
        throw new NetworkError({ kind: 'Network', subkind, provider, model, message: subkind === 'Abort' ? `${provider} stream aborted` : `${provider} stream: response read failed` });
      }
      if (next.done === true) return;
      yield next.value;
    }
  } finally {
    // A cleanup failure is transport detail too.
    await Promise.resolve(iterator.return?.()).catch(() => undefined);
  }
}

// `secrets` — the credential and static headers this client sent — are
// scrubbed at construction from every field that lifts upstream data: the
// message, the upstream's own code, type and request id, and the `upstream`
// body.
export async function httpError(
  res: Response, providerName: string, model: string, secrets: ReadonlyArray<string | undefined>,
  normalize?: (text: string) => string,
): Promise<ProviderError> {
  const { text: raw, complete } = res.status === 404 ? await readNotFoundBody(res) : { text: await res.text().catch(() => ''), complete: true };
  // A provider's diagnostic shape can omit routing fields (xAI's flat error).
  const notFound = res.status === 404 && complete ? notFoundTarget(raw, model) : undefined;
  const text = normalize ? normalize(raw) : raw;
  let parsedMessage = text;
  let requestId: string | undefined;
  // Upstream's OWN structured error fields (OpenAI-shaped `error.code`/`error.type`)
  // — lifted verbatim from the JSON, never scraped from the message text.
  let providerCode: string | undefined;
  let providerType: string | undefined;
  try {
    const body: unknown = text === '' ? undefined : JSON.parse(text);
    if (
      typeof body === 'object' &&
      body !== null &&
      'error' in body &&
      typeof body.error === 'object' &&
      body.error !== null
    ) {
      const errorObject = body.error as Record<string, unknown>;
      if (typeof errorObject['message'] === 'string') parsedMessage = errorObject['message'];
      if (typeof errorObject['code'] === 'string') providerCode = errorObject['code'];
      else if (typeof errorObject['code'] === 'number') providerCode = String(errorObject['code']);
      if (typeof errorObject['type'] === 'string') providerType = errorObject['type'];
    }
  } catch {
    // leave parsedMessage as raw text
  }
  const headerRequestId = res.headers.get('x-request-id');
  if (headerRequestId !== null) requestId = headerRequestId;

  const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
  const subkind = isRetainedRedirect(res.status) ? 'ServerError' : classifyHttpStatus(res.status, parsedMessage);
  const data: ProviderErrorData = {
    kind: 'Provider',
    subkind,
    provider: providerName,
    model,
    statusCode: res.status,
    ...(complete ? { upstream: {
      ...upstreamErrorBody(res.status, text, secrets),
      ...(notFound !== undefined ? { notFound } : {}),
    } } : {}),
    message: parsedMessage === '' ? `HTTP ${res.status}` : parsedMessage,
    ...(providerCode !== undefined ? { providerCode } : {}),
    ...(providerType !== undefined ? { providerType } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
  return new ProviderError(redactSecretsInProviderError(data, secrets));
}

function classifyHttpStatus(status: number, message: string): ProviderErrorSubkind {
  if (status === 401) return 'Authentication';
  if (status === 403) return 'PermissionDenied';
  if (status === 429) return 'RateLimit';
  if (status === 400) {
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

