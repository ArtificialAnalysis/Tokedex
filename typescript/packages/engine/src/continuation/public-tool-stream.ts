import {
  canonicalStringify,
  FidelityError,
  type CanonicalResponse,
  type ModelStreamEvent,
  type ModelInvocationResult,
  type OutputContentPart,
  type OutputItem,
} from '@tokedex/core/ir';
import { clientToolPayload, isClientToolCall, type ClientToolCall, type PublicToolTurnRecord } from './public-tool-replay.js';
import type { CompiledToolCustodyFinalized } from '../catalogue/compiled-tool-custody.js';

export interface PublicToolReplayStreamInput {
  /** Buffered native packets remain untouched for Engine observation/audit. */
  readonly events: readonly ModelStreamEvent[];
  /** The committed public assistant slice returned by the custody transaction. */
  readonly publicOutput: readonly unknown[];
  /** The immutable public/native ID and argument mapping for the committed turn. */
  readonly publicTurn: PublicToolTurnRecord['publicTurn'];
}

function unsupported(feature: string): never {
  throw new FidelityError([{ path: '$.stream', feature, fidelity: 'unsupported' }]);
}

function terminal(events: readonly ModelStreamEvent[]): CanonicalResponse {
  const terminals = events.flatMap((packet) => (
    packet.event.type === 'response.completed' || packet.event.type === 'response.incomplete'
      ? [packet.event.response]
      : []
  ));
  if (events.some((packet) => packet.event.type === 'response.failed') || terminals.length !== 1) {
    return unsupported('public tool custody requires one successful terminal response');
  }
  return terminals[0]!;
}

function thoughtState(value: unknown): boolean {
  return typeof value === 'object' && value !== null
    && (value as { readonly type?: unknown }).type === 'google.thought_signature';
}

function sameState(left: unknown, right: unknown): boolean {
  return canonicalStringify(left) === canonicalStringify(right);
}

function finalItem(response: CanonicalResponse, id: string): OutputItem {
  const item = response.output.find((candidate) => candidate.id === id);
  if (item === undefined) return unsupported('stream item is absent from the committed response');
  return item;
}

function finalPart(response: CanonicalResponse, itemId: string, contentIndex: number): OutputContentPart {
  const item = finalItem(response, itemId);
  if ((item.type !== 'message' && item.type !== 'reasoning') || !Array.isArray(item.content)) {
    return unsupported('stream content part is absent from the committed response');
  }
  const part = item.content[contentIndex];
  if (part === undefined || typeof part === 'string') return unsupported('stream content part is absent from the committed response');
  return part;
}

function stripPartState(part: OutputContentPart, committed: OutputContentPart): OutputContentPart {
  if (part.providerState === undefined) return part;
  if (
    part.providerState.length !== 1 || !thoughtState(part.providerState[0])
    || committed.type !== part.type || !sameState(part.providerState, committed.providerState)
  ) return unsupported('stream replay state differs from committed response');
  const { providerState: _providerState, ...visible } = part;
  return visible;
}

function visibleCalls(turn: PublicToolTurnRecord['publicTurn']): ReadonlyMap<string, PublicToolTurnRecord['publicTurn']['toolCalls'][number]> {
  return new Map(turn.toolCalls.map((call) => [call.nativeCallId, call]));
}

function mapCallItem(
  item: ClientToolCall<OutputItem>,
  committed: ClientToolCall<OutputItem>,
  calls: ReadonlyMap<string, PublicToolTurnRecord['publicTurn']['toolCalls'][number]>,
  complete = false,
): OutputItem {
  const call = calls.get(item.callId);
  const payload = clientToolPayload(item);
  if (
    call === undefined || committed.type !== item.type || committed.callId !== item.callId || committed.name !== item.name
    || clientToolPayload(committed) !== call.nativeArguments || !call.nativeArguments.startsWith(payload)
  ) return unsupported('stream tool call does not match the committed public turn');
  if (complete && payload !== call.nativeArguments) {
    return unsupported('completed stream tool call differs from committed response');
  }
  if (item.type === 'custom_tool_call') return { ...item, callId: call.publicCallId };
  if (item.providerState !== undefined && (
    item.providerState.length !== 1 || !thoughtState(item.providerState[0])
    || !sameState(item.providerState, committed.providerState)
  )) return unsupported('stream function replay state differs from committed response');
  // A standard SSE delta cannot carry a transformed JSON byte sequence.  The
  // final item/done frame below can carry the public representation, but every
  // earlier byte-level packet must already be identical.
  if (item.arguments !== call.nativeArguments && call.arguments !== call.nativeArguments) {
    return unsupported('stream function argument bytes have no public carrier');
  }
  const { providerState: _providerState, callId: _callId, arguments: _arguments, ...visible } = item;
  return { ...visible, callId: call.publicCallId, arguments: complete ? call.arguments : item.arguments };
}

