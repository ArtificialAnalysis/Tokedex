import { compiledClientOptions, type CompiledRequestGuard } from '@tokedex/codecs/internal/compiled-request-guard';
import { declaredInputModalities, refuseUnsupportedInput, withInputModalityIssues, type InputModality, type InputModalityPolicy } from '@tokedex/codecs/internal/input-admission';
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
  type ProviderErrorSubkind,
} from '@tokedex/core';
import {
  createCanonicalIdGenerator,
  encodingProviderRequest,
  providerEgressContext,
  type CanonicalResponseRequest,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type ProviderIngressContext,
  type ProviderProfile,
} from '@tokedex/core/ir';
import {
  COHERE_PROFILE,
  analyzeCohereRequest,
  createCohereStreamDecoder,
  decodeCohereResponse,
  encodeCohereRequest,
  type CohereRequestConventions,
} from '@tokedex/codecs/cohere';
import { chatThroughCanonical, parseSse, streamThroughCanonical } from '@tokedex/codecs/openai-chat';
import {
  isRetainedRedirect,
  networkErrorSubkind,
  parseProviderJsonResponse,
  parseRetryAfterMs,
  readBoundedResponseBody, readNotFoundBody,
  requestAuthorization,
  snapshotHeaders,
  staticRequestAuthorizer,
  type RequestAuthorization,
  type RequestAuthorizer,
  throwIfRequestEnded,
} from '@tokedex/core/provider-utils';

export type ApiKeyResolver = () => string | Promise<string>;

export interface CohereOptions {
  /** Explicit credentials take precedence over `COHERE_API_KEY`. */
  readonly apiKey?: string | ApiKeyResolver;
  readonly authorize?: RequestAuthorizer;
  /** Defaults to `https://api.cohere.com`; the client calls `<baseUrl>/v2/chat`. */
  readonly baseUrl?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
  readonly keepRaw?: boolean;
  /**
   * The input kinds a model the catalogue does not review accepts. Absent, a
   * request carrying image input to an unreviewed model is refused before dispatch.
   */
  readonly inputModalities?: readonly InputModality[];
}

const PROVIDER = 'cohere';
const DEFAULT_BASE_URL = 'https://api.cohere.com';
const COHERE_API_KEY_ENV_VARS = ['COHERE_API_KEY'] as const;
const MAX_ERROR_BODY_BYTES = 8 * 1024;
const ERROR_BODY_READ_DEADLINE_MS = 250;

// Cohere's v2 Chat API: SSE streaming, function tools, JSON output, thinking
// on reasoning models, and image input on vision models.
export const COHERE_CAPABILITIES = ['streaming', 'toolCalling', 'structuredOutput', 'reasoning', 'vision'] as const;

export function cohere(opts: CohereOptions = {}) {
  return createCohereClient(opts);
}

/** A Cohere client for a compiled deployment: authorization and the request guard come from the composition root. */
export function createCompiledCohereClient(
  opts: Omit<CohereOptions, 'apiKey'> & { readonly authorize: RequestAuthorizer },
  requestGuard: CompiledRequestGuard,
  conventions: CohereRequestConventions = {},
) {
  if (typeof opts.authorize !== 'function') throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'Compiled requests require authorization' });
  return createCohereClient(compiledClientOptions(opts, ['authorize', 'baseUrl', 'headers', 'fetch', 'keepRaw'], requestGuard), requestGuard, conventions);
}

