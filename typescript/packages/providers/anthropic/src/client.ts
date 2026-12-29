import { compiledClientOptions, type CompiledRequestGuard } from '@tokedex/codecs/internal/compiled-request-guard';
import { anthropicBodyInputIssues, declaredInputModalities, refuseUnsupportedInput, withInputModalityIssues, type InputModality, type InputModalityPolicy } from '@tokedex/codecs/internal/input-admission';
import type {
  CanonicalRequestContext,
  ChatDelta,
  ChatRequest,
  ChatRequestContext,
  ChatResponse,
  FidelityPolicy,
  RequestContext,
} from "@tokedex/core";
import { withProviderErrorOwner } from '@tokedex/core/internal/provider-error-owner';
import Anthropic, { type ClientOptions as AnthropicSdkClientOptions } from "@anthropic-ai/sdk";
import {
  ConfigurationError,
  admitProviderRequest,
  FidelityAdmissionVeto,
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
} from "@tokedex/core";
import {
  canonicalJson,
  assertNativeRequestPreservationPermit,
  createCanonicalIdGenerator,
  FidelityError,
  fidelityReport,
  mergeFidelityReports,
  nativeRequestPreservation,
  encodingProviderRequest,
  providerEgressContext,
  type CanonicalResponseRequest,
  type FidelityIssue,
  type JsonObject,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type ProviderIngressContext,
  type ProviderProfile,
} from "@tokedex/core/ir";
import { awsEventStreamSse, BedrockEventStreamError } from './aws-event-stream-sse.js';
import { AwsEventStreamError, canonicalResponseFault, isRetainedRedirect, networkErrorSubkind, parseProviderJsonResponse, readNotFoundBody, parseRetryAfterMilliseconds, parseRetryAfterMs, snapshotHeaders, requestAuthorization, staticRequestAuthorizer, nativeRequestUrl, type NativeTransport, type RequestAuthorizer, type RequestAuthorization, throwIfRequestEnded } from "@tokedex/core/provider-utils";
import {
  ANTHROPIC_MESSAGES_PROFILE,
  analyzeAnthropicRequest,
  translatesAnthropicWebSearch,
  anthropicChunkExtractor,
  applyAnthropicCacheBreakpoints,
  extractProviderMetadata,
  fromNative,
  narrowAnthropicResponse,
  parseSse,
  structuredOutputToolName,
  toNative,
  type AnthropicMessagesBody,
  type AnthropicMessagesResponse,
  type AnthropicMessagesWire,
  type MessagesThinkingOrigin,
  anthropicCustomToolNames,
  createAnthropicStreamDecoder,
  compiledAnthropicFallbackIntent,
  decodeAnthropicResponse,
  decodeRequest as decodeAnthropicRequest,
  encodeAnthropicRequest,
  resolveAnthropicMaxOutputTokens,
  reviewedAnthropicMessagesWire,
  reviewedAnthropicModel,
  synthesizeAnthropicCacheBreakpoints,
  AnthropicSseDecodingError,
  knownAnthropicErrorType,
  validateAnthropicStreamEvent,
  type AnthropicStreamHost,
  isSchemaFailure,
  withAnthropicFilesApiBeta,
  type SseEvent,
} from "@tokedex/codecs/anthropic";
import {
  compiledAnthropicRequestHeaders,
  rehydrateCompiledAnthropicRequest,
} from '@tokedex/codecs/internal/anthropic-native';
import { decodeChatSdkRequest, scopeChatRequest } from '@tokedex/codecs/openai-chat';
import { cancelledRequest, whileActive } from '@tokedex/core/internal/cancellation';

export type ApiKeyResolver = () => string | Promise<string>;

export interface AnthropicOptions {
  // Same lazy-resolver shape as the OpenAI provider. Lets users wire
  // secret-managers / runtime env
  // reads / short-lived AA tokens without restarts.
  /** Explicit credentials take precedence over the `ANTHROPIC_API_KEY` environment variable. */
  readonly apiKey?: string | ApiKeyResolver;
  readonly authorize?: RequestAuthorizer;
  readonly nativeTransport?: NativeTransport;
  readonly modelPathSegments?: readonly string[];
  readonly baseUrl?: string;
  // `anthropic-version` header. Defaults to a recent stable; override
  // if you need a specific dated version of the Messages API.
  readonly anthropicVersion?: string;
  // `anthropic-beta` headers (comma-joined automatically).
  readonly anthropicBeta?: ReadonlyArray<string>;
  readonly defaultArgs?: Readonly<Record<string, unknown>>;
  readonly headers?: Readonly<Record<string, string>>;
  // For tests: inject a custom fetch (msw, undici MockAgent, etc.).
  readonly fetch?: typeof fetch;
  readonly keepRaw?: boolean;
  // Outbound metadata-lane namespace (mechanism A). When set, `chat()` populates
  // `providerMetadata[namespace]` with the raw `stop_reason` + real
  // `stop_sequence` read off the VERBATIM upstream body (the only place
  // stop_sequence survives the narrow). The composition caller supplies the
  // effective provider namespace here; the codec stays route-blind.
  readonly metadataNamespace?: string;
  /** Sent when a request states no maximum; absent → the catalogue's reviewed ceiling for the model, if any. */
  readonly maxOutputTokens?: number;
  /**
   * What this deployment's model accepts on the Messages wire. Absent → the
   * reviewed record of the model id or its reviewed alias; a request to an
   * unreviewed id that needs one of its decisions is refused before dispatch.
   */
  readonly messagesWire?: AnthropicMessagesWire | ((model: string) => AnthropicMessagesWire);
  /**
   * Whether the client may add prompt-cache breakpoints to a request that
   * carries none. Absent → `automatic` against Anthropic's own API and
   * `caller` behind any other `baseUrl`: a gateway or Messages-compatible host
   * may route to a target that cannot honour them, and a strict one refuses
   * the request. Breakpoints the request carries are sent either way.
   */
  readonly promptCachePlacement?: "automatic" | "caller";
  /**
   * The input kinds a model the catalogue does not review accepts. A model it
   * reviews, by id or reviewed alias, takes exactly the kinds the catalogue
   * admits for it. Absent, a request carrying image, document, audio or video
   * input to an unreviewed model is refused before dispatch.
   */
  readonly inputModalities?: readonly InputModality[];
}

const DEFAULT_BASE_URL = "https://api.anthropic.com";
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
const COMPILED_ANTHROPIC_ASSOCIATION = {
  clientDialectId: "anthropic.messages",
  requestContractId: "anthropic.messages.request.v2",
} as const;

// Honest capability list. We declare what the Anthropic Messages API
// actually does: tool calling (incl. parallel), vision, reasoning
// (Extended Thinking), streaming, cache-control hints, multiple system
// messages (Anthropic accepts an array of text blocks in `system`).
// We DO declare `structuredOutput`: Anthropic has no strict-mode JSON
// schema, but the translator + `unwrapStructuredOutput` reach it via a
// forced synthetic tool call (the schema becomes the tool's input_schema;
// the tool's `input` is unwrapped back into `ChatResponse.text` as JSON),
// so it satisfies the structured-output contract. Adding `streaming` and
// `cacheControlHints` here obligates `stream()` and
// `applyCacheBreakpoints()` to exist — checked at definition time by
// `defineProvider`.
// Exported (as data) so in-repo build tooling — the docs model-catalog
// generator — can read this provider's declared capability set without
// re-typing it. The package's public surface (index.ts) is unchanged.
export const ANTHROPIC_CAPABILITIES = [
  "streaming",
  "toolCalling",
  "parallelToolCalls",
  "structuredOutput",
  "vision",
  "reasoning",
  "cacheControlHints",
  "multipleSystemMessages",
] as const;

