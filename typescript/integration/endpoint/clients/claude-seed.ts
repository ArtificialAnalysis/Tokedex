import { MatrixError } from "../errors.ts";
import { AgentCliSmokeError } from "./process.ts";
import type { ClaudeSessionSnapshot } from "./claude-session-diagnostics.ts";

/**
 * What Claude Code's context-filling seed turn left behind: its own result
 * (from its JSON output) and the conversation records its session transcript
 * held before the first resume.
 */
export type ClaudeSeedAttempt = {
  is_error: boolean | null;
  num_turns: number | null;
  duration_api_ms: number | null;
  conversation_records: number;
  /** The conversation records that hold a user turn, which a resume needs. */
  user_records: number;
  transcript_read_failures: number;
  /**
   * The scan read every transcript row it found: no read or parse failure,
   * no limit reached, and no file truncated or read short.
   */
  transcript_complete: boolean;
};
export type ClaudeSeedEvidence = {
  attempts: ClaudeSeedAttempt[];
  reseeds: number;
};

const MAX_RESEEDS = 2;
const CONVERSATION_TYPES = new Set(["user", "assistant"]);

function numberOrNull(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function transcriptComplete(transcript: ClaudeSessionSnapshot) {
  const { scan } = transcript;
  return (
    scan.read_failures === 0 &&
    scan.parse_failures === 0 &&
    scan.row_limit_reached === undefined &&
    scan.file_limit_reached === undefined &&
    scan.directory_limit_reached === undefined &&
    scan.directory_entry_limit_reached === undefined &&
    transcript.files.every((file) => !file.truncated && !file.short_read)
  );
}

function seedAttempt(
  events: readonly unknown[],
  transcript: ClaudeSessionSnapshot,
): ClaudeSeedAttempt {
  const result = events.findLast(
    (event): event is Record<string, unknown> =>
      typeof event === "object" &&
      event !== null &&
      (event as Record<string, unknown>).type === "result",
  );
  const records = transcript.files.flatMap((file) => file.records);
  return {
    is_error: typeof result?.is_error === "boolean" ? result.is_error : null,
    num_turns: numberOrNull(result?.num_turns),
    duration_api_ms: numberOrNull(result?.duration_api_ms),
    conversation_records: records.filter((record) =>
      CONVERSATION_TYPES.has(record.type),
    ).length,
    user_records: records.filter((record) => record.type === "user").length,
    transcript_read_failures: transcript.scan.read_failures,
    transcript_complete: transcriptComplete(transcript),
  };
}

/** The gateway served the seed: Claude Code reports a turn that spent API time. */
function seedServed(attempt: ClaudeSeedAttempt) {
  return (
    attempt.is_error === false &&
    (attempt.num_turns ?? 0) >= 1 &&
    (attempt.duration_api_ms ?? 0) > 0
  );
}

/**
 * A served seed whose transcript was read in full and holds no user turn:
 * Claude Code sometimes persists only the seed's answer, and a resume of
 * that session cannot compact. A partial scan proves nothing about the rows
 * it did not reach.
 */
function seedLeftNoConversation(attempt: ClaudeSeedAttempt) {
  return (
    seedServed(attempt) &&
    attempt.transcript_complete &&
    attempt.user_records === 0
  );
}

function shouldReseed(evidence: ClaudeSeedEvidence) {
  const last = evidence.attempts.at(-1);
  return (
    last !== undefined &&
    seedLeftNoConversation(last) &&
    evidence.reseeds < MAX_RESEEDS
  );
}

/**
 * The failure is Claude Code's own prerequisite, not the lane's: its last
 * seed was served but persisted no conversation, and it then could not find
 * the session it was asked to resume.
 */
function clientPrerequisiteFailed(
  evidence: ClaudeSeedEvidence | undefined,
  output: string,
) {
  const last = evidence?.attempts.at(-1);
  return (
    last !== undefined &&
    seedLeftNoConversation(last) &&
    /No conversation found with session ID/u.test(output)
  );
}

/**
 * The failure, carrying the seed evidence in its details. A client process
 * failure becomes a MatrixError with the same output, so it is classified as
 * before.
 */
function withClientSeed(error: unknown, clientSeed: ClaudeSeedEvidence) {
  if (error instanceof MatrixError) {
    return new MatrixError(error.message, { ...error.details, clientSeed });
  }
  if (error instanceof AgentCliSmokeError) {
    return new MatrixError(error.message, {
      clientOutput: error.message,
      clientSeed,
    });
  }
  return error;
}

export {
  MAX_RESEEDS,
  clientPrerequisiteFailed,
  seedAttempt,
  seedServed,
  shouldReseed,
  withClientSeed,
};
