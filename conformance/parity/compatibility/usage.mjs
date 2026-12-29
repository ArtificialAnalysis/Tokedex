// The compiled gateway sends token counts to its lifecycle sink. The HTTP
// log carries the request ID and serving deployment, even for a refusal.
// Join by request ID because streamed calls can finish in a different order.
export function usageCollector() {
  const counts = new Map();
  function observe({ requestId, usage }) {
    if (!usage) return;
    if (counts.size >= 4096) counts.delete(counts.keys().next().value);
    const { inputTokens, outputTokens, totalTokens } = usage;
    counts.set(requestId, { inputTokens, outputTokens, totalTokens });
  }
  return {
    sinks: [{ onResponse: observe, onError: observe }],
    take(id) {
      const usage = counts.get(id);
      counts.delete(id);
      return usage;
    },
  };
}

// Read the counters actually put on the replay wire. These are deterministic
// test counts, never a price quote or evidence of the original provider bill.
export function replayUsage(wire, body, stream) {
  const u = body.usageMetadata ?? body.usage?.tokens ?? body.usage;
  if (!u) return;
  let inputTokens = u.inputTokens ?? u.promptTokenCount ?? u.input_tokens ?? u.prompt_tokens;
  let outputTokens = u.outputTokens ?? u.candidatesTokenCount ?? u.output_tokens ?? u.completion_tokens;
  if (wire === 'generate-content') {
    inputTokens += u.toolUsePromptTokenCount ?? 0;
    outputTokens += u.thoughtsTokenCount ?? 0;
  }
  // Synthesized Messages streams carry input and output only. Buffered
  // Messages report cache reads and writes outside the base input count.
  if (wire === 'messages' && !stream)
    inputTokens += (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  return {
    inputTokens,
    outputTokens,
    totalTokens: u.total_tokens ?? u.totalTokens ?? u.totalTokenCount ?? inputTokens + outputTokens,
  };
}

export function matchesUsage(replayed, metered) {
  return ['inputTokens', 'outputTokens', 'totalTokens'].every(
    (k) => Number.isSafeInteger(replayed[k]) && replayed[k] >= 0 && metered?.[k] === replayed[k],
  );
}
