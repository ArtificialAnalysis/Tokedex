import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "vitest";

import type { executeCell } from "../clients/index.ts";
import { MatrixError } from "../errors.ts";
import type { CodingAgentPair } from "../matrix/coding-agent-pairs.ts";
import {
  runCodingAgentPair,
  type GatewayRequest,
} from "../run/coding-agent-pair.ts";
import { closeServer, listenLoopback } from "../targets/http.ts";

const route = {
  protocol: "responses" as const,
  clientDialectId: "openai.responses",
  contextWindow: 32_000,
  deploymentIds: ["a"],
  groupId: "g",
};
const pair: CodingAgentPair = {
  id: "codex/acme/rocket@north",
  agent: "codex",
  model: "acme/rocket",
  provider: "north",
  client: "codex-cli",
  routes: [route],
};

type Failure = GatewayRequest["error"];

const refusal = (
  status: number,
  body: string,
  code = "invalid_request",
): Failure => ({
  kind: "Provider",
  code,
  message: "refused",
  upstream: { status, body },
});

/**
 * Runs the pair with an agent that sends the gateway one request and fails
 * with each entry in turn, the failure the gateway logs for it if any;
 * `"passes"` passes, and `"hangs"` runs until it is stopped.
 */
async function run(
  attempts: readonly (Failure | "passes" | "wrong deployment" | "hangs")[],
  attemptMs?: number,
) {
  const failures = new Map<string, Failure>([["another pair's", otherFailure]]);
  const waits: number[] = [];
  let calls = 0;
  const gateway = createServer((_request, response) => {
    response.setHeader("x-tokedex-request-id", `request-${String(calls)}`);
    response.setHeader(
      "x-tokedex-deployment",
      attempts[calls - 1] === "wrong deployment" ? "wrong" : "a",
    );
    response.end("{}");
  });
  const baseUrl = await listenLoopback(gateway);
  const execute = (async (...[, context]: Parameters<typeof executeCell>) => {
    const attempt = attempts[calls];
    calls += 1;
    if (attempt === "passes" || attempt === "wrong deployment") {
      await (
        await fetch(`${context.baseUrl}/v1/responses`, { method: "POST" })
      ).text();
      return { assertions: {}, client_events: [] };
    }
    if (attempt === "hangs") {
      await new Promise((stop) => {
        context.signal?.addEventListener("abort", stop);
      });
      throw new MatrixError("codex was interrupted");
    }
    await fetch(`${context.baseUrl}/v1/responses`, { method: "POST" });
    if (attempt !== undefined)
      failures.set(`request-${String(calls)}`, attempt);
    throw new MatrixError("the tool turn was absent");
  }) as unknown as typeof executeCell;
  try {
    const result = await runCodingAgentPair(pair, {
      setup: {
        route,
        settings: {
          efforts: [],
          adaptiveThinking: false,
          subAgents: true,
          reasoningSummary: "none",
        },
      },
      context: {
        apiKey: "key",
        baseUrl,
        codexBin: "codex",
        claudeBin: "claude",
        copilotBin: "copilot",
        stirrupPython: "",
        temporaryRoot: "",
        requestHeaders: {},
      },
      failureOf: (requestId) => failures.get(requestId),
      execute,
      ...(attemptMs === undefined ? {} : { attemptMs }),
      wait: async (ms) => void waits.push(ms),
    });
    return { result, calls, waits };
  } finally {
    await closeServer(gateway);
  }
}
const otherFailure = refusal(429, "slow down", "rate_limited");

test("a pair that misses once passes, and says what it missed", async () => {
  const { result, calls, waits } = await run([undefined, "passes"]);
  assert.equal(result.outcome, "passed");
  assert.match((result as { missed: string }).missed, /tool turn was absent/u);
  assert.equal(calls, 2);
  assert.deepEqual(waits, []);
});

test("a pair that fails every attempt names the provider's refusal", async () => {
  const failure = refusal(400, "unknown field: widget");
  const { result, calls } = await run([failure, failure, failure, "passes"]);
  assert.equal(calls, 3);
  assert.equal(result.outcome, "failed");
  assert.match(
    (result as { reason: string }).reason,
    /provider HTTP 400: unknown field: widget.*tool turn was absent/u,
  );
});

test("a host too busy for every attempt is out of capacity, after a longer wait each time", async () => {
  const failure = refusal(429, "slow down", "rate_limited");
  const { result, waits } = await run([failure, failure, failure]);
  assert.equal(result.outcome, "capacity");
  assert.equal(waits.length, 2);
  assert.ok(waits[1]! > waits[0]!);
});

test("an account with no balance left is the provider's, not the pair's", async () => {
  for (const body of [
    '{"message":"Insufficient balance"}',
    "Unusual activity on your account. Access has been temporarily restricted.",
  ]) {
    const { result } = await run([refusal(403, body), "passes"]);
    assert.equal(result.outcome, "provider-unavailable", body);
    assert.equal((result as { accountClosed?: true }).accountClosed, true);
  }
});

test("a model its provider has withdrawn is the provider's, and another refusal is the pair's", async () => {
  for (const [status, body, outcome] of [
    [402, "", "provider-unavailable"],
    [400, "The model is currently unavailable", "provider-unavailable"],
    [400, "tools are not supported", "failed"],
  ] as const) {
    const failure = refusal(status, body);
    const { result } = await run([failure, failure, failure]);
    assert.equal(result.outcome, outcome, body);
    assert.equal(
      (result as { accountClosed?: true }).accountClosed,
      status === 402 ? true : undefined,
    );
  }
});

test("another pair's failure on the same host is not this one's", async () => {
  const { result } = await run([undefined, undefined, undefined]);
  assert.equal(result.outcome, "failed");
});

test("an attempt a host leaves hanging is stopped and tried again", async () => {
  const { result, calls } = await run(["hangs", "passes"], 10);
  assert.deepEqual(result, {
    outcome: "passed",
    missed: "still running after 0.01 s",
  });
  assert.equal(calls, 2);
});

test("a tool turn answered by a different deployment fails the live check", async () => {
  const actual = await run([
    "wrong deployment",
    "wrong deployment",
    "wrong deployment",
  ]);
  assert.equal(actual.result.outcome, "failed");
});
