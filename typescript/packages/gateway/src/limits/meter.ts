// What one admitted request is charged, attempt by attempt.
//
// The meter listens to the request's lifecycle events, in both shapes (chat
// events and canonical ones), and settles every provider attempt exactly
// once, under `<requestId>:<seq>`: the gateway mints the request id and the
// meter numbers the attempts, so nothing a client sends can make two attempts
// collide or replay one. A call the provider billed as several attempts of its
// own (Anthropic's provider-managed fallbacks retry server-side and report
// each one) settles each under `<requestId>:<seq>.<n>`, at its own model's
// price, and one whose model the provider did not name as unpriced. Such a
// call that ends before the provider reports them is charged an estimate
// once for every attempt it may have billed: the dispatched model, then each
// fallback target in turn, each at its own price (one the provider chooses
// itself is unpriced) and with the output its upstream was allowed (its own
// max_tokens, else the request's, else the dispatched model's), never raised
// by what another attempt streamed. A failover's failed attempts are settled
// too, each by what it cost:
//
//   completed with usage, or cut off  the priced usage
//     after its stream's terminal
//     frame reported it
//   refused by the provider (an HTTP  0: it was refused before producing anything
//     status) before any output
//   never reached the provider        0: the connection was refused or the name
//                                     did not resolve, so nothing was sent
//   anything else without usage:      an estimate of the input
//     completed without it, failed    it dispatched (`dispatched-input.ts`: the
//     (network, timeout, mid-stream), request it sent, history the gateway
//     cancelled, or still open when   replayed, what it made the provider
//     the gateway finishes            fetch or read, never less than the body)
//                                     plus the output it allowed: its request's
//                                     max_tokens, which every attempt is sent
//                                     as stated; when the request names none,
//                                     the most its own deployment declares it
//                                     produces (`maxOutputTokens`); when it
//                                     declares none, the largest any
//                                     deployment of the serving authority
//                                     declares, but never less than
//                                     DEFAULT_UNREPORTED_OUTPUT_TOKENS; never
//                                     less than what streamed
//
// An attempt without usage is charged an estimate, not what was seen: a
// provider bills hidden reasoning that never streams, and a non-stream call
// cut off by its client usually runs to its end upstream. An attempt cut off
// before its usage frame therefore still records estimated spend. The gateway
// asks every stream's upstream for usage (`withUpstreamUsage`), so a finished call is priced
// from what the provider reported; the estimate is for calls that could not
// be. Estimates are marked `estimated`, so reports say how much of a total is.
//
// A hosted tool (a web search, a file search, ...) is billed per call beside
// the tokens: its calls are counted from the output items that record them
// (in the result, and as a stream announces them), and an attempt cut off
// before its result is charged at least one call of every hosted tool the
// request allowed, since it cannot say how many ran. A tool every attempt
// makes without recording it (a Chat Completions search model's search) is
// charged one call an attempt.
//
// A prompt-cache write is billed above the input rate, so an estimate whose
// request placed a breakpoint prices its input as written to the cache, and
// a write no usage report attributes to a TTL is priced at the longest TTL
// the request named (an hour's rate when it named an hour).

import type { ChatDelta, LifecycleEvent, LifecycleObserver, RouterErrorData, RouterLifecycleEvent, Usage } from '@tokedex/core';
import type { CanonicalResponse, CanonicalStreamEvent, ModelInvocationResult, ModelStreamEvent } from '@tokedex/core/ir';
import { isStorableText, type SpendScope, type SpendSettlement, type SpendUsageDetail } from '@tokedex/ports';
import { billedKey, costCall, createSettlementClock, isSettlementEvent } from '../pricing/price-usage.js';
import type { CallCost, PriceKey, Pricer } from '../pricing/types.js';
import type { HostedTool, PricedUsage } from '@tokedex/provider-configuration/pricing';
import { requestedCacheTtlSeconds, withCacheTtl } from '../pricing/cache-ttl.js';
import { createHostedCallTally, type HostedCallTally } from '../pricing/hosted-calls.js';
import { dispatchedInput, type DispatchedInput } from './dispatched-input.js';
import type { MeterPlan } from './port.js';

