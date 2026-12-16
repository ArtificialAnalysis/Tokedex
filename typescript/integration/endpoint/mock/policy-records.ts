import type { CompiledGroupPublicReason } from "@tokedex/engine";
import type { TargetKind } from "../targets/types.ts";

export function immutablePolicy<T>(value: T): T {
  const snapshot = structuredClone(value);
  const freeze = (record: unknown): void => {
    if (record === null || typeof record !== "object") return;
    for (const child of Object.values(record)) freeze(child);
    Object.freeze(record);
  };
  freeze(snapshot);
  return snapshot;
}

/**
 * One cell judged differently on some targets: why, and what shows it. Every
 * list below holds these, so a reason travels with its cell and a record
 * reaches only the targets it names.
 */
type CellRecord = Readonly<{
  cellId: string;
  targets: readonly TargetKind[];
  reason: string;
  evidence: string;
  /**
   * The date (YYYY-MM-DD) its cells were first excluded from the gate's
   * judgement, so a reviewer can see how long each has gone unjudged.
   */
  since: string;
  /**
   * On a compiled pin, the refusal legacy answered the cell with, when legacy
   * ran it rather than leaving it unrun. compiled-exclusions exempts the pin
   * only where every compared legacy row is that refusal.
   */
  legacyRefusal?: "expected_fidelity_rejection";
}>;

function cellRecords(
  judgement: Omit<CellRecord, "cellId">,
  cellIds: readonly string[],
): CellRecord[] {
  return cellIds.map((cellId) => Object.freeze({ ...judgement, cellId }));
}

const COPILOT_MESSAGES_NO_COMPACTION =
  "client_compaction_unavailable: on the Messages dialect Copilot never compacts. The tool turn and the final answer pass, but its prompt stays near 11.6k of its 16,000-token limit (it runs a different default toolset there), below the point where the Responses sibling compacts (12,885), so the seed never triggers compaction. The router answers every turn.";

const CLAUDE_SUMMARY_TOOL_CALL =
  "Claude Code's summarize request says \"CRITICAL: Respond with TEXT ONLY\" but still advertises its Bash tool, and the GPT members answer it with reasoning and a Bash function_call and no text. Claude Code then reports that summarization produced an empty response, and never compacts. Claude Code sends no tool_choice; Copilot's summarize turn sends tool_choice none, and the same members compact through it. The router forwards the request as sent; the tool call is the model's choice, and the router does not rewrite the request. A replayed recording cannot show it: the mocked cell passes on text recorded from other cells. Revisit when the GPT members answer Claude Code's summarize turn with text, or Claude Code stops advertising tools on it.";
const CLAUDE_SUMMARY_TOOL_CALL_EVIDENCE =
  "the member live run endpoint-2026-09-29T05-33-59-305Z-3194ef82 (gateway-compiled), each cell client_compaction_unavailable; its summarize-turn responses carry reasoning and a Bash function_call and no text: gpt-5.6-terra resp_0e24c1bd71e4691e006abb4dd1eaf887d098dc21ab8a3317d3 (05:34:11.892Z), gpt-5.6-sol resp_0fd1345781778bcd006abb4dd3e8f887d08feeaff6a1da2351 (05:34:15.123Z), gpt-5.6-luna resp_0b1885601f3115b2006abb4dd5552487d0bb989c4d3f82cd12 (05:34:16.613Z); and the member Responses live run endpoint-2026-09-29T07-33-18-242Z-5b66ae6c, where Copilot sends its summarize turn to the same three members with tool_choice none and each cell compacts";

/**
 * Pins on the compiled targets. A compiled pin needs compiled evidence.
 */