function createCohereClient(opts: CohereOptions, requestGuard?: CompiledRequestGuard, conventions: CohereRequestConventions = {}) {
  const apiKeyOption = opts.apiKey;
  if (typeof apiKeyOption === 'string' && apiKeyOption.trim() === '') {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'cohere(): apiKey is required' });
  }
  const baseUrl = validateBaseUrl(opts.baseUrl ?? DEFAULT_BASE_URL);
  // The ambient COHERE_API_KEY goes to Cohere's own origin only; another
  // endpoint takes an explicit credential.
  if (apiKeyOption == null && opts.authorize == null && baseUrl !== DEFAULT_BASE_URL) {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: `cohere(): a baseUrl other than ${DEFAULT_BASE_URL} needs an explicit apiKey or authorize; COHERE_API_KEY is sent to ${DEFAULT_BASE_URL} only` });
  }
  const url = `${baseUrl}/v2/chat`;
  // Every value this client sends besides the credential is scrubbed from upstream bodies alongside the key.
  const { headers: extraHeaders, secrets: headerSecrets } = snapshotHeaders(PROVIDER, opts.headers, ['authorization', 'content-type', 'accept']);
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const keepRaw = opts.keepRaw ?? false;
  const profile: ProviderProfile = COHERE_PROFILE;
  const declared = declaredInputModalities(opts.inputModalities, 'cohere()');
  const inputPolicy: InputModalityPolicy | undefined = requestGuard !== undefined ? undefined : {
    providerId: PROVIDER,
    providerDialectId: 'cohere.chat',
    ...(declared !== undefined ? { declared } : {}),
    unreviewed: 'refuse',
  };

  const readApiKey = async (): Promise<string> => {
    if (apiKeyOption != null) {
      const key = typeof apiKeyOption === 'function' ? await apiKeyOption() : apiKeyOption;
      if (key.trim() === '') throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'cohere(): apiKey resolver returned an empty string' });
      return key;
    }
    return requireEnvironmentApiKey(COHERE_API_KEY_ENV_VARS);
  };
  const authorize = opts.authorize ?? staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, readApiKey);

  async function post(request: CanonicalResponseRequest, body: unknown, ctx: RequestContext, stream: boolean): Promise<{ res: Response; auth: RequestAuthorization }> {
    const serialized = serialize(body);
    const auth = requestAuthorization(authorize, baseUrl, headerSecrets);
    let res: Response;
    try {
      const headers = await auth.headers({ method: 'POST', url, headers: { ...extraHeaders, 'Content-Type': 'application/json', Accept: stream ? 'text/event-stream' : 'application/json' }, body: serialized }, ctx.signal);
      throwIfRequestEnded(ctx);
      // `manual` keeps the bearer from following a redirect; the non-2xx path classifies it.
      res = await fetchImpl(url, { method: 'POST', headers, body: serialized, signal: ctx.signal, redirect: 'manual' });
    } catch (error) {
      if (error instanceof ConfigurationError) throw error;
      const subkind: NetworkErrorSubkind = networkErrorSubkind(error, ctx.signal);
      throw new NetworkError({ kind: 'Network', subkind, provider: PROVIDER, model: request.model, message: subkind === 'Abort' ? 'cohere: request aborted' : 'cohere: network request failed' });
    }
    if (!res.ok) throw await cohereHttpError(res, request.model, auth.secrets);
    return { res, auth };
  }

  function encode(request: CanonicalResponseRequest, ctx: CanonicalRequestContext) {
    requestGuard?.(request);
    if (inputPolicy !== undefined) refuseUnsupportedInput(request, inputPolicy, { conversation: false });
    return encodingProviderRequest(() => encodeCohereRequest(request, providerEgressContext(profile, url, ctx.secrets, ctx.fidelity), conventions));
  }

  async function invoke(request: CanonicalResponseRequest, ctx: CanonicalRequestContext): Promise<ModelInvocationResult> {
    const body = encode({ ...request, stream: false }, ctx);
    const { res, auth } = await post(request, body, ctx, false);
    const raw = await parseProviderJsonResponse(res, PROVIDER, request.model, ctx.signal);
    ctx.captureRaw?.(redactSecretsInValue(raw, auth.secrets));
    let decoded: ModelInvocationResult;
    try { decoded = decodeCohereResponse(raw, providerIngressContext(profile, request.model)); }
    catch { throw malformedResponse(request.model); }
    return redactSecretsInInvocation(decoded, auth.secrets);
  }

  async function* streamEvents(request: CanonicalResponseRequest, ctx: CanonicalRequestContext): AsyncIterable<ModelStreamEvent> {
    const body = encode({ ...request, stream: true }, ctx);
    const { res, auth } = await post(request, body, ctx, true);
    if (res.body === null) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: PROVIDER, model: request.model, message: 'cohere: streaming response has no body' });
    const decoder = createCohereStreamDecoder(providerIngressContext(profile, request.model));
    let frames = 0;
    // Cohere's live stream may close with `data: [DONE]`. It is accepted only
    // straight after message-end, and nothing may follow it.
    let ended = false;
    let terminated = false;
    try {
      for await (const record of parseSse(res.body)) {
        frames += 1;
        if (terminated) throw malformedResponse(request.model, true);
        if (record.data === '[DONE]') {
          if (!ended) throw malformedResponse(request.model, true);
          terminated = true;
          continue;
        }
        let raw: unknown;
        try { raw = JSON.parse(record.data); }
        catch { throw new ProviderError({ kind: 'Provider', subkind: 'ServerError', provider: PROVIDER, model: request.model, invalidResponse: true, clientSafeDetail: 'malformed JSON in SSE data', message: 'cohere stream: upstream returned malformed JSON in SSE data' }); }
        ctx.captureRawEvent?.(redactSecretsInValue(raw, auth.secrets));
        ended = typeof raw === 'object' && raw !== null && (raw as { type?: unknown }).type === 'message-end';
        let decoded: readonly ModelStreamEvent[];
        try { decoded = decoder.decode(raw); }
        catch { throw malformedResponse(request.model, true); }
        for (const event of decoded) yield redactSecretsInStreamEvent(event, auth.secrets);
      }
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      const subkind = networkErrorSubkind(error, ctx.signal);
      throw new NetworkError({ kind: 'Network', subkind, provider: PROVIDER, model: request.model, message: subkind === 'Abort' ? 'cohere stream aborted' : 'cohere: streaming response read failed' });
    }
    if (frames === 0) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: PROVIDER, model: request.model, message: 'cohere stream closed without a frame' });
    let finished: readonly ModelStreamEvent[];
    try { finished = decoder.finish(); }
    catch { throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: PROVIDER, model: request.model, message: 'cohere stream: connection closed before message-end' }); }
    for (const event of finished) yield redactSecretsInStreamEvent(event, auth.secrets);
  }

  function analyzeRequest(request: CanonicalResponseRequest, policy?: FidelityPolicy) {
    return withInputModalityIssues(analyzeCohereRequest(request, profile, policy), request, inputPolicy, { conversation: false });
  }

  const canonical = { name: PROVIDER, profile, analyzeRequest, invoke, streamEvents };
  return defineProvider({
    name: PROVIDER,
    capabilities: COHERE_CAPABILITIES,
    profile,
    analyzeRequest,
    chat: (request: ChatRequest, ctx: RequestContext): Promise<ChatResponse> => chatThroughCanonical(canonical, request, ctx, { keepRaw }),
    stream: (request: ChatRequest, ctx: RequestContext): AsyncIterable<ChatDelta> => streamThroughCanonical(canonical, request, ctx),
    invoke,
    streamEvents,
  });
}