/**
 * Policy, not a catalogue fact: the least output an attempt without a usage
 * report is charged when neither its request nor its own deployment names an
 * output limit. A larger declared ceiling anywhere in the serving authority
 * raises it (`MeterPlan.largestOutputCeiling`); a smaller one never lowers it,
 * so a catalogue refresh or an embedder's authority cannot undercharge an
 * undeclared attempt. A caller bounds its own estimate by sending
 * `max_tokens`, the same number the soft pre-check prices.
 */
export const DEFAULT_UNREPORTED_OUTPUT_TOKENS = 128_000;

export interface MeterOptions {
  /** Gateway-minted, never client-derived. */
  readonly requestId: string;
  readonly admittedAt: number;
  /** The chain every attempt is charged to, narrowest first. */
  readonly scopes: readonly SpendScope[];
  readonly pricer: Pricer;
  readonly settle: (entry: SpendSettlement) => void;
  readonly now: () => number;
  /** The request's input in tokens, estimated from its body once the gateway has read it. */
  readonly inputEstimate: () => number;
  /** The most output the request allowed, in tokens (its max_tokens); undefined when it names none. */
  readonly outputBound: () => number | undefined;
  /** The hosted tools the request allowed, each billed per call. */
  readonly hostedTools?: () => readonly HostedTool[];
  /** Of those, the ones every attempt makes, whose calls no output item records. */
  readonly hostedToolsEveryCall?: () => readonly HostedTool[];
  readonly warn: (message: string) => void;
}

export interface RequestMeter {
  observer(plan?: MeterPlan): LifecycleObserver<RouterLifecycleEvent>;
  /** Settles an attempt still open as a cancel; idempotent, and anything after it is ignored. */
  finish(): void;
  /** Settled attempts so far, for tests and the leak sweep. */
  readonly settled: number;
}

interface Attempt {
  readonly seq: number;
  readonly key: PriceKey;
  /** Captured when this attempt closes, shared with its observation when present. */
  readonly settlementTime: () => number;
  readonly deploymentId?: string;
  readonly plan: MeterPlan | undefined;
  /** The request this attempt dispatched, as its `pre-submit` carried it. */
  readonly request: unknown;
  /** Sized once, and only if needed: most attempts report their usage. */
  dispatched?: DispatchedInput;
  /** Read once, and only if needed: the longest prompt-cache TTL the request placed. */
  cacheTtl?: { readonly seconds: number | undefined };
  sawOutput: boolean;
  streamedBytes: number;
  streamedUsage?: PricedUsage;
  /** The input side of a usage a provider reported before its stream ended (Anthropic's `message_start`). */
  reportedInput?: PricedUsage;
  /** The response the attempt returned, for the attempts its provider billed within it. */
  response?: CanonicalResponse | undefined;
  readonly hostedCalls: HostedCallTally;
}

/** Every output item a result carries, across its responses. */
function resultItems(result: unknown): readonly unknown[] {
  const responses = (result as { readonly responses?: unknown } | undefined)?.responses;
  if (!Array.isArray(responses)) return [];
  return responses.flatMap((response) => {
    const output = (response as { readonly output?: unknown } | null)?.output;
    return Array.isArray(output) ? output : [];
  });
}

const encoder = new TextEncoder();
const byteLength = (text: string | undefined): number => text === undefined ? 0 : encoder.encode(text).byteLength;

/** What an attempt whose model nobody named costs: nothing anyone can price. */
const UNPRICED: CallCost = { costNanoUsd: 0, pricing: 'unpriced' };

/** The longest text the spend store keeps in a settlement's field. */
const SETTLED_TEXT_MAX = 256;