function callTypeOf(eventType: string): ClientToolCall['type'] {
  return eventType.startsWith('response.custom_tool_call') ? 'custom_tool_call' : 'function_call';
}

function mapItem(
  item: OutputItem,
  response: CanonicalResponse,
  calls: ReadonlyMap<string, PublicToolTurnRecord['publicTurn']['toolCalls'][number]>,
  complete = false,
): OutputItem {
  const committed = finalItem(response, item.id);
  if (isClientToolCall(item)) {
    if (!isClientToolCall(committed)) return unsupported('stream tool call type differs from committed response');
    return mapCallItem(item, committed, calls, complete);
  }
  if ((item.type === 'message' || item.type === 'reasoning') && Array.isArray(item.content)) {
    if ((committed.type !== item.type) || !Array.isArray(committed.content)) {
      return unsupported('stream content item differs from committed response');
    }
    return {
      ...item,
      content: item.content.map((part, index) => {
        const final = committed.content[index];
        if (typeof part === 'string' || final === undefined || typeof final === 'string') {
          return unsupported('stream content part differs from committed response');
        }
        return stripPartState(part, final);
      }),
    } as OutputItem;
  }
  if (item.providerState !== undefined) {
    return unsupported('stream item replay state has no public custody projection');
  }
  return item;
}

function mapResponse(
  response: CanonicalResponse,
  terminalResponse: CanonicalResponse,
  calls: ReadonlyMap<string, PublicToolTurnRecord['publicTurn']['toolCalls'][number]>,
  complete = false,
): CanonicalResponse {
  return { ...response, output: response.output.map((item) => mapItem(item, terminalResponse, calls, complete)) };
}

function assertPublicTurnMatches(
  terminalResponse: CanonicalResponse,
  publicOutput: readonly unknown[],
  turn: PublicToolTurnRecord['publicTurn'],
): void {
  const calls = terminalResponse.output.filter(isClientToolCall<OutputItem>);
  if (calls.length !== turn.toolCalls.length || publicOutput.length === 0) {
    unsupported('committed public tool turn does not match the terminal response');
  }
  for (const call of calls) {
    const visible = turn.toolCalls.find((candidate) => candidate.nativeCallId === call.callId);
    if (
      visible === undefined || visible.name !== call.name || visible.nativeArguments !== clientToolPayload(call)
      || (visible.custom === true) !== (call.type === 'custom_tool_call')
    ) {
      unsupported('committed public tool turn does not match the terminal response');
    }
  }
}

/**
 * Produces aligned public packets after the Engine has committed an immutable
 * public tool record. The input array is intentionally never mutated and
 * remains the native observation record. Undefined entries are private replay
 * state packets with an exact committed counterpart; callers omit only those.
 */