function providerIngressContext(profile: ProviderProfile, requestModel: string): ProviderIngressContext {
  const ids = createCanonicalIdGenerator();
  const byCoordinate = new Map<string, string>();
  return {
    profile,
    requestModel,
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

function malformedResponse(model: string, stream = false): ProviderError {
  return new ProviderError({
    kind: 'Provider', subkind: 'ServerError', provider: PROVIDER, model, invalidResponse: true,
    clientSafeDetail: stream ? 'malformed provider stream event' : 'malformed provider response',
    message: stream ? 'cohere stream: upstream sent a malformed event' : 'cohere: upstream returned a malformed response',
  });
}

function serialize(body: unknown): string {
  try {
    const serialized = JSON.stringify(body);
    if (typeof serialized !== 'string') throw new TypeError('request did not serialize');
    return serialized;
  } catch {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'cohere: request could not be serialized' });
  }
}

function requireEnvironmentApiKey(names: ReadonlyArray<string>): string {
  const env = (globalThis as typeof globalThis & { readonly process?: { readonly env?: Readonly<Record<string, string | undefined>> } }).process?.env;
  for (const name of names) {
    const value = env?.[name];
    if (value !== undefined && value.trim() !== '') return value;
  }
  throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: `cohere(): apiKey is required; pass apiKey or set ${names.join(', ')}` });
}

function validateBaseUrl(value: string): string {
  const normalized = value.replace(/\/+$/u, '');
  try {
    if (normalized === '' || value.includes('?') || value.includes('#')) throw new TypeError('invalid base URL');
    const parsed = new URL(normalized);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username !== '' || parsed.password !== '') throw new TypeError('invalid base URL');
  } catch {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'cohere(): baseUrl must be an HTTP(S) URL without credentials, query, or fragment' });
  }
  return normalized;
}

// Provider-owned prose classifies the failure and rides on `upstream`,
// scrubbed of every value this client sent; `message` stays our own.
async function cohereHttpError(res: Response, model: string, secrets: ReadonlyArray<string | undefined>): Promise<ProviderError> {
  const { text, complete } = res.status === 404 ? await readNotFoundBody(res) : await readBoundedResponseBody(res, { maximumBytes: MAX_ERROR_BODY_BYTES, deadlineMs: ERROR_BODY_READ_DEADLINE_MS });
  let message = text;
  try {
    const body: unknown = text === '' ? undefined : JSON.parse(text);
    if (typeof body === 'object' && body !== null && 'message' in body && typeof body.message === 'string') message = body.message;
  } catch {
    // keep the raw text
  }
  const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
  const redirected = isRetainedRedirect(res.status);
  const subkind = redirected ? 'ServerError' : classifyHttpStatus(res.status, message);
  return new ProviderError(redactSecretsInProviderError({
    kind: 'Provider', subkind, provider: PROVIDER, model, statusCode: res.status,
    clientSafeDetail: `provider returned HTTP ${res.status}`,
    message: 'cohere: provider request failed',
    ...(res.status !== 404 || complete ? { upstream: upstreamErrorBody(res.status, text, secrets, model) } : {}),
    ...(!redirected && (res.status === 401 || res.status === 498) ? { credentialFault: true as const } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  }, secrets));
}

// Cohere's documented statuses: 498 is a deny-listed token, 402 a billing
// limit, 499 a request the client closed.
function classifyHttpStatus(status: number, message: string): ProviderErrorSubkind {
  if (status === 401 || status === 498) return 'Authentication';
  if (status === 402 || status === 403) return 'PermissionDenied';
  if (status === 429) return 'RateLimit';
  if (status === 400 || status === 422) return isContextOverflow(message) ? 'ContextWindowExceeded' : 'BadRequest';
  if (status === 503) return 'ServiceUnavailable';
  if (status >= 499) return 'ServerError';
  return 'BadRequest';
}

function isContextOverflow(message: string): boolean {
  return /too many tokens|context length|context window|exceeds the maximum|size limit exceeded/iu.test(message);
}

