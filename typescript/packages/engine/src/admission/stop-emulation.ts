import type { CanonicalRequestContext, ProviderClient } from '@tokedex/core';
import {
  fidelityReport,
  isCandidateModelStreamEvent,
  nativeRequestPreservationCapability,
  type CanonicalResponse,
  type CanonicalResponseRequest,
  type CandidateModelStreamEvent,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type OutputContentPart,
  type OutputItem,
  type OutputTextPart,
  type TextDeltaEvent,
  type JsonObject,
  type TokenLogprob,
  type WireExtensions,
} from '@tokedex/core/ir';
import { callerRuns, failedItsSchema } from '../continuation/schema-failure.js';

/** The contracts of a member whose model writes reasoning on a wire that takes a stop. */
const REASONING_CONTRACTS: ReadonlySet<string> = new Set([
  'behavior.openai.chat-completions.reasoning.v1',
  'behavior.chat.reasoning-output-observation.v1',
  'behavior.anthropic.messages.reasoning.v1',
  'behavior.anthropic.messages.adaptive-reasoning.v1',
]);

/** What decides whether a member's stop sequences are emulated. */
export interface StopEmulationOperation {
  readonly providerDialectId: string;
  readonly stopSequencesRefused?: true | undefined;
  readonly stopSequencesAnswerOnly?: true | undefined;
  readonly effectiveBehaviorBindings: readonly { readonly behaviorContractId: string }[];
}

/**
 * Whether the engine cuts the answer at the stop sequences itself and never
 * sends them. Responses has no `stop`. A route that refuses one answers it with
 * an error. A Chat or Messages host serving a reasoning model may match a stop
 * inside the reasoning, which ends the reply before any answer, or ignore it,
 * unless reviewed live evidence shows it ends only the answer there.
 */
export function emulatesStopSequences(operation: StopEmulationOperation): boolean {
  if (operation.providerDialectId === 'openai.responses' || operation.stopSequencesRefused === true) return true;
  return (operation.providerDialectId === 'openai.chat-completions' || operation.providerDialectId === 'anthropic.messages')
    && operation.stopSequencesAnswerOnly !== true
    && operation.effectiveBehaviorBindings.some((binding) => REASONING_CONTRACTS.has(binding.behaviorContractId));
}

/** The request's stop sequences, empty ones left out. */
export function stopSequences(request: CanonicalResponseRequest): readonly string[] {
  const stop = request.stop;
  return (typeof stop === 'string' ? [stop] : stop ?? []).filter((sequence) => sequence.length > 0);
}

/** The request as sent once its stop sequences are left out. */
export function withoutStop(request: CanonicalResponseRequest): CanonicalResponseRequest {
  if (request.stop === undefined) return request;
  const { stop: _stop, ...rest } = request;
  return rest;
}

interface StopMatch {
  readonly start: number;
  readonly sequence: string;
}

// The match that ends first wins; of two ending together, the longer is removed.
function earliestMatch(text: string, from: number, stops: readonly string[]): StopMatch | undefined {
  let best: StopMatch | undefined;
  for (const sequence of stops) {
    const start = text.indexOf(sequence, from);
    if (start < 0) continue;
    const end = start + sequence.length;
    const bestEnd = best === undefined ? Infinity : best.start + best.sequence.length;
    if (end < bestEnd || (end === bestEnd && start < best!.start)) best = { start, sequence };
  }
  return best;
}

/** The tokens whose text lies wholly within the first `length` characters. */
function logprobsWithin<Token>(logprobs: readonly Token[], length: number): Token[] {
  const kept: Token[] = [];
  let used = 0;
  for (const entry of logprobs) {
    const token = (entry as { readonly token?: unknown }).token;
    used += typeof token === 'string' ? token.length : 0;
    if (used > length) break;
    kept.push(entry);
  }
  return kept;
}

/**
 * Chat's own `logprobs` object, which a Chat decoder keeps verbatim beside the
 * tokens on a text part or delta and a Chat caller reads first.
 */
type ChatLogprobs = JsonObject;

function chatLogprobs(node: { readonly extensions?: WireExtensions | undefined }): ChatLogprobs | undefined {
  const logprobs = node.extensions?.['openai.chat']?.['logprobs'];
  return typeof logprobs === 'object' && logprobs !== null && !Array.isArray(logprobs) ? logprobs as ChatLogprobs : undefined;
}