/**
 * A model as its provider named it, in a form the spend store keeps: without
 * a NUL or half a surrogate pair, and cut to the store's length between
 * characters. A settlement the store refuses is not counted at all, so a
 * name it could not keep would let the attempt go uncharged. Undefined when
 * nothing is left: the attempt is then one whose model nobody named.
 */
function settledModel(model: string): string | undefined {
  if (model.length <= SETTLED_TEXT_MAX && isStorableText(model)) return model === '' ? undefined : model;
  let kept = '';
  // By code point, so a surrogate pair is never split and half of one comes alone.
  for (const char of model) {
    if (char === '\u0000') continue;
    const storable = char.length === 1 && char >= '\uD800' && char <= '\uDFFF' ? '\uFFFD' : char;
    if (kept.length + storable.length > SETTLED_TEXT_MAX) break;
    kept += storable;
  }
  return kept === '' ? undefined : kept;
}

/**
 * A token count as the spend store keeps it. One a provider reported that is
 * not a non-negative safe integer was priced as none (`priceUsage`), and is
 * recorded so: the store would refuse the settlement otherwise.
 */
function settledTokens(count: number): number {
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

/**
 * A legacy-shaped usage report. The engine's lifecycle bridge projects a
 * canonical completion into this shape and zero-fills a usage the provider
 * never reported, so an all-zero report is read as no report: a call that
 * reached a provider always read some input.
 */
function chatUsage(usage: Usage | undefined): PricedUsage | undefined {
  if (usage === undefined) return undefined;
  if (usage.inputTokens === 0 && usage.outputTokens === 0 && (usage.totalTokens ?? 0) === 0) return undefined;
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.cachedInputTokens === undefined ? {} : { cachedInputTokens: usage.cachedInputTokens }),
    ...(usage.cacheCreationInputTokens === undefined ? {} : { cacheCreationInputTokens: usage.cacheCreationInputTokens }),
    ...(usage.reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens: usage.reasoningOutputTokens }),
  };
}

type CanonicalUsage = NonNullable<ModelInvocationResult['responses'][number]['usage']>;

function canonicalUsage(usage: CanonicalUsage | null | undefined): PricedUsage | undefined {
  if (usage === undefined || usage === null) return undefined;
  const cached = usage.inputTokensDetails?.cachedTokens;
  const written = usage.inputTokensDetails?.cacheWriteTokens;
  const reasoning = usage.outputTokensDetails?.reasoningTokens;
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(cached === undefined ? {} : { cachedInputTokens: cached }),
    ...(written === undefined ? {} : { cacheCreationInputTokens: written }),
    ...(reasoning === undefined ? {} : { reasoningOutputTokens: reasoning }),
  };
}

/** A multi-response invocation reports its own total; otherwise its responses' usages add up. */
function resultUsage(result: ModelInvocationResult): PricedUsage | undefined {
  const invocation = canonicalUsage(result.invocation?.usage);
  if (invocation !== undefined) return invocation;
  const each = result.responses.map((response) => canonicalUsage(response.usage));
  if (each.length === 0 || each.some((usage) => usage === undefined)) return undefined;
  const sum = (field: keyof PricedUsage): number | undefined => {
    if (each.some((usage) => usage![field] === undefined)) return undefined;
    return each.reduce((total, usage) => total + (usage![field] as number), 0);
  };
  const cached = sum('cachedInputTokens');
  const written = sum('cacheCreationInputTokens');
  const reasoning = sum('reasoningOutputTokens');
  return {
    inputTokens: sum('inputTokens') ?? 0,
    outputTokens: sum('outputTokens') ?? 0,
    ...(cached === undefined ? {} : { cachedInputTokens: cached }),
    ...(written === undefined ? {} : { cacheCreationInputTokens: written }),
    ...(reasoning === undefined ? {} : { reasoningOutputTokens: reasoning }),
  };
}