const COUNT_TOKENS_FIELDS: ReadonlySet<string> = new Set([
  "model",
  "messages",
  "system",
  "tools",
  "tool_choice",
  "thinking",
  "mcp_servers",
  "context_management",
  "output_config",
  "output_format",
]);

export function createCompiledAnthropicClient(opts: Omit<AnthropicOptions, 'apiKey'> & { readonly authorize: RequestAuthorizer; readonly thinkingOrigin?: MessagesThinkingOrigin; readonly providerId?: string; readonly streamHost?: AnthropicStreamHost }, requestGuard: CompiledRequestGuard) {
  if (typeof opts.authorize !== 'function') throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'Compiled requests require authorization' });
  // The gateway chose this reviewed Messages deployment itself, so it may
  // place breakpoints unless the host leaves placement to the caller; a
  // Messages caller's own placement still arrives per call.
  const client = createAnthropicClient({
    ...compiledClientOptions(opts, ['authorize', 'nativeTransport', 'modelPathSegments', 'baseUrl', 'headers', 'fetch', 'keepRaw', 'metadataNamespace', 'maxOutputTokens', 'messagesWire', 'anthropicVersion', 'anthropicBeta'], requestGuard),
    promptCachePlacement: opts.promptCachePlacement ?? 'automatic',
  }, requestGuard, opts.thinkingOrigin, opts.providerId, opts.streamHost);
  if (opts.providerId === undefined || opts.providerId === ANTHROPIC_MESSAGES_PROFILE.provider) return client;
  // Protocol classification stays Anthropic-owned; the compiled route owns
  // which provider the successful response and any typed failure identify.
  return withProviderErrorOwner(client, opts.providerId);
}

export function anthropic(opts: AnthropicOptions = {}) {
  return createAnthropicClient(opts);
}

