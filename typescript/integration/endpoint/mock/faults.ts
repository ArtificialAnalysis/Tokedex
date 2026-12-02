import { REFUSAL_PROVIDERS } from "../matrix/fault-cells.ts";
import { FAULT_MARKER } from "../scenarios/fault.ts";
import { userText } from "./classify.ts";
import type { FaultLedger as FaultLedgerType } from "../scenarios/fault.ts";
import type { FaultAction, InterceptedRequest } from "@tokedex/llm-replay";

export type FaultLedger = FaultLedgerType;

const STATUS_FAULTS: Readonly<
  Record<string, { status: number; bodies: Record<string, unknown> }>
> = Object.freeze({
  "rate-limited": {
    status: 429,
    bodies: {
      anthropic: {
        type: "error",
        error: { type: "rate_limit_error", message: "injected rate limit" },
      },
      google: {
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: "injected rate limit",
        },
      },
      openai: {
        error: {
          code: "rate_limit_exceeded",
          type: "requests",
          message: "injected rate limit",
        },
      },
    },
  },
  unavailable: {
    status: 503,
    bodies: {
      anthropic: {
        type: "error",
        error: { type: "api_error", message: "injected unavailability" },
      },
      google: {
        error: {
          code: 503,
          status: "UNAVAILABLE",
          message: "injected unavailability",
        },
      },
      openai: {
        error: {
          code: "service_unavailable",
          type: "server_error",
          message: "injected unavailability",
        },
      },
    },
  },
});

/**
 * Content refusals in the vocabulary each provider client classifies as
 * one: OpenAI's content-policy rejection, which OpenAI-compatible hosts
 * share, and Google's blocked prompt.
 */
const REFUSALS: Readonly<Record<string, { status: number; body: unknown }>> =
  Object.freeze({
    google: {
      status: 200,
      body: { promptFeedback: { blockReason: "SAFETY" } },
    },
    openai: {
      status: 400,
      body: {
        error: {
          code: "content_policy_violation",
          type: "invalid_request_error",
          message:
            "Your request was rejected as a result of our safety system (content_policy).",
        },
      },
    },
  });

function faultAction(kind: string, provider: string): FaultAction | undefined {
  const status = STATUS_FAULTS[kind];
  if (status !== undefined) {
    return {
      kind: "status",
      status: status.status,
      body: status.bodies[provider] ?? status.bodies.openai,
    };
  }
  if (kind === "reset") return { kind: "reset" };
  if (kind === "stall") return { kind: "stall" };
  if (kind === "mid-stream-reset") return { kind: "reset-after-first-content" };
  if (kind === "refusal") {
    const refusal =
      REFUSALS[provider] ??
      (REFUSAL_PROVIDERS.has(provider) ? REFUSALS.openai : undefined);
    return refusal === undefined
      ? undefined
      : { kind: "status", status: refusal.status, body: refusal.body };
  }
  return undefined;
}

/**
 * The replay double's fault plan. It acts only on requests carrying a fault
 * marker, and keeps a ledger per nonce of every request it saw.
 *
 * - A fault a group may fall back from hits every request to the first
 *   member the execution reached: by deployment tag where the target
 *   carries one, else the first `memberAttempts` requests.
 * - A fault after commitment hits only the first request.
 * - A refusal hits every request, so any second attempt shows.
 */
function createFaultPlan() {
  const executions = new Map<
    string,
    { firstDeployment: string | undefined; entries: FaultLedger["entries"] }
  >();
  const intercept = (request: InterceptedRequest) => {
    const match = FAULT_MARKER.exec(userText(request.wire, request.body));
    if (match === null) return undefined;
    const [, kind = "", attempts = "0", nonce = ""] = match;
    const execution = executions.get(nonce) ?? {
      firstDeployment: undefined,
      entries: [],
    };
    executions.set(nonce, execution);
    const seen = execution.entries.length;
    let faulted: boolean;
    if (kind === "mid-stream-reset") {
      faulted = seen === 0;
    } else if (kind === "refusal") {
      faulted = true;
    } else if (request.deployment !== undefined) {
      execution.firstDeployment ??= request.deployment;
      faulted = request.deployment === execution.firstDeployment;
    } else {
      faulted = seen < Number(attempts);
    }
    const action = faulted ? faultAction(kind, request.provider) : undefined;
    execution.entries.push({
      deployment: request.deployment ?? null,
      model: request.model ?? null,
      fault: action === undefined ? null : kind,
      stream: request.stream,
    });
    return action;
  };
  const ledger = (nonce: string): FaultLedger | undefined => {
    const execution = executions.get(nonce);
    return execution === undefined
      ? undefined
      : { entries: [...execution.entries] };
  };
  return { intercept, ledger };
}

export { createFaultPlan, faultAction };
