// One coding-agent pair of the live sweep: the agent's tool turn on one
// model, pinned to one host, through a gateway that calls the real provider.
import { randomInt } from "node:crypto";
import { isPublicErrorCode } from "@tokedex/engine";
import { pathApi } from "../../../packages/gateway-dashboard/test/agent-client-provider.mjs";
import {
  runOrdinaryAgent,
  type ProofMode,
  type ClientProof,
} from "../clients/ordinary-agent.ts";

import { preservationFailure, type SearchWire } from "./search-preservation.ts";
import { uuidFailureReasons } from "../clients/uuid-rejections.ts";
import { officialRfc } from "./agent-search.ts";
import { linkedSearch, lineageDiagnostics } from "./search-lineage.ts";
import { cellRequestBudget } from "../config/request-budgets.ts";
import type { CodingAgentPair } from "../matrix/coding-agent-pairs.ts";
import type { TargetOptions } from "../targets/types.ts";
import type { CodingAgentSetup } from "./coding-agent-setup.ts";
import {
  openRequestBudget,
  spendRequestBudget,
  type AgentRequest,
  type RequestBudget,
  type TargetAnswer,
} from "./request-budget.ts";

const SCENARIO = "agent-tool-turn";
/** A model may miss the tool turn and a provider may be busy; neither says the pair is broken until it happens every time. */
const ATTEMPTS = 3;
const BUSY_DELAY_MS = 20_000;
/** A turn takes seconds, so an attempt this long is a host that hung, and the next may not. */
const ATTEMPT_MS = 90_000;
/** A pair this old starts no further attempt, so a slow host cannot hold a run. */
const LAST_START_MS = 200_000;

export type GatewayRequest = Parameters<
  NonNullable<TargetOptions["onRequest"]>
>[0];

export type SearchAssessment = {
  execution: "completed" | "unverified";
  answer: "correct" | "incorrect" | "unverified";
  citation: "official" | "redirect" | "other" | "missing" | "unverified";
};

const googleRedirect = (url: string) =>
  url.startsWith(
    "https://vertexaisearch.cloud.google.com/grounding-api-redirect/",
  );

export type AgentReceipt = ClientProof & {
  mode: ProofMode;
  uuidCallMatched?: true;
  uuidToolRequestId?: string;
  uuidResultRequestId?: string;
  searchRequestId?: string;
  answerRequestId?: string;
  followingToolTurns?: number;
  searchProof?: "same-response" | "trailing-search" | "linked-tool-result";
  api: string;
  effort?: string;
  attempt: number;
  requestIds: readonly string[];
  deployments: string[];
  requests: readonly AgentRequest[];
};
// A failed attempt is evidence for diagnosis only. Never export transcripts,
// agent text, provider bodies, full tools, citations or generated commands.
export function attemptTrace(
  answers: readonly TargetAnswer[],
  client?: ClientProof,
) {
  return answers.map(
    ({
      agentRequest,
      status,
      completed,
      terminal,
      searchSources,
      searchFacts,
      searchAnswerHash,
      searchLineage,
      results,
      calls,
    }) => ({
      ...agentRequest,
      status,
      completed,
      terminal,
      searchCitations: searchSources?.length ?? 0,
      ...(searchFacts && {
        ...searchFacts,
        officialCitation: searchSources?.some(officialRfc) ?? false,
        googleRedirect: searchSources?.some(googleRedirect) ?? false,
        ietfMirror:
          searchSources?.some((url) =>
            /^https:\/\/(?:datatracker\.)?ietf\.org\//iu.test(url),
          ) ?? false,
        ...lineageDiagnostics(searchLineage),
        followingToolTurns: searchLineage?.trail?.length,
        clientTitle: client?.hasTitle,
        clientUrl: client?.hasUrl,
        matchesClient:
          !!client?.searchAnswerHash &&
          searchAnswerHash === client.searchAnswerHash,
      }),
      toolCalls: calls?.keys.length ?? 0,
      malformedToolCalls: calls?.malformed ?? 0,
      toolResults: results?.length ?? 0,
      returnedUuid: results?.some((r) => r.uuids.length) ?? false,
      ...(client?.uuid && {
        matchesExecutedUuid:
          results?.some((r) => r.uuids.includes(client.uuid!)) === true,
      }),
    }),
  );
}

export type AgentAttemptTrace = ReturnType<typeof attemptTrace>;