function chatBytes(delta: ChatDelta): number {
  return byteLength(delta.text) + byteLength(delta.reasoning) + byteLength(delta.toolCallDelta?.argumentsChunk);
}

function canonicalBytes(event: ModelStreamEvent): number {
  const canonical = event.event as CanonicalStreamEvent | { readonly type: 'invocation.completed' };
  switch (canonical.type) {
    case 'response.output_text.delta':
    case 'response.reasoning_text.delta':
    case 'response.reasoning_summary_text.delta':
    case 'response.function_call_arguments.delta':
    case 'response.custom_tool_call_input.delta':
      return byteLength(canonical.delta);
    default:
      return 0;
  }
}

function canonicalTerminalResponse(event: ModelStreamEvent): CanonicalResponse | undefined {
  const canonical = event.event as CanonicalStreamEvent | { readonly type: 'invocation.completed' };
  if (canonical.type === 'response.completed' || canonical.type === 'response.incomplete' || canonical.type === 'response.failed') return canonical.response;
  return undefined;
}

/** The output items a canonical stream event announces or completes. */
function canonicalItems(event: ModelStreamEvent): readonly unknown[] {
  const canonical = event.event as { readonly type?: string; readonly item?: unknown; readonly response?: { readonly output?: unknown } };
  if (canonical.type === 'response.output_item.added' || canonical.type === 'response.output_item.done') return [canonical.item];
  if (canonical.type === 'response.completed' || canonical.type === 'response.incomplete') return Array.isArray(canonical.response?.output) ? canonical.response.output : [];
  return [];
}

/** A usage a provider reported as its stream opened, before any output: the input it read. */
function canonicalOpeningUsage(event: ModelStreamEvent): PricedUsage | undefined {
  const canonical = event.event as CanonicalStreamEvent | { readonly type: 'invocation.completed' };
  if (canonical.type !== 'response.created' && canonical.type !== 'response.in_progress') return undefined;
  const usage = canonicalUsage(canonical.response.usage);
  return usage === undefined || usage.inputTokens <= 0 ? undefined : usage;
}

/**
 * Nothing was served before the attempt ended: the provider refused it with an
 * HTTP status, the call was never valid to send, or it never left (the
 * connection was refused or the host did not resolve).
 */
function servedNothing(error: RouterErrorData): boolean {
  if (error.kind === 'Configuration') return true;
  if (error.kind === 'Network') return error.subkind === 'ConnectionRefused' || error.subkind === 'DnsFailure';
  return error.kind === 'Provider' && typeof error.statusCode === 'number' && error.statusCode >= 400 && error.invalidResponse !== true;
}

function isInvocationResult(value: unknown): value is ModelInvocationResult {
  return typeof value === 'object' && value !== null && Array.isArray((value as { readonly responses?: unknown }).responses);
}

/** The one response a single-response invocation returned. */
function soleResponse(result: ModelInvocationResult): CanonicalResponse | undefined {
  return result.responses.length === 1 ? result.responses[0] : undefined;
}

/**
 * What of a priced usage an unpriced attempt keeps beside its token sums:
 * whether it is an estimate, its cache writes by TTL and its hosted tool
 * calls. Undefined when it has none of them.
 */
export function usageDetailOf(usage: PricedUsage, estimated: boolean): SpendUsageDetail | undefined {
  const ttls = usage.cacheCreationByTtl?.map((entry) => ({ ttlSeconds: settledTokens(entry.ttlSeconds), tokens: settledTokens(entry.tokens) }));
  const tools = Object.entries(usage.toolCalls ?? {}).filter((entry): entry is [string, number] => (entry[1] ?? 0) > 0)
    .map(([tool, calls]) => [tool, settledTokens(calls)] as const);
  const detail: SpendUsageDetail = {
    ...(estimated ? { estimated: true as const } : {}),
    ...(ttls === undefined || ttls.length === 0 ? {} : { cacheCreationByTtl: ttls }),
    ...(tools.length === 0 ? {} : { toolCalls: Object.fromEntries(tools) }),
  };
  return Object.keys(detail).length === 0 ? undefined : detail;
}