/** Chat logprobs keeping only the tokens within the first `length` characters. */
function chatLogprobsWithin(logprobs: ChatLogprobs, length: number): ChatLogprobs {
  return Array.isArray(logprobs['content']) ? { ...logprobs, content: logprobsWithin(logprobs['content'], length) } : logprobs;
}

/** Several deltas' Chat logprobs as one delta's, their tokens in order. */
function joinedChatLogprobs(all: readonly ChatLogprobs[]): ChatLogprobs | undefined {
  if (all.length <= 1) return all[0];
  return { ...all[0], content: all.flatMap((logprobs) => Array.isArray(logprobs['content']) ? logprobs['content'] : []) };
}

/** The node with its Chat logprobs replaced, or left out when there are none. */
function withChatLogprobs<Node extends { readonly extensions?: WireExtensions | undefined }>(node: Node, logprobs: ChatLogprobs | undefined): Node {
  const { extensions, ...rest } = node;
  const { logprobs: _old, ...chat } = extensions?.['openai.chat'] ?? {};
  const kept: Record<string, JsonObject> = { ...extensions };
  if (logprobs !== undefined) kept['openai.chat'] = { ...chat, logprobs };
  else if (Object.keys(chat).length > 0) kept['openai.chat'] = chat;
  else delete kept['openai.chat'];
  return { ...rest, ...(Object.keys(kept).length === 0 ? {} : { extensions: kept }) } as Node;
}

function cutTextPart(part: OutputTextPart, length: number, logprobs = part.logprobs === undefined ? undefined : logprobsWithin(part.logprobs, length)): OutputTextPart {
  const { logprobs: _logprobs, ...rest } = part;
  const chat = chatLogprobs(part);
  return withChatLogprobs({
    ...rest,
    text: part.text.slice(0, length),
    annotations: part.annotations.filter((annotation) => {
      const end = 'endIndex' in annotation ? annotation.endIndex : 'index' in annotation ? annotation.index : undefined;
      return typeof end !== 'number' || end <= length;
    }),
    ...(logprobs === undefined || logprobs.length === 0 ? {} : { logprobs }),
  }, chat === undefined ? undefined : chatLogprobsWithin(chat, length));
}

function stoppedOutput(response: CanonicalResponse, output: readonly OutputItem[], sequence: string): CanonicalResponse {
  const { incompleteDetails: _incomplete, ...rest } = response;
  return { ...rest, status: 'completed', output, termination: { reason: 'stop', stopSequence: sequence } };
}

function completedItem(item: Extract<OutputItem, { readonly type: 'message' }>, content: string | readonly OutputContentPart[]): OutputItem {
  return { ...item, content, ...(item.status === undefined ? {} : { status: 'completed' as const }) };
}

/** The response cut at its first stop sequence; later items never happened. */
function stoppedResponse(response: CanonicalResponse, stops: readonly string[]): CanonicalResponse {
  // Cutting a turn that must be discarded would present it as a finished answer.
  if ((response.status !== 'completed' && response.status !== 'incomplete') || (failedItsSchema(response) && response.output.some(callerRuns))) return response;
  // A Chat caller reads every assistant text part as one answer, so a match may span parts.
  const segments: { readonly itemIndex: number; readonly partIndex?: number; readonly start: number }[] = [];
  let joined = '';
  for (const [itemIndex, item] of response.output.entries()) {
    if (item.type !== 'message' || item.role !== 'assistant') continue;
    if (typeof item.content === 'string') {
      segments.push({ itemIndex, start: joined.length });
      joined += item.content;
      continue;
    }
    for (const [partIndex, part] of item.content.entries()) {
      if (part.type !== 'output_text') continue;
      segments.push({ itemIndex, partIndex, start: joined.length });
      joined += part.text;
    }
  }
  const match = earliestMatch(joined, 0, stops);
  if (match === undefined) return response;
  const segment = segments.findLast((entry) => entry.start <= match.start)!;
  const item = response.output[segment.itemIndex] as Extract<OutputItem, { readonly type: 'message' }>;
  const offset = match.start - segment.start;
  const content = typeof item.content === 'string' ? item.content.slice(0, offset)
    : [...item.content.slice(0, segment.partIndex), cutTextPart(item.content[segment.partIndex!] as OutputTextPart, offset)];
  const output = [...response.output.slice(0, segment.itemIndex), completedItem(item, content)];
  return failedItsSchema(response) ? { ...response, output } : stoppedOutput(response, output, match.sequence);
}

