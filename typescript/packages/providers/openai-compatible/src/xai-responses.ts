import { compiledClientOptions, type CompiledRequestGuard } from '@tokedex/codecs/internal/compiled-request-guard';
import { declaredInputModalities, refuseUnsupportedInput, withInputModalityIssues, type InputModality, type InputModalityPolicy } from '@tokedex/codecs/internal/input-admission';
import type { CanonicalRequestContext, ChatDelta, ChatRequest, ChatResponse, FidelityPolicy, ProviderClient, RequestContext } from '@tokedex/core';
import { ConfigurationError, defineProvider, NetworkError, ProviderError, redactSecretsInInvocation, redactSecretsInStreamEvent, redactSecretsInValue, type NetworkErrorSubkind } from '@tokedex/core';
import {
  createCanonicalIdGenerator,
  encodingProviderRequest,
  providerEgressContext,
  type CanonicalResponseRequest,
  type ModelInvocationResult,
  type ModelStreamEvent,
} from '@tokedex/core/ir';
import { canonicalResponseFault, networkErrorSubkind, parseProviderJsonResponse, snapshotHeaders, requestAuthorization, staticRequestAuthorizer, nativeRequestUrl, type NativeTransport, type RequestAuthorizer, type RequestAuthorization, throwIfRequestEnded } from '@tokedex/core/provider-utils';
import { chatThroughCanonical, streamThroughCanonical } from '@tokedex/codecs/openai-chat';
import {
  analyzeXaiResponsesRequest,
  createXaiResponsesStreamDecoder,
  decodeXaiResponsesResponse,
  encodeXaiResponsesRequest,
  encryptedReasoningRequested,
  XAI_RESPONSES_PROFILE,
  xaiCustomToolNames,
  type XaiIngressContext,
} from '@tokedex/codecs/responses';

import { openAiCompatibleHost } from './hosts.js';
import { promptCacheAffinity } from '@tokedex/core/provider-utils';
import { classifiedSse, httpError, OPENAI_COMPATIBLE_BASE_CAPABILITIES, type ApiKeyResolver } from './openai-compatible.js';

const XAI_HOST = openAiCompatibleHost('xai')!;

const PROVIDER = 'xai';

export interface CompiledXaiResponsesClientOptions {
  readonly requestGuard: CompiledRequestGuard;
  /** The reviewed ProviderAPI origin. xAI's path prefix and `/responses` are appended to it. */
  readonly baseUrl: string;
  readonly authorize: RequestAuthorizer;
  readonly nativeTransport?: NativeTransport;
  readonly modelPathSegments?: readonly string[];
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;

/**
 * xAI answers errors as a flat `{ code, error }` with the message a string,
 * and a schema error as 422 `{ error }`. Its not-found message names the
 * caller's team id. The body is reshaped to the nested `{ error: { message,
 * code } }` the shared error path reads, with every UUID removed first, so the
 * message is classified and relayed like any provider's and a team id is
 * never kept.
 */
export function normalizedXaiErrorBody(text: string): string {
  let parsed: unknown;
  try { parsed = text === '' ? undefined : JSON.parse(text); } catch { return text.replace(UUID, '<id>'); }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return text.replace(UUID, '<id>');
  const body = parsed as Record<string, unknown>;
  if (typeof body['error'] !== 'string') return text.replace(UUID, '<id>');
  return JSON.stringify({
    error: {
      message: body['error'].replace(UUID, '<id>'),
      ...(typeof body['code'] === 'string' ? { code: body['code'] } : {}),
    },
  });
}

async function xaiHttpError(res: Response, model: string, secrets: ReadonlyArray<string | undefined>): Promise<ProviderError> {
  const text = await res.text().catch(() => '');
  return httpError(new Response(normalizedXaiErrorBody(text), { status: res.status, headers: res.headers }), PROVIDER, model, secrets);
}

function ingressContext(request: CanonicalResponseRequest): XaiIngressContext {
  const ids = createCanonicalIdGenerator();
  let responseId: string | undefined;
  return {
    profile: XAI_RESPONSES_PROFILE,
    requestModel: request.model,
    customToolNames: xaiCustomToolNames(request),
    reasoningStateRequested: encryptedReasoningRequested(request),
    publicResponseIdFor() {
      responseId ??= ids.next('response');
      return responseId;
    },
  };
}

function malformed(model: string, error: unknown): ProviderError {
  return new ProviderError({
    kind: 'Provider', subkind: 'ServerError', provider: PROVIDER, model, invalidResponse: true,
    message: `${PROVIDER}: upstream returned malformed canonical response shape (${canonicalResponseFault(error)})`,
  });
}

/**
 * xAI is never sent a caller's prompt-cache key, only its affinity value
 * scoped to the caller, provider and model, as the Chat hosts' header is, so
 * two callers who pick the same key never share it upstream.
 */
async function scopedPromptCache(request: CanonicalResponseRequest, ctx: CanonicalRequestContext, defaultScope: string | undefined): Promise<CanonicalResponseRequest> {
  const key = request.promptCache?.key;
  if (key == null) return request;
  const scope = ctx.promptCacheScope ?? defaultScope;
  if (scope === undefined) {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'xai: a prompt-cache key cannot be sent without a cache scope' });
  }
  return { ...request, promptCache: { ...request.promptCache, key: await promptCacheAffinity(PROVIDER, request.model, scope, key) } };
}

