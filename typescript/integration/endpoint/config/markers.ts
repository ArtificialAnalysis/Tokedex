const TOOL_MARKER = "AA_MATRIX_TOOL_731";

const ONE_SHOT_MARKER = "AA_MATRIX_ONE_SHOT_419";

const REPLAY_MARKER = "violet-731";

// Embedded in the compaction seed prompt (scenarios/prompts.ts) and matched
// by the mock classifier: a seed turn carries filler and no other marker.
const COMPACTION_SEED_MARKER = "BEGIN INERT DATA";

// Names the padding file Codex's seed turn reads with a tool, so the mock
// classifier can tell that turn from the text seeds other clients reply to.
const COMPACTION_TOOL_SEED_MARKER = "AA_MATRIX_PADDING_731";

// The canary prompts every model is sent. grok-4.7 refuses echo-style
// wording ("Reply with exactly ...", "Remember the code ..."), so these ask
// questions instead; replay matches on the markers, not the wording.
const ONE_SHOT_PROMPT = `Which identifier appears in this message: ${ONE_SHOT_MARKER}? Answer in one short sentence. Do not call tools.`;

const REPLAY_FIRST_PROMPT = `Some context for later in this conversation: the project codename is ${REPLAY_MARKER}. Acknowledge briefly.`;

const REPLAY_QUESTION =
  "What is the project codename I mentioned earlier? Answer in one short sentence.";

// Typography a model may use for a marker it did reproduce: the Unicode
// hyphens (U+2010-U+2015, U+2212) and the no-break and narrow no-break spaces
// (U+00A0, U+202F) read as their ASCII forms. Only marker comparisons fold;
// recorded and served bodies keep the provider's own text.
function foldMarkerText(text: string): string {
  return text
    .replace(/[\u2010-\u2015\u2212]/gu, "-")
    .replace(/[\u00a0\u202f]/gu, " ");
}

export {
  foldMarkerText,
  COMPACTION_SEED_MARKER,
  COMPACTION_TOOL_SEED_MARKER,
  ONE_SHOT_MARKER,
  ONE_SHOT_PROMPT,
  REPLAY_FIRST_PROMPT,
  REPLAY_MARKER,
  REPLAY_QUESTION,
  TOOL_MARKER,
};