/** A buffered result with every response cut at its first stop sequence. */
export function stoppedResult(result: ModelInvocationResult, stops: readonly string[]): ModelInvocationResult {
  const responses = result.responses.map((response) => stoppedResponse(response, stops));
  return responses.every((response, index) => response === result.responses[index]) ? result : { ...result, responses };
}

/** Where the text that could still begin a stop sequence starts; all before it can be sent. */
function heldFrom(text: string, from: number, stops: readonly string[]): number {
  const longest = Math.max(...stops.map((sequence) => sequence.length));
  for (let start = Math.max(from, text.length - longest + 1); start < text.length; start++) {
    const rest = text.slice(start);
    if (stops.some((sequence) => sequence.length > rest.length && sequence.startsWith(rest))) return start;
  }
  return text.length;
}

/** The boundary moved back off a surrogate pair, so a sent delta never splits a character. */
function keepPair(text: string, upTo: number): number {
  const unit = text.charCodeAt(upTo - 1);
  return upTo > 0 && unit >= 0xd800 && unit <= 0xdbff ? upTo - 1 : upTo;
}

type CandidateEvent = CandidateModelStreamEvent['event'];
type TextDelta = TextDeltaEvent;

/** One assistant text part, placed in the stream's joined text. */
interface Segment {
  readonly key: string;
  readonly responseId: string;
  readonly itemId: string;
  readonly outputIndex: number;
  readonly contentIndex: number;
  readonly start: number;
  end: number;
  ended: boolean;
  /** Each delta's tokens, released with the last of its text. */
  readonly pending: { readonly start: number; readonly end: number; readonly logprobs: readonly TokenLogprob[]; readonly chat?: ChatLogprobs }[];
  readonly released: TokenLogprob[];
  /** What followed this part's text, sent once all of that text is. */
  readonly after: CandidateModelStreamEvent[];
}

/** One candidate's stream cut: what each of its events becomes, and what ends it early. */
interface CandidateCut {
  push(packet: CandidateModelStreamEvent): CandidateModelStreamEvent[];
  /** The response a stopped candidate ends with when its stream ends before the provider's own end. */
  finish(): CandidateModelStreamEvent[];
}

/**
 * One candidate cut at its first stop sequence. Text that could begin one is
 * held, across part boundaries too, and what follows a part waits for its last text.
 */