export function createRequestMeter(options: MeterOptions): RequestMeter {
  const settlementClock = createSettlementClock(() => Math.max(options.now(), options.admittedAt));
  let seq = 0;
  let settledCount = 0;
  let attempt: Attempt | undefined;
  let selected: { readonly key?: PriceKey; readonly deploymentId?: string } = {};
  let finished = false;

  /** The attempt's hosted tool calls; an unfinished one is charged at least one of each tool the request allowed. */
  function hostedCallsOf(current: Attempt, unfinished: boolean): PricedUsage['toolCalls'] {
    return current.hostedCalls.counts([...(unfinished ? options.hostedTools?.() ?? [] : []), ...(options.hostedToolsEveryCall?.() ?? [])]);
  }

  function withHostedCalls(current: Attempt, usage: PricedUsage, unfinished: boolean): PricedUsage {
    const toolCalls = hostedCallsOf(current, unfinished);
    return toolCalls === undefined ? usage : { ...usage, toolCalls };
  }

  function cacheTtlOf(current: Attempt): number | undefined {
    current.cacheTtl ??= { seconds: requestedCacheTtlSeconds(current.request) };
    return current.cacheTtl.seconds;
  }

  function dispatchedOf(current: Attempt): DispatchedInput {
    current.dispatched ??= dispatchedInput(current.request);
    return current.dispatched;
  }

  /** The most output the attempt's own deployment declares it produces; undefined when it declares none. */
  function ceilingOf(current: Attempt): number | undefined {
    return current.deploymentId === undefined ? undefined : current.plan?.outputCeiling?.(current.deploymentId);
  }

  /**
   * The most output an attempt was allowed: its request's max_tokens, which a
   * codec sends as stated, past a lower ceiling too; when the request names
   * none, its own deployment's ceiling, else the largest the serving
   * authority declares or DEFAULT_UNREPORTED_OUTPUT_TOKENS, whichever is more.
   */
  function allowedOutput(current: Attempt): number {
    const requested = options.outputBound();
    return requested === undefined ? undeclaredBound(current) : Math.max(0, Math.trunc(requested));
  }

  function undeclaredBound(current: Attempt): number {
    return ceilingOf(current) ?? Math.max(current.plan?.largestOutputCeiling ?? 0, DEFAULT_UNREPORTED_OUTPUT_TOKENS);
  }

  /**
   * An estimate for an attempt that reported no usage: the
   * input it dispatched (or what its provider already said it read), and the
   * output it was allowed, but never less than `streamed`.
   */
  function estimate(current: Attempt, allowed = allowedOutput(current), streamed = current.streamedBytes): PricedUsage {
    const outputTokens = Math.max(streamed, allowed);
    if (current.reportedInput !== undefined) return withHostedCalls(current, withRequestedCacheTtl(current, { ...current.reportedInput, outputTokens }), true);
    const body = Math.max(0, Math.trunc(options.inputEstimate()));
    const dispatched = dispatchedOf(current);
    const inputTokens = Math.max(body, dispatched.tokens);
    // A request that placed a cache breakpoint may have written all of it.
    const ttl = cacheTtlOf(current);
    const usage: PricedUsage = ttl === undefined
      ? { inputTokens, outputTokens }
      : { inputTokens, outputTokens, cacheCreationInputTokens: inputTokens, cacheCreationByTtl: [{ ttlSeconds: ttl, tokens: inputTokens }] };
    return withHostedCalls(current, usage, true);
  }

  function withRequestedCacheTtl(current: Attempt, usage: PricedUsage): PricedUsage {
    return (usage.cacheCreationInputTokens ?? 0) <= 0 ? usage : withCacheTtl(usage, cacheTtlOf(current));
  }

  /**
   * An attempt ended without its completion: the usage its stream's terminal
   * frame already reported when one arrived (the call is over upstream), and
   * a conservative estimate otherwise.
   */
  function unfinished(current: Attempt): { readonly usage: PricedUsage; readonly unfinished: true } | { readonly estimate: PricedUsage } {
    return current.streamedUsage === undefined ? { estimate: estimate(current) } : { usage: current.streamedUsage, unfinished: true };
  }

  /** `unfinished`: the usage came from a stream's terminal frame, not the attempt's result. */
  function close(current: Attempt, charge: { readonly usage?: PricedUsage; readonly estimate?: PricedUsage; readonly free?: true; readonly unfinished?: true }): void {
    if (attempt === current) attempt = undefined;
    const settledAt = current.settlementTime();
    const billed = charge.usage === undefined || current.response === undefined ? undefined : current.plan?.billedAttempts?.(current.response, current.key);
    if (billed !== undefined && billed.length > 0) {
      billed.forEach((entry, index) => {
        const usage = withRequestedCacheTtl(current, entry.usage);
        // The returned output, and the hosted calls it records, are the last attempt's.
        const charged = index === billed.length - 1 ? withHostedCalls(current, usage, charge.unfinished === true) : usage;
        const key = keyOn(current, entry.model);
        record(current, settledAt, `${current.seq}.${index + 1}`, key ?? { provider: current.key.provider }, key === undefined ? UNPRICED : costCall({ key, at: settledAt, usage: charged }, options.pricer), entry.usage, { usage: charged, estimated: false });
      });
      return;
    }
    const fallbacks = current.plan?.providerFallbacks ?? [];
    const bound = charge.estimate;
    if (bound !== undefined && fallbacks.length > 0) {
      // Nothing says which attempts the provider billed, so every one it may
      // have is charged the bound: the dispatched model, then each target.
      // A target's upstream is sent its own max_tokens, else the request's,
      // else the maximum resolved for the dispatched model, its deployment's
      // ceiling (the engine refuses a target whose own ceiling is lower).
      // What streamed is no floor for a target: it came from the one attempt
      // that served, which the provider held to its own maximum, and the
      // dispatched attempt's bound already counts it.
      record(current, settledAt, `${current.seq}.1`, current.key, costCall({ key: current.key, at: settledAt, estimate: bound }, options.pricer), bound, { usage: bound, estimated: true });
      const inherited = undeclaredBound(current);
      fallbacks.forEach((target, index) => {
        const targetBound = estimate(current, target.maxTokens ?? inherited, 0);
        const key = keyOn(current, target.model);
        record(current, settledAt, `${current.seq}.${index + 2}`, key ?? { provider: current.key.provider }, key === undefined ? UNPRICED : costCall({ key, at: settledAt, estimate: targetBound }, options.pricer), targetBound, { usage: targetBound, estimated: true });
      });
      return;
    }
    // A usage the provider reported for the whole call is the serving model's: a named fallback target's when one served.
    const served = charge.usage === undefined || current.response === undefined ? undefined : current.plan?.servedModel?.(current.response, current.key);
    const key = served === undefined ? current.key : billedKey(current.key, served);
    const reported = charge.usage === undefined ? undefined : withHostedCalls(current, withRequestedCacheTtl(current, charge.usage), charge.unfinished === true);
    const cost = charge.free === true
      ? { costNanoUsd: 0, pricing: 'none' as const }
      : costCall({
          key,
          at: settledAt,
          ...(reported === undefined ? {} : { usage: reported }),
          ...(charge.estimate === undefined ? {} : { estimate: charge.estimate }),
        }, options.pricer);
    const priced = reported !== undefined ? { usage: reported, estimated: false } : charge.estimate === undefined ? undefined : { usage: charge.estimate, estimated: true };
    record(current, settledAt, String(current.seq), key, cost, charge.usage ?? charge.estimate, priced);
  }

  /** A model billed within the attempt, on the attempt's ProviderApi; undefined when the provider did not name it. */
  function keyOn(current: Attempt, model: string | undefined): PriceKey | undefined {
    return model === undefined ? undefined : billedKey(current.key, model);
  }

  /**
   * Settles one billed attempt under `<requestId>:<attemptId>`. `priced` is
   * the usage it was priced from (or would have been): an unpriced attempt
   * keeps what of it the token sums leave out, so a price set later charges
   * it what this one would have.
   */
  function record(current: Attempt, settledAt: number, attemptId: string, billed: { readonly provider: string; readonly model?: string }, cost: CallCost, usage: PricedUsage | undefined,
    priced?: { readonly usage: PricedUsage; readonly estimated: boolean }): void {
    const model = billed.model === undefined ? undefined : settledModel(billed.model);
    // The ProviderApi it was priced on, which a later catalogue price names: a
    // model the provider billed in place of the dispatched one has no deployment to read it from.
    const providerApiId = (billed as Partial<PriceKey>).providerApiId;
    const detail = cost.pricing === 'unpriced' && priced !== undefined ? usageDetailOf(priced.usage, priced.estimated) : undefined;
    const usageDetail = cost.pricing !== 'unpriced' || priced === undefined ? undefined
      : providerApiId === undefined ? detail : { ...detail, providerApiId };
    const providerKey = current.plan?.providerKey?.();
    const entry: SpendSettlement = {
      settlementId: `${options.requestId}:${attemptId}`,
      kind: 'attempt',
      admittedAt: options.admittedAt,
      settledAt,
      scopes: options.scopes,
      costNanoUsd: cost.costNanoUsd,
      pricing: cost.pricing,
      requestId: options.requestId,
      provider: billed.provider,
      ...(providerKey === undefined ? {} : { providerKey: { id: providerKey.id, slot: providerKey.slot, origin: providerKey.origin } }),
      ...(model === undefined ? {} : { model }),
      // The dispatched deployment served only what was billed at its own model.
      ...(current.deploymentId === undefined || billed.model !== current.key.model ? {} : { deploymentId: current.deploymentId }),
      ...(cost.source === undefined ? {} : { priceSource: cost.source }),
      ...(cost.version === undefined ? {} : { priceVersion: cost.version }),
      ...(usage === undefined ? {} : {
        usage: {
          inputTokens: settledTokens(usage.inputTokens),
          outputTokens: settledTokens(usage.outputTokens),
          ...(usage.cachedInputTokens === undefined ? {} : { cachedInputTokens: settledTokens(usage.cachedInputTokens) }),
          ...(usage.cacheCreationInputTokens === undefined ? {} : { cacheCreationInputTokens: settledTokens(usage.cacheCreationInputTokens) }),
          ...(usage.reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens: settledTokens(usage.reasoningOutputTokens) }),
        },
      }),
      ...(usageDetail === undefined ? {} : { usageDetail }),
    };
    settledCount += 1;
    try {
      options.settle(entry);
    } catch (error) {
      options.warn(`[tokedex] a spend settlement was refused: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function onEvent(plan: MeterPlan | undefined, event: RouterLifecycleEvent): void {
    if (finished) return;
    switch (event.stage) {
      case 'route-select': {
        const deploymentId = event.route.deploymentId;
        selected = { ...(plan?.keyFor?.(event) === undefined ? {} : { key: plan.keyFor(event)! }), ...(deploymentId === undefined ? {} : { deploymentId }) };
        return;
      }
      case 'pre-submit': {
        // A new attempt: one left open by a missed terminal is charged as a cancel first.
        if (attempt !== undefined) close(attempt, unfinished(attempt));
        seq += 1;
        attempt = {
          seq,
          key: { ...(selected.key ?? { provider: event.providerName, model: event.model }), ...(selected.deploymentId === undefined ? {} : { deploymentId: selected.deploymentId }) },
          settlementTime: (plan?.settlementClock ?? settlementClock)(event),
          ...(selected.deploymentId === undefined ? {} : { deploymentId: selected.deploymentId }),
          plan,
          request: (event as { readonly request?: unknown }).request,
          hostedCalls: createHostedCallTally(),
          sawOutput: false,
          streamedBytes: 0,
        };
        selected = {};
        return;
      }
      case 'chunk': {
        if (attempt === undefined) return;
        if (isSettlementEvent(event)) attempt.settlementTime();
        attempt.sawOutput = true;
        if ('protocol' in event) {
          attempt.streamedBytes += canonicalBytes(event.event);
          for (const item of canonicalItems(event.event)) attempt.hostedCalls.note(item);
          const terminal = canonicalTerminalResponse(event.event);
          if (terminal !== undefined) {
            attempt.response = terminal;
            attempt.hostedCalls.noteResponse(terminal);
          }
          const usage = canonicalUsage(terminal?.usage);
          if (usage !== undefined) attempt.streamedUsage = usage;
          const opening = canonicalOpeningUsage(event.event);
          if (opening !== undefined) attempt.reportedInput = { inputTokens: opening.inputTokens, outputTokens: 0, ...(opening.cachedInputTokens === undefined ? {} : { cachedInputTokens: opening.cachedInputTokens }), ...(opening.cacheCreationInputTokens === undefined ? {} : { cacheCreationInputTokens: opening.cacheCreationInputTokens }) };
        } else {
          const delta = (event as Extract<LifecycleEvent, { readonly stage: 'chunk' }>).delta;
          attempt.streamedBytes += chatBytes(delta);
          const usage = chatUsage(delta.usage);
          if (usage !== undefined) attempt.streamedUsage = usage;
        }
        return;
      }
      case 'completion': {
        if (attempt === undefined) return;
        if ('protocol' in event) {
          for (const item of resultItems(event.result)) attempt.hostedCalls.note(item);
          for (const response of event.result.responses) attempt.hostedCalls.noteResponse(response);
          attempt.response = soleResponse(event.result) ?? attempt.response;
          const usage = resultUsage(event.result) ?? attempt.streamedUsage;
          close(attempt, usage === undefined ? { estimate: estimate(attempt) } : { usage });
        } else {
          const completion = event as Extract<LifecycleEvent, { readonly stage: 'completion' }> & { readonly result?: unknown };
          for (const item of resultItems(completion.result)) attempt.hostedCalls.note(item);
          if (isInvocationResult(completion.result)) for (const response of completion.result.responses) attempt.hostedCalls.noteResponse(response);
          const response = completion.response;
          // The bridge carries the canonical result beside its projection;
          // only there is a usage the provider never reported still absent.
          if (isInvocationResult(completion.result)) attempt.response = soleResponse(completion.result) ?? attempt.response;
          const reported = isInvocationResult(completion.result) ? resultUsage(completion.result) : chatUsage(response.usage);
          const usage = reported ?? attempt.streamedUsage;
          close(attempt, usage === undefined ? { estimate: estimate(attempt) } : { usage });
        }
        return;
      }
      case 'error': {
        if (attempt === undefined) return;
        if (!attempt.sawOutput && servedNothing(event.error)) close(attempt, { free: true });
        else close(attempt, unfinished(attempt));
        return;
      }
      default:
        return;
    }
  }

  return {
    observer(plan) {
      return (event) => {
        try {
          onEvent(plan, event);
        } catch (error) {
          options.warn(`[tokedex] the spend meter could not read a lifecycle event: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
    },
    finish() {
      if (finished) return;
      if (attempt !== undefined) close(attempt, unfinished(attempt));
      finished = true;
    },
    get settled() {
      return settledCount;
    },
  };
}
