import { compiledClientOptions, type CompiledRequestGuard } from '@tokedex/codecs/internal/compiled-request-guard';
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
  BEDROCK_CONVERSE_PROFILE,
  analyzeConverseRequest,
  createConverseStreamDecoder,
  decodeConverseResponse,
  encodeConverseRequest,
  type ConverseWire,
} from '@tokedex/codecs/bedrock-converse';
import { chatThroughCanonical, streamThroughCanonical } from '@tokedex/codecs/openai-chat';
import {
  AwsEventStreamDecoder,
  awsEventStreamString,
  isRetainedRedirect,
  nativeRequestUrl,
  networkErrorSubkind,
  parseProviderJsonResponse,
  parseRetryAfterMs,
  readBoundedResponseBody, readNotFoundBody,
  requestAuthorization,
  snapshotHeaders,
  type AwsEventStreamMessage,
  type NativeTransport,
  type RequestAuthorization,
  type RequestAuthorizer,
  throwIfRequestEnded,
} from '@tokedex/core/provider-utils';

export interface CompiledBedrockConverseOptions {
  /** Signs each final request: AWS SigV4 for service `bedrock`, from the composition root. */
  readonly authorize: RequestAuthorizer;
  /** The reviewed Bedrock Runtime origin, such as `https://bedrock-runtime.us-east-1.amazonaws.com`. */
  readonly baseUrl: string;
  /** The deployment's provider id, named on errors. Defaults to `amazon-bedrock`. */
  readonly providerId?: string;
  /** The model id or ARN in the path, one encoded segment each. Defaults to the request's model. */
  readonly modelPathSegments?: readonly string[];
  /** Reviewed per-model Converse facts. */
  readonly converseWire?: ConverseWire;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
  readonly keepRaw?: boolean;
}

const DEFAULT_PROVIDER = 'amazon-bedrock';
const MAX_ERROR_BODY_BYTES = 8 * 1024;
const ERROR_BODY_READ_DEADLINE_MS = 250;

// Converse and ConverseStream, with the model id as one path segment.
const TRANSPORT: NativeTransport = { basePath: '', requestPath: '/model/{model}/converse', streamPath: '/model/{model}/converse-stream' };

// Converse on Bedrock: event-stream streaming, function tools and inline image
// input. Bedrock's reasoning blocks decode and replay, but v1 carries no
// reasoning control, so `reasoning` is not declared.
export const BEDROCK_CONVERSE_CAPABILITIES = ['streaming', 'toolCalling', 'vision'] as const;

/**
 * A Bedrock Converse client for a compiled deployment. Signing and the request
 * guard come from the composition root: the client never reads an AWS
 * credential itself.
 */
export function createCompiledBedrockConverseClient(opts: CompiledBedrockConverseOptions, requestGuard: CompiledRequestGuard) {
  if (typeof opts.authorize !== 'function') throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'Compiled requests require authorization' });
  return createClient(compiledClientOptions(opts, ['authorize', 'baseUrl', 'providerId', 'modelPathSegments', 'converseWire', 'headers', 'fetch', 'keepRaw'], requestGuard), requestGuard);
}

