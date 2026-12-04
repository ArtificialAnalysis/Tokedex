// What the gateway knows of limits: the gate it calls after authenticating an
// inference key and before reading its body, the admission that meters the
// request, and the refusal it turns into each dialect's envelope.
//
// The gate itself (budgets, ledger, rate buckets) is composed by the runtime
// and handed in, gateway-owned, so it survives every data-plane rebuild. Absent
// means user management is off: the gateway calls nothing here, and no response
// changes by a byte.
//
// Request-path safe: `control-plane/hot-path-isolation.test.ts` forbids the
// gateway from reaching `access/**`, so the contract re-exports this module's
// constants rather than the reverse.

import type { LifecycleObserver, Route, RouterLifecycleEvent } from '@tokedex/core';
import type { SpendProviderKey } from '@tokedex/ports';
import type { CanonicalResponse, Usage } from '@tokedex/core/ir';
import { GatewayError, PUBLIC_ERRORS } from '@tokedex/engine';
import type { AccessAuthority, AccessAuthResult, InferenceKeyAuth } from '../auth/access-types.js';
import type { PriceSnapshot } from '../pricing/pricer.js';
import type { SettlementClock } from '../pricing/price-usage.js';
import type { BilledAttempt, PriceKey, Pricer } from '../pricing/types.js';
import type { HostedTool } from '@tokedex/provider-configuration/pricing';
import type { LimitScopeKind, LimitWindow } from './snapshot.js';

/**
 * Gateway-owned codes, never engine error kinds. A 402 carries
 * `x-should-retry: false` because the OpenAI and Anthropic SDKs retry a 429
 * and every 5xx but not a 402 (and Google's documented retryable set is 408,
 * 429 and 5xx), so a spent budget never becomes a retry storm. A 503 is
 * answered only to subjects that have a budget, so a ledger outage never
 * stops unbudgeted traffic.
 */
export const LIMIT_ERRORS = {
  budget_exceeded: { status: PUBLIC_ERRORS.budget_exceeded.status },
  price_unavailable: { status: PUBLIC_ERRORS.price_unavailable.status },
  rate_limited: { status: PUBLIC_ERRORS.rate_limited.status },
  limits_unavailable: { status: PUBLIC_ERRORS.limits_unavailable.status },
} as const;

export type LimitErrorCode = keyof typeof LIMIT_ERRORS;

export const LIMIT_ERROR_HEADERS: Readonly<Record<LimitErrorCode, Readonly<Record<string, string>>>> = {
  budget_exceeded: { 'x-should-retry': 'false', 'cache-control': 'no-store' },
  price_unavailable: { 'x-should-retry': 'false', 'cache-control': 'no-store' },
  rate_limited: { 'cache-control': 'no-store' },
  limits_unavailable: { 'cache-control': 'no-store' },
};

/**
 * What a refusal may tell its caller. Only the scope's KIND is ever named,
 * never its id, so a key holder learns that "the workspace budget" is spent,
 * not which workspace or whose. Amounts are present only for the key's and
 * the user's own budgets (and never when the operator hides amounts).
 */
export interface LimitRefusalDetail {
  readonly scopeKind?: LimitScopeKind;
  readonly window?: LimitWindow;
  /** ISO time the window resets; null for a `total` budget, which never does. */
  readonly resetsAt?: string | null;
  readonly limitUsd?: string;
  readonly spentUsd?: string;
  readonly retryAfterMs?: number;
}

export class LimitRefusal extends Error {
  readonly code: LimitErrorCode;
  readonly status: (typeof LIMIT_ERRORS)[LimitErrorCode]['status'];
  readonly headers: Readonly<Record<string, string>>;
  readonly detail: LimitRefusalDetail;

  constructor(code: LimitErrorCode, message: string, detail: LimitRefusalDetail = {}, headers: Readonly<Record<string, string>> = {}) {
    super(message);
    this.name = 'LimitRefusal';
    this.code = code;
    this.status = LIMIT_ERRORS[code].status;
    this.detail = detail;
    this.headers = { ...LIMIT_ERROR_HEADERS[code], ...headers };
  }
}