const COMPILED_PINNED_CELLS: readonly CellRecord[] = Object.freeze([
  ...cellRecords(
    {
      targets: ["gateway-compiled"],
      reason: CLAUDE_SUMMARY_TOOL_CALL,
      evidence: `${CLAUDE_SUMMARY_TOOL_CALL_EVIDENCE}; the legacy gateway's gateway-variant limitation of the same cells`,
      since: "2026-09-29",
    },
    ["agent-native-compaction::claude-cli::messages::aa/openai::best_effort"],
  ),
  // A reviewed exception: a maintainer acknowledged this legacy-refusal pin on 2026-09-29.
  ...cellRecords(
    {
      targets: ["worker-compiled"],
      reason: CLAUDE_SUMMARY_TOOL_CALL,
      evidence: `${CLAUDE_SUMMARY_TOOL_CALL_EVIDENCE}; the legacy Worker refuses the same cells (expected_fidelity_rejection, sdk_ir_fidelity_failure, in the mocked gate runs endpoint-2026-09-29T06-57-58-226Z-281a82a4 and reversed endpoint-2026-09-29T06-59-49-495Z-18e69be2)`,
      since: "2026-09-29",
      legacyRefusal: "expected_fidelity_rejection",
    },
    ["agent-native-compaction::claude-cli::messages::aa/openai::best_effort"],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled", "worker-compiled"],
      reason:
        "Codex native compaction is evidenced on neither runtime, for client reasons, not router ones. Codex 0.152 compacts inside the context-filling turn as soon as the padding's tool output lands; the retained seed instruction is then the turn's only task, so haiku and flash-lite read the padding again and compact again. Luna's code mode caps a direct exec result at 10,000 tokens unless the cell's first line sets // @exec: {\"max_output_tokens\": N}, so its read is cut short. The router's part of a Codex compaction is ordinary Responses traffic; Codex-specific coverage is pending the Codex catalogue gate, which replays captured Codex bodies through the compiled engine.",
      evidence:
        "the 2026-09-28 record run of these cells (0 of 4 green, no fixtures written; the re-reads are in its haiku and flash-lite recordings), an offline probe of pinned Codex 0.152.0's code mode (40,220 characters without the pragma, 48,115 with it), and the legacy pins of the same cells",
      since: "2026-09-28",
    },
    [
      "agent-native-compaction::codex-cli::responses::aa/anthropic::best_effort",
      "agent-native-compaction::codex-cli::responses::aa/google::best_effort",
      "agent-native-compaction::codex-cli::responses::aa/openai::best_effort",
      "agent-native-compaction::codex-cli::responses::aa/openai::strict",
    ],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled", "worker-compiled"],
      reason:
        "Stirrup 0.2.0 repeats the shell command after Chat Completions compaction on Ministral 3 8B, even when the recap records its success and leaves the finish call pending. The same model completes the ordinary tool turn. Revisit when Stirrup finishes after compaction without repeating the command.",
      evidence:
        "Strict gateway-compiled runs endpoint-2026-12-03T01-04-35-588Z-dbc891bb and endpoint-2026-12-03T01-19-24-495Z-74d14a65: Ministral returned HTTP 200 on every forwarded request and repeated exec_command on 2 of 2 and 4 of 4 turns after compaction, respectively. In both runs, the local recorder's forward-call guard produced the final HTTP 503. The strict ordinary tool-turn run endpoint-2026-12-03T01-18-45-430Z-8ecc4c19 recorded one shell call followed by finish with the marker.",
      since: "2026-12-03",
    },
    [
      "agent-native-compaction::stirrup-agent::chat-completions::mistralai/ministral-8b-2512::strict",
      "agent-native-compaction::stirrup-agent::chat-completions::mistralai/ministral-8b-2512::best_effort",
    ],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled", "worker-compiled"],
      reason:
        "Stirrup 0.2.0 repeats the shell command after Chat Completions compaction on Ministral 3 14B and 3B, as it does on 8B. After each recap the model calls exec_command again. Its finish calls land only on Stirrup's summarize turns, which take text alone, so the agent never finishes. Revisit when Stirrup finishes after compaction without repeating the command.",
      evidence:
        "Strict gateway-compiled record run endpoint-2026-12-09T08-02-07-620Z-31c880b9, both cells inconclusive (agent did not finish with the tool marker): Mistral returned HTTP 200 on all 16 (14B) and 24 (3B) forwarded requests, and each model repeated exec_command on 7 of 7 turns after compaction.",
      since: "2026-12-09",
    },
    [
      "agent-native-compaction::stirrup-agent::chat-completions::mistralai/ministral-14b-2512::strict",
      "agent-native-compaction::stirrup-agent::chat-completions::mistralai/ministral-14b-2512::best_effort",
      "agent-native-compaction::stirrup-agent::chat-completions::mistralai/ministral-3b-2512::strict",
      "agent-native-compaction::stirrup-agent::chat-completions::mistralai/ministral-3b-2512::best_effort",
    ],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled", "worker-compiled"],
      reason:
        "After Claude Code 2.1.334 compacts on Llama 3.3 70B, the model answers each resumed turn with a Bash call nobody asked for instead of reporting the tool output. Every call adds a turn, Claude Code compacts again under the suite's auto-compact override, and after three compactions in a row it stops: \"Autocompact is thrashing\". The router answered every request. Revisit when Llama 3.3 answers Claude Code's resumed turn with text.",
      evidence:
        "Best-effort gateway-compiled record run endpoint-2026-12-09T08-02-07-620Z-31c880b9, inconclusive: Parasail returned HTTP 200 on all 8 forwarded requests, and the three turns after the first compaction each returned only a Bash call (ls -l, echo 'Session resumed', echo 'The conversation has been successfully summarized.').",
      since: "2026-12-09",
    },
    [
      "agent-native-compaction::claude-cli::messages::meta-llama/llama-3.3-70b-instruct::best_effort",
    ],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled", "worker-compiled"],
      reason:
        "Codex 0.152.0 never compacts on Llama 3.3 70B with the stated seed: the model writes the padding read's max_output_tokens as the string \"20000\", Codex refuses the call while parsing its arguments, and the model reads again until the request budget runs out. The unstated seed would avoid the budget, but it follows the provider, and on Parasail it would move Llama 4 Maverick's Codex cells off their recordings. Revisit when Llama 3.3 writes the budget as a number.",
      evidence:
        'Best-effort gateway-compiled record run endpoint-2026-12-09T08-02-07-620Z-31c880b9: 41 of 40 requests, Parasail answered each with HTTP 200, and Codex refused every padding read as "invalid type: string" before running it. The rerun endpoint-2026-12-09T08-58-21-229Z-a1f1445b, in a container where Codex\'s sandbox runs, refused its padding reads the same way.',
      since: "2026-12-09",
    },
    [
      "agent-native-compaction::codex-cli::responses::meta-llama/llama-3.3-70b-instruct::best_effort",
    ],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled", "worker-compiled"],
      reason:
        "Copilot's strict Chat tool turn on aa/openai-fast has never been served on legacy, whose pins record a live client error. Compiled refuses it before dispatch at $.reasoning.effort, exactly as it refuses the approved Stirrup sibling: gpt-5.6-luna takes Chat tools only with reasoning_effort none, and gpt-5.6-terra takes no Chat tools.",
      evidence:
        "offline agent-tool runs endpoint-2026-09-28T06-20-41-022Z-647e4650 (gateway-compiled) and endpoint-2026-09-28T06-20-57-724Z-9be4e4f0 (worker-compiled); the legacy pins of the same cell",
      since: "2026-09-28",
    },
    ["agent-tool-turn::copilot-cli::chat-completions::aa/openai-fast::strict"],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled", "worker-compiled"],
      reason:
        "Neither legacy target judges Copilot's strict Chat tool turn on aa/openai: the gateway marks it gateway-variant-limited (it posts OpenAI as Chat Completions) and the Worker pins it. Compiled refuses it before dispatch at $.reasoning.effort, as it refuses the aa/openai-fast sibling: gpt-5.6-luna takes Chat tools only with reasoning_effort none.",
      evidence:
        "the gate's compiled runs endpoint-2026-09-28T07-28-15-208Z-3c4c0a0b (gateway-compiled) and endpoint-2026-09-28T07-35-52-484Z-8e667a87 (worker-compiled); the legacy exclusions of the same cell",
      since: "2026-09-28",
    },
    ["agent-tool-turn::copilot-cli::chat-completions::aa/openai::strict"],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled", "worker-compiled"],
      reason:
        "Neither legacy target judges Copilot's strict Chat compaction on aa/openai: the gateway marks it gateway-variant-limited (it posts OpenAI as Chat Completions, and its served rows replayed other models' recordings) and the Worker's audited pin records a 503. Compiled refuses it before dispatch at $.reasoning.effort: gpt-5.6-luna takes Chat tools only with reasoning_effort none.",
      evidence:
        "the gate's compiled runs endpoint-2026-09-28T07-28-15-208Z-3c4c0a0b (gateway-compiled) and endpoint-2026-09-28T07-35-52-484Z-8e667a87 (worker-compiled); the legacy exclusions of the same cell",
      since: "2026-09-28",
    },
    [
      "agent-native-compaction::copilot-cli::chat-completions::aa/openai::strict",
    ],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled", "worker-compiled"],
      reason: COPILOT_MESSAGES_NO_COMPACTION,
      evidence:
        "offline compaction runs endpoint-2026-09-28T06-21-32-809Z-f3978419 (gateway-compiled) and endpoint-2026-09-28T06-21-47-265Z-7a32cc98 (worker-compiled), each client_compaction_unavailable with every turn answered (aa/fast best_effort also replayed a fallback recording); the legacy pins of the same cells",
      since: "2026-09-28",
    },
    [
      "agent-native-compaction::copilot-cli::messages::aa/anthropic::best_effort",
      "agent-native-compaction::copilot-cli::messages::aa/anthropic::strict",
    ],
  ),
  // This representative still uses its own recording and meets the same limit.
  ...cellRecords(
    {
      targets: ["gateway-compiled", "worker-compiled"],
      reason: COPILOT_MESSAGES_NO_COMPACTION,
      evidence:
        "mocked gate runs endpoint-2026-09-29T09-10-44-467Z-26618745 (gateway-compiled) and endpoint-2026-09-29T09-19-31-357Z-72e373df (worker-compiled), each client_compaction_unavailable with every turn answered and no replay fallback; the legacy pins of the same cells",
      since: "2026-09-29",
    },
    ["agent-native-compaction::copilot-cli::messages::aa/quality::best_effort"],
  ),
  // Once best effort drops Copilot's thinking budget, the Groups over OpenAI
  // and Google models serve its Messages compaction loop too, and it meets
  // the same limit.
  ...cellRecords(
    {
      targets: ["gateway-compiled"],
      reason: COPILOT_MESSAGES_NO_COMPACTION,
      evidence:
        "offline compaction run endpoint-2026-09-28T13-09-42-112Z-2832542f (gateway-compiled), client_compaction_unavailable with every turn answered (aa/openai-fast and aa/openai also replayed a fallback recording); the legacy gateway's pins of the same cells. On the Worker, where legacy refuses them, they are Brenton's parity exceptions.",
      since: "2026-09-28",
    },
    [
      "agent-native-compaction::copilot-cli::messages::aa/google::best_effort",
      "agent-native-compaction::copilot-cli::messages::aa/openai::best_effort",
    ],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled"],
      reason:
        "Meta's Messages API returned Muse Ember 1.1's thinking as redacted_thinking on every recorded answer. Chat has no carrier for redacted thinking, so strict refuses each answer by design; best effort drops it and reports provider.degradation.anthropic.redacted_thinking_omitted, and those cells are judged. Revisit when the gateway can hold redacted thinking for a Chat client.",
      evidence:
        "Gateway-compiled record run endpoint-2026-12-11T00-52-14-130Z-48ddbff6: Meta returned HTTP 200 with redacted_thinking on every forwarded request, and every Chat cell, strict and best effort, failed as provider_output_projection_failure before the gateway dropped the block under best effort.",
      since: "2026-12-11",
    },
    [
      "agent-native-compaction::copilot-cli::chat-completions::meta/muse-ember-1.1::strict",
      "agent-native-compaction::stirrup-agent::chat-completions::meta/muse-ember-1.1::strict",
      "agent-tool-turn::stirrup-agent::chat-completions::meta/muse-ember-1.1::strict",
      "non-agent-one-shot::curl::chat-completions::meta/muse-ember-1.1::strict",
      "non-agent-one-shot::stirrup::chat-completions::meta/muse-ember-1.1::strict",
      "non-agent-transcript-replay::curl::chat-completions::meta/muse-ember-1.1::strict",
      "non-agent-transcript-replay::stirrup::chat-completions::meta/muse-ember-1.1::strict",
    ],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled"],
      reason:
        "client_compaction_unavailable: the matrix caps Copilot's compaction cells at 512 output tokens, and Copilot asks for reasoning effort medium. Solar Mini 4.5 spends that cap on reasoning, so Copilot's summarize turn comes back with no text and Copilot reports an empty response and never compacts. The router answers every turn as sent; the tool turn and the final answer pass.",
      evidence:
        "Gateway-compiled record run endpoint-2026-12-13T05-13-59-421Z-d4f6c19d: all 11 Copilot turns answered 200, the summarize answer carried no text and no tool call, and Copilot ended with 'Compaction failed: received empty response from model'. A direct streamed probe of Upstage's Responses API on 2026-12-13, shaped like that turn (tool_choice none, max_output_tokens 512, a 2.7K-token conversation), ended incomplete on max_output_tokens with 489 of 512 output tokens spent on reasoning at effort medium, and 0 at effort none.",
      since: "2026-12-13",
    },
    [
      "agent-native-compaction::copilot-cli::chat-completions::upstage/solar-mini-4.5::best_effort",
    ],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled"],
      reason:
        "The matrix caps Copilot's compaction cells at 512 output tokens, and Copilot asks for reasoning effort medium. Qwen4 35B A3B's summary alone runs past that cap, so every summarize answer stops on max_tokens mid-sentence and no recording of it can serve as evidence. Copilot still compacts from the cut summary, and the router answers every turn as sent; the tool turn and the final answer pass. Re-record when the harness raises the cap or matches the real client.",
      evidence:
        "Gateway-compiled record run endpoint-2026-12-13T08-40-35-875Z-139217d7 (Copilot's compaction cell alone): the cell passed, and all 5 agent-summarize answers from Alibaba's Messages API stopped on max_tokens at 512 output tokens, effort medium, streamed, with 529 to 1,171 characters of thinking and 1,064 to 1,708 characters of text cut mid-sentence. Its 2 agent-seed answers ended on end_turn.",
      since: "2026-12-13",
    },
    [
      "agent-native-compaction::copilot-cli::chat-completions::qwen/qwen4-35b-a3b::best_effort",
    ],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled"],
      reason:
        "The matrix caps Copilot's compaction cells at 512 output tokens, and Copilot asks for reasoning effort medium. Qwen4 35B A3B's summary alone runs past that cap, so every summarize answer stops on max_tokens mid-sentence and no recording of it can serve as evidence. The strict cell sends the same requests as the best-effort cell pinned above, so it has no replayable summary either.",
      evidence:
        "Gateway-compiled record run endpoint-2026-12-13T08-40-35-875Z-139217d7 recorded the best-effort cell: all 5 agent-summarize answers from Alibaba's Messages API stopped on max_tokens at 512 output tokens. The strict cell was not run live; its pin extrapolates from the best-effort cell.",
      since: "2026-12-14",
    },
    [
      "agent-native-compaction::copilot-cli::chat-completions::qwen/qwen4-35b-a3b::strict",
    ],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled"],
      reason:
        "No replayable summary for these cells. Stirrup's requests carry no thinking block, so replay keys them plain, although the gateway sends Qwen4 35B A3B at effort xhigh and the model thinks. Qwen's only Stirrup summarize answer also called Stirrup's finish tool, which a summarize recording must not do. The only Qwen summary recorded on Alibaba's Messages API is Claude Code's, keyed with thinking because Claude Code sends adaptive thinking. The pin is for the missing replay fixture, not for a failure.",
      evidence:
        "Gateway-compiled record run endpoint-2026-12-13T08-31-44-340Z-b7124df1: the best-effort cell passed live. Its one summarize request carried no thinking block, and the gateway sent output_config.effort xhigh; the answer had 1,837 characters of thinking, a 2,651-character summary carrying the tool marker, and a finish call. The strict cell was not run live; its pin extrapolates from the best-effort cell.",
      since: "2026-12-14",
    },
    [
      "agent-native-compaction::stirrup-agent::chat-completions::qwen/qwen4-35b-a3b::best_effort",
      "agent-native-compaction::stirrup-agent::chat-completions::qwen/qwen4-35b-a3b::strict",
    ],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled"],
      reason:
        "Qwen4 35B A3B repeats a Bash call it has already made once Claude Code compacts after the call. The summary it wrote says the call ran and only the reply is left, yet its next turn runs Bash again, and the cell requires exactly one execution. The final answer is correct.",
      evidence:
        "Gateway-compiled record run endpoint-2026-12-14T09-01-46-354Z-ae7428d2 (Claude Code's compaction cell alone, Alibaba's Messages API, adaptive thinking at effort low, streamed): inconclusive, assertion_failure, 'The final answer was correct, but the tool turn did not meet the execution requirements.' Claude Code compacted three times. The summary written after the Bash call says 'the Bash check was already run exactly once and its output read (`AA_MATRIX_TOOL_731`), but the required final reply ... has not yet been sent'. The next turn's reasoning begins 'The user wants me to run `printf AA_MATRIX_TOOL_731` exactly once' and it calls Bash with the same command. After the third compaction it answers 'AA_MATRIX_TOOL_731 / 97 is prime.' The three summarize answers called no tool.",
      since: "2026-12-14",
    },
    [
      "agent-native-compaction::claude-cli::messages::qwen/qwen4-35b-a3b::best_effort",
    ],
  ),
]);

