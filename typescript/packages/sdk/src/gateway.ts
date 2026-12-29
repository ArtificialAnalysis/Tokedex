import { parseSse } from '@tokedex/codecs/anthropic';
import type { ChatLane } from '@tokedex/core';
import { fidelityDecisionSchema } from '@tokedex/core/ir';
import { FIDELITY_REPORT_HEADER, FIDELITY_POLICY_HEADER, PROVIDER_ORDER_HEADER, PROVIDER_PIN_HEADER, formatProviderOrder, formatProviderPin, providerPinFromHeader, strictFidelityPolicyFromHeader, stringifyBatchJson } from '@tokedex/engine';
import { gatewayLane } from './gateway-lane.js';
import { gatewayBatches, type BatchClientError, type RouterBatches } from './batch.js';
import { nativePath, type NativeOperation } from './native.js';
import { callProviderPin, providerNotServedFrom, servedFromHeaders } from './provider-pin.js';
import { throwIfPastDeadline } from './call-deadline.js';
import { callProviderOrder, routerProviderOrder } from './provider-order.js';
import type { RouterDiscovery, RouterLimitsView, RouterModelDetail, RouterModelRetrieveOptions, RouterNativeCallOptions } from './router.js';

/** Connection to a Tokedex gateway. Only the gateway authenticates with providers. */
export interface RouterGatewayOptions {
  /** Gateway origin and optional reverse-proxy path prefix. */
  readonly baseUrl: string;
  /** Credential issued by the gateway. */
  readonly apiKey: string;
  /** Default public gateway request headers. Native calls may override them. */
  readonly headers?: Readonly<Record<string, string>>;
  /** HTTP transport. Defaults to the global fetch. */
  readonly fetch?: typeof fetch;
  /** Receives routing, fidelity, quota and request ID headers when each HTTP response arrives. */
  readonly onResponseHeaders?: (headers: Readonly<Record<string, string>>) => void;
  /**
   * The providers to try first for each model, keyed by the exact model id a
   * call names, sent as `x-tokedex-provider-order`. A call's own order
   * replaces it, and it replaces an order in the default `headers`.
   */
  readonly providerOrder?: Readonly<Record<string, readonly string[]>>;
}

/** An unsuccessful response from the configured gateway. */
export class GatewayHttpError extends Error {
  constructor(readonly status: number, message: string, readonly body?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = 'GatewayHttpError';
  }

  /** Native error fields, including dialect-specific parameter paths and quota details. */
  get error(): Readonly<Record<string, unknown>> | undefined {
    return record(this.body?.error) ? this.body.error : this.body;
  }

  /** The code supplied by the gateway in this dialect. Gemini uses a numeric code. */
  get code(): string | number | undefined {
    const code = this.error?.code;
    return typeof code === 'string' || typeof code === 'number' ? code : undefined;
  }
}

const REQUEST_HEADERS = new Set([
  'anthropic-beta', 'anthropic-version', FIDELITY_POLICY_HEADER, PROVIDER_PIN_HEADER, PROVIDER_ORDER_HEADER, 'x-tokedex-trace',
  'x-tokedex-trace-enabled', 'x-tokedex-trace-text', 'x-tokedex-trace-id',
  'x-tokedex-trajectory-id', 'x-tokedex-project', 'x-tokedex-project-id', 'x-tokedex-project-name',
  'x-tokedex-tags', 'x-claude-code-session-id', 'session-id', 'thread-id', 'x-opencode-session',
  'x-grok-session-id', 'x-vibe-session-id', 'x-mirror-session-id', 'agent-session-id', 'x-litellm-session-id', 'helicone-session-id', 'x-session-id',
]);

const RESPONSE_HEADERS = new Set([
  'request-id', 'x-request-id', 'x-tokedex-request-id', 'x-should-retry', 'retry-after', 'retry-after-ms',
  'x-tokedex-provider', 'x-tokedex-local-provider', 'x-tokedex-model', 'x-tokedex-deployment', 'x-tokedex-strategy',
  'x-tokedex-strategy-evidence', 'x-tokedex-trust', FIDELITY_POLICY_HEADER, FIDELITY_REPORT_HEADER,
  'x-tokedex-token-count', 'x-tokedex-budget-limit-usd', 'x-tokedex-budget-remaining-usd',
  'x-tokedex-budget-reset', 'x-tokedex-budget-scope', 'x-tokedex-budget-window',
  'x-tokedex-ratelimit-limit', 'x-tokedex-ratelimit-remaining', 'x-tokedex-ratelimit-reset-ms',
]);