/** The refusal's detail in the snake_case every public envelope carries it in. */
export function limitDetailWire(refusal: LimitRefusal): Readonly<Record<string, string | number | null>> | undefined {
  const detail = refusal.detail;
  const wire: Record<string, string | number | null> = {};
  if (detail.scopeKind !== undefined) wire['scope'] = detail.scopeKind;
  if (detail.window !== undefined) wire['window'] = detail.window;
  if (detail.resetsAt !== undefined) wire['resets_at'] = detail.resetsAt;
  if (detail.limitUsd !== undefined) wire['limit_usd'] = detail.limitUsd;
  if (detail.spentUsd !== undefined) wire['spent_usd'] = detail.spentUsd;
  if (detail.retryAfterMs !== undefined) wire['retry_after_ms'] = detail.retryAfterMs;
  return Object.keys(wire).length === 0 ? undefined : wire;
}

// ── The gate ─────────────────────────────────────────────────────────────────

export interface AdmitOptions {
  /**
   * The gateway-minted request id, which the request's spend settles under as
   * `<requestId>:<seq>`. Never client-derived: the ledger keeps the first
   * settlement under an id, so a repeated id would drop later spend.
   */
  readonly requestId: string;
  /**
   * A request that spends nothing, such as `count_tokens` or a Files call,
   * counts toward the rate limit, but no budget applies to it.
   */
  readonly spendsNothing?: boolean;
  /**
   * The prices the request is priced by, from `priceSnapshot` when it arrived:
   * its pre-check and every attempt's charge read this object, never a later edit.
   */
  readonly prices: PriceSnapshot;
}

/** One candidate deployment a request may reach, by the upstream identity it is priced by. */
export interface CandidatePrice {
  readonly key: PriceKey;
}

/**
 * What the soft pre-check prices, and what an attempt that ends without a
 * usage report is charged from: the request's estimated input and the output
 * it asked to allow.
 */
export interface RequestEstimate {
  readonly inputTokens: number;
  readonly maxOutputTokens?: number;
  /** Hosted tools the request lets the model call, each billed per call (`requestedHostedTools`). */
  readonly hostedTools?: readonly HostedTool[];
  /** Of those, the ones every call makes, whose calls no output item records (`hostedToolsEveryCall`). */
  readonly hostedToolsEveryCall?: readonly HostedTool[];
}

/** One target of a provider-managed fallback, as the meter charges it. */
export interface ProviderFallbackTarget {
  /** Its model on the dispatched provider; undefined for one the provider chooses itself. */
  readonly model: string | undefined;
  /**
   * The max_tokens it is sent when the request states one, its own or else
   * the request's; undefined when it inherits the maximum the gateway
   * resolved for the dispatched model.
   */
  readonly maxTokens: number | undefined;
}

/**
 * Elapsed milliseconds on a monotonic clock, separate from the price card's wall clock.
 * `cut()` holds the first client cancellation before cleanup. `cutAt()` is undefined until then.
 */
export interface StreamClock {
  now(): number;
  cut(): void;
  cutAt(): number | undefined;
}

/**
 * The usage a provider reports mid-stream, ahead of the event that carries it
 * (Anthropic's `message_delta`): the gateway reports into it, and the meter
 * charges it to the attempt then open, as it does a usage frame.
 */
export interface ProviderUsageChannel {
  report(usage: Usage): void;
  listen(listener: (usage: Usage) => void): void;
}

export function createProviderUsageChannel(): ProviderUsageChannel {
  const listeners: ((usage: Usage) => void)[] = [];
  return { report: (usage) => { for (const listener of listeners) listener(usage); }, listen: (listener) => { listeners.push(listener); } };
}