/**
 * A compiled cell allowed to refuse what legacy served, because the legacy
 * pass rested on a fidelity gap. A client that got an answer from legacy
 * gets a refusal from compiled, so each entry is a change a person
 * approved: `approvedBy` and `approvedOn` name them, and an agent never
 * fills them in.
 *
 * `compiledOutcome` is the exact refusal the compiled row must record: the
 * public error code (not a degradation code: compiled refusals expose none)
 * and every refused path. `degradationCodes` binds too, should a row ever
 * carry codes. An admission refusal that names no path (a declared tool, for
 * one) is matched instead by fragments of its gateway's wording, all of which
 * the row must carry; `publicReason` only lets that row be an admission
 * failure, and isn't compared with it. `clientVersion` is
 * the client version at approval; a run on another version is flagged, not
 * failed.
 */
type ParityException = Readonly<{
  cellId: string;
  targets: readonly TargetKind[];
  legacyOutcome: string;
  compiledOutcome: Readonly<{
    publicErrorCode: string;
    refusedPaths: readonly string[];
    degradationCodes?: readonly string[];
    publicReason?: CompiledGroupPublicReason;
    reasonFragments?: readonly string[];
    /**
     * Instead of a refusal: compiled serves the cell where legacy refused it,
     * and the row lands in this classification with a deployment answering.
     * A row served from a replay fallback still stays red: the disposition's
     * compiled-fallback rule decides that, after the run stamps fallbacks.
     */
    servedClassification?: string;
  }>;
  clientVersion: string;
  reason: string;
  /** What would let compiled serve the cell under strict, retiring it. */
  revisitWhen: string;
  evidence: string;
  approvedBy: string;
  approvedOn: string;
}>;

// Every approved exception named a cell of a retired router id. None carries
// over to the cell that replaced it: a new exception needs its own approval.
const PARITY_EXCEPTIONS: readonly ParityException[] = Object.freeze([]);

export { COMPILED_PINNED_CELLS, PARITY_EXCEPTIONS };
export type { CellRecord, ParityException };