function candidateCut(stops: readonly string[]): CandidateCut {
  let snapshot: CanonicalResponse | undefined;
  const added = new Map<number, OutputItem>();
  const finished = new Map<number, OutputItem>();
  const parts = new Map<string, OutputContentPart>();
  const segments: Segment[] = [];
  let text = '';
  let sent = 0;
  // One upstream event can become several, so events are renumbered.
  let last = -Infinity;
  const numbered = (packet: CandidateModelStreamEvent, event: CandidateEvent): CandidateModelStreamEvent => {
    last = Math.max(last + 1, event.sequenceNumber);
    return { ...packet, event: { ...event, sequenceNumber: last } };
  };
  const envelope = ({ responseIndex, inputIndex, candidateIndex }: CandidateModelStreamEvent): CandidateModelStreamEvent => (
    { responseIndex, inputIndex, candidateIndex } as CandidateModelStreamEvent
  );
  const deltaEvent = (segment: Segment, sequenceNumber: number, delta: string, logprobs: readonly TokenLogprob[], chat: ChatLogprobs | undefined): TextDelta => withChatLogprobs<TextDelta>({
    type: 'response.output_text.delta', sequenceNumber, responseId: segment.responseId,
    itemId: segment.itemId, outputIndex: segment.outputIndex, contentIndex: segment.contentIndex, delta,
    ...(logprobs.length === 0 ? {} : { logprobs }),
  }, chat);
  /** The pending deltas wholly within `until`, taken from the segment. */
  const taken = (segment: Segment, until: number) => {
    const logprobs: TokenLogprob[] = [];
    const chat: ChatLogprobs[] = [];
    while (segment.pending.length > 0 && segment.pending[0]!.end <= until) {
      const entry = segment.pending.shift()!;
      logprobs.push(...entry.logprobs);
      if (entry.chat !== undefined) chat.push(entry.chat);
    }
    return { logprobs, chat };
  };
  /** Sends the joined text up to `upTo`, and each finished part's followers after its last text. */
  function* release(packet: CandidateModelStreamEvent, upTo: number): Generator<CandidateModelStreamEvent> {
    for (const segment of segments) {
      const until = Math.min(upTo, segment.end);
      const { logprobs, chat } = taken(segment, until);
      segment.released.push(...logprobs);
      const delta = until > sent ? text.slice(Math.max(sent, segment.start), until) : '';
      if (until > sent) sent = until;
      if (delta.length > 0 || logprobs.length > 0 || chat.length > 0) {
        yield numbered(envelope(packet), deltaEvent(segment, packet.event.sequenceNumber, delta, logprobs, joinedChatLogprobs(chat)));
      }
      if (upTo < segment.end || !segment.ended) return;
      for (const follower of segment.after.splice(0)) yield numbered(follower, follower.event);
    }
  }
  // An event that follows text still held waits behind it.
  const holder = () => segments.findLast((segment) => segment.ended && segment.end > sent);
  /** The events that end the matched part and its item there, and the response that ends the stream. */
  function* stopped(packet: CandidateModelStreamEvent, segment: Segment, match: StopMatch): Generator<CandidateModelStreamEvent, OutputTextPart> {
    yield* release(packet, segment.start);
    const delta = text.slice(Math.max(sent, segment.start), match.start);
    const { logprobs, chat } = taken(segment, match.start);
    const straddling = segment.pending[0];
    if (straddling !== undefined && straddling.start < match.start) {
      logprobs.push(...logprobsWithin(straddling.logprobs, match.start - straddling.start));
      if (straddling.chat !== undefined) chat.push(chatLogprobsWithin(straddling.chat, match.start - straddling.start));
    }
    const sequenceNumber = packet.event.sequenceNumber;
    if (delta.length > 0 || logprobs.length > 0 || chat.length > 0) {
      yield numbered(envelope(packet), deltaEvent(segment, sequenceNumber, delta, logprobs, joinedChatLogprobs(chat)));
    }
    const all = [...segment.released, ...logprobs];
    const base = { responseId: segment.responseId, itemId: segment.itemId, outputIndex: segment.outputIndex, contentIndex: segment.contentIndex };
    const current = parts.get(segment.key);
    const part = cutTextPart({ ...(current?.type === 'output_text' ? current : { type: 'output_text', annotations: [] }), text: text.slice(segment.start, segment.end) }, match.start - segment.start, all);
    yield numbered(envelope(packet), { ...base, type: 'response.output_text.done', sequenceNumber, text: part.text, ...(all.length === 0 ? {} : { logprobs: all }) });
    yield numbered(envelope(packet), { ...base, type: 'response.content_part.done', sequenceNumber, part });
    return part;
  }
  /** Set once a stop matched: what the closing response is built from. */
  let stoppedAt: { readonly packet: CandidateModelStreamEvent; readonly responseId: string; readonly output: readonly OutputItem[]; readonly sequence: string } | undefined;
  let hiddenCall = false;
  let done = false;
  const closing = (usage: CanonicalResponse['usage'] | undefined): CandidateModelStreamEvent => {
    done = true;
    const { packet, responseId, output, sequence } = stoppedAt!;
    return numbered(envelope(packet), { type: 'response.completed', sequenceNumber: packet.event.sequenceNumber, responseId,
      response: stoppedOutput({ ...snapshot!, ...(usage === undefined ? {} : { usage }) }, output, sequence) });
  };
  function* step(packet: CandidateModelStreamEvent): Generator<CandidateModelStreamEvent> {
    if (done) return;
    const event = packet.event;
    if (stoppedAt !== undefined) {
      // The provider bills what it goes on generating, so the rest is read unsent for its usage.
      hiddenCall ||= event.type === 'response.output_item.added' && callerRuns(event.item);
      if (event.type === 'response.incomplete' && failedItsSchema(event.response)) {
        done = true;
        const response = stoppedResponse(event.response, stops);
        // Neither the cut stream nor an interrupted call's final output contains its start.
        const termination = response.termination!;
        yield numbered(packet, { ...event, response: hiddenCall ? { ...response, termination: {
          ...termination, details: { ...termination.details, hiddenToolCall: true },
        } } : response });
      } else if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') yield closing(event.response.usage);
      return;
    }
    switch (event.type) {
      case 'response.created':
      case 'response.queued':
      case 'response.in_progress':
        snapshot = event.response;
        break;
      case 'response.output_item.added':
        added.set(event.outputIndex, event.item);
        break;
      case 'response.output_item.done':
        finished.set(event.outputIndex, event.item);
        break;
      case 'response.content_part.added':
      case 'response.content_part.done':
        parts.set(`${event.outputIndex}:${event.contentIndex}`, event.part);
        break;
      case 'response.output_text.annotation.added': {
        const key = `${event.outputIndex}:${event.contentIndex}`;
        const part = parts.get(key);
        if (part?.type === 'output_text') {
          const annotations = [...part.annotations];
          annotations[event.annotationIndex] = event.annotation;
          parts.set(key, { ...part, annotations });
        }
        break;
      }
      case 'response.output_text.delta':
      case 'response.output_text.done': {
        const item = added.get(event.outputIndex);
        if (snapshot === undefined || item?.type !== 'message' || item.role !== 'assistant') break;
        const key = `${event.outputIndex}:${event.contentIndex}`;
        let segment = segments.at(-1);
        if (segment?.key !== key) {
          if (segment !== undefined) segment.ended = true;
          segment = { key, responseId: event.responseId, itemId: event.itemId, outputIndex: event.outputIndex, contentIndex: event.contentIndex,
            start: text.length, end: text.length, ended: false, pending: [], released: [], after: [] };
          segments.push(segment);
        }
        const seen = text.slice(segment.start, segment.end);
        const arriving = event.type === 'response.output_text.delta' ? event.delta ?? ''
          : event.text !== undefined && event.text.startsWith(seen) ? event.text.slice(seen.length) : '';
        const start = text.length;
        text += arriving;
        segment.end = text.length;
        const chat = event.type === 'response.output_text.delta' ? chatLogprobs(event) : undefined;
        if (event.type === 'response.output_text.delta' && ((event.logprobs?.length ?? 0) > 0 || chat !== undefined)) {
          segment.pending.push({ start, end: text.length, logprobs: event.logprobs ?? [], ...(chat === undefined ? {} : { chat }) });
        }
        const match = earliestMatch(text, sent, stops);
        if (match !== undefined) {
          // The match begins in this part or one before it whose tail was held.
          const cut = segments.findLast((entry) => entry.start <= match.start)!;
          const part = yield* stopped(packet, cut, match);
          const sequenceNumber = event.sequenceNumber;
          const message = added.get(cut.outputIndex) as Extract<OutputItem, { readonly type: 'message' }>;
          const content = [...Array(cut.contentIndex).keys()].flatMap((index) => {
            const earlier = parts.get(`${cut.outputIndex}:${index}`);
            return earlier === undefined ? [] : [earlier];
          });
          const item = completedItem(message, [...content, part]);
          yield numbered(envelope(packet), { type: 'response.output_item.done', sequenceNumber, responseId: cut.responseId, outputIndex: cut.outputIndex, item });
          const output = [...Array(cut.outputIndex).keys()].flatMap((index) => {
            const earlier = finished.get(index) ?? added.get(index);
            return earlier === undefined ? [] : [earlier];
          });
          stoppedAt = { packet, responseId: cut.responseId, output: [...output, item], sequence: match.sequence };
          return;
        }
        if (event.type === 'response.output_text.done') {
          segment.ended = true;
          yield* release(packet, heldFrom(text, sent, stops));
          const waiting = holder();
          if (waiting === undefined) yield numbered(packet, event);
          else waiting.after.push(packet);
          return;
        }
        yield* release(packet, keepPair(text, heldFrom(text, sent, stops)));
        return;
      }
      default:
        break;
    }
    if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
      // Held text is released before the response ends.
      yield* release(packet, text.length);
      // A response whose text arrived only whole is cut whole.
      if (event.type !== 'response.failed' && segments.length === 0) {
        const response = stoppedResponse(event.response, stops);
        if (response !== event.response) {
          done = true;
          yield numbered(packet, { ...event, type: failedItsSchema(response) ? 'response.incomplete' : 'response.completed', response });
          return;
        }
      }
      yield numbered(packet, event);
      return;
    }
    // Anything but an annotation ends the part streaming; its held text then waits only on a possible match.
    const active = segments.at(-1);
    if (event.type !== 'response.output_text.annotation.added' && active !== undefined && !active.ended) {
      active.ended = true;
      yield* release(packet, heldFrom(text, sent, stops));
    }
    const waiting = holder();
    if (waiting === undefined) yield numbered(packet, event);
    else waiting.after.push(packet);
  }
  return {
    push: (packet) => [...step(packet)],
    finish: () => stoppedAt === undefined || done ? [] : [closing(undefined)],
  };
}