/** A StreamClock over `read`, by default the process's monotonic clock. */
export function createStreamClock(read: () => number = () => performance.now()): StreamClock {
  let cutAt: number | undefined;
  return { now: read, cut: () => { cutAt ??= read(); }, cutAt: () => cutAt };
}

export interface StreamCutPolicy {
  readonly medianAnswerOutputTokensPerSecond: number;
  readonly stopBoundMs: number;
  readonly relayLagBoundMs?: number | undefined;
}

/** What the meter needs to know about a plan to price its attempts. */
export interface MeterPlan {
  /** The current signed attempt only; cleared before every subsequent attempt. */
  readonly providerKey?: () => SpendProviderKey | undefined;
  /** Provenance of the credential that signed the current attempt. */
  readonly signedCredentialOrigin?: () => SpendProviderKey['origin'] | undefined;
  /** Shared with observation; absent when the meter alone captures its settlement clock. */
  readonly settlementClock?: SettlementClock;
  /** The upstream identity an attempt is priced by; the event's own provider and model when absent or undefined. */
  readonly keyFor?: (event: RouterLifecycleEvent) => PriceKey | undefined;
  /**
   * The attempts a provider billed within one call that `dispatched` sent,
   * when its response reports more than one; undefined when the call is its
   * own one billed attempt.
   */
  readonly billedAttempts?: (response: CanonicalResponse, dispatched: PriceKey) => readonly BilledAttempt[] | undefined;
  /**
   * The model that served a call `dispatched` sent when a provider fallback
   * handed it to another (a target the request named, or the provider's own
   * choice when the response's boundary names it), and its response bills no
   * attempts: the call's usage is priced at that model on the dispatched
   * ProviderApi. Undefined when the dispatched model served.
   */
  readonly servedModel?: (response: CanonicalResponse, dispatched: PriceKey) => string | undefined;
  /**
   * The further attempts a provider may bill within one call, in the order it
   * tries them (a provider-managed fallback's targets), each on the
   * dispatched provider. An attempt that ends before the provider reports
   * what it billed records a conservative estimate for each of them too.
   */
  readonly providerFallbacks?: readonly ProviderFallbackTarget[];
  /**
   * The most output a deployment declares it produces (its
   * `maxOutputTokens`), by deployment id; undefined when it declares none.
   * An attempt whose request names no maximum, and that ends without a usage
   * report, is charged its own deployment's ceiling of output.
   */
  readonly outputCeiling?: (deploymentId: string) => number | undefined;
  /**
   * The largest ceiling any deployment of the serving authority declares: the
   * output charged when neither the request nor the attempt's deployment names
   * one, if above DEFAULT_UNREPORTED_OUTPUT_TOKENS. Undefined when none declares one.
   */
  readonly largestOutputCeiling?: number;
  /** Whether the request streams its response. */
  readonly streamed?: boolean;
  /** The monotonic clock holds the instant the client explicitly cuts the stream. */
  readonly streamClock?: StreamClock;
  /** Policy backed by reviewed cancellation evidence for this exact route and wire operation. */
  readonly streamCutPolicyFor?: (route: Route) => StreamCutPolicy | undefined;
  /** Usage the provider reported before its terminal event, for the attempt open when it arrives. */
  readonly providerUsage?: ProviderUsageChannel;
  /**
   * Whether a deployment may reason, from its catalogue variants (`reasoning: enabled`
   * on any of them); undefined when the deployment declares no variant. A stream cut
   * before its usage is settled from what it relayed only when this is known.
   */
  readonly reasoningEnabled?: (deploymentId: string) => boolean | undefined;
}

/**
 * An admitted request. Every attempt it makes is settled once, by its own id,
 * whether it completed, failed or was cancelled, and `finish` (idempotent)
 * settles anything still open and releases the request's in-flight slots. A
 * gateway calls `finish` on every path out: the response, the stream's close, and
 * every error. It takes no outcome: an attempt is charged by the lifecycle
 * events it saw, and one still open at `finish` is a cancel however the gateway
 * ended.
 */
