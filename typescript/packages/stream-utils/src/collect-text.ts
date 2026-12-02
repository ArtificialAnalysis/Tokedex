import type { ChatDelta } from '@tokedex/core';

// Drain a `ChatDelta` async-iterable into the full concatenated text.
// Useful when you want streaming over the wire but don't need to
// progressively render — e.g. "stream for cancellation, but log the
// full response at the end".
//
// Non-text deltas are ignored. For full response synthesis (text +
// toolCalls + finishReason + usage), use `stream()` and rely on the
// runner's accumulator + `onCompletion` hook instead.
export async function collectText(deltas: AsyncIterable<ChatDelta>): Promise<string> {
  let out = '';
  for await (const delta of deltas) {
    if (delta.text !== undefined) out += delta.text;
  }
  return out;
}