function createClient(opts: CompiledBedrockConverseOptions, requestGuard: CompiledRequestGuard) {
  const provider = opts.providerId ?? DEFAULT_PROVIDER;
  const baseUrl = validateBaseUrl(opts.baseUrl);
  const segments = opts.modelPathSegments;
  if (segments !== undefined && (segments.length === 0 || segments.some((segment) => typeof segment !== 'string' || segment === ''))) {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'bedrock converse: modelPathSegments must be non-empty strings' });
  }
  const wire = opts.converseWire ?? {};
  // Every value this client sends besides the signature is scrubbed from upstream bodies alongside it.
  const { headers: extraHeaders, secrets: headerSecrets } = snapshotHeaders(provider, opts.headers, ['authorization', 'content-type', 'accept', 'host', 'x-amz-date', 'x-amz-security-token', 'x-amz-content-sha256']);
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const keepRaw = opts.keepRaw ?? false;
  const profile: ProviderProfile = BEDROCK_CONVERSE_PROFILE;
  const authorize = opts.authorize;
  const urlFor = (model: string, stream: boolean) => nativeRequestUrl(baseUrl, TRANSPORT, segments ?? [model], stream);

  async function post(request: CanonicalResponseRequest, body: unknown, ctx: RequestContext, stream: boolean): Promise<{ res: Response; auth: RequestAuthorization }> {
    const url = urlFor(request.model, stream);
    const serialized = serialize(body, provider);
    const auth = requestAuthorization(authorize, baseUrl, headerSecrets);
    let res: Response;
    let authorizing = true;
    try {
      const headers = await auth.headers({ method: 'POST', url, headers: { ...extraHeaders, 'Content-Type': 'application/json', Accept: stream ? 'application/vnd.amazon.eventstream' : 'application/json' }, body: serialized }, ctx.signal);
      authorizing = false;
      throwIfRequestEnded(ctx);
      // `manual` keeps the signed request from following a redirect; the non-2xx path classifies it.
      res = await fetchImpl(url, { method: 'POST', headers, body: serialized, signal: ctx.signal, redirect: 'manual' });
    } catch (error) {
      if (authorizing && (error instanceof ProviderError || error instanceof NetworkError)) throw error;
      if (error instanceof ConfigurationError) throw error;
      const subkind: NetworkErrorSubkind = networkErrorSubkind(error, ctx.signal);
      throw new NetworkError({ kind: 'Network', subkind, provider, model: request.model, message: subkind === 'Abort' ? 'bedrock converse: request aborted' : 'bedrock converse: network request failed' });
    }
    if (!res.ok) throw await bedrockHttpError(res, provider, request.model, auth.secrets);
    return { res, auth };
  }

  function encode(request: CanonicalResponseRequest, ctx: CanonicalRequestContext) {
    requestGuard(request);
    // The stream path alone chooses streaming: the body never says.
    return encodingProviderRequest(() => encodeConverseRequest(request, providerEgressContext(profile, urlFor(request.model, false), ctx.secrets, ctx.fidelity), wire));
  }

  async function invoke(request: CanonicalResponseRequest, ctx: CanonicalRequestContext): Promise<ModelInvocationResult> {
    const body = encode(request, ctx);
    const { res, auth } = await post(request, body, ctx, false);
    const raw = await parseProviderJsonResponse(res, provider, request.model, ctx.signal);
    ctx.captureRaw?.(redactSecretsInValue(raw, auth.secrets));
    let decoded: ModelInvocationResult;
    try { decoded = decodeConverseResponse(raw, providerIngressContext(profile, request.model)); }
    catch { throw malformedResponse(provider, request.model); }
    return redactSecretsInInvocation(decoded, auth.secrets);
  }

  async function* streamEvents(request: CanonicalResponseRequest, ctx: CanonicalRequestContext): AsyncIterable<ModelStreamEvent> {
    const body = encode(request, ctx);
    const { res, auth } = await post(request, body, ctx, true);
    if (res.body === null) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider, model: request.model, message: 'bedrock converse: streaming response has no body' });
    const decoder = createConverseStreamDecoder(providerIngressContext(profile, request.model));
    const frames = new AwsEventStreamDecoder();
    const reader = res.body.getReader();
    let exhausted = false;
    try {
      while (true) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try { chunk = await reader.read(); }
        catch (error) {
          const subkind = networkErrorSubkind(error, ctx.signal);
          throw new NetworkError({ kind: 'Network', subkind, provider, model: request.model, message: subkind === 'Abort' ? 'bedrock converse stream aborted' : 'bedrock converse: streaming response read failed' });
        }
        if (chunk.done) break;
        let decodedFrames: readonly AwsEventStreamMessage[];
        try { decodedFrames = frames.push(chunk.value); }
        catch { throw malformedResponse(provider, request.model, true); }
        for (const message of decodedFrames) {
          const event = streamEvent(message, provider, request.model);
          if (event === undefined) continue;
          ctx.captureRawEvent?.(redactSecretsInValue({ [event.type]: event.payload }, auth.secrets));
          let decoded: readonly ModelStreamEvent[];
          try { decoded = decoder.decode(event.type, event.payload); }
          catch { throw malformedResponse(provider, request.model, true); }
          for (const out of decoded) yield redactSecretsInStreamEvent(out, auth.secrets);
        }
      }
      exhausted = true;
      try { frames.end(); }
      catch { throw malformedResponse(provider, request.model, true); }
    } finally {
      // Start the teardown without awaiting a provider-controlled cancel.
      if (!exhausted) void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    let finished: readonly ModelStreamEvent[];
    try { finished = decoder.finish(); }
    catch { throw new NetworkError({ kind: 'Network', subkind: 'Other', provider, model: request.model, message: 'bedrock converse stream: connection closed before its metadata' }); }
    for (const out of finished) yield redactSecretsInStreamEvent(out, auth.secrets);
  }

  function analyzeRequest(request: CanonicalResponseRequest, policy?: FidelityPolicy) {
    return analyzeConverseRequest(request, profile, policy, wire);
  }

  const canonical = { name: provider, profile, analyzeRequest, invoke, streamEvents };
  return defineProvider({
    name: provider,
    capabilities: BEDROCK_CONVERSE_CAPABILITIES,
    profile,
    analyzeRequest,
    chat: (request: ChatRequest, ctx: RequestContext): Promise<ChatResponse> => chatThroughCanonical(canonical, request, ctx, { keepRaw }),
    stream: (request: ChatRequest, ctx: RequestContext): AsyncIterable<ChatDelta> => streamThroughCanonical(canonical, request, ctx),
    invoke,
    streamEvents,
  });
}

