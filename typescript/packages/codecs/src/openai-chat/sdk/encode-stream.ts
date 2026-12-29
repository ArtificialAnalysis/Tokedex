import type { ModelStreamEvent, FidelityDecision } from '@tokedex/core/ir';
import type { ChatDelta } from '@tokedex/core';
import { createChatSdkStreamProjector, type ChatSdkStreamProjector } from './stream-projector.js';
import { encodeProjectedChatResponse } from './encode-response.js';

/** Canonical stream -> public SDK Chat deltas without changing event order. */
export async function* encodeChatSdkStream(
  events: AsyncIterable<ModelStreamEvent>,
): AsyncGenerator<ChatDelta, void, void> {
  const projector = createChatSdkStreamProjector();
  for await (const event of events) {
    for (const delta of projector.project(event)) yield delta;
  }
}

/** SDK stream projection with an appendable terminal carried from canonical state. */
export async function* encodeReplayableChatSdkStream(
  events: AsyncIterable<ModelStreamEvent>,
): AsyncGenerator<ChatDelta, void, void> {
  const projector = createReplayableChatSdkStreamProjector();
  for await (const wrapped of events) yield* projector.project(wrapped);
}

/**
 * The replayable SDK projection one canonical event at a time, for a host that
 * commits an attempt on the deltas its caller actually sees.
 */
export function createReplayableChatSdkStreamProjector(): ChatSdkStreamProjector {
  const projector = createChatSdkStreamProjector(true);
  // The decision rides the first delta after the event that carries it.
  let fidelity: FidelityDecision | undefined;
  let reported = false;
  return {
    project(wrapped) {
      const projected = projector.project(wrapped);
      const event = wrapped.event;
      if (!reported) fidelity ??= wrapped.fidelity;
      const assistant = event.type === "response.completed"
        ? encodeProjectedChatResponse(event.response, false).assistant
        : null;
      return projected.map((projectedDelta) => {
        const delta = !reported && fidelity !== undefined ? { ...projectedDelta, fidelity } : projectedDelta;
        if (delta !== projectedDelta) reported = true;
        return assistant !== null && delta.finishReason !== undefined ? { ...delta, assistant } : delta;
      });
    },
  };
}