export interface Admission {
  /** Success headers naming the constraining budget and rate bucket; empty when nothing binds or the amounts are not the caller's to see. */
  readonly headers: Readonly<Record<string, string>>;
  /**
   * Once the body names the public model (and before `checkCandidates`): the
   * budgets on that model, in the key's workspace and across the
   * organisation, bind the request beside its key's. One that is spent
   * refuses it (402), and every attempt is charged to that model's scopes
   * too. Called at most once, before the first attempt.
   */
  model(publicModelId: string): void;
  /**
   * Before dispatch, over every deployment the request may reach: the
   * unknown-price policy (403 `price_unavailable`) and the soft pre-check,
   * which refuses (402) a request whose `max_tokens` of output, at the
   * cheapest candidate's rate, already exceeds what a binding budget has left.
   */
  checkCandidates(candidates: readonly CandidatePrice[], estimate: RequestEstimate): void;
  observer(plan?: MeterPlan): LifecycleObserver<RouterLifecycleEvent>;
  finish(): void;
}

export interface LimitsSelfView {
  readonly object: 'limits';
  readonly key_id: string;
  /** Every budget that binds the key, then every model's that binds a request naming that model (with its `model`). */
  readonly budgets: readonly Readonly<Record<string, string | number | boolean | null>>[];
  readonly rate_limits: readonly Readonly<Record<string, string | number>>[];
}

export interface LimitsGate {
  /** Throws `LimitRefusal`. Synchronous: counters and buckets are in memory. */
  admit(auth: InferenceKeyAuth, options: AdmitOptions): Admission;
  /** `GET /v1/limits` for the calling key. */
  selfView(auth: InferenceKeyAuth): LimitsSelfView;
  /**
   * The prices one request is priced by: these sources under the operator
   * overrides live now, frozen. Taken synchronously when the request arrives;
   * `admit` and `pricerFor` refuse any object this did not return.
   */
  priceSnapshot(sources: Omit<PriceSnapshot, 'overrides'>): PriceSnapshot;
  /** The pricer observability costs spans with: the one the ledger charges with, over the request's snapshot. */
  pricerFor(prices: PriceSnapshot): Pricer;
  /**
   * A request's input as the soft pre-check and the usage-less estimates count
   * it: a token per four bytes of the body the gateway read, so a body is never
   * serialized a second time just to be measured.
   */
  estimateInputTokens(bodyBytes: number): number;
}

/**
 * User Management as the gateway is handed it: the access authority `/v1`
 * authenticates inference keys against, and the gate those keys are admitted
 * through. The runtime opens the two together, and both are gateway-owned: every
 * build of the gateway gets the same pair, so a key mutation swaps what the next
 * request reads without a rebuild, and a rebuild never refills a bucket or
 * forgets spend. Absent means off, and no response changes.
 */
export interface GatewayUserManagement {
  readonly access: AccessAuthority;
  readonly limits: LimitsGate;
}

/**
 * The output a request asks to allow. Every dialect's field is read and the
 * largest wins: a decoder prefers one field over another (Chat's
 * `max_completion_tokens` over `max_tokens`), so a request naming two must
 * never be priced by the smaller while the upstream is allowed the larger.
 */
export function requestedMaxOutputTokens(body: unknown): number | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const record = body as Record<string, unknown>;
  const generation = record['generationConfig'];
  // A provider-managed fallback target may allow more output than the request.
  const fallbacks = Array.isArray(record['fallbacks']) ? (record['fallbacks'] as unknown[]) : [];
  const candidates = [
    record['max_completion_tokens'],
    record['max_tokens'],
    record['max_output_tokens'],
    typeof generation === 'object' && generation !== null ? (generation as Record<string, unknown>)['maxOutputTokens'] : undefined,
    ...fallbacks.map((target) => (typeof target === 'object' && target !== null ? (target as Record<string, unknown>)['max_tokens'] : undefined)),
  ];
  let largest: number | undefined;
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && (largest === undefined || value > largest)) largest = value;
  }
  return largest;
}