/**
 * The stream with each candidate cut at its first stop sequence. Candidates are
 * cut apart: one candidate's text never completes another's match, and one
 * candidate stopping leaves the others streaming.
 */
export async function* stoppedStream(source: AsyncIterable<ModelStreamEvent>, stops: readonly string[]): AsyncGenerator<ModelStreamEvent, void, void> {
  const cuts = new Map<string, CandidateCut>();
  for await (const packet of source) {
    if (!isCandidateModelStreamEvent(packet)) {
      yield packet;
      continue;
    }
    const key = `${packet.responseIndex}:${packet.inputIndex}:${packet.candidateIndex}`;
    let cut = cuts.get(key);
    if (cut === undefined) cuts.set(key, cut = candidateCut(stops));
    yield* cut.push(packet);
  }
  for (const cut of cuts.values()) yield* cut.finish();
}


/** Whether a finding is about the request's stop sequences. */
const aboutStop = (finding: { readonly path: string }) => finding.path === '$.stop' || finding.path.startsWith('$.stop.') || finding.path.startsWith('$.stop[');

/**
 * A provider that never sends stop upstream and cuts its text answers at it
 * instead. A preserved native request keeps its identity, which its dispatch
 * permit is bound to: the provider leaves the stop out of the body it sends,
 * and its analysis of a stop it never receives is set aside.
 */