export function projectPublicToolReplayStream(
  input: PublicToolReplayStreamInput,
): readonly (ModelStreamEvent | undefined)[] {
  const terminalResponse = terminal(input.events);
  assertPublicTurnMatches(terminalResponse, input.publicOutput, input.publicTurn);
  const calls = visibleCalls(input.publicTurn);
  const emittedArguments = new Map<string, string>();
  const completedArgumentItems = new Set<string>();
  return Object.freeze(input.events.map((packet): ModelStreamEvent | undefined => {
    if (packet.event.type === 'invocation.completed') return unsupported('public tool custody cannot project invocation-level terminal');
    const event = packet.event;
    if (event.type === 'response.provider_replay_state.added') {
      const committed = event.contentIndex === undefined
        ? finalItem(terminalResponse, event.itemId)
        : finalPart(terminalResponse, event.itemId, event.contentIndex);
      const state = committed.providerState;
      if (state?.length !== 1 || !thoughtState(event.state) || !sameState(state[0], event.state)) {
        return unsupported('detached stream replay state differs from committed response');
      }
      return undefined;
    }
    if (event.type === 'response.function_call_arguments.delta' || event.type === 'response.custom_tool_call_input.delta') {
      if (completedArgumentItems.has(event.itemId)) {
        return unsupported('stream function argument delta follows completion');
      }
      const committed = finalItem(terminalResponse, event.itemId);
      if (committed.type !== callTypeOf(event.type)) return unsupported('stream function arguments refer to an invalid item');
      const call = calls.get(committed.callId);
      if (call === undefined || call.arguments !== call.nativeArguments) {
        return unsupported('stream function argument bytes have no public carrier');
      }
      if (typeof event.delta !== 'string') return unsupported('stream function argument delta is malformed');
      const next = `${emittedArguments.get(event.itemId) ?? ''}${event.delta}`;
      if (!call.nativeArguments.startsWith(next)) {
        return unsupported('stream function argument delta differs from committed response');
      }
      emittedArguments.set(event.itemId, next);
      return packet;
    }
    if (event.type === 'response.function_call_arguments.done' || event.type === 'response.custom_tool_call_input.done') {
      const committed = finalItem(terminalResponse, event.itemId);
      if (committed.type !== callTypeOf(event.type)) return unsupported('stream function arguments refer to an invalid item');
      const call = calls.get(committed.callId);
      if (
        call === undefined || (event.type === 'response.function_call_arguments.done' && event.name !== call.name) || event.value !== call.nativeArguments
        || (emittedArguments.has(event.itemId) && emittedArguments.get(event.itemId) !== call.nativeArguments)
      ) {
        return unsupported('stream function arguments differ from committed response');
      }
      completedArgumentItems.add(event.itemId);
      return { ...packet, event: { ...event, value: call.arguments } } as ModelStreamEvent;
    }
    if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
      if (event.type === 'response.output_item.done' && isClientToolCall(event.item)) {
        const emitted = emittedArguments.get(event.item.id);
        if (emitted !== undefined && emitted !== clientToolPayload(event.item)) {
          return unsupported('stream function argument delta differs from completed item');
        }
      }
      return { ...packet, event: { ...event, item: mapItem(event.item, terminalResponse, calls, event.type === 'response.output_item.done') } } as ModelStreamEvent;
    }
    if (event.type === 'response.content_part.added' || event.type === 'response.content_part.done') {
      return {
        ...packet,
        event: { ...event, part: stripPartState(event.part, finalPart(terminalResponse, event.itemId, event.contentIndex)) },
      } as ModelStreamEvent;
    }
    if (
      event.type === 'response.created' || event.type === 'response.queued' || event.type === 'response.in_progress'
      || event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed'
    ) {
      if (event.type === 'response.completed' || event.type === 'response.incomplete') {
        for (const [itemId, emitted] of emittedArguments) {
          const committed = finalItem(terminalResponse, itemId);
          if (!isClientToolCall(committed) || emitted !== clientToolPayload(committed)) {
            return unsupported('stream function argument delta differs from terminal response');
          }
        }
      }
      return {
      ...packet,
      event: {
        ...event,
        response: mapResponse(event.response, terminalResponse, calls, event.type === 'response.completed' || event.type === 'response.incomplete'),
      },
      } as ModelStreamEvent;
    }
    return packet;
  }));
}

/**
 * Engine integration entry point: the transaction has already committed the
 * immutable record, so this can safely replace only the public frames while
 * the caller retains the original buffered packets for observation.
 */
export function projectPublicToolStream(
  events: readonly ModelStreamEvent[],
  finalized: CompiledToolCustodyFinalized,
): readonly (ModelStreamEvent | undefined)[] {
  if (finalized.publicTurn === undefined) {
    return unsupported('public tool custody stream has no committed tool turn');
  }
  return projectPublicToolReplayStream({
    events,
    publicOutput: finalized.publicOutput,
    publicTurn: finalized.publicTurn,
  });
}

/** A buffered/result counterpart to `projectPublicToolStream` for non-streaming gateway paths. */
export function projectPublicToolResult(
  finalized: CompiledToolCustodyFinalized,
): ModelInvocationResult {
  if (finalized.publicTurn === undefined) return finalized.nativeResult;
  if (finalized.nativeResult.responses.length !== 1) {
    return unsupported('public tool custody requires one canonical response');
  }
  const terminalResponse = finalized.nativeResult.responses[0];
  if (terminalResponse === undefined) return unsupported('public tool custody requires one canonical response');
  assertPublicTurnMatches(terminalResponse, finalized.publicOutput, finalized.publicTurn);
  return {
    ...finalized.nativeResult,
    responses: [mapResponse(terminalResponse, terminalResponse, visibleCalls(finalized.publicTurn), true)],
  };
}
