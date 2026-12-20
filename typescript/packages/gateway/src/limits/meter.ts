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
//   a client cuts a stream before     the input estimate below, plus the output
//     usage on a route with reviewed  it relayed and an allowance for unseen
//     cancellation and measured speed output (`cutEstimate`)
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
// An attempt without usage is charged an estimate, not only what was seen: a
// provider bills hidden reasoning that never streams, and a non-stream call
// cut off by its client usually runs to its end upstream. Reviewed streams
// can use a time-based pricing policy when a client cuts them. The gateway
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
import type { CanonicalResponse, CanonicalStreamEvent, ModelInvocationResult, ModelStreamEvent, OutputContentPart, OutputItem } from '@tokedex/core/ir';
import { isStorableText, type SpendScope, type SpendSettlement, type SpendUsageDetail } from '@tokedex/ports';
import { billedKey, costCall, createSettlementClock, isSettlementEvent } from '../pricing/price-usage.js';
import type { CallCost, PriceKey, Pricer } from '../pricing/types.js';
import type { HostedTool, PricedUsage } from '@tokedex/provider-configuration/pricing';
import { requestedCacheTtlSeconds, withCacheTtl } from '../pricing/cache-ttl.js';
import { createHostedCallTally, type HostedCallTally } from '../pricing/hosted-calls.js';
import { dispatchedInput, type DispatchedInput } from './dispatched-input.js';
import { hostedToolsEveryCall, type MeterPlan, type StreamCutPolicy } from './port.js';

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

/**
 * Pricing policy, with accepted tail risk: the multiple of the model's AA output speed
 * (`outputTokensPerSecond`) charged for a cut stream's unseen output. It was 3 over AA's median
 * answer speed (long prompts, one query at a time). AA's Perf v3 headline speed runs about a
 * fifth lower, and at 4 a deployment's own AA-measured host outruns the charged rate on no more
 * deployments than it did then.
 */
export const STREAM_CUT_SPEED_MARGIN = 4;

/** Replay states that carry reasoning the provider produced but did not stream as text. */
const HIDDEN_REASONING_STATES: ReadonlySet<string> = new Set([
  'openai.reasoning', 'xai.reasoning', 'google.thought_signature', 'anthropic.thinking', 'anthropic.redacted_thinking', 'bedrock.redacted_reasoning',
]);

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
  /** When a streamed attempt was dispatched, and when it last relayed output, on its stream clock; read only for a stream. */
  readonly dispatchedAt?: number;
  readonly streamCutPolicy?: StreamCutPolicy;
  readonly summarizesReasoning: boolean;
  lastOutputAt?: number;
  /** Whether reasoning streamed as text, and whether any reasoning came only as a summary or an opaque state. */
  reasoningText: boolean;
  hiddenReasoning: boolean;
  /** Textual payload bytes per item or content part, including any complete value seen. */
  readonly payloadBytes: Map<string, number>;
  /** Output items announced and not yet done, and whether any was announced: none open after some is the tail where a terminal usage may be pending. */
  readonly openItems: Map<string, OutputItem['type']>;
  sawItem: boolean;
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
      return byteLength(canonical.delta);
    default:
      return 0;
  }
}

/** Whether reasoning streamed as text, or arrived only as a summary or a state that carries it unseen. */
function noteReasoning(current: Attempt, event: ModelStreamEvent): void {
  const canonical = event.event as CanonicalStreamEvent | { readonly type: 'invocation.completed' };
  if (canonical.type === 'response.reasoning_text.delta' && canonical.delta !== '') {
    current.reasoningText = true;
    if (current.summarizesReasoning) current.hiddenReasoning = true;
  }
  else if (canonical.type === 'response.reasoning_summary_text.delta') current.hiddenReasoning = true;
  else if (canonical.type === 'response.provider_replay_state.added' && hidesReasoning(canonical.state)) current.hiddenReasoning = true;
  else if (canonical.type === 'response.output_item.added' || canonical.type === 'response.output_item.done') {
    const item = canonical.item;
    // A Gemini tool call can carry its thought signature on the item itself.
    if (('providerState' in item && item.providerState?.some(hidesReasoning) === true)
        || (item.type === 'reasoning' && ((item.encryptedContent ?? '') !== '' || item.summary.some((part) => part.text !== '')))) current.hiddenReasoning = true;
  }
}