function createAnthropicClient(opts: AnthropicOptions, requestGuard?: CompiledRequestGuard, thinkingOrigin: MessagesThinkingOrigin = 'anthropic', providerId = ANTHROPIC_MESSAGES_PROFILE.provider, streamHost: AnthropicStreamHost = {}) {
  if (typeof opts.apiKey === "string" && opts.apiKey.trim() === "") {
    throw new ConfigurationError({
      kind: "Configuration",
      subkind: "InvalidConfig",
      message: "anthropic(): apiKey is required",
    });
  }
  const baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const promptCachePlacement = opts.promptCachePlacement ?? (baseUrl === DEFAULT_BASE_URL ? "automatic" : "caller");
  const anthropicVersion = opts.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
  // Every value this client sends besides the credential is scrubbed from the
  // upstream error body alongside the key.
  const { headers: extraHeaders, secrets: headerSecrets } = snapshotHeaders("anthropic", opts.headers, [
    "x-api-key",
    "authorization",
    "anthropic-version",
    "anthropic-beta",
    "content-type",
  ]);
  const betaHeaders = opts.anthropicBeta;
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const keepRaw = opts.keepRaw ?? false;
  validateAnthropicVersion(anthropicVersion);
  validateBetaHeaders(betaHeaders);

  const readApiKey = async (): Promise<string> => {
    if (opts.apiKey !== undefined) {
      const key =
        typeof opts.apiKey === "function" ? await opts.apiKey() : opts.apiKey;
      if (typeof key !== "string" || key.trim() === "") {
        throw new ConfigurationError({
          kind: "Configuration",
          subkind: "InvalidConfig",
          message: "anthropic(): apiKey resolver returned an empty string",
        });
      }
      return key;
    }
    return requireEnvironmentApiKey("anthropic", ["ANTHROPIC_API_KEY"]);
  };

  const resolveApiKey = async () => {
    return requestAuthorization(opts.authorize ?? staticRequestAuthorizer({ type: 'api-key', header: 'x-api-key' }, readApiKey), baseUrl, headerSecrets);
  };
  const url = opts.nativeTransport === undefined ? `${baseUrl}/v1/messages` : nativeRequestUrl(baseUrl, opts.nativeTransport, opts.modelPathSegments ?? []);
  const countTokensUrl = `${baseUrl}/v1/messages/count_tokens`;

  // The transport receives an already-resolved per-request credential. Error
  // construction does not retain it.
  const profile: ProviderProfile = providerId === ANTHROPIC_MESSAGES_PROFILE.provider
    ? ANTHROPIC_MESSAGES_PROFILE
    : { ...ANTHROPIC_MESSAGES_PROFILE, provider: providerId };
  const messagesWireFor = (model: string): AnthropicMessagesWire | undefined =>
    typeof opts.messagesWire === "function" ? opts.messagesWire(model) : reviewedAnthropicMessagesWire(model, opts.messagesWire);
  // A compiled client's guard already holds its deployment's input authority.
  const declared = declaredInputModalities(opts.inputModalities, "anthropic()");
  const inputPolicy: InputModalityPolicy | undefined = requestGuard !== undefined ? undefined : {
    providerId: "anthropic",
    providerDialectId: "anthropic.messages",
    ...(declared !== undefined ? { declared } : {}),
    unreviewed: "refuse",
    reviewedModel: reviewedAnthropicModel,
  };

  // The ChatRequest translator builds the body itself, so its input is read
  // off the body it sends, provider options included, and refused as the
  // Chat lane refuses what its wire cannot carry.
  function refuseUnsupportedNativeInput(body: AnthropicMessagesBody, request: ChatRequest): void {
    const issues = inputPolicy === undefined ? [] : anthropicBodyInputIssues(body, request, inputPolicy);
    if (issues.length === 0) return;
    const error = new FidelityError(issues, "request");
    throw new ConfigurationError({ kind: "Configuration", subkind: "UnsupportedRequest", message: `anthropic: ${error.message}`, cause: error });
  }

  // A host that addresses the model by path takes the version in the body.
  const envelope = opts.nativeTransport?.messagesEnvelope;
  if (envelope !== undefined) validateAnthropicVersion(envelope.anthropicVersion);
  const betasInBody = envelope?.betas === 'body';
  const framing: StreamFraming = envelope?.streamFraming ?? 'sse';
  const enveloped = (body: unknown, betas: readonly string[]): unknown => {
    if (envelope === undefined || !isRecord(body)) return body;
    const { model: _model, anthropic_version: _version, stream, anthropic_beta: _betas, ...rest } = body;
    return {
      anthropic_version: envelope.anthropicVersion,
      ...rest,
      ...(envelope.stream === 'path' || stream === undefined ? {} : { stream }),
      ...(betasInBody && betas.length > 0 ? { anthropic_beta: betas } : {}),
    };
  };
  const requestBetaList = (requestBetas?: readonly string[]): string[] => [...new Set([...(betaHeaders ?? []), ...(requestBetas ?? [])])];
  // Betas the host's envelope says it answers with a 400: unsupported here, so a
  // Group routes the request to a member that takes them.
  const refusedBetas: readonly string[] = envelope?.refusedBetas ?? [];
  const refusedBetaIssues = (betas: readonly string[]): FidelityIssue[] => betas
    .filter((beta) => refusedBetas.includes(beta))
    .map((beta) => ({ path: '$.headers.anthropic-beta', feature: `anthropic-beta ${beta} on ${providerId}`, fidelity: 'unsupported' as const }));
  const requestedBetas = (request: CanonicalResponseRequest): readonly string[] =>
    requestBetaList(compiledAnthropicRequestHeaders(request)?.betas ?? request.providerOptions?.anthropic?.betas);

  function makeHeaders(
    requestBetas?: readonly string[],
    requestVersion?: string,
  ): Record<string, string> {
    const betas = requestBetaList(requestBetas);
    const headers: Record<string, string> = { ...extraHeaders };
    headers["x-api-key"] = 'router-owned-authorization';
    if (envelope === undefined) headers["anthropic-version"] = requestVersion ?? anthropicVersion;
    headers["Content-Type"] = "application/json";
    if (betas.length > 0 && !betasInBody) headers["anthropic-beta"] = betas.join(",");
    return headers;
  }

  async function postWithTransportClassification(
    apiKey: RequestAuthorization,
    body: unknown,
    request: Pick<ChatRequest, "model">,
    ctx: RequestContext,
    requestBetas?: readonly string[],
    requestVersion?: string,
    target: string = opts.nativeTransport === undefined ? url : nativeRequestUrl(baseUrl, opts.nativeTransport, opts.modelPathSegments ?? [], (body as { stream?: boolean }).stream === true),
  ): Promise<Response> {
    const refused = refusedBetaIssues(requestBetaList(requestBetas));
    if (refused.length > 0) throw new FidelityError(refused, 'request');
    const headers = makeHeaders(requestBetas, requestVersion);
    // As Bedrock's published raw stream request does: the outer type is always event-stream.
    if (framing === 'aws-event-stream' && (body as { stream?: boolean }).stream === true) headers["Accept"] = "application/vnd.amazon.eventstream";
    body = enveloped(body, requestBetaList(requestBetas));
    const serializedBody = JSON.stringify(body);
    let rejectedResponse: Response | undefined;
    let invariantViolation: ConfigurationError | undefined;
    let authorizationFailure: unknown;

    // The official SDK is transport machinery only. Its fetch seam verifies
    // the SDK request, then dispatches the compiled URL, bytes, headers,
    // signal, and redirect policy exactly once.
    const sdkFetch: NonNullable<AnthropicSdkClientOptions["fetch"]> = async (
      input,
      init,
    ) => {
      const sdkUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const sdkHeaders = new Headers(init?.headers);
      const constructedCorrectly =
        sdkUrl === target &&
        init?.method?.toUpperCase() === "POST" &&
        init?.body === serializedBody &&
        Object.entries(headers).every(
          ([name, value]) => sdkHeaders.get(name) === value,
        ) &&
        sdkHeaders.get("authorization") === null;
      if (!constructedCorrectly) {
        invariantViolation = new ConfigurationError({
          kind: "Configuration",
          subkind: "InvalidConfig",
          message: "anthropic: SDK transport violated the compiled request boundary",
        });
        throw invariantViolation;
      }

      // Workerd does not implement `redirect: "error"`. `manual` still
      // prevents an automatic redirect; the normal non-2xx path classifies it.
      const { 'x-api-key': _sdkAuthorization, ...unsignedHeaders } = headers;
      const authorizedHeaders = await apiKey.headers({ method: 'POST', url: target, headers: unsignedHeaders, body: serializedBody }, ctx.signal)
        .catch((error: unknown) => { authorizationFailure = error; throw error; });
      throwIfRequestEnded(ctx);
      const response = await fetchImpl(target, {
        method: "POST",
        headers: authorizedHeaders,
        body: serializedBody,
        signal: ctx.signal,
        redirect: "manual",
      });
      if (!response.ok) rejectedResponse = response.clone();
      return response;
    };

    // The client is deliberately per request: it carries the credential this
    // request resolved and a fetch seam closed over this request's bytes, so a
    // shared instance would outlive both.
    const sdk = new Anthropic({
      apiKey: 'router-owned-authorization',
      authToken: null,
      credentials: null,
      config: null,
      profile: null,
      webhookKey: null,
      baseURL: baseUrl,
      maxRetries: 0,
      logLevel: "off",
      middleware: [],
      fetch: sdkFetch,
      // Cloudflare Workers expose browser-like globals. The adapter still owns
      // the final request and never forwards the SDK's browser-access header.
      dangerouslyAllowBrowser: true,
    });
    try {
      ctx.signal.throwIfAborted();
      return await sdk
        .post<unknown>(target, {
          body,
          headers,
          maxRetries: 0,
        })
        .asResponse();
    } catch (error) {
      if (invariantViolation !== undefined) throw invariantViolation;
      if (authorizationFailure !== undefined && !ctx.signal.aborted) throw authorizationFailure;
      if (rejectedResponse !== undefined) return rejectedResponse;
      const subkind: NetworkErrorSubkind =
        anthropicNetworkSubkind(error, ctx.signal);
      throw new NetworkError({
        kind: "Network",
        subkind,
        provider: "anthropic",
        model: request.model,
        message:
          subkind === "Abort"
            ? "anthropic: request aborted"
            : isTestNetworkEgressGuard(error)
              ? "anthropic: blocked live network egress during tests"
              : "anthropic: network request failed",
      });
    }
  }

  // The single resolution point for a streaming request. Resolving
  // inside the generator keeps the credential lazy (nothing is fetched until
  // the caller iterates), while resolving it ONCE — here, not again in the
  // helper's error path — guarantees the key we present is the key we scrub.
  async function* streamWithResolvedCredential(
    request: ChatRequest,
    ctx: ChatRequestContext,
  ): AsyncIterable<ChatDelta> {
    // Request conversion is a pure, credential-free admission boundary.  Keep
    // it before resolution so an unsupported or lossy stream request cannot
    // observe a deployment credential.
    const merged = mergeDefaults(request, opts.defaultArgs);
    const { body: admittedBody, fidelity } = await flatBody(merged, ctx);
    const body: AnthropicMessagesBody = { ...admittedBody, stream: true };
    refuseUnsupportedNativeInput(body, merged);
    if (body["mcp_servers"] !== undefined) {
      throw new ConfigurationError({
        kind: "Configuration",
        subkind: "InvalidConfig",
        message: "anthropic: streamed mcp_servers are not supported by this adapter",
      });
    }
    const apiKey = await resolveApiKey();
    let reported = false;
    for await (const delta of anthropicStream(
      request,
      ctx,
      postWithTransportClassification,
      opts.metadataNamespace,
      apiKey,
      body,
      framing,
    )) {
      yield reported || fidelity === undefined ? delta : { ...delta, fidelity };
      reported = true;
    }
  }

  // The legacy Chat response shape remains unchanged. Thinking admission and
  // its wire rewrite use the same reviewed model record as canonical calls.
  async function flatBody(request: ChatRequest, ctx: ChatRequestContext) {
    const wire = messagesWireFor(request.model);
    const body = withResolvedMaximum(toNative(request, wire), request, opts.maxOutputTokens);
    if (request.reasoning?.mode !== 'adaptive' || wire?.adaptiveThinking === 'accepted') return { body };
    // The legacy translator has already applied defaults and both native
    // option layers. Admit the controls that will actually reach the wire.
    const nativeChoice = body.tool_choice === undefined ? undefined : decodeAnthropicRequest(body).request.toolChoice;
    const decoded = decodeChatSdkRequest({ ...request, ...(nativeChoice === undefined ? {} : { toolChoice: nativeChoice }) });
    const { max_tokens: _maximum, tool_choice: _choice, ...residual } = decoded.providerOptions?.other?.['anthropic'] ?? {};
    const canonical: CanonicalResponseRequest = {
      ...decoded,
      maxOutputTokens: body.max_tokens,
      ...(decoded.providerOptions?.other?.['anthropic'] === undefined ? {} : {
        providerOptions: { ...decoded.providerOptions, other: { ...decoded.providerOptions.other, anthropic: residual } },
      }),
    };
    try {
      const policy = ctx.fidelity ?? 'best_effort';
      const scoped = scopeChatRequest(canonical, profile, policy);
      const admitted = admitProviderRequest({ name: providerId, profile, analyzeRequest: (value, policy) => analyzeAnthropicRequest(value, profile, policy, wire, thinkingOrigin) }, scoped.request, policy);
      const selected = scoped.issues.length === 0 ? admitted : { ...admitted, issues: [...(admitted.issues ?? []), ...scoped.issues] };
      let fidelity;
      try { fidelity = await whileActive(ctx.signal, () => ctx.admitFidelity?.(selected), () => cancelledRequest(providerId, request.model, ctx.signal)) ?? selected; }
      catch (error) {
        if (ctx.signal.aborted) throw cancelledRequest(providerId, request.model, ctx.signal);
        throw new FidelityAdmissionVeto(error);
      }
      const rewritten = encodeAnthropicRequest(scoped.request, providerEgressContext(profile, url, undefined, fidelity, opts.maxOutputTokens), wire, thinkingOrigin);
      const { thinking: _thinking, output_config: originalOutput, ...rest } = body;
      const { effort: _effort, ...output } = isRecord(originalOutput) ? originalOutput : {};
      const outputConfig = { ...output, ...(isRecord(rewritten['output_config']) ? rewritten['output_config'] : {}) };
      return { body: { ...rest, ...(rewritten['thinking'] !== undefined ? { thinking: rewritten['thinking'] } : {}), ...(Object.keys(outputConfig).length > 0 ? { output_config: outputConfig } : {}) } as AnthropicMessagesBody, fidelity };
    } catch (error) {
      if (error instanceof FidelityError) throw new ConfigurationError({ kind: 'Configuration', subkind: 'UnsupportedRequest', message: `anthropic: ${error.message}`, cause: error });
      throw error;
    }
  }

  // The checks and wire choice postCanonical and countInputTokens share;
  // preservation is read from the caller's request, before any defaults.
  function preparedRequest(request: CanonicalResponseRequest, ctx: CanonicalRequestContext, unmerged: CanonicalResponseRequest) {
    const preservation = nativeRequestPreservation(request);
    if (preservation !== undefined) {
      assertNativeRequestPreservationPermit(request, ctx.nativeRequestPreservationPermit, COMPILED_ANTHROPIC_ASSOCIATION);
    }
    const merged = mergeCanonicalDefaults(unmerged, opts.defaultArgs);
    requestGuard?.(merged);
    if (inputPolicy !== undefined) refuseUnsupportedInput(merged, inputPolicy);
    const nativeHeaders = preservation === undefined ? undefined : compiledAnthropicRequestHeaders(merged);
    return { preservation, merged, nativeHeaders, messagesWire: messagesWireFor(merged.model) };
  }

  // A preserved native request is rehydrated as sent, less any stop sequences
  // the engine applies itself; any other is encoded.
  function messagesRequestBody(
    { preservation, merged, messagesWire }: ReturnType<typeof preparedRequest>,
    ctx: CanonicalRequestContext,
    purpose: 'generate' | 'count' = 'generate',
  ): { readonly native: boolean; readonly body: Record<string, unknown> } {
    if (preservation !== undefined) {
      const body = rehydrateCompiledAnthropicRequest(merged, COMPILED_ANTHROPIC_ASSOCIATION, merged.model, opts.maxOutputTokens, messagesWire, thinkingOrigin, ctx.secrets, purpose);
      if (ctx.stopSequencesEmulated !== true) return { native: true, body };
      const { stop_sequences: _emulated, ...rest } = body;
      return { native: true, body: rest };
    }
    return { native: false, body: encodeAnthropicRequest(
      withCacheBreakpoints(merged, ctx, promptCachePlacement),
      providerEgressContext(profile, url, ctx.secrets, ctx.fidelity, opts.maxOutputTokens),
      messagesWire,
      thinkingOrigin,
      purpose,
    ) };
  }

  async function postCanonical(
    request: CanonicalResponseRequest,
    ctx: CanonicalRequestContext,
    streaming: boolean,
  ) {
    const prepared = preparedRequest(request, ctx, streaming ? { ...request, stream: true } : request);
    const { merged, nativeHeaders, preservation } = prepared;
    const body = encodingProviderRequest(() => {
      const { native, body: encoded } = messagesRequestBody(prepared, ctx);
      return native || streaming ? encoded : { ...encoded, stream: false };
    });
    const apiKey = await resolveApiKey();
    const res = await postWithTransportClassification(
      apiKey,
      body,
      request,
      ctx,
      withAnthropicFilesApiBeta(merged, nativeHeaders?.betas ?? merged.providerOptions?.anthropic?.betas),
      nativeHeaders?.version,
    );
    if (!res.ok) throw await anthropicHttpError(res, request.model, apiKey.secrets);
    return { res, apiKey, merged, preservation };
  }

  async function invoke(
    request: CanonicalResponseRequest,
    ctx: CanonicalRequestContext,
  ): Promise<ModelInvocationResult> {
    const { res, apiKey } = await postCanonical(request, ctx, false);
    const raw = await parseProviderJsonResponse(
      res,
      "anthropic",
      request.model,
      ctx.signal,
    );
    ctx.captureRaw?.(redactSecretsInValue(raw, apiKey.secrets));
    try {
      return redactSecretsInInvocation(decodeAnthropicResponse(
        raw,
        providerIngressContext(profile, request.model, anthropicCustomToolNames(request)),
        thinkingOrigin,
        { retainSearch: requestGuard !== undefined, translateWebSearch: translatesAnthropicWebSearch(request, ctx.fidelity.policy) },
      ), apiKey.secrets);
    } catch (error) {
      throw malformedCanonicalResponse(request.model, error);
    }
  }

  async function* streamEvents(
    request: CanonicalResponseRequest,
    ctx: CanonicalRequestContext,
  ): AsyncIterable<ModelStreamEvent> {
    const { res, apiKey, merged, preservation } = await postCanonical(request, ctx, true);
    if (res.body === null)
      throw new NetworkError({
        kind: "Network",
        subkind: "Other",
        provider: "anthropic",
        model: request.model,
        message: "anthropic: streaming response has no body",
      });
    const decoder = createAnthropicStreamDecoder(
      providerIngressContext(profile, request.model, anthropicCustomToolNames(request)),
      thinkingOrigin,
      {
        host: streamHost,
        retainSearch: requestGuard !== undefined, translateWebSearch: translatesAnthropicWebSearch(request, ctx.fidelity.policy),
        ...(ctx.observeUsage === undefined ? {} : { onUsage: ctx.observeUsage }),
      },
    );
    const exhaustNativeTransport = preservation !== undefined && compiledAnthropicFallbackIntent(merged, COMPILED_ANTHROPIC_ASSOCIATION) !== undefined;
    let stopped = false;
    for await (const event of safeAnthropicSse(res.body, request.model, ctx, framing)) {
      if (ctx.signal.aborted)
        throw new NetworkError({
          kind: "Network",
          subkind: networkErrorSubkind(ctx.signal.reason, ctx.signal),
          provider: "anthropic",
          model: request.model,
          message: "anthropic stream aborted",
        });
      let raw: unknown;
      try {
        raw = JSON.parse(event.data);
      } catch {
        throw new ProviderError({
          kind: "Provider",
          subkind: "ServerError",
          provider: "anthropic",
          model: request.model,
          invalidResponse: true,
          clientSafeDetail: "malformed JSON in SSE data",
          message:
            "anthropic stream: upstream returned malformed JSON in SSE data",
        });
      }
      if (stopped) {
        try {
          validateAnthropicStreamEvent(event.event, raw);
          if (!isRecord(raw) || raw['type'] !== 'ping') throw new TypeError('Anthropic semantic stream event arrived after message_stop');
        } catch (error) {
          throw malformedCanonicalResponse(request.model, error);
        }
        ctx.captureRawEvent?.(redactSecretsInValue(raw, apiKey.secrets));
        continue;
      }
      // A documented terminal credential event can arrive before
      // message_start. Classify only the two credential categories before the
      // lifecycle decoder requires message state; other terminal events keep
      // their established canonical decoder handling.
      const streamError = isErrorPayload(raw)
        ? anthropicStreamError(request.model, raw)
        : undefined;
      if (
        streamError?.data.subkind === "Authentication" ||
        streamError?.data.subkind === "PermissionDenied"
      )
        throw streamError;
      ctx.captureRawEvent?.(redactSecretsInValue(raw, apiKey.secrets));
      try {
        for (const decoded of decoder.decode(event.event, raw)) yield redactSecretsInStreamEvent(decoded, apiKey.secrets);
      } catch (error) {
        throw malformedCanonicalResponse(request.model, error);
      }
      if (
        event.event === "message_stop" ||
        isMessageStopPayload(raw) ||
        event.event === "error" ||
        isErrorPayload(raw)
      ) {
        stopped = true;
        // Owned native continuation is released only after the transport has
        // exhausted. The ordinary SDK lane keeps its message_stop boundary.
        if (!exhaustNativeTransport) break;
      }
    }
    if (ctx.signal.aborted)
      throw new NetworkError({
        kind: "Network",
        subkind: networkErrorSubkind(ctx.signal.reason, ctx.signal),
        provider: "anthropic",
        model: request.model,
        message: "anthropic stream aborted",
      });
    if (!stopped)
      throw new NetworkError({
        kind: "Network",
        subkind: "Other",
        provider: "anthropic",
        model: request.model,
        message:
          "anthropic stream: connection closed before message_stop event",
      });
    try {
      for (const decoded of decoder.finish()) yield redactSecretsInStreamEvent(decoded, apiKey.secrets);
    } catch (error) {
      throw malformedCanonicalResponse(request.model, error);
    }
  }

  // count_tokens takes the Messages body minus its generation controls, and
  // refuses any field it does not know.
  async function countInputTokens(
    request: CanonicalResponseRequest,
    ctx: CanonicalRequestContext,
  ): Promise<number> {
    const prepared = preparedRequest(request, ctx, request);
    const { merged, nativeHeaders } = prepared;
    const messagesBody: Record<string, unknown> = encodingProviderRequest(() => messagesRequestBody(prepared, ctx, 'count').body);
    const body = Object.fromEntries(
      Object.entries(messagesBody).filter(([key]) => COUNT_TOKENS_FIELDS.has(key)),
    );
    const apiKey = await resolveApiKey();
    const res = await postWithTransportClassification(
      apiKey,
      body,
      request,
      ctx,
      withAnthropicFilesApiBeta(merged, nativeHeaders?.betas ?? merged.providerOptions?.anthropic?.betas),
      nativeHeaders?.version,
      countTokensUrl,
    );
    if (!res.ok) throw await anthropicHttpError(res, request.model, apiKey.secrets);
    const raw = await parseProviderJsonResponse(res, "anthropic", request.model, ctx.signal);
    const inputTokens = (raw as { input_tokens?: unknown } | null)?.input_tokens;
    if (typeof inputTokens !== "number" || !Number.isSafeInteger(inputTokens) || inputTokens < 0) {
      throw new ProviderError({
        kind: "Provider",
        subkind: "ServerError",
        provider: "anthropic",
        model: request.model,
        invalidResponse: true,
        message: "anthropic: count_tokens response has no input_tokens",
      });
    }
    return inputTokens;
  }

  return defineProvider({
    name: providerId,
    capabilities: ANTHROPIC_CAPABILITIES,
    profile,
    analyzeRequest(request: CanonicalResponseRequest, policy?: FidelityPolicy) {
      const merged = mergeCanonicalDefaults(request, opts.defaultArgs);
      const analysis = withInputModalityIssues(analyzeAnthropicRequest(merged, profile, policy, messagesWireFor(merged.model), thinkingOrigin), merged, inputPolicy);
      const refused = refusedBetas.length === 0 ? [] : refusedBetaIssues(requestedBetas(merged));
      return refused.length === 0 ? analysis : { ...analysis, ...mergeFidelityReports(analysis, fidelityReport(refused, analysis.policy)) };
    },
    applyCacheBreakpoints(req: ChatRequest): ChatRequest {
      return applyAnthropicCacheBreakpoints(req);
    },
    ...(opts.nativeTransport === undefined ? { countInputTokens } : {}),
    async chat(
      request: ChatRequest,
      ctx: ChatRequestContext,
    ): Promise<ChatResponse> {
      const merged = mergeDefaults(request, opts.defaultArgs);
      const { body: admittedBody, fidelity } = await flatBody(merged, ctx);
      const body: AnthropicMessagesBody = {
        ...admittedBody,
        stream: false,
      };
      refuseUnsupportedNativeInput(body, merged);
      // ONE resolution per request. The same value is transmitted and
      // then scrubbed from the upstream's error prose; re-resolving here would
      // scrub a credential we never sent (rotating/leased tokens).
      const apiKey = await resolveApiKey();
      const res = await postWithTransportClassification(
        apiKey,
        body,
        request,
        ctx,
      );
      if (!res.ok) throw await anthropicHttpError(res, request.model, apiKey.secrets);
      const raw = await parseProviderJsonResponse(
        res,
        "anthropic",
        request.model,
        ctx.signal,
      );
      if (isRecord(raw) && isSchemaFailure(raw["stop_reason"])) throw discardedTurn(request.model);
      try {
        if (isRecord(raw) && raw["stop_reason"] === "pause_turn") {
          throw new TypeError(
            "legacy Anthropic chat cannot preserve pause_turn continuation state",
          );
        }
        const native: AnthropicMessagesResponse = narrowAnthropicResponse(raw);
        const response = fromNative(native, providerId, keepRaw);
        // Outbound metadata lane: capture stop_reason + the real stop_sequence off
        // the VERBATIM body (the only place stop_sequence survives — the narrow
        // drops it) into the configured namespace. Independent of keepRaw.
        // `unwrapStructuredOutput` spreads `...response`, so it preserves this.
        const providerMetadata =
          opts.metadataNamespace !== undefined
            ? extractProviderMetadata(raw, opts.metadataNamespace)
            : undefined;
        const withMeta =
          providerMetadata !== undefined
            ? { ...response, providerMetadata: redactSecretsInValue(providerMetadata, apiKey.secrets) as typeof providerMetadata }
            : response;
        return unwrapStructuredOutput(request, { ...withMeta, ...(fidelity !== undefined ? { fidelity } : {}), ...(keepRaw ? { raw: redactSecretsInValue(response.raw, apiKey.secrets) } : {}) });
      } catch (_error) {
        // Every conversion after a successful HTTP response is part of
        // validating that upstream response, including empty content and a
        // missing forced structured-output tool call. Keep those failures on
        // the same retryable invalid-response path as malformed wire shapes.
        throw new ProviderError({
          kind: "Provider",
          subkind: "ServerError",
          provider: "anthropic",
          model: request.model,
          invalidResponse: true,
          clientSafeDetail: "malformed provider response shape",
          message: "anthropic: provider returned a malformed response",
        });
      }
    },
    stream(
      request: ChatRequest,
      ctx: ChatRequestContext,
    ): AsyncIterable<ChatDelta> {
      return streamWithResolvedCredential(request, ctx);
    },
    invoke,
    streamEvents,
  });
}

