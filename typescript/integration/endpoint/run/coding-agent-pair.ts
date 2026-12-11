import { randomInt } from "node:crypto";
// One coding-agent pair of the live sweep: the agent's tool turn on one
// model, pinned to one host, through a gateway that calls the real provider.
import { executeCell } from "../clients/index.ts";
import type { ExecutionContext, MatrixCell } from "../clients/types.ts";
import { cellRequestBudget } from "../config/request-budgets.ts";
import { MatrixError } from "../errors.ts";
import type { CodingAgentPair } from "../matrix/coding-agent-pairs.ts";
import type { TargetOptions } from "../targets/types.ts";
import type { CodingAgentSetup } from "./coding-agent-setup.ts";
import { openRequestBudget, spendRequestBudget } from "./request-budget.ts";

const SCENARIO = "agent-tool-turn";
/** A model may miss the tool turn and a provider may be busy; neither says the pair is broken until it happens every time. */
const ATTEMPTS = 3;
const BUSY_DELAY_MS = 20_000;
/** A turn takes seconds, so an attempt this long is a host that hung, and the next may not. */
const ATTEMPT_MS = 90_000;
/** A pair this old starts no further attempt, so a slow host cannot hold a run. */
const LAST_START_MS = 200_000;
const REASON_LENGTH = 1_200;

export type GatewayRequest = Parameters<
  NonNullable<TargetOptions["onRequest"]>
>[0];

export type PairOutcome =
  | { outcome: "passed"; missed?: string }
  /**
   * `capacity` and `provider-unavailable` are the provider's: it refused
   * every attempt as too busy, or the account has no balance left or the
   * provider has withdrawn the model. `accountClosed` is the former, which
   * every other pair on the host would meet too.
   */
  | {
      outcome: "failed" | "capacity" | "provider-unavailable";
      reason: string;
      accountClosed?: true;
    };

/** HTTP 402, whatever it says, is an unpaid account. */
const PAYMENT_REQUIRED = 402;
const ACCOUNT_CLOSED =
  /\binsufficient[ _-]+(?:balance|credits?|funds|quota)\b|\baccount\b.{0,40}\b(?:locked|suspended|restricted|overdue|arrears)\b/iu;
const WITHDRAWN = /\bmodel is currently unavailable\b/iu;

function accountClosed(
  error: NonNullable<GatewayRequest["error"]> | undefined,
) {
  return (
    error?.upstream?.status === PAYMENT_REQUIRED ||
    ACCOUNT_CLOSED.test(error?.upstream?.body ?? "")
  );
}

function providerOutcome(
  error: NonNullable<GatewayRequest["error"]> | undefined,
): "failed" | "capacity" | "provider-unavailable" {
  const status = error?.upstream?.status;
  if (accountClosed(error) || WITHDRAWN.test(error?.upstream?.body ?? ""))
    return "provider-unavailable";
  return error?.code === "rate_limited" ||
    (status !== undefined && [429, 503, 529].includes(status))
    ? "capacity"
    : "failed";
}

function describe(
  failure: unknown,
  error: NonNullable<GatewayRequest["error"]> | undefined,
) {
  const message = failure instanceof Error ? failure.message : String(failure);
  const output =
    failure instanceof MatrixError ? failure.details.clientOutput : undefined;
  return [
    ...(error === undefined
      ? []
      : [
          `gateway: ${error.code}: ${error.message}${
            error.upstream === undefined
              ? ""
              : ` (provider HTTP ${String(error.upstream.status)}: ${error.upstream.body.slice(0, 400)})`
          }`,
        ]),
    message,
    ...(output === undefined ? [] : [output]),
  ]
    .join(" | ")
    .replace(/\s+/gu, " ")
    .slice(0, REASON_LENGTH);
}

function pairCell(
  pair: CodingAgentPair,
  { route, settings }: CodingAgentSetup,
): MatrixCell {
  return {
    id: pair.id,
    scenario: SCENARIO,
    client: pair.client,
    protocol: route.protocol,
    slug: pair.model,
    fidelity: settings.fidelity ?? "strict",
    static_limitation: undefined,
    ...(pair.provider === undefined ? {} : { providers: [pair.provider] }),
  };
}

/**
 * Run the pair's tool turn until it passes or runs out of attempts.
 * `failureOf` reads the gateway's log of a failed request by its id, which
 * says what the provider answered; the agents' own output rarely does.
 */
export async function runCodingAgentPair(
  pair: CodingAgentPair,
  {
    setup,
    context,
    failureOf,
    execute = executeCell,
    attemptMs = ATTEMPT_MS,
    wait = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms)),
  }: {
    setup: CodingAgentSetup;
    context: Omit<ExecutionContext, "contextWindow">;
    failureOf: (requestId: string) => GatewayRequest["error"];
    execute?: typeof executeCell;
    attemptMs?: number;
    wait?: (ms: number) => Promise<void>;
  },
): Promise<PairOutcome> {
  const cell = pairCell(pair, setup);
  const started = Date.now();
  let missed: string | undefined;
  for (let attempt = 1; ; attempt += 1) {
    const budget = await openRequestBudget(
      context.baseUrl,
      cellRequestBudget(SCENARIO),
      undefined,
      cell.providers,
    );
    const late = AbortSignal.timeout(attemptMs);
    try {
      await spendRequestBudget(budget, () =>
        execute(cell, {
          ...context,
          contextWindow: setup.route.contextWindow,
          modelSettings: setup.settings,
          ...(attempt > 1 &&
          (pair.client === "copilot-cli" || pair.client === "pi")
            ? { retryShellReadback: true as const }
            : {}),
          toolReceipt: String(randomInt(100_000_000, 1_000_000_000)),
          baseUrl: budget.baseUrl,
          signal: AbortSignal.any([budget.signal, late]),
        }),
      );
      const serving = budget
        .answers()
        .filter(
          (answer) =>
            answer.status >= 200 &&
            answer.status < 300 &&
            answer.route.deployment,
        );
      if (
        !serving.length ||
        serving.some(
          (answer) =>
            !setup.route.deploymentIds.includes(answer.route.deployment!),
        )
      ) {
        throw new MatrixError(
          "the live turn has no matching gateway serving deployment",
        );
      }
      return {
        outcome: "passed",
        ...(missed === undefined ? {} : { missed }),
      };
    } catch (failure) {
      const error = budget
        .requestIds()
        .map(failureOf)
        .findLast((entry) => entry !== undefined);
      const outcome = providerOutcome(error);
      missed = describe(
        late.aborted
          ? `still running after ${String(attemptMs / 1_000)} s`
          : failure,
        error,
      );
      if (
        outcome === "provider-unavailable" ||
        attempt >= ATTEMPTS ||
        Date.now() - started > LAST_START_MS
      )
        return {
          outcome,
          reason: missed,
          ...(accountClosed(error) ? { accountClosed: true } : {}),
        };
      if (outcome === "capacity") await wait(BUSY_DELAY_MS * attempt);
    }
  }
}
