const ENDPOINT_COMPACTION_TEST_CONTEXT_WINDOW = 16_000;
const ENDPOINT_COMPACTION_TEST_AUTO_COMPACT_TOKEN_LIMIT = 8_800;
const ENDPOINT_COMPACTION_SEED_REPETITIONS = Object.freeze({
  "claude-cli": Object.freeze([1_600]),
  "copilot-cli": Object.freeze([900, 900]),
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
  measuredWith: "0.177.1",
  floorChars: 42_000,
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

/**
 * How Codex's seed turn reads its padding. The stated seed asks for
 * CODEX_COMPACTION's output budget as the call's `max_output_tokens`.
 * Codex 0.152.0 parses that argument as an unsigned integer and refuses a
 * call that writes it as a decimal (20000.0) with a short error in place of
 * the output, so the padding never lands and the session never reaches its
 * compaction limit. The unstated seed names no budget and reads a padding
 * that fits under the per-call default instead.
 */
type CodexSeed = {
  readonly paddingChars: number;
  /** The `max_output_tokens` the seed prompt asks for; absent, none. */
  readonly statedBudget?: number;
  /** Repeated filler, or numbered filler a tokenizer can't compress. */
  readonly filler: "repeated" | "numbered";
};

const CODEX_STATED_SEED: CodexSeed = Object.freeze({
  paddingChars: CODEX_COMPACTION.paddingChars,
  statedBudget: CODEX_COMPACTION.toolOutputTokenLimit,
  filler: "repeated",
});

/**
 * The per-call default output budget Codex 0.152.0 applies when a call
 * states none, in characters of padding: 10,000 tokens. An offline run of the
 * pinned client delivered 36,000 and 39,000 characters whole and cut 48,000
 * at about 40,000.
 */
const CODEX_DEFAULT_CALL_CAP_CHARS = 40_000;

/**
 * The unstated seed's padding stays under that cap with room for the
 * output's header, and with floorChars still straddles the limit: what a
 * compaction keeps stays under it, and the seed turn starts above it.
 * Numbered filler keeps a provider's token count near the replay double's
 * one token per four characters, where repeated filler may compress.
 */
const CODEX_UNSTATED_SEED: CodexSeed = Object.freeze({
  paddingChars: 36_000,
  filler: "numbered",
});

/**
 * Providers whose models write the stated budget as a decimal: a reviewed
 * live probe on 2026-12-03 recorded every grok model's padding read with a
 * decimal `max_output_tokens`, and Codex refused each one.
 */
const CODEX_DECIMAL_BUDGET_PROVIDERS: readonly string[] = Object.freeze([
  "xai",
]);

/** The seed a Codex compaction cell uses, from the providers its route reaches. */
function codexSeed(providers: readonly string[]): CodexSeed {
  return providers.some((provider) =>
    CODEX_DECIMAL_BUDGET_PROVIDERS.includes(provider),
  )
    ? CODEX_UNSTATED_SEED
    : CODEX_STATED_SEED;
}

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

export type { CodexSeed };
export {
  CODEX_COMPACTION,
  CODEX_DECIMAL_BUDGET_PROVIDERS,
  CODEX_DEFAULT_CALL_CAP_CHARS,
  CODEX_STATED_SEED,
  CODEX_UNSTATED_SEED,
  codexSeed,
  ENDPOINT_COMPACTION_SEED_REPETITIONS,
  ENDPOINT_COMPACTION_TEST_AUTO_COMPACT_TOKEN_LIMIT,
  ENDPOINT_COMPACTION_TEST_CONTEXT_WINDOW,
  compactionLimits,
};