const TERMINAL_EVENTS = new Set(['response.completed', 'response.incomplete', 'response.failed', 'error']);

interface XaiResponsesTransport {
  readonly baseUrl: string;
  readonly authorize: RequestAuthorizer;
  readonly nativeTransport?: NativeTransport;
  readonly modelPathSegments?: readonly string[];
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
  readonly requestGuard?: CompiledRequestGuard;
  /** The scope a prompt-cache key is sent under when the call names none. */
  readonly promptCacheScope?: string;
  /** A direct client's input authority; a compiled client's guard holds its deployment's. */
  readonly inputPolicy?: InputModalityPolicy;
}

/**
 * The client a compiled deployment on xAI's Responses API executes through.
 * The wire is OpenAI's Responses wire with xAI's differences (see the codec's
 * xAI layer); the legacy Chat operations are not served on this route.
 */
export function createCompiledXaiResponsesClient(opts: CompiledXaiResponsesClientOptions): ProviderClient {
  if (typeof opts.authorize !== 'function') throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'Compiled requests require authorization' });
  opts = compiledClientOptions(opts, ['baseUrl', 'authorize', 'nativeTransport', 'modelPathSegments', 'headers', 'fetch', 'requestGuard'], opts.requestGuard);
  const legacy = (): never => {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'xai responses: the compiled Responses route does not serve legacy Chat operations' });
  };
  return defineProvider({ ...xaiResponsesOperations(opts), capabilities: [], chat: async () => legacy() });
}

export interface XaiResponsesClientOptions {
  readonly apiKey: string | ApiKeyResolver;
  readonly authorize?: RequestAuthorizer;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
  readonly keepRaw?: boolean;
  readonly inputModalities?: readonly InputModality[];
}

/**
 * xAI's Responses API for a direct client, `xai({ api: 'responses' })`. Its
 * Chat lane runs through the same canonical operations, so a Chat request is
 * sent to Responses too and reads what Responses reads, files included. The
 * client serves one xAI account, so a prompt-cache key the call does not
 * scope is scoped to the provider.
 */
export function createXaiResponsesClient(opts: XaiResponsesClientOptions): ProviderClient {
  const { apiKey } = opts;
  const authorize = opts.authorize ?? staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, async () => typeof apiKey === 'function' ? apiKey() : apiKey);
  const declared = declaredInputModalities(opts.inputModalities, 'xai()');
  const operations = xaiResponsesOperations({
    baseUrl: XAI_HOST.origin,
    authorize,
    promptCacheScope: PROVIDER,
    inputPolicy: { providerId: PROVIDER, providerDialectId: 'openai.responses', ...(declared !== undefined ? { declared } : {}), unreviewed: 'refuse' },
    ...(opts.headers === undefined ? {} : { headers: opts.headers }),
    ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
  });
  const keepRaw = opts.keepRaw ?? false;
  return defineProvider({
    ...operations,
    capabilities: OPENAI_COMPATIBLE_BASE_CAPABILITIES,
    chat: (request: ChatRequest, ctx: RequestContext): Promise<ChatResponse> => chatThroughCanonical(operations, request, ctx, { keepRaw }),
    stream: (request: ChatRequest, ctx: RequestContext): AsyncIterable<ChatDelta> => streamThroughCanonical(operations, request, ctx),
  });
}