function providerIngressContext(
  profile: ProviderProfile,
  requestModel: string,
  customToolNames: ReadonlySet<string>,
): ProviderIngressContext {
  const ids = createCanonicalIdGenerator();
  let responseId: string | undefined;
  return {
    profile,
    requestModel,
    customToolNames,
    publicResponseIdFor() {
      responseId ??= ids.next("response");
      return responseId;
    },
  };
}

// Anthropic caches only at explicit breakpoints. A client dialect other than
// Messages has nowhere to carry one, so without these every turn from a Chat
// or Responses caller bills as uncached input. They exist only on this wire
// body: nothing stored for later turns carries them, and nothing is lost.
// Either the call or the client can leave placement to the caller.
function withCacheBreakpoints(
  request: CanonicalResponseRequest,
  ctx: CanonicalRequestContext,
  clientPlacement: "automatic" | "caller",
): CanonicalResponseRequest {
  return ctx.promptCachePlacement === "caller" || clientPlacement === "caller"
    ? request
    : synthesizeAnthropicCacheBreakpoints(request);
}

function mergeCanonicalDefaults(
  request: CanonicalResponseRequest,
  defaults: AnthropicOptions["defaultArgs"],
): CanonicalResponseRequest {
  if (defaults === undefined) return request;
  const value = canonicalJson(defaults) as JsonObject;
  return {
    ...request,
    extensions: {
      ...request.extensions,
      "anthropic.messages": {
        ...value,
        ...request.extensions?.["anthropic.messages"],
      },
    },
  };
}