/** A replay state that carries reasoning not streamed as text; OpenAI's only when it holds the encrypted reasoning. */
function hidesReasoning(state: { readonly type: string; readonly encryptedContent?: string | undefined }): boolean {
  return HIDDEN_REASONING_STATES.has(state.type) && (state.type !== 'openai.reasoning' || (state.encryptedContent ?? '') !== '');
}

/**
 * Count deltas, then credit only the bytes a complete value adds to those already relayed.
 */
function notePayload(current: Attempt, key: string, text: string | null | undefined, delta = false): number {
  const bytes = byteLength(text ?? undefined);
  if (bytes === 0) return 0;
  const relayed = current.payloadBytes.get(key) ?? 0;
  const extra = delta ? bytes : Math.max(0, bytes - relayed);
  current.payloadBytes.set(key, relayed + extra);
  return extra;
}

function notePart(current: Attempt, itemId: string, index: number, part: OutputContentPart): number {
  if (part.type === 'refusal') return notePayload(current, JSON.stringify([itemId, index, 'refusal']), part.refusal);
  if (part.type === 'output_audio') return notePayload(current, JSON.stringify([itemId, index, 'transcript']), part.transcript);
  return 0;
}

/** Tracks open items and the bytes their tool payloads, refusals and transcripts relay. */
function noteItem(current: Attempt, event: ModelStreamEvent): number {
  const canonical = event.event as CanonicalStreamEvent | { readonly type: 'invocation.completed' };
  switch (canonical.type) {
    case 'response.function_call_arguments.delta':
    case 'response.custom_tool_call_input.delta':
    case 'response.mcp_call_arguments.delta':
    case 'response.code_interpreter_call_code.delta':
      return notePayload(current, JSON.stringify([canonical.itemId]), canonical.delta, true);
    case 'response.function_call_arguments.done':
    case 'response.custom_tool_call_input.done':
    case 'response.mcp_call_arguments.done':
    case 'response.code_interpreter_call_code.done':
      return notePayload(current, JSON.stringify([canonical.itemId]), canonical.value);
    case 'response.refusal.delta':
      return notePayload(current, JSON.stringify([canonical.itemId, canonical.contentIndex, 'refusal']), canonical.delta, true);
    case 'response.refusal.done':
      return notePayload(current, JSON.stringify([canonical.itemId, canonical.contentIndex, 'refusal']), canonical.refusal);
    case 'response.audio.transcript.delta':
      return notePayload(current, JSON.stringify([canonical.itemId, canonical.contentIndex, 'transcript']), canonical.delta, true);
    case 'response.audio.transcript.done':
      return notePayload(current, JSON.stringify([canonical.itemId, canonical.contentIndex, 'transcript']), canonical.transcript);
    case 'response.content_part.added':
    case 'response.content_part.done':
      return notePart(current, canonical.itemId, canonical.contentIndex, canonical.part);
  }
  if (canonical.type !== 'response.output_item.added' && canonical.type !== 'response.output_item.done') return 0;
  const item = canonical.item;
  if (canonical.type === 'response.output_item.added') {
    current.sawItem = true;
    current.openItems.set(item.id, item.type);
  } else current.openItems.delete(item.id);
  if (item.type === 'message' && typeof item.content !== 'string') {
    return item.content.reduce((bytes, part, index) => bytes + notePart(current, item.id, index, part), 0);
  }
  // Whole payloads can exceed the old charge when the delta-only counter missed those bytes.
  const input = item.type === 'function_call' || item.type === 'mcp_call' ? item.arguments
    : item.type === 'custom_tool_call' ? item.input : item.type === 'code_interpreter_call' ? item.code : undefined;
  return input == null ? 0 : notePayload(current, JSON.stringify([item.id]), input);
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
  let selected: { readonly key?: PriceKey; readonly deploymentId?: string; readonly streamCutPolicy?: StreamCutPolicy; readonly summarizesReasoning?: boolean } = {};
  let finished = false;

  /** The attempt's hosted tool calls; an unfinished one is charged at least one of each tool the request allowed. */
  function hostedCallsOf(current: Attempt, unfinished: boolean): PricedUsage['toolCalls'] {
    return current.hostedCalls.counts([...(unfinished ? options.hostedTools?.() ?? [] : []), ...hostedToolsEveryCall(current.request)]);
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
    return estimateWith(current, Math.max(streamed, allowed));
  }

  /**
   * A client cut on a route with reviewed cancellation and an AA speed measurement.
   * The unseen window starts at dispatch for hidden reasoning or unknown buffering.
   * Otherwise the last observed output can advance it by at most the measured
   * relay lag. The estimate uses a statistical speed margin and the reviewed
   * stop time, with relayed bytes as a floor and the full allowance as a cap.
   */
  function cutEstimate(current: Attempt): PricedUsage | undefined {
    const plan = current.plan;
    const dispatchedAt = current.dispatchedAt;
    const policy = current.streamCutPolicy;
    const cutAt = plan?.streamClock?.cutAt();
    if (plan?.streamed !== true || dispatchedAt === undefined || policy === undefined || cutAt === undefined
        || (plan.providerFallbacks?.length ?? 0) > 0 || current.deploymentId === undefined) return undefined;
    // Reviewed evidence covers the ambient credential lane, proved at signing.
    if (plan.signedCredentialOrigin?.() !== 'environment') return undefined;
    // Every output item done: keep the allowance while a terminal usage report may still be pending.
    if (current.sawItem && current.openItems.size === 0) return undefined;
    const reasoning = plan.reasoningEnabled?.(current.deploymentId);
    if (reasoning === undefined) return undefined;
    // A thinking item's signature can arrive only when the item closes.
    const hidden = reasoning && (!current.reasoningText || current.hiddenReasoning || [...current.openItems.values()].includes('reasoning'));
    const unseenFrom = hidden || policy.relayLagBoundMs === undefined
      ? dispatchedAt : Math.max(dispatchedAt, (current.lastOutputAt ?? dispatchedAt) - policy.relayLagBoundMs);
    const elapsed = Math.max(0, cutAt - unseenFrom);
    const seconds = (elapsed + policy.stopBoundMs) / 1000;
    const unseen = Math.ceil(policy.outputTokensPerSecond * seconds * STREAM_CUT_SPEED_MARGIN);
    // Never above what `estimate` charges, and never below what was relayed.
    return estimateWith(current, Math.min(Math.max(current.streamedBytes, allowedOutput(current)), current.streamedBytes + unseen));
  }

  /** The input an attempt without usage dispatched, with `outputTokens` of output. */
  function estimateWith(current: Attempt, outputTokens: number): PricedUsage {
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
    return current.streamedUsage === undefined ? { estimate: cutEstimate(current) ?? estimate(current) } : { usage: current.streamedUsage, unfinished: true };
  }

  /** `unfinished`: usage arrived before the attempt's result. */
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
        const key = plan?.keyFor?.(event);
        const streamCutPolicy = plan?.streamCutPolicyFor?.(event.route);
        selected = { ...(key === undefined ? {} : { key }), ...(deploymentId === undefined ? {} : { deploymentId }),
          ...(streamCutPolicy === undefined ? {} : { streamCutPolicy }),
          // Gemini decodes thought summaries as reasoning text, with or without a signature.
          summarizesReasoning: event.route.provider.profile?.dialect === 'google.gemini' };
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
          ...(plan?.streamed === true && plan.streamClock !== undefined && selected.streamCutPolicy !== undefined
            ? { dispatchedAt: plan.streamClock.now(), streamCutPolicy: selected.streamCutPolicy } : {}),
          summarizesReasoning: selected.summarizesReasoning === true,
          reasoningText: false,
          hiddenReasoning: false,
          payloadBytes: new Map(),
          openItems: new Map(),
          sawItem: false,
        };
        selected = {};
        return;
      }
      case 'chunk': {
        if (attempt === undefined) return;
        if (isSettlementEvent(event)) attempt.settlementTime();
        attempt.sawOutput = true;
        if ('protocol' in event) {
          const bytes = canonicalBytes(event.event) + noteItem(attempt, event.event);
          attempt.streamedBytes += bytes;
          if (bytes > 0 && attempt.dispatchedAt !== undefined && attempt.plan?.streamClock !== undefined) attempt.lastOutputAt = attempt.plan.streamClock.now();
          noteReasoning(attempt, event.event);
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
          const bytes = chatBytes(delta);
          attempt.streamedBytes += bytes;
          if (bytes > 0 && attempt.dispatchedAt !== undefined && attempt.plan?.streamClock !== undefined) attempt.lastOutputAt = attempt.plan.streamClock.now();
          if ((delta.reasoning ?? '') !== '') attempt.reasoningText = true;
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
      // Provider fallbacks need the terminal response to identify and price each billed attempt.
      if ((plan?.providerFallbacks?.length ?? 0) === 0) {
        plan?.providerUsage?.listen((usage) => {
          if (finished || attempt === undefined || attempt.plan !== plan) return;
          const reported = canonicalUsage(usage);
          if (reported !== undefined) attempt.streamedUsage = reported;
        });
      }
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