/** The canonical operations on xAI's Responses API that both clients share. */
function xaiResponsesOperations(opts: XaiResponsesTransport) {
  const { headers, secrets } = snapshotHeaders(PROVIDER, opts.headers, ['authorization', 'content-type']);
  const url = opts.nativeTransport === undefined ? `${opts.baseUrl.replace(/\/+$/u, '')}${XAI_HOST.pathPrefix}/responses`
    : nativeRequestUrl(opts.baseUrl, opts.nativeTransport, opts.modelPathSegments ?? []);
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const profile = XAI_RESPONSES_PROFILE;

  const resolveApiKey = async () => requestAuthorization(opts.authorize, opts.baseUrl, secrets);

  async function post(apiKey: RequestAuthorization, body: unknown, model: string, ctx: CanonicalRequestContext): Promise<Response> {
    const serializedBody = JSON.stringify(body);
    const targetUrl = opts.nativeTransport === undefined ? url : nativeRequestUrl(opts.baseUrl, opts.nativeTransport, opts.modelPathSegments ?? [], (body as { stream?: boolean }).stream === true);
    try {
      const authorizedHeaders = await apiKey.headers({ method: 'POST', url: targetUrl, headers: { ...headers, 'Content-Type': 'application/json' }, body: serializedBody }, ctx.signal);
      throwIfRequestEnded(ctx);
      return await fetchImpl(targetUrl, {
        method: 'POST',
        headers: authorizedHeaders,
        body: serializedBody,
        signal: ctx.signal,
        redirect: 'manual',
      });
    } catch (error) {
      if (error instanceof ConfigurationError) throw error;
      const subkind: NetworkErrorSubkind = networkErrorSubkind(error, ctx.signal);
      throw new NetworkError({ kind: 'Network', subkind, provider: PROVIDER, model, message: subkind === 'Abort' ? 'xai: request aborted' : 'xai: network request failed' });
    }
  }

  async function invoke(caller: CanonicalResponseRequest, ctx: CanonicalRequestContext): Promise<ModelInvocationResult> {
    const request = await scopedPromptCache(caller, ctx, opts.promptCacheScope);
    opts.requestGuard?.(request);
    if (opts.inputPolicy !== undefined) refuseUnsupportedInput(request, opts.inputPolicy);
    const body = encodingProviderRequest(() => ({ ...encodeXaiResponsesRequest(request, providerEgressContext(profile, url, ctx.secrets, ctx.fidelity)), stream: false }));
    const apiKey = await resolveApiKey();
    const res = await post(apiKey, body, request.model, ctx);
    if (!res.ok) throw await xaiHttpError(res, request.model, apiKey.secrets);
    const raw = await parseProviderJsonResponse(res, PROVIDER, request.model, ctx.signal);
    ctx.captureRaw?.(redactSecretsInValue(raw, apiKey.secrets));
    try {
      return redactSecretsInInvocation(decodeXaiResponsesResponse(raw, ingressContext(request)), apiKey.secrets);
    } catch (error) {
      throw malformed(request.model, error);
    }
  }

  async function* streamEvents(caller: CanonicalResponseRequest, ctx: CanonicalRequestContext): AsyncIterable<ModelStreamEvent> {
    const request = await scopedPromptCache(caller, ctx, opts.promptCacheScope);
    opts.requestGuard?.(request);
    if (opts.inputPolicy !== undefined) refuseUnsupportedInput(request, opts.inputPolicy);
    const body = encodingProviderRequest(() => encodeXaiResponsesRequest({ ...request, stream: true }, providerEgressContext(profile, url, ctx.secrets, ctx.fidelity)));
    const apiKey = await resolveApiKey();
    const res = await post(apiKey, body, request.model, ctx);
    if (!res.ok) throw await xaiHttpError(res, request.model, apiKey.secrets);
    if (res.body === null) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: PROVIDER, model: request.model, message: 'xai: streaming response has no body' });
    const decoder = createXaiResponsesStreamDecoder(ingressContext(request));
    let terminal = false;
    for await (const event of classifiedSse(res.body, PROVIDER, request.model, ctx.signal)) {
      if (event.data === '[DONE]') break;
      let raw: unknown;
      try { raw = JSON.parse(event.data); } catch {
        throw new ProviderError({ kind: 'Provider', subkind: 'ServerError', provider: PROVIDER, model: request.model, invalidResponse: true, clientSafeDetail: 'malformed JSON in SSE data', message: 'xai stream: upstream returned malformed JSON in SSE data' });
      }
      ctx.captureRawEvent?.(redactSecretsInValue(raw, apiKey.secrets));
      try {
        const decoded = decoder.decode(raw);
        terminal ||= decoded.some(({ event: item }) => TERMINAL_EVENTS.has(item.type));
        for (const packet of decoded) yield redactSecretsInStreamEvent(packet, apiKey.secrets);
      } catch (error) {
        throw malformed(request.model, error);
      }
    }
    if (ctx.signal.aborted) throw new NetworkError({ kind: 'Network', subkind: networkErrorSubkind(ctx.signal.reason, ctx.signal), provider: PROVIDER, model: request.model, message: 'xai stream aborted' });
    if (!terminal) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: PROVIDER, model: request.model, message: 'xai stream: connection closed before a terminal response event' });
    try { for (const packet of decoder.finish()) yield redactSecretsInStreamEvent(packet, apiKey.secrets); } catch (error) { throw malformed(request.model, error); }
  }

  return {
    name: PROVIDER,
    profile,
    analyzeRequest: (request: CanonicalResponseRequest, policy?: FidelityPolicy) => withInputModalityIssues(analyzeXaiResponsesRequest(request, profile, policy), request, opts.inputPolicy),
    invoke,
    streamEvents,
  };
}
