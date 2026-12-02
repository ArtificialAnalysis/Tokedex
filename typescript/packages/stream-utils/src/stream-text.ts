import { stream, type TokedexRouter, type StreamCallInput, type StreamCallOptions } from '@tokedex/core';

// String-yielding wrapper around core's `stream()`. Filters the
// `ChatDelta` iterable down to its text payloads and yields them
// directly, so the common "stream text to stdout / a textarea" loop
// drops to one for-await with no per-delta property check:
//
//   for await (const chunk of streamText(router, "Hello")) {
//     process.stdout.write(chunk);
//   }
//
// Non-text deltas (toolCallDelta, reasoning, finishReason, usage) are
// silently dropped — use `stream()` from core directly when you need
// them.
export async function* streamText(
  router: TokedexRouter,
  promptOrInput: StreamCallInput,
  options?: StreamCallOptions
): AsyncIterable<string> {
  for await (const delta of stream(router, promptOrInput, options)) {
    if (delta.text !== undefined) yield delta.text;
  }
}
