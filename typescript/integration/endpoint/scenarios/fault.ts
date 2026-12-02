import { ONE_SHOT_MARKER, ONE_SHOT_PROMPT } from "../config/markers.ts";
import { FALLBACK_FAULTS } from "../matrix/fault-cells.ts";

export type FaultLedgerEntry = {
  deployment: string | null;
  model: string | null;
  fault: string | null;
  stream: boolean;
};
export type FaultLedger = { entries: FaultLedgerEntry[] };
/**
 * What a target's group allows a fault cell: its members and the upstream
 * model each serves, how many attempts one member gets before the group
 * falls back, the most attempts in all, and whether the double can tell
 * members apart (a deployment tag) or only knows which attempts came first.
 */
export type FaultBudget = {
  evidence: "deployment-tag" | "attempt-order";
  members: ReadonlySet<string>;
  memberModels: ReadonlyMap<string, string>;
  memberAttempts: number;
  maxAttempts: number;
};
/**
 * `member-unproven`: the double saw a failed attempt and then a served one,
 * but without tags it cannot tell two members serving one model from a
 * retry of the same member, so the fallback is not proven.
 */
export type FaultVerdict = {
  pass: boolean;
  reason: string;
  evidence?: "member-unproven";
};
export type FaultObservation = {
  status: number;
  completed: boolean;
  text: string;
  deployment: string | undefined;
};

/** The marker a fault cell's prompt carries; see mock/faults.ts. */
const FAULT_MARKER = /AA_ROUTER_FAULT:([a-z0-9-]+):(\d+):([A-Za-z0-9-]+)/u;

function faultMarker(kind: string, memberAttempts: number, nonce: string) {
  return `AA_ROUTER_FAULT:${kind}:${memberAttempts}:${nonce}`;
}

/** A one-shot request whose prompt carries the cell's fault marker. */
function faultRequestBody(
  protocol: string,
  model: string,
  marker: string,
  stream: boolean,
) {
  const prompt = `${ONE_SHOT_PROMPT} ${marker}`;
  const tokens = 2048;
  if (protocol === "responses") {
    return {
      model,
      input: prompt,
      max_output_tokens: tokens,
      store: false,
      stream,
    };
  }
  if (protocol === "chat-completions") {
    return {
      model,
      messages: [{ role: "user", content: prompt }],
      max_completion_tokens: tokens,
      stream,
    };
  }
  return {
    model,
    messages: [{ role: "user", content: prompt }],
    max_tokens: tokens,
    stream,
  };
}

/**
 * Whether a streamed answer reached its protocol's terminal success event
 * without an error event on the way. Chat Completions has no error event: a
 * failure after commitment is an `error` chunk, still followed by `[DONE]`.
 */
function streamCompleted(protocol: string, text: string) {
  if (/^event: error$|"type":\s*"error"|^data: \{"error"/mu.test(text)) {
    return false;
  }
  if (protocol === "responses") return text.includes("response.completed");
  if (protocol === "chat-completions") return text.includes("data: [DONE]");
  return text.includes("message_stop");
}

/**
 * Judge one fault cell from what the router answered and what the double
 * saw. A fault a group may fall back from passes only when the member that
 * failed used exactly its own attempt budget, one other member then served
 * the answer, the route header names that member, and the whole request
 * stayed within the group's attempt ceiling. A fault after commitment, and a
 * refusal, pass only when nothing was attempted after the first request.
 */
function judgeFaultCell({
  fault,
  observation,
  ledger,
  budget,
}: {
  fault: string;
  observation: FaultObservation;
  ledger: FaultLedger | undefined;
  budget: FaultBudget;
}): FaultVerdict {
  const entries = ledger?.entries ?? [];
  const fail = (reason: string) => ({ pass: false, reason });
  if (entries.length === 0) return fail("the provider never saw the request");
  const faulted = entries.filter((entry) => entry.fault !== null);
  if (faulted.length === 0) return fail("the injected fault was never hit");

  if (!FALLBACK_FAULTS.has(fault)) {
    if (entries.length !== 1) {
      return fail(
        `${fault} was attempted ${entries.length} times; nothing may be attempted after it`,
      );
    }
    if (fault === "mid-stream-reset") {
      if (observation.status !== 200) {
        return fail(
          `the stream was not committed (HTTP ${observation.status})`,
        );
      }
      if (observation.completed) {
        return fail("the stream completed although its provider reset it");
      }
    } else if (observation.status < 400) {
      return fail(`the refusal was answered with HTTP ${observation.status}`);
    }
    if (
      budget.evidence === "deployment-tag" &&
      observation.deployment !== undefined &&
      observation.deployment !== entries[0]?.deployment
    ) {
      return fail(
        `the route names ${observation.deployment}, not ${entries[0]?.deployment}, which failed`,
      );
    }
    return { pass: true, reason: `${fault} did not fall back` };
  }

  if (observation.status !== 200 || !observation.completed) {
    return fail(`the fallback did not answer (HTTP ${observation.status})`);
  }
  if (!observation.text.includes(ONE_SHOT_MARKER)) {
    return fail("the fallback answer lacks the one-shot marker");
  }
  if (entries.length > budget.maxAttempts) {
    return fail(
      `${entries.length} attempts exceed the group's ceiling of ${budget.maxAttempts}`,
    );
  }
  if (faulted.length !== budget.memberAttempts) {
    return fail(
      `the failing member was attempted ${faulted.length} times, not its budget of ${budget.memberAttempts}`,
    );
  }
  const served = entries.at(-1);
  if (served === undefined || served.fault !== null) {
    return fail("the last attempt was not served");
  }
  if (entries.length !== faulted.length + 1) {
    return fail(
      "an attempt between the fault and the fallback went unaccounted",
    );
  }
  if (observation.deployment === undefined) {
    return fail("the route header names no serving deployment");
  }
  if (!budget.members.has(observation.deployment)) {
    return fail(`the route names ${observation.deployment}, outside the group`);
  }
  const fellBack = `${fault} on the first member fell back to ${observation.deployment}`;
  if (budget.evidence === "deployment-tag") {
    const failed = faulted[0]?.deployment;
    if (faulted.some((entry) => entry.deployment !== failed)) {
      return fail("the injected fault hit more than one member");
    }
    if (served.deployment === failed) {
      return fail(`the fallback reached ${failed}, the member that failed`);
    }
    if (observation.deployment !== served.deployment) {
      return fail(
        `the route names ${observation.deployment}, but ${served.deployment} served`,
      );
    }
    return { pass: true, reason: fellBack };
  }
  // Untagged, a retry of the failed member looks like a fallback unless the
  // members serve different models.
  const models = new Set(budget.memberModels.values());
  if (models.size < budget.members.size) {
    return {
      evidence: "member-unproven",
      pass: true,
      reason: `${fault} was followed by a served attempt, but members that serve one model cannot be told apart without deployment tags`,
    };
  }
  const failedModel = faulted[0]?.model;
  if (served.model === failedModel) {
    return fail(`the fallback reached ${failedModel}, the model that failed`);
  }
  const routedModel = budget.memberModels.get(observation.deployment);
  if (routedModel !== served.model) {
    return fail(
      `the route names ${observation.deployment}, which serves ${routedModel}, but ${served.model} served`,
    );
  }
  return { pass: true, reason: fellBack };
}

export {
  FAULT_MARKER,
  faultMarker,
  faultRequestBody,
  judgeFaultCell,
  streamCompleted,
};