function malformedCanonicalResponse(
  model: string,
  error: unknown,
): ProviderError {
  return new ProviderError({
    kind: "Provider",
    subkind: "ServerError",
    provider: "anthropic",
    model,
    invalidResponse: true,
    clientSafeDetail: "malformed canonical provider response shape",
    message: `anthropic: provider returned a malformed canonical response (${canonicalResponseFault(error)})`,
  });
}

function requireEnvironmentApiKey(
  provider: string,
  names: ReadonlyArray<string>,
): string {
  for (const name of names) {
    const value = readEnvironmentVariable(name);
    if (value !== undefined && value.trim() !== "") return value;
  }
  throw new ConfigurationError({
    kind: "Configuration",
    subkind: "InvalidConfig",
    message: `${provider}(): apiKey is required; pass apiKey or set ${names.join(" or ")}`,
  });
}

function validateBetaHeaders(betas: readonly string[] | undefined): void {
  if (betas?.some((beta) => !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(beta))) {
    throw new ConfigurationError({
      kind: "Configuration",
      subkind: "InvalidConfig",
      message: "anthropic(): beta header values must be valid HTTP tokens",
    });
  }
}

function validateAnthropicVersion(anthropicVersion: string): void {
  try {
    if (anthropicVersion.trim() === "") {
      throw new TypeError("empty anthropic-version");
    }
    new Headers().set("anthropic-version", anthropicVersion);
  } catch {
    throw new ConfigurationError({
      kind: "Configuration",
      subkind: "InvalidConfig",
      message: "anthropic(): headers must be valid HTTP headers",
    });
  }
}