export type PairOutcome =
  | { outcome: "passed"; missed?: string }
  /**
   * `capacity` and `provider-unavailable` are the provider's: it refused
   * every attempt as too busy, or the account has no balance left or the
   * provider has withdrawn the model. `accountClosed` is the former, which
   * every other pair on the host would meet too.
   */
  | {
      outcome:
        "failed" | "capacity" | "provider-unavailable" | "unsupported-search";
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

// Only fixed verifier labels belong in the Vitest report, including on a
// recovered attempt. Client output and upstream errors can echo credentials.
class ProofFailure extends Error {}
const clientAssertions = new Set([
  ...uuidFailureReasons,
  "Missing tool receipt or correct terminal answer",
]);

function failureReason(failure: unknown) {
  if (failure instanceof ProofFailure) return failure.message;
  if (failure instanceof Error) {
    const { code, path } = failure as NodeJS.ErrnoException;
    if (
      code === "ENOENT" &&
      typeof path === "string" &&
      path.endsWith("/proof.py")
    )
      return "Missing saved proof.py";
    if (code === "ETIMEDOUT" || failure.message.endsWith(" timed out"))
      return "Agent timed out";
    // An assertion can append a diff containing the actual and expected values.
    const label = failure.message.split("\n", 1)[0]!;
    if (clientAssertions.has(label)) return label;
  }
  return "Agent did not complete the proof";
}

function describe(
  failure: unknown,
  error: NonNullable<GatewayRequest["error"]> | undefined,
  budget: RequestBudget,
  timeoutMs: number | undefined,
) {
  const reasons: string[] = [];
  const last = budget.lastError();
  const code = error?.code ?? last?.code;
  if (code && isPublicErrorCode(code)) reasons.push("gateway: " + code);
  const status = error?.upstream?.status ?? last?.status;
  if (
    status !== undefined &&
    Number.isInteger(status) &&
    status >= 100 &&
    status < 600
  )
    reasons.push(
      (error?.upstream ? "provider HTTP " : "gateway HTTP ") + String(status),
    );
  reasons.push(
    budget.exhausted()
      ? "Agent exceeded the request budget"
      : timeoutMs === undefined
        ? failureReason(failure)
        : "still running after " + String(timeoutMs / 1_000) + " s",
  );
  return reasons.join(" | ");
}

function verifyGatewayTurns(
  serving: readonly TargetAnswer[],
  api: CodingAgentSetup["connection"]["api"],
  { uuid, fileHash }: ClientProof,
) {
  if (!uuid || !fileHash) throw new ProofFailure("Missing execution receipt");
  // A title or summary and a single request carrying both tools and the UUID
  // cannot stand in for two separate turns on the configured client API.
  const turns = serving.filter(
    (answer) =>
      !answer.copilotSummary &&
      pathApi(answer.path) === api &&
      answer.completed &&
      answer.terminal === "success",
  );
  const result = turns.findIndex((answer) =>
    answer.results?.some((r) => r.uuids.includes(uuid)),
  );
  if (result < 0)
    throw new ProofFailure(
      "Missing completed gateway turn with the UUID tool result",
    );
  const offersTools = (answer: TargetAnswer) =>
    (answer.agentRequest?.tools ?? 0) > 0;
  // Later requests often repeat the full history. Bind the first observed
  // execution output to one earlier call on this API, never to a tool list.
  const matching = turns[result]!.results!.filter((r) =>
    r.uuids.includes(uuid),
  );
  const id = matching[0]?.key;
  const prior = turns.slice(0, result);
  const calls = prior.flatMap(
    (turn) => turn.calls?.keys.filter((k) => k === id).map(() => turn) ?? [],
  );
  const uuidToolRequestId =
    id &&
    matching.length === 1 &&
    calls.length === 1 &&
    offersTools(calls[0]!) &&
    !prior.some((turn) => turn.results?.some((r) => r.key === id)) &&
    turns[result]!.results!.filter((r) => r.key === id).length === 1
      ? calls[0]!.agentRequest?.requestId
      : undefined;
  const uuidResultRequestId = turns[result]?.agentRequest?.requestId;
  if (
    !uuidToolRequestId ||
    !uuidResultRequestId ||
    uuidToolRequestId === uuidResultRequestId
  )
    throw new ProofFailure(
      "Missing unique matching call before the UUID tool result",
    );
  if (
    turns.some(
      (answer) => offersTools(answer) && !answer.agentRequest?.automatic,
    )
  )
    throw new ProofFailure("Tool choice was not automatic");
  return {
    uuidToolRequestId,
    uuidResultRequestId,
    uuidCallMatched: true as const,
  };
}

function citationFidelity(
  turn: TargetAnswer | undefined,
): SearchAssessment["citation"] {
  if (!turn) return "unverified";
  const citations = turn.searchSources ?? [];
  if (citations.some(officialRfc)) return "official";
  if (citations.some(googleRedirect)) return "redirect";
  if (citations.length) return "other";
  return turn.searchFacts?.annotations ? "unverified" : "missing";
}

function verifySearchTurn(
  serving: readonly TargetAnswer[],
  api: CodingAgentSetup["connection"]["api"],
  proof: ClientProof,
  assess?: (check: SearchAssessment) => void,
) {
  // A tool-free background title can follow the answer. Never fall back to
  // an earlier search if the last tool turn differs or repeats its answer.
  const answer = serving.findLast(
    (turn) =>
      !turn.copilotSummary &&
      pathApi(turn.path) === api &&
      (turn.searchAnswerHash === proof.searchAnswerHash ||
        (turn.agentRequest?.tools ?? 0) > 0 ||
        turn.agentRequest?.search === "declared" ||
        turn.agentRequest?.search === "cached"),
  );
  if (
    !answer?.completed ||
    answer.terminal !== "success" ||
    !proof.searchAnswerHash ||
    answer.searchAnswerHash !== proof.searchAnswerHash
  ) {
    throw new ProofFailure(
      "The terminal answer does not match the final gateway answer",
    );
  }

  function witnessed(turn: TargetAnswer) {
    return (
      turn.completed &&
      turn.terminal === "success" &&
      !turn.copilotSummary &&
      pathApi(turn.path) === api &&
      turn.route.deployment === answer?.route.deployment &&
      (turn.agentRequest?.search === "declared" ||
        turn.agentRequest?.search === "cached") &&
      turn.agentRequest.searchTranslation !== "omitted" &&
      turn.searchFacts?.searchForAnswer === true
    );
  }

  const search = witnessed(answer) ? answer : linkedSearch(serving, answer);
  const verified = search && witnessed(search);
  assess?.({
    execution: verified ? "completed" : "unverified",
    answer: proof.searchAnswer ? "correct" : "incorrect",
    citation: citationFidelity(verified ? search : undefined),
  });
  if (!verified) {
    if ((search ?? answer).agentRequest?.searchTranslation === "omitted")
      throw new ProofFailure("The gateway disclosed search omission");
    const facts = (search ?? answer).searchFacts;
    if (facts?.failedSearches && !facts.completedSearches)
      throw new ProofFailure(
        "The gateway reported a search attempt without confirmed completion",
      );
    if (!search && answer.agentRequest?.search === "absent")
      throw new ProofFailure(
        "No hosted search linked to the final tool result",
      );
    throw new ProofFailure("No completed hosted search on the answer");
  }
  if (!proof.searchAnswer)
    throw new ProofFailure("Missing RFC title or official URL in final answer");
  const searchProof: AgentReceipt["searchProof"] =
    search !== answer
      ? "linked-tool-result"
      : search.searchFacts?.lateSearch
        ? "trailing-search"
        : "same-response";
  return {
    searchProof,
    searchRequestId: search.agentRequest?.requestId,
    answerRequestId: answer.agentRequest?.requestId,
    followingToolTurns: answer.searchLineage?.trail?.length,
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
    outgoingFor,
    searchUnitsFor,
    cachedTargets,
    cachedOnlyTargets,
    execute = runOrdinaryAgent,
    mode = "smoke",
    observe,
    assessSearch,
    diagnose,
    attemptMs = ATTEMPT_MS,
    wait = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms)),
  }: {
    setup: CodingAgentSetup;
    context: { baseUrl: string; apiKey: string };
    cachedTargets?: ReadonlySet<string>;
    cachedOnlyTargets?: ReadonlySet<string>;
    outgoingFor?: (id: string) => readonly SearchWire[] | undefined;
    searchUnitsFor?: (id: string) => number | undefined;
    failureOf: (requestId: string) => GatewayRequest["error"];
    execute?: typeof runOrdinaryAgent;
    mode?: ProofMode;
    observe?: (record: AgentReceipt) => void;
    assessSearch?: (check: SearchAssessment) => void;
    diagnose?: (trace: AgentAttemptTrace) => void;
    attemptMs?: number;
    wait?: (ms: number) => Promise<void>;
  },
): Promise<PairOutcome> {
  const started = Date.now();
  let missed: string | undefined;
  for (let attempt = 1; ; attempt += 1) {
    const budget = await openRequestBudget(
      context.baseUrl,
      cellRequestBudget(SCENARIO),
      undefined,
      pair.provider ? [pair.provider] : undefined,
      pair.agent,
    );
    const late = AbortSignal.timeout(attemptMs);
    let clientProof: ClientProof | undefined;
    try {
      const signal = AbortSignal.any([budget.signal, late]);
      const receipt = String(randomInt(100_000_000, 1_000_000_000));
      const proof = await spendRequestBudget(budget, () =>
        execute(setup, mode, receipt, budget.baseUrl, context.apiKey, signal),
      );
      clientProof = proof;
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
        throw new ProofFailure(
          "the live turn has no matching gateway serving deployment",
        );
      }
      // Include failed helper turns and client retries. Filtering to serving
      // responses first would let a retry without search hide the original loss.
      const requests = budget
        .answers()
        .flatMap(({ agentRequest }) => (agentRequest ? [agentRequest] : []));
      for (const request of requests) {
        const outgoing = request.requestId && outgoingFor?.(request.requestId);
        if (outgoing) request.outgoingSearch = outgoing;
      }
      // Keep all model turns in submission order, including retries, without
      // counting metadata requests such as model discovery as agent turns.
      const modelTurns = budget
        .observed()
        .filter((turn) => turn.forwarded && pathApi(turn.path.split("?")[0]!));
      const requestIds = requests.flatMap(({ requestId }) =>
        requestId ? [requestId] : [],
      );
      if (
        modelTurns.length !== requests.length ||
        requestIds.length !== requests.length ||
        new Set(requestIds).size !== requests.length ||
        requests.some(
          ({ status, deployment }) => !status || (status < 300 && !deployment),
        )
      )
        throw new ProofFailure("Missing or duplicate model request evidence");
      const uuidReceipt =
        mode === "uuid"
          ? verifyGatewayTurns(serving, setup.connection.api, proof)
          : undefined;
      const searchReceipt =
        mode === "search"
          ? verifySearchTurn(serving, setup.connection.api, proof, assessSearch)
          : undefined;
      const lost = preservationFailure(
        requests,
        pair.agent === "codex" && pair.router === true,
      );
      if (lost) throw new ProofFailure(lost);
      if (searchReceipt?.searchRequestId && searchUnitsFor) {
        const turn = requests.find(
          (r) => r.requestId === searchReceipt.searchRequestId,
        );
        const observed = searchUnitsFor(searchReceipt.searchRequestId);
        if (turn && observed !== undefined) turn.observedSearchUnits = observed;
      }
      observe?.({
        ...proof,
        ...uuidReceipt,
        ...searchReceipt,
        mode,
        attempt,
        api: setup.connection.api,
        effort: setup.connection.effort,
        requestIds,
        deployments: [
          ...new Set(serving.map((answer) => answer.route.deployment!)),
        ],
        requests,
      });
      return {
        outcome: "passed",
        ...(missed === undefined ? {} : { missed }),
      };
    } catch (failure) {
      const attempted = budget.answers().filter((turn) => turn.agentRequest);
      for (const { agentRequest } of attempted) {
        const outgoing =
          agentRequest?.requestId && outgoingFor?.(agentRequest.requestId);
        if (agentRequest && outgoing) agentRequest.outgoingSearch = outgoing;
      }
      const error = budget
        .requestIds()
        .map(failureOf)
        .findLast((entry) => entry !== undefined);
      const outcome = providerOutcome(error);
      diagnose?.(attemptTrace(budget.answers(), clientProof));
      const ids = setup.route.deploymentIds;
      const liveHelper =
        mode === "search" &&
        cachedOnlyTargets &&
        ids.every((id) => cachedOnlyTargets.has(id)) &&
        attempted.some((turn) => turn.agentRequest?.search === "declared");
      const noCache =
        setup.connection.api === "responses" &&
        cachedTargets &&
        !ids.some((id) => cachedTargets.has(id));
      if (
        (liveHelper || noCache) &&
        ids.length &&
        attempted.length &&
        attempted.every(({ status, agentRequest }) => {
          if (!agentRequest?.requestId) return false;
          if (liveHelper && agentRequest.search === "absent")
            return (
              status >= 200 &&
              status < 300 &&
              !!agentRequest.deployment &&
              ids.includes(agentRequest.deployment)
            );
          if (
            status !== 422 ||
            agentRequest.search !== (liveHelper ? "declared" : "cached") ||
            !agentRequest.automatic ||
            agentRequest.outgoingSearch?.length !== 0 ||
            agentRequest.searchTranslation
          )
            return false;
          const refusal = failureOf(agentRequest.requestId);
          return (
            refusal?.code === "unsupported" &&
            !refusal.upstream &&
            (refusal.message?.includes(
              "cannot preserve the requested web search",
            ) ||
              (liveHelper &&
                refusal.message?.includes("requires a different search mode")))
          );
        })
      )
        return {
          outcome: "unsupported-search",
          reason: liveHelper
            ? "Live web search refused before dispatch on a cached-only route"
            : "Cached web search refused before provider dispatch",
        };
      missed = describe(
        failure,
        error,
        budget,
        late.aborted ? attemptMs : undefined,
      );
      if (
        (failure instanceof ProofFailure &&
          budget
            .answers()
            .some(
              ({ agentRequest }) =>
                agentRequest && agentRequest.search !== "absent",
            )) ||
        outcome === "provider-unavailable" ||
        mode !== "smoke" ||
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
