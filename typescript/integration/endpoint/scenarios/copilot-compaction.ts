import { isRecord } from "../clients/types.ts";
import { MatrixError } from "../errors.ts";
import { copilotAgentEvidence, type JsonValue } from "./agent-events.ts";
import { toolPrompt } from "./prompts.ts";

function completedCopilotCompaction(events: readonly JsonValue[]) {
  return events.some(
    (event) =>
      isRecord(event) &&
      event.type === "model.compaction_completed" &&
      isRecord(event.data) &&
      event.data.success === true,
  );
}

function copilotCompactionContract(
  seedEvents: JsonValue[],
  continuationEvents: JsonValue[],
) {
  const events = [...seedEvents, ...continuationEvents];
  const evidence = copilotAgentEvidence(events);
  const toolEvents = events.filter(
    (event) => isRecord(event) && event.type === "tool.execution_complete",
  );
  const starts = events.filter(
    (event) => isRecord(event) && event.type === "tool.execution_start",
  );
  const continued = continuationEvents.some(
    (event) =>
      isRecord(event) &&
      event.type === "user.message" &&
      isRecord(event.data) &&
      event.data.content === toolPrompt(),
  );
  if (
    !completedCopilotCompaction(seedEvents) ||
    seedEvents.some(
      (event) =>
        isRecord(event) && String(event.type).startsWith("tool.execution_"),
    ) ||
    !continued ||
    continuationEvents.some(
      (event) => isRecord(event) && event.type === "model.compaction_started",
    ) ||
    starts.length !== 1 ||
    toolEvents.length !== 1 ||
    !evidence.toolObserved ||
    !evidence.finalAnswerObserved
  ) {
    throw new MatrixError(
      "Copilot post-compaction continuation contract failed",
      {
        classification: "client_execution_failure",
      },
    );
  }
  return {
    compaction_completed_successfully: true,
    post_compaction_continuation: true,
    tool_observed: true,
    post_tool_final_answer: true,
  };
}

export { completedCopilotCompaction, copilotCompactionContract };