// ── Event stream ────────────────────────────────────────────────────────

// ConverseStream's documented exceptions, as the subkind that classifies each.
const EXCEPTION_SUBKINDS: Readonly<Record<string, ProviderErrorSubkind>> = Object.freeze({
  throttlingException: 'RateLimit',
  serviceUnavailableException: 'ServiceUnavailable',
  validationException: 'BadRequest',
  internalServerException: 'ServerError',
  modelStreamErrorException: 'ServerError',
});

/**
 * The deepest container nesting an event payload may use: serde_json's limit,
 * which the Rust port enforces, as for InvokeModel's chunks.
 */
export const MAX_EVENT_JSON_DEPTH = 127;

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function withinDepth(source: string): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const character of source) {
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
    } else if (character === '"') inString = true;
    else if (character === '[' || character === '{') {
      depth += 1;
      if (depth > MAX_EVENT_JSON_DEPTH) return false;
    } else if (character === ']' || character === '}') depth -= 1;
  }
  return true;
}

function payloadJson(message: AwsEventStreamMessage, provider: string, model: string): unknown {
  let source: string;
  try { source = UTF8.decode(message.payload); }
  catch { throw malformedResponse(provider, model, true); }
  if (!withinDepth(source)) throw malformedResponse(provider, model, true);
  try { return JSON.parse(source); }
  catch { throw malformedResponse(provider, model, true); }
}

function required(message: AwsEventStreamMessage, name: string, provider: string, model: string): string {
  const value = awsEventStreamString(message, name);
  if (value === undefined) throw malformedResponse(provider, model, true);
  return value;
}

// One frame as a ConverseStream event, or a thrown classified error for an
// exception. Unknown event names reach the codec, which skips them.
function streamEvent(message: AwsEventStreamMessage, provider: string, model: string): { readonly type: string; readonly payload: unknown } | undefined {
  const kind = required(message, ':message-type', provider, model);
  if (kind === 'exception') {
    const exception = required(message, ':exception-type', provider, model);
    // A modeled exception's payload is a structure. It is checked, but its
    // prose is not carried: a stream exception arrives after a 200, so it has
    // no HTTP status to report it under.
    const payload = payloadJson(message, provider, model);
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw malformedResponse(provider, model, true);
    const known = Object.hasOwn(EXCEPTION_SUBKINDS, exception);
    throw new ProviderError({
      kind: 'Provider', subkind: known ? EXCEPTION_SUBKINDS[exception]! : 'ServerError', provider, model,
      ...(known ? { providerType: exception } : {}),
      clientSafeDetail: 'provider reported a stream exception',
      message: 'bedrock converse stream: provider reported an exception',
    });
  }
  // A protocol-level error names itself in two string headers and has no
  // typed payload; one without both is malformed.
  if (kind === 'error') {
    required(message, ':error-code', provider, model);
    required(message, ':error-message', provider, model);
    throw new ProviderError({ kind: 'Provider', subkind: 'ServerError', provider, model, clientSafeDetail: 'provider reported a stream error', message: 'bedrock converse stream: provider reported an error' });
  }
  if (kind !== 'event') throw malformedResponse(provider, model, true);
  return { type: required(message, ':event-type', provider, model), payload: payloadJson(message, provider, model) };
}

// ── Shared ──────────────────────────────────────────────────────────────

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

function malformedResponse(provider: string, model: string, stream = false): ProviderError {
  return new ProviderError({
    kind: 'Provider', subkind: 'ServerError', provider, model, invalidResponse: true,
    clientSafeDetail: stream ? 'malformed provider stream event' : 'malformed provider response',
    message: stream ? 'bedrock converse stream: upstream sent a malformed event' : 'bedrock converse: upstream returned a malformed response',
  });
}