function isTestNetworkEgressGuard(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (current.name === "TestNetworkEgressError") return true;
    const cause = (current as Error & { readonly cause?: unknown }).cause;
    if (cause === current) break;
    current = cause;
  }
  return false;
}

function readEnvironmentVariable(name: string): string | undefined {
  const runtime = globalThis as typeof globalThis & {
    readonly process?: {
      readonly env?: Readonly<Record<string, string | undefined>>;
    };
  };
  return runtime.process?.env?.[name];
}

// Marked invalid so that no route retries a turn that was billed and can fail the same way again.
function discardedTurn(model: string): ProviderError {
  return new ProviderError({
    kind: "Provider",
    subkind: "ServerError",
    provider: "anthropic",
    model,
    invalidResponse: true,
    clientSafeDetail: "schema_enforcement_failed: the output never matched the request's schema, so the whole turn must be discarded",
    message: "anthropic: the turn ended with schema_enforcement_failed and must be discarded",
  });
}

async function* anthropicStream(
  request: ChatRequest,
  ctx: RequestContext,
  postFn: (
    apiKey: RequestAuthorization,
    body: unknown,
    request: ChatRequest,
    ctx: RequestContext,
  ) => Promise<Response>,
  metadataNamespace: string | undefined,
  // The exact credential selected for this request; it is never retained by
  // the error path or resolved again.
  apiKey: RequestAuthorization,
  body: AnthropicMessagesBody,
  framing: StreamFraming,
): AsyncIterable<ChatDelta> {
  const res = await postFn(apiKey, body, request, ctx);
  if (!res.ok) throw await anthropicHttpError(res, request.model, apiKey.secrets);
  if (res.body === null) {
    throw new NetworkError({
      kind: "Network",
      subkind: "Other",
      provider: "anthropic",
      model: request.model,
      message: "anthropic: streaming response has no body",
    });
  }

  const state = anthropicChunkExtractor.newState();
  let sawMessageStop = false;
  const pendingTerminalDeltas: ChatDelta[] = [];
  for await (const sseEvent of safeAnthropicSse(res.body, request.model, ctx, framing)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(sseEvent.data);
    } catch {
      throw new ProviderError({
        kind: "Provider",
        subkind: "ServerError",
        provider: "anthropic",
        model: request.model,
        invalidResponse: true,
        // A parser error can quote provider-controlled bytes, so publish only
        // a router-authored classification.
        clientSafeDetail: "malformed JSON in SSE data",
        message:
          "anthropic stream: upstream returned malformed JSON in SSE data",
      });
    }
    try {
      validateAnthropicStreamEvent(sseEvent.event, parsed);
      if (
        isRecord(parsed) &&
        parsed["type"] === "content_block_delta" &&
        isRecord(parsed["delta"]) &&
        parsed["delta"]["type"] === "citations_delta"
      ) {
        throw new TypeError("legacy Anthropic stream cannot preserve citation deltas");
      }
      if (
        isRecord(parsed) &&
        parsed["type"] === "content_block_start" &&
        isRecord(parsed["content_block"]) &&
        parsed["content_block"]["type"] === "redacted_thinking"
      ) {
        throw new TypeError("legacy Anthropic stream cannot preserve redacted thinking");
      }
      if (
        isRecord(parsed) &&
        parsed["type"] === "message_delta" &&
        isRecord(parsed["delta"]) &&
        parsed["delta"]["stop_reason"] === "pause_turn"
      ) {
        throw new TypeError("legacy Anthropic stream cannot preserve pause_turn continuation state");
      }
    } catch {
      throw new ProviderError({
        kind: "Provider",
        subkind: "ServerError",
        provider: "anthropic",
        model: request.model,
        invalidResponse: true,
        clientSafeDetail: "malformed or unsupported provider stream event",
        message: "anthropic stream: provider returned an invalid event",
      });
    }
    if (isErrorPayload(parsed)) throw anthropicStreamError(request.model, parsed);
    let deltas: ReadonlyArray<ChatDelta>;
    try {
      deltas = anthropicChunkExtractor.extract(
        { event: sseEvent.event, data: parsed },
        state,
      );
    } catch {
      throw new ProviderError({
        kind: "Provider",
        subkind: "ServerError",
        provider: "anthropic",
        model: request.model,
        invalidResponse: true,
        clientSafeDetail: "malformed provider stream event",
        message: "anthropic stream: provider returned a malformed event",
      });
    }
    if (isSchemaFailure(state.terminalStopReason)) throw discardedTurn(request.model);
    for (const delta of deltas) {
      const out = rekeyMetadataLane(delta, metadataNamespace);
        if (out !== undefined) {
          if (isRecord(parsed) && parsed["type"] === "message_delta") {
            pendingTerminalDeltas.push(out);
          } else {
            yield out;
          }
        }
    }
    if (sseEvent.event === "message_stop" || isMessageStopPayload(parsed)) {
      sawMessageStop = true;
        break;
    }
  }
  for (const delta of anthropicChunkExtractor.finalize(state)) {
    const out = rekeyMetadataLane(delta, metadataNamespace);
    if (out !== undefined) yield out;
  }
  if (!sawMessageStop) {
    throw new NetworkError({
      kind: "Network",
      subkind: "Other",
      provider: "anthropic",
      model: request.model,
      message: "anthropic stream: connection closed before message_stop event",
    });
  }
  for (const delta of pendingTerminalDeltas) yield delta;
}