/**
 * The hosted tools a request lets the model call, whatever its dialect: a
 * Responses or Messages tool whose type names web search, file search, a code
 * interpreter or code execution, or image generation; Chat Completions'
 * `web_search_options`; Gemini's Google Search and Maps grounding. Read broadly, since
 * a tool a decoder would refuse costs nothing, while one it forwards and this
 * missed would be billed per call and never counted.
 */
export function requestedHostedTools(body: unknown): readonly HostedTool[] {
  if (typeof body !== 'object' || body === null) return [];
  const record = body as Record<string, unknown>;
  const found = new Set<HostedTool>();
  const options = record['web_search_options'];
  if (options !== undefined && options !== null) found.add('web_search');
  const tools = record['tools'];
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (typeof tool !== 'object' || tool === null) continue;
    const entry = tool as Record<string, unknown>;
    const type = typeof entry['type'] === 'string' ? entry['type'] : '';
    if (type.startsWith('web_search')) found.add('web_search');
    else if (type.startsWith('file_search')) found.add('file_search');
    else if (type.startsWith('code_interpreter') || type.startsWith('code_execution')) found.add('code_interpreter');
    else if (type.startsWith('image_generation')) found.add('image_generation');
    // Gemini bills a Maps grounding query as it does a Search query.
    for (const grounding of ['googleSearch', 'google_search', 'googleSearchRetrieval', 'google_search_retrieval', 'googleMaps', 'google_maps']) {
      if (entry[grounding] !== undefined && entry[grounding] !== null) found.add('web_search');
    }
  }
  return [...found];
}

/**
 * The hosted tools a request makes on every call without recording them as
 * output items: a Chat Completions search model searches on each request its
 * `web_search_options` names, and its answer carries only citations.
 */
export function hostedToolsEveryCall(body: unknown): readonly HostedTool[] {
  if (typeof body !== 'object' || body === null) return [];
  const options = (body as Record<string, unknown>)['web_search_options'];
  return options === undefined || options === null ? [] : ['web_search'];
}

/** What a request the gateway read `bodyBytes` of asks for, as the gate prices it before dispatch. */
export function requestEstimate(gate: Pick<LimitsGate, 'estimateInputTokens'>, body: unknown, bodyBytes: number): RequestEstimate {
  const maxOutputTokens = requestedMaxOutputTokens(body);
  const hostedTools = requestedHostedTools(body);
  const everyCall = hostedToolsEveryCall(body);
  return {
    inputTokens: gate.estimateInputTokens(bodyBytes),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(hostedTools.length === 0 ? {} : { hostedTools }),
    ...(everyCall.length === 0 ? {} : { hostedToolsEveryCall: everyCall }),
  };
}

/**
 * The key `GET /v1/limits` reports on: the calling inference key, whose view
 * holds only its own and its user's amounts. Any other principal is refused,
 * in the gateway's own envelope, which frames the view itself.
 */
export function limitsReader(principal: AccessAuthResult): InferenceKeyAuth {
  if (principal.kind !== 'inference') throw new GatewayError('Forbidden', 'limits are read with an inference key');
  return principal;
}

/**
 * The body a metered request is dispatched with: a stream that opted out of
 * its usage frame (`stream_options.include_usage: false`) asks the upstream
 * for it anyway, because without it the attempt can only be estimated.
 * The caller then receives the usage frame a stream
 * naming no `stream_options` already gets. Any other body is returned as is.
 */
export function withUpstreamUsage(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  const options = record['stream_options'];
  if (record['stream'] !== true || typeof options !== 'object' || options === null || Array.isArray(options)) return body;
  if ((options as Record<string, unknown>)['include_usage'] !== false) return body;
  return { ...record, stream_options: { ...(options as Record<string, unknown>), include_usage: true } };
}