function serialize(body: unknown, provider: string): string {
  try {
    const serialized = JSON.stringify(body);
    if (typeof serialized !== 'string') throw new TypeError('request did not serialize');
    return serialized;
  } catch {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: `${provider}: request could not be serialized` });
  }
}

// SigV4 signs the origin it is sent to, so only an HTTPS origin is accepted.
function validateBaseUrl(value: unknown): string {
  const raw = typeof value === 'string' ? value : '';
  const normalized = raw.replace(/\/+$/u, '');
  try {
    if (normalized === '' || raw.includes('?') || raw.includes('#')) throw new TypeError('invalid base URL');
    const parsed = new URL(normalized);
    // The origin as written: `URL` would normalize a path such as `/x/..` away.
    if (parsed.protocol !== 'https:' || parsed.origin !== normalized) throw new TypeError('invalid base URL');
  } catch {
    throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'bedrock converse: baseUrl must be an HTTPS origin without credentials, path, query, or fragment' });
  }
  return normalized;
}

// AWS error bodies are `{ message }`, typed by `x-amzn-ErrorType` or the
// body's `__type` or `code` (see awsErrorType). The
// status classifies them, except that a 400 ValidationException whose message
// reports an input over the model's window is a context overflow. Provider
// prose rides on `upstream`, scrubbed, and only when the whole body was read:
// a cut-off preview can end in part of a sent value that scrubbing cannot
// recognize. `message` stays our own.
async function bedrockHttpError(res: Response, provider: string, model: string, secrets: ReadonlyArray<string | undefined>): Promise<ProviderError> {
  const { text, complete } = res.status === 404 ? await readNotFoundBody(res) : await readBoundedResponseBody(res, { maximumBytes: MAX_ERROR_BODY_BYTES, deadlineMs: ERROR_BODY_READ_DEADLINE_MS });
  let message = '';
  let bodyType: unknown;
  try {
    const body: unknown = text === '' ? undefined : JSON.parse(text);
    if (typeof body === 'object' && body !== null) {
      const fields = body as Record<string, unknown>;
      if (typeof fields['message'] === 'string') message = fields['message'];
      bodyType = fields['__type'] ?? fields['code'];
    }
  } catch {
    // not an AWS error body
  }
  const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
  const redirected = isRetainedRedirect(res.status);
  return new ProviderError(redactSecretsInProviderError({
    kind: 'Provider', subkind: redirected ? 'ServerError' : classifyHttpStatus(res.status, awsErrorType(res, bodyType), message), provider, model, statusCode: res.status,
    clientSafeDetail: `provider returned HTTP ${res.status}`,
    message: 'bedrock converse: provider request failed',
    ...(complete ? { upstream: upstreamErrorBody(res.status, text, secrets, model) } : {}),
    ...(!redirected && res.status === 401 ? { credentialFault: true as const } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  }, secrets));
}

// Bedrock's ValidationException prose for an input over the model's window.
const CONTEXT_OVERFLOW = /input is too long|too many input tokens|exceeds? the (?:model's )?(?:maximum )?context (?:window|length)|prompt is too long/iu;

// restJson1 names the error shape in `x-amzn-ErrorType`, else in the body's
// `__type` or `code`. Smithy normalizes the name by dropping a `:` suffix, then
// a `namespace#` prefix: `com.amazonaws.bedrockruntime#ValidationException:http://…`
// is `ValidationException`.
// https://smithy.io/2.0/aws/protocols/aws-restjson1-protocol.html#operation-error-serialization
function awsErrorType(res: Response, bodyType: unknown): string | undefined {
  const raw = res.headers.get('x-amzn-errortype') ?? (typeof bodyType === 'string' ? bodyType : undefined);
  if (raw === undefined) return undefined;
  const name = raw.split(':')[0]!;
  return name.slice(name.lastIndexOf('#') + 1).trim();
}

function classifyHttpStatus(status: number, errorType: string | undefined, message: string): ProviderErrorSubkind {
  if (status === 400 && errorType === 'ValidationException' && CONTEXT_OVERFLOW.test(message)) return 'ContextWindowExceeded';
  if (status === 401) return 'Authentication';
  if (status === 403) return 'PermissionDenied';
  if (status === 429) return 'RateLimit';
  if (status === 503) return 'ServiceUnavailable';
  if (status >= 500) return 'ServerError';
  return 'BadRequest';
}