function anthropicStreamError(
  model: string,
  payload: Record<string, unknown>,
): ProviderError {
  const rawError = isRecord(payload["error"]) ? payload["error"] : undefined;
  const errorType = knownAnthropicErrorType(rawError?.["type"]);
  const message = typeof rawError?.["message"] === "string" ? rawError["message"] : "";
  return new ProviderError({
    kind: "Provider",
    subkind:
      errorType === undefined
        ? "ServerError"
        : classifyHttpStatus(0, message, errorType),
    provider: "anthropic",
    model,
    clientSafeDetail: "provider emitted a terminal stream error",
    message: "anthropic stream: upstream sent an error event",
    ...(errorType !== undefined ? { providerType: errorType } : {}),
  });
}

function anthropicNetworkSubkind(error: unknown, signal: AbortSignal): NetworkErrorSubkind {
  if (!signal.aborted && error instanceof Anthropic.APIConnectionTimeoutError) return 'Timeout';
  return networkErrorSubkind(error, signal);
}

type StreamFraming = 'sse' | 'aws-event-stream';

async function* safeAnthropicSse(
  body: ReadableStream<Uint8Array>,
  model: string,
  ctx: RequestContext,
  framing: StreamFraming,
): AsyncIterable<SseEvent> {
  const iterator = (framing === 'aws-event-stream' ? awsEventStreamSse(body) : parseSse(body))[Symbol.asyncIterator]();
  try {
    while (true) {
      let result: IteratorResult<SseEvent>;
      try {
        result = await iterator.next();
      } catch (error) {
        if (error instanceof AwsEventStreamError || error instanceof BedrockEventStreamError) {
          throw new ProviderError({
            kind: "Provider",
            subkind: "ServerError",
            provider: "anthropic",
            model,
            invalidResponse: true,
            clientSafeDetail: "streaming response was not a valid event stream",
            message: "anthropic: provider returned a malformed streaming response",
          });
        }
        if (error instanceof AnthropicSseDecodingError) {
          throw new ProviderError({
            kind: "Provider",
            subkind: "ServerError",
            provider: "anthropic",
            model,
            invalidResponse: true,
            clientSafeDetail: "streaming response was not valid UTF-8",
            message: "anthropic: provider returned a malformed streaming response",
          });
        }
        const subkind: NetworkErrorSubkind =
          anthropicNetworkSubkind(error, ctx.signal);
        throw new NetworkError({
          kind: "Network",
          subkind,
          provider: "anthropic",
          model,
          message:
            subkind === "Abort"
              ? "anthropic: streaming response read aborted"
              : "anthropic: streaming response read failed",
        });
      }
      if (result.done) return;
      yield result.value;
    }
  } finally {
    try {
      await iterator.return?.();
    } catch {
      // Do not disclose provider-controlled cleanup failures.
    }
  }
}

// Anthropic doesn't have OpenAI's strict-mode `response_format: json_schema`.
// Instead, structured output goes through tool-use: the translator
// synthesizes a single tool with the user's schema as input_schema and
// forces tool_choice to that tool. After the response lands, we unwrap
// the tool_use call's input back into `ChatResponse.text` so the caller
// (typically `structured()`) sees the canonical JSON-in-text shape it
// expects. Finish reason gets normalized to 'stop' — from the caller's
// perspective the model successfully completed; the tool-use plumbing
// is an implementation detail.
function unwrapStructuredOutput(
  request: ChatRequest,
  response: ChatResponse,
): ChatResponse {
  const synthName = structuredOutputToolName(request);
  if (synthName === undefined) return response;
  const matched =
    response.toolCalls.find((c) => c.name === synthName) ??
    response.toolCalls[0];
  if (matched === undefined) {
    // With forced tool_choice the model SHOULD have called the tool.
    // Missing it is upstream malformation — ServerError so the runner's
    // retry policy can engage. statusCode omitted (HTTP succeeded).
    throw new ProviderError({
      kind: "Provider",
      subkind: "ServerError",
      provider: "anthropic",
      model: request.model,
      message: `anthropic structured output: model did not invoke the synthetic tool "${synthName}"`,
    });
  }
  return {
    ...response,
    text: JSON.stringify(matched.arguments),
    toolCalls: [],
    finishReason: "stop",
  };
}

// Mechanism-A lane re-key (Option B, the stream mirror of the non-stream
// `extractProviderMetadata(raw, opts.metadataNamespace)`). The codec emits the
// streamed lane under its fixed provider-native 'anthropic' key; the CLIENT owns
// the route→namespace mapping, so it keys the bag by the configured
// `metadataNamespace` supplied by its composition caller.
// The lane is OPT-IN: with no namespace configured the lane delta is dropped, so
// stream behavior matches the non-stream path (no namespace → no
// providerMetadata). Dropping the WHOLE delta on opt-out is safe only because the
// codec emits the lane as a standalone (lane-only) delta — no content rides it, so
// nothing else is lost. Non-lane deltas pass through untouched.
function rekeyMetadataLane(
  delta: ChatDelta,
  namespace: string | undefined,
): ChatDelta | undefined {
  const bag = delta.providerMetadata?.["anthropic"];
  if (
    delta.providerMetadata === undefined ||
    bag === undefined ||
    namespace === "anthropic"
  )
    return delta;
  if (namespace === undefined) return undefined; // lane off → drop the (lane-only) delta
  return { ...delta, providerMetadata: { [namespace]: bag } };
}

