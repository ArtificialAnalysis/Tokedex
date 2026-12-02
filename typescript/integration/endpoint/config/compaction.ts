const ENDPOINT_COMPACTION_TEST_CONTEXT_WINDOW = 16_000;
const ENDPOINT_COMPACTION_TEST_AUTO_COMPACT_TOKEN_LIMIT = 8_800;
const ENDPOINT_COMPACTION_SEED_REPETITIONS = Object.freeze({
  "claude-cli": Object.freeze([1_600]),
  "copilot-cli": Object.freeze([1_500]),
});

/**
 * Codex keeps every user message through a compaction, so its seed turn
 * pads the context with a tool's output, which a compaction drops, and its
 * limit sits between what a compaction keeps and what it starts from.
 * `floorChars` is measured: what the request after a Codex compaction
 * carries besides the summary (instructions, tool schemas, Codex's own
 * skills, environment context and the two prompts). The replay double
 * counts a token per four characters. The sizes and the tool output limit
 * belong to the Codex version `measuredWith` names; a bump re-measures them.
 */
const CODEX_COMPACTION = Object.freeze({
  measuredWith: "0.152.0",
  floorChars: 39_500,
  paddingChars: 48_000,
  autoCompactTokenLimit: 14_000,
  contextWindow: 32_000,
  // The seed call's output budget, above the padding's 12,000 tokens. Codex
  // caps a call's output at its own `max_output_tokens`, which defaults to
  // 10,000 tokens and which a model may set lower, so the seed prompt asks
  // for this budget and the replay double's seed call states it; Codex's
  // tool_output_token_limit is set to it too. The whole padding has to reach
  // the context.
  toolOutputTokenLimit: 20_000,
});

/** The induced window and automatic compaction limit a client's cells run with. */
function compactionLimits(client: string) {
  return client === "codex-cli"
    ? {
        autoCompactTokenLimit: CODEX_COMPACTION.autoCompactTokenLimit,
        contextWindow: CODEX_COMPACTION.contextWindow,
      }
    : {
        autoCompactTokenLimit:
          ENDPOINT_COMPACTION_TEST_AUTO_COMPACT_TOKEN_LIMIT,
        contextWindow: ENDPOINT_COMPACTION_TEST_CONTEXT_WINDOW,
      };
}

export {
  CODEX_COMPACTION,
  ENDPOINT_COMPACTION_SEED_REPETITIONS,
  ENDPOINT_COMPACTION_TEST_AUTO_COMPACT_TOKEN_LIMIT,
  ENDPOINT_COMPACTION_TEST_CONTEXT_WINDOW,
  compactionLimits,
};
