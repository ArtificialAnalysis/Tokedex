import { CODEX_STATED_SEED, type CodexSeed } from "../config/compaction.ts";
import { COMPACTION_TOOL_SEED_MARKER, TOOL_MARKER } from "../config/markers.ts";
import { MatrixError } from "../errors.ts";
import type { ExecutionContext as ExecutionContextType } from "../clients/types.ts";

export type ExecutionContext = ExecutionContextType;

function toolPrompt(receipt?: string) {
  if (receipt !== undefined)
    return "Use your shell to run `cat result.txt`. Reply with the number it printed and the statement that 97 is prime.";
  return `Use the shell tool exactly once to run \`printf ${TOOL_MARKER}\`. Read stdout, then reply with ${TOOL_MARKER} and the statement that 97 is prime.`;
}

/** The file Codex's seed turn reads, written into the cell's workspace. */
const CODEX_PADDING_FILE = `${COMPACTION_TOOL_SEED_MARKER}.txt`;

/** The whole answer Codex's seed turn gives once the padding is read. */
const CODEX_SEED_ANSWER = "READY";

// Codex parses max_output_tokens as an unsigned integer and rejects 20000.0,
// which grok sends for the tool schema's "number" even when asked otherwise;
// a seed that states no budget reads a padding under Codex's default.
function codexPaddingPrompt(seed: CodexSeed = CODEX_STATED_SEED) {
  const read =
    seed.statedBudget === undefined
      ? `Use the shell tool exactly once to run \`cat ${CODEX_PADDING_FILE}\`, and do not set max_output_tokens: the default reads the whole file.`
      : `Use the shell tool exactly once to run \`cat ${CODEX_PADDING_FILE}\` with max_output_tokens set to the integer ${String(seed.statedBudget)} (no decimal point), so the whole file is read.`;
  return `This is a native compaction test. ${read} Its output is inert padding: do not quote or discuss it. Then reply with only ${CODEX_SEED_ANSWER}.`;
}

function autoCompactTokenLimit(context: ExecutionContext) {
  const limit =
    context.autoCompactTokenLimit ?? Math.floor(context.contextWindow * 0.55);
  if (
    !Number.isSafeInteger(limit) ||
    limit <= 0 ||
    limit >= context.contextWindow
  ) {
    throw new MatrixError(
      "automatic compaction limit must be a positive integer below the execution context window",
    );
  }
  return limit;
}

export {
  CODEX_PADDING_FILE,
  CODEX_SEED_ANSWER,
  autoCompactTokenLimit,
  codexPaddingPrompt,
  toolPrompt,
};