function isMessageStopPayload(v: unknown): boolean {
  if (!isRecord(v)) return false;
  return v["type"] === "message_stop";
}

function isErrorPayload(v: unknown): v is Record<string, unknown> {
  if (!isRecord(v)) return false;
  return v["type"] === "error";
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// `toNative` defaults an unstated maximum to the flat constant the ports share.
// Overriding it here keeps that translator identical across languages.
function withResolvedMaximum(
  body: AnthropicMessagesBody,
  request: ChatRequest,
  ceiling: number | undefined,
): AnthropicMessagesBody {
  if (request.maxOutputTokens != null || statesNativeMaxTokens(request)) return body;
  const thinking = body.thinking;
  return {
    ...body,
    max_tokens: resolveAnthropicMaxOutputTokens({
      model: request.model,
      ...(thinking?.type === "enabled" ? { thinkingBudget: thinking.budget_tokens } : {}),
      ...(ceiling === undefined ? {} : { ceiling }),
    }),
  };
}

// `toNative` shallow-merges these two bags over the body it built, so a native
// `max_tokens` in either is a caller-stated maximum already sitting on the wire.
function statesNativeMaxTokens(request: ChatRequest): boolean {
  return [request.providerOptions?.["anthropic"], request.extra?.["anthropic"]].some(
    (bag) => bag?.["max_tokens"] !== undefined,
  );
}

function mergeDefaults(
  request: ChatRequest,
  defaults: AnthropicOptions["defaultArgs"],
): ChatRequest {
  if (defaults === undefined) return request;
  const existing = request.providerOptions?.["anthropic"] ?? {};
  const merged: Record<string, unknown> = { ...defaults, ...existing };
  const providerOptions: Record<string, Readonly<Record<string, unknown>>> = {
    ...(request.providerOptions ?? {}),
    anthropic: merged,
  };
  return { ...request, providerOptions };
}

// The upstream body rides on `upstream` for operator diagnosis, scrubbed of
// every value in `secrets` (the credential and static headers this client
// sent). `message` stays our own phrase.
async function anthropicHttpError(
  res: Response,
  model: string,
  secrets: ReadonlyArray<string | undefined>,
): Promise<ProviderError> {
  const { text, complete } = res.status === 404 ? await readNotFoundBody(res) : { text: await res.text().catch(() => ""), complete: true };
  let parsedMessage = text;
  let errorType: string | undefined;
  try {
    const body: unknown = text === "" ? undefined : JSON.parse(text);
    if (
      typeof body === "object" &&
      body !== null &&
      "error" in body &&
      typeof body.error === "object" &&
      body.error !== null
    ) {
      const errObj = body.error;
      if ("message" in errObj && typeof errObj.message === "string") {
        parsedMessage = errObj.message;
      }
      if ("type" in errObj) {
        errorType = knownAnthropicErrorType(errObj.type);
      }
    }
  } catch {
    // leave parsedMessage as raw text
  }
  const retryAfterMs = retryAfterMsOf(res);
  const subkind = isRetainedRedirect(res.status) ? "ServerError" : classifyHttpStatus(res.status, parsedMessage, errorType);
  const data: ProviderErrorData = {
    kind: "Provider",
    subkind,
    provider: "anthropic",
    model,
    statusCode: res.status,
    clientSafeDetail: `provider returned HTTP ${res.status}`,
    message: "anthropic: provider request failed",
    ...(complete ? { upstream: upstreamErrorBody(res.status, text, secrets, model) } : {}),
    ...(errorType !== undefined ? { providerType: errorType } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
  return new ProviderError(redactSecretsInProviderError(data, secrets));
}

// The classification an in-band `error` event carries: the subkind its
// `error.type` documents (the same table the HTTP error path uses) and the
// type itself as the one client-safe detail. Exported for the canonical path,
// where the event reaches core as data and a consumer that has no carrier for
// it classifies the failure after the fact (the engine's flat Chat projection).
export function classifyAnthropicErrorEvent(
  errorType: string | undefined,
  message: string,
): Pick<ProviderErrorData, "subkind" | "providerType" | "clientSafeDetail"> {
  const knownType = knownAnthropicErrorType(errorType);
  return {
    subkind:
      knownType === undefined
        ? "ServerError"
        : classifyHttpStatus(0, message, knownType),
    ...(errorType !== undefined ? { providerType: errorType } : {}),
    ...(knownType !== undefined ? { clientSafeDetail: knownType } : {}),
  };
}

// Anthropic's structured category is `error.type` (its envelope carries no
// separate `code`), lifted verbatim — never scraped from the message. It is the
// one part of the body a caller may see, and only when it is in the documented
// vocabulary: the detail is then one of our literals, not an upstream string.
// Anthropic's structured `error.type` is respected wherever it appears — an
// HTTP error body or an in-band stream error event — so both paths classify the
// same way. See https://docs.anthropic.com/en/api/errors.
function subkindForErrorType(
  errorType: string | undefined,
  message: string,
): ProviderErrorSubkind | undefined {
  switch (errorType) {
    case "authentication_error":
      return "Authentication";
    case "permission_error":
      return "PermissionDenied";
    case "rate_limit_error":
      return "RateLimit";
    case "overloaded_error":
      return "ServiceUnavailable";
    case "api_error":
    case "timeout_error":
    case "conflict_error":
      return "ServerError";
    case "invalid_request_error": {
      if (
        /prompt is too long|maximum.*context|input.*exceed|max_tokens/i.test(
          message,
        )
      ) {
        return "ContextWindowExceeded";
      }
      return "BadRequest";
    }
    case "not_found_error":
    case "request_too_large":
    case "billing_error":
      return "BadRequest";
    default:
      return undefined;
  }
}

function classifyHttpStatus(
  status: number,
  message: string,
  errorType: string | undefined,
): ProviderErrorSubkind {
  const byType = subkindForErrorType(errorType, message);
  if (byType !== undefined) return byType;
  // Only a reviewed structured type may refine the status using provider
  // prose. Generic gateway envelopes and raw text carry no such authority.
  if (status === 401) return "Authentication";
  if (status === 403) return "PermissionDenied";
  if (status === 429) return "RateLimit";
  if (status === 408 || status === 409) return "ServerError";
  if (status === 400) return "BadRequest";
  if (status === 503) return "ServiceUnavailable";
  if (status === 529) return "ServiceUnavailable"; // anthropic "overloaded"
  if (status >= 500) return "ServerError";
  return "BadRequest";
}

// Anthropic's millisecond hint wins over the standard header when it parses.
// A response with neither in a readable form has no hint, never a zero one.
function retryAfterMsOf(res: Response): number | undefined {
  return parseRetryAfterMilliseconds(res.headers.get("retry-after-ms")) ?? parseRetryAfterMs(res.headers.get("retry-after"));
}
