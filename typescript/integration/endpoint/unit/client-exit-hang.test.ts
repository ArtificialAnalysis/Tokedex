import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "vitest";

import { copilotTerminalFailure } from "../clients/copilot.ts";
import { AgentCliSmokeError, runProcess } from "../clients/process.ts";
import {
  FIDELITY_RULES,
  expectedPublicReason,
} from "../matrix/expected-errors.ts";
import { boundedFailureReason, errorDetails } from "../report/classify.ts";
import { CLIENT_EXIT_HANG } from "../report/run-kind.ts";
import { openRequestBudget } from "../run/request-budget.ts";
import {
  clientExitHangRefusal,
  failureRowAfterExitHang,
  gatewayRefusalFailure,
} from "../run/run.ts";
import { closeServer, listenLoopback } from "../targets/http.ts";
import type { RequestBudget } from "../run/request-budget.ts";
import { fixtureValue } from "./fixture-values.ts";

const SESSION_ERROR = JSON.stringify({
  type: "session.error",
  data: { errorType: "query", message: "422 refused", statusCode: 422 },
});
// What the gateway itself answered Copilot's strict Messages turn.
const GATEWAY_REFUSAL = JSON.stringify({
  message:
    "the reasoning control $.reasoning.budgetTokens is not supported by this model; omit it",
  type: "invalid_request_error",
  code: "unsupported",
});

function stalledClient(exitAfterEvent: boolean) {
  return `
process.stdout.write(${JSON.stringify(`{"type":"assistant.turn_start"}\n${SESSION_ERROR}\n`)});
${exitAfterEvent ? "process.exit(1);" : "setInterval(() => {}, 1000);"}
`;
}

const HANG_MESSAGE =
  "copilot did not exit 10000 ms after its terminal failure event";

function hangError() {
  return new AgentCliSmokeError(HANG_MESSAGE, undefined, { exitHang: true });
}

function recordedBudget(
  recorded: {
    status?: number;
    code?: string | null;
    body?: string | null;
    deploymentAnswered?: boolean;
    responseRefusal?: true;
    statuses?: (number | undefined)[];
  } = {},
) {
  const code =
    recorded.code === null ? undefined : (recorded.code ?? "unsupported");
  const body =
    recorded.body === null ? undefined : (recorded.body ?? GATEWAY_REFUSAL);
  return {
    lastError: () => ({
      status: recorded.status ?? 422,
      code,
      ...(body === undefined ? {} : { body }),
      ...(recorded.responseRefusal === undefined
        ? {}
        : { responseRefusal: recorded.responseRefusal }),
    }),
    observed: () =>
      (recorded.statuses ?? [recorded.status ?? 422]).map((status) => ({
        method: "POST",
        path: "/v1/messages",
        digest: "",
        sentAt: 0,
        forwarded: true,
        ...(status === undefined ? {} : { status }),
      })),
    deploymentAnswered: () => recorded.deploymentAnswered ?? false,
  } as unknown as RequestBudget;
}

test("Copilot's session.error line is its terminal failure event", () => {
  assert.equal(copilotTerminalFailure(SESSION_ERROR), true);
  for (const line of [
    '{"type":"model.turn_failed"}',
    '{"type":"result"}',
    "session.error",
    "",
  ]) {
    assert.equal(copilotTerminalFailure(line), false, line);
  }
});

test("a client that does not exit after its terminal failure event is stopped after the grace period", async () => {
  const error = await runProcess(
    process.execPath,
    ["-e", stalledClient(false)],
    {
      terminalFailureEvent: copilotTerminalFailure,
      exitGraceMs: 200,
      processTimeoutMs: 60_000,
      shutdownTimeoutMs: 1_000,
    },
  ).then(
    () => assert.fail("the stalled client resolved"),
    (caught: unknown) => caught,
  );
  assert.ok(error instanceof AgentCliSmokeError);
  assert.equal(error.exitHang, true);
  assert.equal(
    error.message,
    `${process.execPath} did not exit 200 ms after its terminal failure event`,
  );
  assert.equal(error.output, undefined);
  assert.ok(error.diagnosticTail?.includes('"type":"session.error"'));
});

test("a client that exits after its terminal failure event fails as before", async () => {
  const error = await runProcess(
    process.execPath,
    ["-e", stalledClient(true)],
    { terminalFailureEvent: copilotTerminalFailure, exitGraceMs: 5_000 },
  ).then(
    () => assert.fail("the failing client resolved"),
    (caught: unknown) => caught,
  );
  assert.ok(error instanceof AgentCliSmokeError);
  assert.equal(error.exitHang, false);
  assert.match(error.message, /failed \(exit 1\)/u);
});

test("a plain timeout keeps its message and carries the output tail as diagnostic evidence only", async () => {
  const error = await runProcess(
    process.execPath,
    [
      "-e",
      'process.stdout.write("still working\\n"); setInterval(() => {}, 1000)',
    ],
    { processTimeoutMs: 200, shutdownTimeoutMs: 1_000 },
  ).then(
    () => assert.fail("the slow client resolved"),
    (caught: unknown) => caught,
  );
  assert.ok(error instanceof AgentCliSmokeError);
  assert.equal(error.exitHang, false);
  assert.match(error.message, / timed out$/u);
  assert.equal(error.output, undefined);
  assert.equal(error.diagnosticTail, "still working\n");
});

