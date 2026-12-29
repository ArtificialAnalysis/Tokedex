import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "vitest";
import { AgentCliSmokeError, runProcess } from "../clients/process.ts";
import { errorDetails } from "../report/classify.ts";
import { CLIENT_EXIT_HANG, CLIENT_EXIT_LINGER } from "../report/run-kind.ts";
import { openRequestBudget } from "../run/request-budget.ts";
import { clientExitHangRefusal, failureRowAfterExitHang } from "../run/run.ts";
import { closeServer, listenLoopback } from "../targets/http.ts";
import type { RequestBudget } from "../run/request-budget.ts";

const terminalFailure = (line: string) => line === SESSION_ERROR;
function announcedExit(line: string) {
  const event = JSON.parse(line);
  return event.type === "result" ? event.exitCode : undefined;
}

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

// Copilot's last line: the exit code it is about to exit with.
function resultEvent(exitCode: number) {
  return JSON.stringify({ type: "result", sessionId: "s", exitCode });
}

// A client that announces its exit, then keeps running instead of exiting.
function lingeringClient(lines: string[]) {
  return `
process.stdout.write(${JSON.stringify(lines.map((line) => `${line}\n`).join(""))});
setInterval(() => {}, 1000);
`;
}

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

test("a client that does not exit after its terminal failure event is stopped after the grace period", async () => {
  const error = await runProcess(
    process.execPath,
    ["-e", stalledClient(false)],
    {
      terminalFailureEvent: terminalFailure,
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
    { terminalFailureEvent: terminalFailure, exitGraceMs: 5_000 },
  ).then(
    () => assert.fail("the failing client resolved"),
    (caught: unknown) => caught,
  );
  assert.ok(error instanceof AgentCliSmokeError);
  assert.equal(error.exitHang, false);
  assert.match(error.message, /failed \(exit 1\)/u);
});

test("a client that announced its failed exit and lingers fails as that exit, marked as lingering", async () => {
  const lines = [SESSION_ERROR, resultEvent(1)];
  const error = await runProcess(
    process.execPath,
    ["-e", lingeringClient(lines)],
    {
      terminalFailureEvent: terminalFailure,
      announcedExit: announcedExit,
      exitGraceMs: 200,
      processTimeoutMs: 60_000,
      shutdownTimeoutMs: 1_000,
    },
  ).then(
    () => assert.fail("the lingering client resolved"),
    (caught: unknown) => caught,
  );
  assert.ok(error instanceof AgentCliSmokeError);
  const output = lines.map((line) => `${line}\n`).join("");
  // The same failure a client exiting 1 by itself reports.
  assert.equal(error.message, `${process.execPath} failed (exit 1): ${output}`);
  assert.equal(error.output, output);
  assert.equal(error.exitHang, false);
  assert.equal(error.lingered, true);
  assert.equal(error.diagnosticTail, undefined);
});

test("a client that announced success and lingers succeeds with its output", async () => {
  const lines = ['{"type":"assistant.message"}', resultEvent(0)];
  const result = await runProcess(
    process.execPath,
    ["-e", lingeringClient(lines)],
    {
      announcedExit: announcedExit,
      exitGraceMs: 200,
      processTimeoutMs: 60_000,
      shutdownTimeoutMs: 1_000,
    },
  );
  assert.deepEqual(result, {
    output: lines.map((line) => `${line}\n`).join(""),
  });
});

test("a lingering client's failing row is its announced exit's row, marked as lingering", () => {
  const caught = new AgentCliSmokeError("copilot failed (exit 1): out", "out", {
    lingered: true,
  });
  const row = failureRowAfterExitHang({
    caught,
    budget: recordedBudget(),
    failureRow: (failure: unknown) => ({
      reason: failure instanceof Error ? failure.message : "?",
    }),
    expected: () => true,
  });
  assert.deepEqual(row, {
    reason: "copilot failed (exit 1): out",
    client_exit: CLIENT_EXIT_LINGER,
  });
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
