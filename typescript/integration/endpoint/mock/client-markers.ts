/**
 * Client-authored deterministic text the classifier matches on, distinct
 * from the harness's own scenario markers. These literals ship inside the
 * locked stirrup package (integration/endpoint/python/pyproject.toml pins
 * stirrup==0.2.0; the strings live in stirrup/prompts/message_summarizer.txt
 * and message_summarizer_bridge.txt) and inside the pinned Claude Code,
 * Codex and Copilot (clients/pins.json), so they change only with a deliberate dependency
 * bump - at which point the mock-classify tests fail loudly.
 */

export const STIRRUP_SUMMARIZER_MARKER =
  "The context window is approaching its limit. Please create a concise summary";

export const STIRRUP_BRIDGE_MARKER =
  "the previous conversation has been summarized";

/** Opens the summarization prompt of Codex's automatic compaction. */
export const CODEX_SUMMARIZER_MARKER =
  "You are performing a CONTEXT CHECKPOINT COMPACTION";

/** Opens the user message that carries a Codex compaction's summary. */
export const CODEX_SUMMARY_MARKER =
  "Another language model started to solve this problem";

/** The Codex version the Codex literals were read from. */
export const CODEX_MARKER_VERSION = "0.177.1";

export const CLAUDE_SUMMARIZER_MARKER =
  "Your task is to create a detailed summary of the conversation so far";

/**
 * Opens the user text that carries a Claude Code compaction's summary into the
 * continued session. A summary may quote the summarize request it answered.
 */
export const CLAUDE_CONTINUATION_MARKER =
  "This session is being continued from a previous conversation";

/**
 * Opens the summarization prompt of Copilot's automatic compaction. Copilot
 * drops the tool call and its output from that request's history, so without
 * this literal it has the shape of the initial tool turn.
 */
export const COPILOT_SUMMARIZER_MARKER =
  "Please create a detailed summary of the conversation so far. The history is being compacted";

/** The Copilot version the Copilot literal was read from. */
export const COPILOT_MARKER_VERSION = "1.0.124";