test("a hung client's cell keeps its failing row, marked only by the gateway's own expected refusal", () => {
  const failures: unknown[] = [];
  const failureRow = (failure: unknown) => {
    failures.push(failure);
    return { reason: failure instanceof Error ? failure.message : "?" };
  };
  const row = failureRowAfterExitHang({
    caught: hangError(),
    budget: recordedBudget(),
    failureRow,
    expected: (candidate) => candidate.reason === GATEWAY_REFUSAL,
  });
  assert.deepEqual(row, {
    reason: HANG_MESSAGE,
    client_exit: CLIENT_EXIT_HANG,
  });
  const details = errorDetails(failures[1]);
  assert.equal(details.output, GATEWAY_REFUSAL);
  assert.equal(details.status, 422);
  assert.equal(details.gatewayAttempted, true);
  assert.equal(details.providerDispatched, false);
});

test("a hung client's cell is not marked unless the gateway's last answer was the refusal it expects", () => {
  const timeoutRow = { reason: HANG_MESSAGE };
  const cases: [
    string,
    unknown,
    ReturnType<typeof recordedBudget> | undefined,
    boolean,
  ][] = [
    ["refusal not expected for the cell", hangError(), recordedBudget(), false],
    [
      "plain timeout",
      new AgentCliSmokeError("copilot timed out"),
      recordedBudget(),
      true,
    ],
    ["no budget", hangError(), undefined, true],
    [
      "a deployment answered",
      hangError(),
      recordedBudget({ deploymentAnswered: true }),
      true,
    ],
    ["not a 422", hangError(), recordedBudget({ status: 429 }), true],
    ["no public code", hangError(), recordedBudget({ code: null }), true],
    ["no body", hangError(), recordedBudget({ body: null }), true],
    [
      "the gateway refused a provider's answer",
      hangError(),
      recordedBudget({ responseRefusal: true }),
      true,
    ],
    [
      "a later request got no answer",
      hangError(),
      recordedBudget({ statuses: [422, undefined] }),
      true,
    ],
    [
      "an earlier request got no answer",
      hangError(),
      recordedBudget({ statuses: [undefined, 422] }),
      true,
    ],
    [
      "a later request was answered otherwise",
      hangError(),
      recordedBudget({ statuses: [422, 502] }),
      true,
    ],
  ];
  for (const [label, caught, budget, accepted] of cases) {
    const row = failureRowAfterExitHang({
      caught,
      budget,
      failureRow: (failure: unknown) =>
        failure === caught ? timeoutRow : { reason: "gateway refusal" },
      expected: () => accepted,
    });
    assert.equal(row, timeoutRow, label);
  }
});

test("the gateway's refusal matches the cell's expected-error rule, and the hang message does not", () => {
  // A maker-prefixed slug the strict Copilot Messages budget refusal is expected on.
  const slug = fixtureValue(
    FIDELITY_RULES.find(
      (rule) =>
        rule.publicReason === "reasoning-control-unadmitted" &&
        rule.clients.includes("copilot-cli") &&
        rule.fidelities?.length === 1 &&
        rule.fidelities[0] === "strict",
    )?.slugs.find((candidate) => candidate.includes("/")),
  );
  const row = (reason: string, status: number | undefined) => ({
    cell_id: `agent-native-compaction::copilot-cli::messages::${slug}::strict`,
    scenario: "agent-native-compaction",
    client: "copilot-cli",
    protocol: "messages",
    slug,
    fidelity: "strict",
    target_kind: "worker-compiled",
    target_runtime: "compiled",
    fidelity_header: "honoured",
    classification: "gateway_admission_failure",
    reason,
    http_status: status,
  });
  const details = errorDetails(
    gatewayRefusalFailure({ status: 422, body: GATEWAY_REFUSAL }),
  );
  assert.equal(
    expectedPublicReason(
      row(boundedFailureReason(details.output), details.status) as never,
    ),
    "reasoning-control-unadmitted",
  );
  assert.equal(
    expectedPublicReason(row(HANG_MESSAGE, undefined) as never),
    undefined,
  );
});

test("a refusal followed by a request the gateway dropped is not a hang after the refusal", async () => {
  let requests = 0;
  const upstream = createServer((request, response) => {
    requests += 1;
    if (requests === 1) {
      request.resume();
      response.writeHead(422, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: JSON.parse(GATEWAY_REFUSAL) }));
      return;
    }
    request.on("end", () => request.socket.destroy());
    request.resume();
  });
  const origin = await listenLoopback(upstream);
  const budget = await openRequestBudget(origin, 10);
  try {
    const post = () =>
      fetch(`${budget.baseUrl}/v1/messages`, { method: "POST", body: "{}" });
    const refused = await post();
    await refused.text();
    assert.equal(refused.status, 422);
    assert.notEqual(clientExitHangRefusal(hangError(), budget), undefined);
    const dropped = await post();
    await dropped.text().catch(() => "");
    assert.deepEqual(
      budget.observed().map((request) => request.status),
      [422, undefined],
    );
    assert.equal(budget.lastError()?.status, 422);
    assert.equal(clientExitHangRefusal(hangError(), budget), undefined);
  } finally {
    await budget.close();
    upstream.closeAllConnections();
    await closeServer(upstream);
  }
});