export function stopEmulatingProvider(provider: ProviderClient): ProviderClient {
  const { analyzeRequest, invoke, streamEvents, countInputTokens } = provider;
  const sent = (request: CanonicalResponseRequest) => nativeRequestPreservationCapability(request) === undefined ? withoutStop(request) : request;
  const told = (context: CanonicalRequestContext): CanonicalRequestContext => ({ ...context, stopSequencesEmulated: true });
  return Object.freeze({
    ...provider,
    ...(analyzeRequest === undefined ? {} : {
      analyzeRequest: (request: CanonicalResponseRequest, policy?: Parameters<NonNullable<ProviderClient['analyzeRequest']>>[1]) => {
        const analysis = analyzeRequest.call(provider, sent(request), policy);
        if (!analysis.issues.some(aboutStop) && !analysis.degradations.some(aboutStop)) return analysis;
        const report = fidelityReport(analysis.issues.filter((issue) => !aboutStop(issue)), analysis.policy, analysis.degradations.filter((degradation) => !aboutStop(degradation)));
        return { ...analysis, ...report };
      },
    }),
    ...(invoke === undefined ? {} : {
      invoke: async (...[request, context]: Parameters<NonNullable<ProviderClient['invoke']>>) => {
        const stops = stopSequences(request);
        const result = await invoke.call(provider, sent(request), told(context));
        return stops.length === 0 ? result : stoppedResult(result, stops);
      },
    }),
    ...(streamEvents === undefined ? {} : {
      streamEvents: (...[request, context]: Parameters<NonNullable<ProviderClient['streamEvents']>>) => {
        const stops = stopSequences(request);
        const events = streamEvents.call(provider, sent(request), told(context));
        return stops.length === 0 ? events : stoppedStream(events, stops);
      },
    }),
    ...(countInputTokens === undefined ? {} : {
      countInputTokens: (...[request, context]: Parameters<NonNullable<ProviderClient['countInputTokens']>>) => countInputTokens.call(provider, sent(request), told(context)),
    }),
  });
}