export class GatewayConnection {
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  readonly #headers: Headers;
  readonly #onResponseHeaders: RouterGatewayOptions['onResponseHeaders'];
  readonly #providerOrder: ReadonlyMap<string, readonly string[]>;

  constructor(options: RouterGatewayOptions) {
    const url = new URL(options.baseUrl);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new TypeError('baseUrl must be an HTTP(S) gateway URL');
    }
    if (typeof options.apiKey !== 'string' || !/^[\x21-\x7e]+$/u.test(options.apiKey)) throw new TypeError('apiKey must be a nonempty credential without whitespace');
    this.#baseUrl = url.origin + url.pathname.replace(/\/+$/u, '');
    this.#apiKey = options.apiKey;
    this.#fetch = options.fetch ?? fetch;
    this.#headers = publicHeaders({headers: options.headers ?? {}});
    this.#onResponseHeaders = options.onResponseHeaders;
    this.#providerOrder = routerProviderOrder(options.providerOrder);
  }

  url(path: string): string { return this.#baseUrl + path; }

  #redact(message: string): string {
    const key = this.#apiKey;
    const encoded = encodeURIComponent(key);
    const spellings = [key, JSON.stringify(key).slice(1, -1), encoded, encoded.replace(/%[0-9A-F]{2}/gu, (match) => match.toLowerCase())];
    if (!spellings.some((value) => message.includes(value))) return message;
    const safe = 'Gateway diagnostic contained a credential';
    return safe.includes(key) ? '' : safe;
  }

  error(status: number, body: unknown, fallback: string): GatewayHttpError {
    const detail = record(body) && record(body.error) ? body.error : body;
    const message = record(detail) && typeof detail.message === 'string' ? this.#redact(detail.message) : fallback;
    // Keep the complete wire envelope only when it is safe to expose, including its object keys.
    const json = record(body) ? JSON.stringify(body) : undefined;
    return new GatewayHttpError(status, message, record(body) && json !== undefined && this.#redact(json) === json ? body : undefined);
  }

  async guard<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); } catch (error) {
      if (typeof error === 'string' || error instanceof Error) {
        const message = typeof error === 'string' ? error : error.message;
        const safe = this.#redact(message);
        if (safe !== message || (error instanceof Error && error.cause !== undefined)) throw new Error(safe);
      } else {
        throw new Error('Gateway transport failed');
      }
      throw error;
    }
  }

  async request(method: 'GET' | 'POST', path: string, signal?: AbortSignal, body?: unknown, controls?: RouterNativeCallOptions, BatchError?: typeof BatchClientError): Promise<Response> {
    const model = requestModel(path, body);
    const headers = publicHeaders(controls, this.#headers, model === undefined ? undefined : this.#providerOrder.get(model));
    if (GEMINI_ROUTE.test(path)) headers.set('x-goog-api-key', this.#apiKey);
    else headers.set('authorization', 'Bearer ' + this.#apiKey);
    if (body !== undefined) headers.set('content-type', 'application/json');
    return this.guard(async () => {
      const payload = body === undefined ? undefined : BatchError ? stringifyBatchJson(body) : JSON.stringify(body);
      // Read after the body is serialized, which can outlast a short timeout while its timer cannot fire.
      throwIfPastDeadline(signal, controls);
      const response = await this.#fetch(this.url(path), {
        method, headers, redirect: 'manual', credentials: 'omit', cache: 'no-store',
        ...(signal === undefined ? {} : { signal }), ...(payload === undefined ? {} : { body: payload }),
      });
      if (this.#onResponseHeaders) {
        const metadata: Record<string, string> = {};
        response.headers.forEach((value, name) => {
          if (RESPONSE_HEADERS.has(name)) metadata[name] = this.#redact(value);
        });
        try { this.#onResponseHeaders(Object.freeze(metadata)); }
        catch (error) { await response.body?.cancel(); throw error; }
      }
      if (response.ok) {
        const served = controls?.onServed === undefined ? undefined : servedFromHeaders(response.headers);
        if (served !== undefined) {
          try { controls!.onServed!(served); } catch (error) { await response.body?.cancel(); throw error; }
        }
        return response;
      }
      const text = await response.text();
      let wire: unknown;
      try { wire = JSON.parse(text); } catch { /* Non-JSON HTTP errors still carry the status. */ }
      const error = this.error(response.status, wire, `${BatchError ? 'Batch' : 'Gateway'} request returned HTTP ${response.status}`);
      // A refused pin is the same error an embedded Router raises.
      const pinned = headers.get(PROVIDER_PIN_HEADER);
      const unserved = error.status === 422 ? providerNotServedFrom(error.error, error.message, pinned === null ? [] : sentPin(pinned)) : undefined;
      if (unserved !== undefined) throw unserved;
      if (BatchError) throw new BatchError(error.status, error.message, typeof error.code === 'string' ? error.code : undefined);
      throw error;
    });
  }
}

// The gateway takes a Gemini key only in x-goog-api-key. `GET /v1/models`
// shares the prefix and keeps Bearer, so match the whole route.
const GEMINI_ROUTE = /^\/v1\/models\/[^/]+:(?:generateContent|streamGenerateContent)(?:\?alt=sse)?$/u;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The model a request names: its body's, or for Gemini the one in its path. Discovery and Batch reads name none. */
function requestModel(path: string, body: unknown): string | undefined {
  const gemini = /^\/v1\/models\/([^/:]+):/u.exec(path);
  if (gemini !== null && GEMINI_ROUTE.test(path)) return decodeURIComponent(gemini[1]!);
  return record(body) && typeof body.model === 'string' ? body.model : undefined;
}

function publicHeaders(options?: RouterNativeCallOptions, defaults?: Headers, routerOrder?: readonly string[]): Headers {
  if (options?.onResponseProjectionReport) throw new TypeError('Response projection callbacks require an embedded Router. Use onResponseHeaders for a gateway.');
  if (options?.onFidelityDecision) throw new TypeError('Pre-dispatch fidelity callbacks require an embedded Router');
  const headers = new Headers(defaults);
  // Entries whose names differ only in case are one field sent twice, as
  // HTTP reads them: their values join in order, as fetch joins a record's.
  // Each joined field then replaces the Router's default of that name.
  const own = new Headers();
  for (const [name, value] of Object.entries(options?.headers ?? {})) {
    if (REQUEST_HEADERS.has(name.toLowerCase())) own.append(name, value);
  }
  // Only the call's own header is held to its option; a default header is the Router's.
  const callOrderHeader = own.get(PROVIDER_ORDER_HEADER) ?? undefined;
  if (options?.fidelity) headers.delete(FIDELITY_POLICY_HEADER);
  own.forEach((value, name) => headers.set(name, value));
  const raw = strictFidelityPolicyFromHeader(headers.get(FIDELITY_POLICY_HEADER));
  if (options?.fidelity) headers.set(FIDELITY_POLICY_HEADER, raw === 'strict' ? raw : options.fidelity);
  // The typed option narrows a header the call or the Router set; a header alone goes as written, for the gateway to read.
  if (options?.providers !== undefined) headers.set(PROVIDER_PIN_HEADER, formatProviderPin(callProviderPin(options.providers, headers.get(PROVIDER_PIN_HEADER))!));
  // The call's order (option, or header as written), else the Router's for the model, else a default header as written.
  if (options?.providerOrder !== undefined) headers.set(PROVIDER_ORDER_HEADER, formatProviderOrder(callProviderOrder(options.providerOrder, callOrderHeader)!));
  else if (callOrderHeader === undefined && routerOrder !== undefined) headers.set(PROVIDER_ORDER_HEADER, formatProviderOrder(routerOrder));
  return headers;
}

/** The pin a request sent, as far as it parses; the gateway refused it otherwise. */
function sentPin(header: string): readonly string[] {
  try { return providerPinFromHeader(header) ?? []; } catch { return []; }
}

export class GatewayHost {
  readonly #http: GatewayConnection;
  readonly batches: RouterBatches;
  constructor(options: RouterGatewayOptions) {
    this.#http = new GatewayConnection(options);
    this.batches = gatewayBatches(this.#http);
  }

  /** The gateway's model list; `deadline` is a started call's, from `keptCallDeadline`, when a call needs the list first. */
  async discover(signal?: AbortSignal, deadline: object = {}): Promise<RouterDiscovery> {
    const response = await this.#http.request('GET', '/v1/models', signal, undefined, deadline);
    const value = await response.json() as RouterDiscovery | null;
    if (value?.object !== 'list' || !Array.isArray(value.data) || !Array.isArray(value.models)) throw new GatewayHttpError(response.status, 'Invalid gateway model list');
    return value;
  }

  async retrieve(model: string, options?: RouterModelRetrieveOptions): Promise<RouterModelDetail> {
    const dialect = options?.clientDialectId;
    const query = dialect === undefined ? '' : `?${new URLSearchParams({ client_dialect_id: dialect })}`;
    const response = await this.#http.request('GET', `/v1/models/${encodeURIComponent(model)}${query}`, options?.signal);
    const value = await response.json() as RouterModelDetail | null;
    if (value?.object !== 'model' || typeof value.id !== 'string') throw new GatewayHttpError(response.status, 'Invalid gateway model');
    return value;
  }

  async limits(signal?: AbortSignal): Promise<RouterLimitsView> {
    const response = await this.#http.request('GET', '/v1/limits', signal);
    const value = await response.json() as RouterLimitsView | null;
    if (value?.object !== 'limits' || typeof value.key_id !== 'string' || !Array.isArray(value.budgets) || !Array.isArray(value.rate_limits)) throw new GatewayHttpError(response.status, 'Invalid gateway limits');
    return value;
  }

  async respond(op: NativeOperation, options?: RouterNativeCallOptions): Promise<unknown> {
    const response = await this.#http.request('POST', nativePath(op, false), options?.signal, op.body, options);
    const body: unknown = await response.json();
    if (op.count) {
      const count = { input_tokens: (body as { input_tokens: number }).input_tokens, estimated: response.headers.get('x-tokedex-token-count') === 'estimated' };
      const report = response.headers.get(FIDELITY_REPORT_HEADER);
      if (report === null) return count;
      try {
        return { ...count, fidelity: fidelityDecisionSchema.parse(JSON.parse(report)) };
      } catch {
        throw new GatewayHttpError(response.status, 'Invalid gateway token count fidelity report');
      }
    }
    return body;
  }

  async *stream(op: NativeOperation, options: RouterNativeCallOptions & { signal: AbortSignal }): AsyncIterable<unknown> {
    for await (const frame of this.streamFrames(op, options)) yield frame.data;
  }

  /** Tool orchestration also consumes the SSE event name required by the Messages decoder. */
  async *streamFrames(op: NativeOperation, options: RouterNativeCallOptions & { signal: AbortSignal }): AsyncIterable<{ event: string | undefined; data: Record<string, unknown> }> {
    const response = await this.#http.request('POST', nativePath(op, true), options.signal, op.body, options);
    if (!response.body || response.headers.get('content-type')?.split(';')[0]?.trim() !== 'text/event-stream') {
      await response.body?.cancel();
      throw new GatewayHttpError(response.status, 'Expected a gateway event stream');
    }
    const dialect = op.binding.clientDialectId;
    let terminal = false;
    const openCandidates = new Set<number>();
    // An injected fetch can resolve a body independent of its request signal.
    // Link cancellation to its readable side as well as the initial request.
    const readable = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal: options.signal });
    for await (const event of parseSse(readable)) {
      if (dialect === 'openai.chat-completions' && event.data === '[DONE]') return;
      let frame: unknown;
      try { frame = JSON.parse(event.data); } catch { throw new GatewayHttpError(response.status, 'Invalid gateway stream event'); }
      if (!record(frame) || event.event === 'error' || frame.type === 'error' || frame.error != null) throw this.#http.error(response.status, frame, 'Gateway returned a streaming error');
      const kind = frame.type ?? event.event;
      if (dialect === 'openai.responses') terminal ||= kind === 'response.completed' || kind === 'response.incomplete' || kind === 'response.failed';
      if (dialect === 'anthropic.messages') terminal ||= kind === 'message_stop';
      if (dialect === 'google.generate-content') {
        if (Array.isArray(frame.candidates)) {
          for (const [position, candidate] of frame.candidates.entries()) {
            if (!record(candidate)) throw new GatewayHttpError(response.status, 'Invalid gateway Gemini candidate');
            const index = candidate.index ?? position;
            if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) {
              throw new GatewayHttpError(response.status, 'Invalid gateway Gemini candidate index');
            }
            if (typeof candidate.finishReason === 'string' && candidate.finishReason.length > 0) {
              openCandidates.delete(index);
              terminal = true;
            } else {
              openCandidates.add(index);
            }
          }
        }
        if (record(frame.promptFeedback) && typeof frame.promptFeedback.blockReason === 'string' && frame.promptFeedback.blockReason.length > 0) terminal = true;
      }
      yield { event: event.event, data: frame };
    }
    if (!terminal || openCandidates.size > 0) throw new GatewayHttpError(response.status, 'Gateway stream ended before its terminal event');
  }

  lane(model: string, clientDialectId?: string, routing: Pick<RouterNativeCallOptions, 'providers' | 'providerOrder' | 'onServed'> = {}): ChatLane {
    return gatewayLane(this, model, (path) => this.#http.url(path), clientDialectId, routing);
  }
}
