import { canonicalStringify, FidelityError, type CanonicalResponse, type ModelStreamEvent, type OutputContentPart, type OutputItem } from '@tokedex/core/ir';
import type { StoredResponseContinuation } from './response-store.js';
import { projectStoredCanonicalResponse } from './stored-response-projection.js';

/** Fixed Responses projection after the Engine commits the complete native turn. */
export function projectStoredCanonicalStream(
  events: readonly ModelStreamEvent[],
  record: StoredResponseContinuation,
): readonly (ModelStreamEvent | undefined)[] {
  const terminals = events.flatMap((packet) => packet.event.type === 'response.completed' || packet.event.type === 'response.incomplete' ? [packet.event.response] : []);
  if (terminals.length !== 1) throw new FidelityError([{ path: '$.stream', feature: 'canonical custody requires one completed response', fidelity: 'unsupported' }]);
  const terminal = terminals[0]!;
  projectStoredCanonicalResponse({ responses: [terminal], coordinates: [] }, record);
  const partView = (part: OutputContentPart, finalPart: OutputContentPart | undefined): OutputContentPart => {
    if (part.type !== 'output_text' && part.type !== 'reasoning_text') return part;
    if (part.providerState?.length !== 1 || part.providerState[0].type !== 'google.thought_signature') return part;
    if (finalPart?.type !== part.type || canonicalStringify(finalPart.providerState) !== canonicalStringify(part.providerState)) {
      throw new FidelityError([{ path: '$.stream', feature: 'stream replay state differs from committed response', fidelity: 'unsupported' }]);
    }
    const { providerState: _providerState, ...visible } = part;
    return visible;
  };
  const finalContent = (id: string | undefined): readonly OutputContentPart[] => {
    const item = terminal.output.find((candidate) => candidate.id === id);
    return item !== undefined && (item.type === 'message' || item.type === 'reasoning') && Array.isArray(item.content) ? item.content : [];
  };
  const itemView = (item: OutputItem): OutputItem => {
    if ((item.type !== 'message' && item.type !== 'reasoning') || !Array.isArray(item.content)) return item;
    const finalParts = finalContent(item.id);
    return { ...item, content: item.content.map((part, index) => partView(part, finalParts[index])) } as OutputItem;
  };
  const responseView = (response: CanonicalResponse): CanonicalResponse => ({ ...response, output: response.output.map(itemView) });
  return events.map((packet): ModelStreamEvent | undefined => {
    const event = packet.event;
    switch (event.type) {
      case 'response.provider_replay_state.added': {
        if (event.state.type !== 'google.thought_signature') return packet;
        const item = terminal.output[event.outputIndex];
        const part = event.contentIndex === undefined ? undefined : finalContent(event.itemId)[event.contentIndex];
        const states = event.contentIndex === undefined
          ? item?.providerState
          : part?.providerState;
        if (item?.id !== event.itemId || states?.length !== 1 || canonicalStringify(states[0]) !== canonicalStringify(event.state)) {
          throw new FidelityError([{ path: '$.stream', feature: 'detached replay state differs from committed response', fidelity: 'unsupported' }]);
        }
        return undefined;
      }
      case 'response.created': case 'response.queued': case 'response.in_progress':
      case 'response.completed': case 'response.incomplete': case 'response.failed':
        return { ...packet, event: { ...event, response: responseView(event.response) } } as ModelStreamEvent;
      case 'response.output_item.added': case 'response.output_item.done':
        return { ...packet, event: { ...event, item: itemView(event.item) } } as ModelStreamEvent;
      case 'response.content_part.added': case 'response.content_part.done':
        return { ...packet, event: { ...event, part: partView(event.part, finalContent(event.itemId)[event.contentIndex]) } } as ModelStreamEvent;
      default: return packet;
    }
  });
}

/**
 * The stateless counterpart of the projection above. A turn with no committed
 * record has no custody to check each frame against, so it drops the same
 * unrepresentable replay state as it streams.
 */
export function withoutOpaqueContentReplayStateEvent(packet: ModelStreamEvent): ModelStreamEvent | undefined {
  const partView = (part: OutputContentPart): OutputContentPart => {
    if (part.type !== 'output_text' && part.type !== 'reasoning_text') return part;
    if (part.providerState?.length !== 1 || part.providerState[0].type !== 'google.thought_signature') return part;
    const { providerState: _providerState, ...visible } = part;
    return visible;
  };
  const itemView = (item: OutputItem): OutputItem => {
    if ((item.type !== 'message' && item.type !== 'reasoning') || !Array.isArray(item.content)) return item;
    return { ...item, content: item.content.map(partView) } as OutputItem;
  };
  const event = packet.event;
  switch (event.type) {
    case 'response.provider_replay_state.added':
      return event.state.type === 'google.thought_signature' ? undefined : packet;
    case 'response.content_part.added': case 'response.content_part.done':
      return { ...packet, event: { ...event, part: partView(event.part) } } as ModelStreamEvent;
    default: return withOutputItemView(packet, itemView);
  }
}

/** The event with `itemView` applied to every output item it carries; any other event unchanged. */
function withOutputItemView(packet: ModelStreamEvent, itemView: (item: OutputItem) => OutputItem): ModelStreamEvent {
  const event = packet.event;
  switch (event.type) {
    case 'response.created': case 'response.queued': case 'response.in_progress':
    case 'response.completed': case 'response.incomplete': case 'response.failed':
      return { ...packet, event: { ...event, response: { ...event.response, output: event.response.output.map(itemView) } } } as ModelStreamEvent;
    case 'response.output_item.added': case 'response.output_item.done':
      return { ...packet, event: { ...event, item: itemView(event.item) } } as ModelStreamEvent;
    default: return packet;
  }
}
