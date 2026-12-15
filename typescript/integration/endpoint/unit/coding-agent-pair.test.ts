import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { test, vi } from "vitest";

import { preservationFailure } from "../run/search-preservation.ts";
import { codingAgentSetup } from "../run/coding-agent-setup.ts";
import type { runOrdinaryAgent } from "../clients/ordinary-agent.ts";
import * as clientProcess from "../clients/process.ts";
import { MatrixError } from "../errors.ts";
import type { CodingAgentPair } from "../matrix/coding-agent-pairs.ts";
import {
  runCodingAgentPair,
  attemptTrace,
  type GatewayRequest,
  type SearchAssessment,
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
const setupFor = (selected: CodingAgentPair) =>
  codingAgentSetup(selected, (_model, dialect) =>
    dialect === selected.routes[0]?.clientDialectId
      ? {
          providerDialectIds: [dialect],
          reasoningEfforts: [],
          reasoningModes: [],
          fidelityModes: ["strict"],
          toolNamespaceModes: ["strict"],
        }
      : undefined,
  );
const setup = setupFor(pair);

const context = (baseUrl: string) => ({
  apiKey: "key",
  baseUrl,
  codexBin: "codex",
  claudeBin: "claude",
  copilotBin: "copilot",
  stirrupPython: "",
  temporaryRoot: tmpdir(),
  requestHeaders: {},
});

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
  const execute: typeof runOrdinaryAgent = async (
    _setup,
    _mode,
    _receipt,
    origin,
    _key,
    signal,
  ) => {
    const attempt = attempts[calls];
    calls += 1;
    if (attempt === "passes" || attempt === "wrong deployment") {
      await (
        await fetch(`${origin}/v1/responses`, { method: "POST", body: "{}" })
      ).text();
      return {};
    }
    if (attempt === "hangs") {
      await new Promise((stop) => {
        signal.addEventListener("abort", stop);
      });
      throw new MatrixError("codex was interrupted");
    }
    await fetch(`${origin}/v1/responses`, { method: "POST" });
    if (attempt !== undefined)
      failures.set(`request-${String(calls)}`, attempt);
    throw new MatrixError("Missing tool receipt or correct terminal answer", {
      clientOutput: "private transcript",
    });
  };
  try {
    const result = await runCodingAgentPair(pair, {
      setup,
      context: context(baseUrl),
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

for (const client of ["copilot-cli", "pi"] as const) {
  test(`${client} keeps its ordinary tools and task on every live attempt`, async () => {
    const chat = {
      ...route,
      protocol: "chat-completions" as const,
      clientDialectId: "openai.chat-completions",
    };
    const agent = client === "pi" ? "pi" : "copilot";
    const launch = vi
      .spyOn(clientProcess, "runProcess")
      .mockRejectedValue(
        new clientProcess.AgentCliSmokeError(
          "tool turn failed",
          JSON.stringify({ type: "model.compaction_static_context_blocked" }),
        ),
      );
    try {
      const result = await runCodingAgentPair(
        {
          ...pair,
          id: `${agent}/acme/rocket@north`,
          agent,
          client,
          routes: [chat],
        },
        {
          setup: codingAgentSetup(
            { ...pair, agent, routes: [chat] },
            (_model, dialect) =>
              dialect === chat.clientDialectId
                ? {
                    providerDialectIds: [dialect],
                    reasoningEfforts: [],
                    reasoningModes: [],
                    fidelityModes: ["strict"],
                  }
                : undefined,
          ),
          context: context("http://127.0.0.1:1"),
          failureOf: () => undefined,
        },
      );
      assert.equal(result.outcome, "failed");
      assert.equal(launch.mock.calls.length, 3);
      for (const [, args] of launch.mock.calls) {
        assert.doesNotMatch(
          args.join(" "),
          /--(?:available-tools|tools|extension|system-prompt)\b/u,
        );
        assert.match(args.join(" "), /cat result\.txt/u);
      }
    } finally {
      launch.mockRestore();
    }
  });
}

test("a pair that misses once passes, and says what it missed", async () => {
  const { result, calls, waits } = await run([undefined, "passes"]);
  assert.equal(result.outcome, "passed");
  assert.deepEqual(result, {
    outcome: "passed",
    missed: "Missing tool receipt or correct terminal answer",
  });
  assert.equal(calls, 2);
  assert.deepEqual(waits, []);
});

test("a pair that fails every attempt names the provider's refusal", async () => {
  const failure = refusal(400, "unknown field: widget");
  const { result, calls } = await run([failure, failure, failure, "passes"]);
  assert.equal(calls, 3);
  assert.equal(result.outcome, "failed");
  assert.equal(
    result.reason,
    "gateway: invalid_request | provider HTTP 400 | Missing tool receipt or correct terminal answer",
  );
});

test("a successful retry keeps only the real provider status and a fixed verifier reason", async () => {
  const { result } = await run([
    refusal(400, "HTTP 503 private response", "private_gateway_code"),
    "passes",
  ]);
  assert.deepEqual(result, {
    outcome: "passed",
    missed:
      "provider HTTP 400 | Missing tool receipt or correct terminal answer",
  });
});

test("a UUID failure never copies client text, paths or assertion diffs into the report", async () => {
  for (const [failure, reason] of [
    [
      Object.assign(new Error("private path"), {
        code: "ENOENT",
        path: "/private/root/proof.py",
      }),
      "Missing saved proof.py",
    ],
    [
      new Error("Missing execution receipt\nprivate diff"),
      "Missing execution receipt",
    ],
    [
      new Error("No uuid.uuid4() call observed in proof.py\nprivate diff"),
      "No uuid.uuid4() call observed in proof.py",
    ],
    [
      new Error("Executed and saved files must match\nprivate diff"),
      "Executed and saved files must match",
    ],
    [
      new Error("Missing or incorrect final UUID"),
      "Missing or incorrect final UUID",
    ],
    [new Error("private command timed out"), "Agent timed out"],
    [
      new clientProcess.AgentCliSmokeError(
        "private HTTP 403 message",
        "private transcript",
      ),
      "Agent did not complete the proof",
    ],
  ] as const) {
    const result = await runCodingAgentPair(pair, {
      setup,
      mode: "uuid",
      context: context("http://127.0.0.1:1"),
      failureOf: () => undefined,
      execute: async () => {
        throw failure;
      },
    });
    assert.deepEqual(result, { outcome: "failed", reason });
  }
});

test("hosted search requires a completed search and correct answer and reports citations separately", async () => {
  const url = "https://www.rfc-editor.org/rfc/rfc9110";
  const title = "HTTP Semantics " + url;
  const answer = (
    text: string,
    search: boolean,
    declared = true,
    citation: string | null = url,
  ) => ({
    tools: declared ? [{ type: "web_search" }] : [],
    body: {
      status: "completed",
      output: [
        ...(search
          ? [
              {
                type: "web_search_call",
                status: "completed",
                action: { type: "search" },
              },
            ]
          : []),
        {
          type: "message",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text,
              annotations: citation
                ? [{ type: "url_citation", url: citation }]
                : [],
            },
          ],
        },
      ],
    },
  });
  let body: object;
  let omitSearch = false;
  let index = 0;
  const gateway = createServer((_request, response) => {
    response.setHeader("x-tokedex-deployment", "a");
    response.setHeader("x-tokedex-request-id", "request-" + String(++index));
    if (omitSearch)
      response.setHeader(
        "x-tokedex-fidelity-v1",
        JSON.stringify({
          policy: "best_effort",
          fidelity: "lossy_transform",
          providerProfileId: "test",
          degradations: [
            {
              code: "provider.degradation.responses.hosted_web_search_omitted",
              path: "tools",
              action: "omit",
            },
          ],
        }),
      );
    response.end(JSON.stringify(body));
  });
  const baseUrl = await listenLoopback(gateway);
  try {
    const receipts: string[] = [];
    const checks: SearchAssessment[] = [];
    let correct = true;
    const proof = (
      ...responses: { tools: unknown[]; body: object; input?: unknown }[]
    ) =>
      runCodingAgentPair(pair, {
        setup,
        mode: "search",
        outgoingFor: () => ["live"],
        assessSearch: (check) => checks.push(check),
        context: context(baseUrl),
        failureOf: () => undefined,
        observe: (receipt) => {
          assert.ok(!JSON.stringify(receipt).includes(url));
          receipts.push(receipt.searchRequestId!);
        },
        execute: async (_setup, _mode, _receipt, origin) => {
          for (const turn of responses) {
            body = turn.body;
            const response = await fetch(origin + "/v1/responses", {
              method: "POST",
              body: JSON.stringify({ tools: turn.tools, input: turn.input }),
            });
            await response.text();
          }
          return {
            ...(correct ? { searchAnswer: true as const } : {}),
            searchAnswerHash: createHash("sha256").update(title).digest("hex"),
          };
        },
      });
    assert.equal(
      (
        await proof(
          answer(title, true),
          answer("Background title", false, false),
        )
      ).outcome,
      "passed",
    );
    assert.deepEqual(receipts, ["request-1"]);
    assert.deepEqual(checks.at(-1), {
      execution: "completed",
      answer: "correct",
      citation: "official",
    });
    assert.equal(
      (await proof(answer(title, true, true, null))).outcome,
      "passed",
    );
    assert.deepEqual(checks.at(-1), {
      execution: "completed",
      answer: "correct",
      citation: "missing",
    });
    assert.equal(
      (
        await proof(
          answer(
            title,
            true,
            true,
            "https://vertexaisearch.cloud.google.com/grounding-api-redirect/test",
          ),
        )
      ).outcome,
      "passed",
    );
    assert.equal(checks.at(-1)?.citation, "redirect");
    const late = answer(title, true, true, null);
    late.body.output.reverse();
    assert.equal((await proof(late)).outcome, "passed");
    for (const status of ["failed", "in_progress"]) {
      const unverified = answer(title, true);
      Object.assign(unverified.body.output[0]!, { status });
      assert.equal((await proof(unverified)).outcome, "failed");
      assert.deepEqual(checks.at(-1), {
        execution: "unverified",
        answer: "correct",
        citation: "unverified",
      });
    }
    correct = false;
    assert.equal((await proof(answer(title, true))).outcome, "failed");
    assert.deepEqual(checks.at(-1), {
      execution: "completed",
      answer: "incorrect",
      citation: "official",
    });
    correct = true;
    omitSearch = true;
    assert.deepEqual(await proof(answer(title, true)), {
      outcome: "failed",
      reason: "The gateway disclosed search omission",
    });
    omitSearch = false;
    const unconfirmed = answer(title, true);
    unconfirmed.body.output[0]!.status = "failed";
    assert.deepEqual(await proof(unconfirmed), {
      outcome: "failed",
      reason:
        "The gateway reported a search attempt without confirmed completion",
    });
    assert.equal(
      (await proof(answer(title, true), answer(title, false))).outcome,
      "failed",
    );
    assert.equal(
      (await proof(answer("Different answer", true))).outcome,
      "failed",
    );
    assert.equal(
      (
        await proof(
          answer(title, true),
          answer("Different final answer", false),
        )
      ).outcome,
      "failed",
    );
    assert.equal((await proof(answer(title, true, false))).outcome, "failed");
    const query = "RFC fixture";
    const call = {
      type: "function_call",
      name: "WebSearch",
      arguments: JSON.stringify({ search_term: query }),
      call_id: "call-1",
    };
    const parent = {
      tools: [{ type: "function", name: "WebSearch" }],
      body: { status: "completed", output: [call] },
    };
    const helper = {
      ...answer("verified result", true),
      input:
        "Search the web for the following query and return a concise answer with sources:\n" +
        query,
    };
    const returned = {
      type: "function_call_output",
      call_id: call.call_id,
      output: "Title: Web search results\nContent: verified result\n---\n",
    };
    const finish = { ...answer(title, false, false), input: [call, returned] };
    assert.equal((await proof(parent, helper, finish)).outcome, "passed");
    const split = answer("result", true);
    split.body.output.unshift({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "verified", annotations: [] }],
    });
    assert.equal(
      (await proof(parent, { ...helper, body: split.body }, finish)).outcome,
      "passed",
    );
    const differentSite = {
      ...helper,
      ...answer("verified result", true, true, "https://example.org/rfc9110"),
    };
    assert.equal(
      (await proof(parent, differentSite, finish)).outcome,
      "passed",
    );
    assert.deepEqual(checks.at(-1), {
      execution: "completed",
      answer: "correct",
      citation: "other",
    });
    assert.equal(
      (
        await proof(
          parent,
          { ...helper, ...answer("verified result", true, true, null) },
          finish,
        )
      ).outcome,
      "passed",
    );
    assert.equal(checks.at(-1)?.citation, "missing");
    assert.equal(
      (
        await proof(parent, helper, {
          ...finish,
          input: [call, { ...returned, call_id: "other" }],
        })
      ).outcome,
      "failed",
    );
    assert.equal(
      (
        await proof(
          parent,
          { ...helper, body: answer("verified result", false).body },
          finish,
        )
      ).outcome,
      "failed",
    );
    assert.equal(
      (
        await proof(parent, helper, {
          ...finish,
          body: answer("Another answer", false).body,
        })
      ).outcome,
      "failed",
    );
  } finally {
    await closeServer(gateway);
  }
});

test("UUID proof requires automatic tools before a separate completed turn carrying the executed value", async () => {
  const uuid = "acbd1234-aaaa-4000-8000-222222222222";
  const tools = [{ type: "function", name: "shell" }];
  let outgoing: "absent" | "cached" | "live" = "absent";
  const initial = { tools };
  const result = {
    tools,
    tool_choice: "auto",
    input: [{ type: "function_call_output", call_id: "shell", output: uuid }],
  };
  let count = 0;
  const gateway = createServer(async (request, response) => {
    count += 1;
    response.setHeader("x-tokedex-request-id", "request-" + String(count));
    response.setHeader("x-tokedex-deployment", "a");
    let data = "";
    for await (const chunk of request) data += String(chunk);
    const { tools: offered, input, messages } = JSON.parse(data);
    const calls = offered && !input && !messages;
    response.end(
      JSON.stringify(
        request.url === "/v1/chat/completions"
          ? {
              choices: [
                {
                  finish_reason: calls ? "tool_calls" : "stop",
                  message: {
                    tool_calls: calls
                      ? [
                          {
                            id: "shell",
                            type: "function",
                            function: { name: "shell", arguments: "{}" },
                          },
                        ]
                      : [],
                  },
                },
              ],
            }
          : request.url === "/v1/messages"
            ? {
                type: "message",
                role: "assistant",
                content: calls
                  ? [
                      {
                        type: "tool_use",
                        id: "shell",
                        name: "shell",
                        input: {},
                      },
                    ]
                  : [],
              }
            : {
                status: "completed",
                output: calls
                  ? [
                      {
                        type: "function_call",
                        call_id: "shell",
                        name: "shell",
                        arguments: "{}",
                      },
                    ]
                  : [],
              },
      ),
    );
  });
  const baseUrl = await listenLoopback(gateway);
  try {
    async function runTurns(
      selected: CodingAgentPair,
      path: string,
      ...requests: object[]
    ) {
      return runCodingAgentPair(selected, {
        setup: setupFor(selected),
        mode: "uuid",
        outgoingFor: () => [outgoing],
        context: context(baseUrl),
        failureOf: () => undefined,
        execute: async (_setup, _mode, _receipt, origin) => {
          for (const body of requests) {
            const response = await fetch(origin + path, {
              method: "POST",
              body: JSON.stringify(body),
            });
            await response.text();
          }
          return { uuid, fileHash: "f".repeat(64) };
        },
      });
    }
    const proof = (...requests: object[]) =>
      runTurns(pair, "/v1/responses", ...requests);
    assert.deepEqual(await proof(initial, result), { outcome: "passed" });
    const hosted = {
      tools: [...tools, { type: "web_search", external_web_access: false }],
    };
    const nested = {
      input: [
        {
          type: "additional_tools",
          role: "developer",
          tools: [{ type: "namespace", name: "research", config: hosted }],
        },
      ],
    };
    for (const wire of ["absent", "live"] as const) {
      outgoing = wire;
      assert.notEqual((await proof(hosted, result)).outcome, "passed");
      assert.deepEqual(await proof(nested, initial, result), {
        outcome: "failed",
        reason: "The provider request did not preserve the declared web search",
      });
    }
    outgoing = "cached";
    assert.deepEqual(await proof(hosted, result), { outcome: "passed" });
    assert.deepEqual(await proof(nested, initial, result), {
      outcome: "passed",
    });
    const cline: CodingAgentPair = {
      ...pair,
      agent: "cline",
      client: "cline",
      routes: [
        {
          ...route,
          protocol: "chat-completions",
          clientDialectId: "openai.chat-completions",
        },
      ],
    };
    const batch = (query: string, text: string) => ({
      messages: [
        {
          role: "tool",
          tool_call_id: "shell",
          content: JSON.stringify([{ query, result: text, success: true }]),
        },
      ],
    });
    assert.equal(
      (
        await runTurns(
          cline,
          "/v1/chat/completions",
          initial,
          batch("python3 proof.py", "output:\n" + uuid),
        )
      ).outcome,
      "passed",
    );
    assert.equal(
      (
        await runTurns(
          cline,
          "/v1/chat/completions",
          initial,
          batch(uuid, "done"),
        )
      ).outcome,
      "failed",
    );
    const clineResponses: CodingAgentPair = {
      ...cline,
      router: true,
      routes: [route],
    };
    for (const [output, outcome] of [
      [
        JSON.stringify([
          { success: true, query: "run", result: "ok\n" + uuid },
        ]),
        "passed",
      ],
      [
        JSON.stringify([{ success: true, query: uuid, result: "done" }]),
        "failed",
      ],
    ] as const) {
      assert.equal(
        (
          await runTurns(clineResponses, "/v1/responses", initial, {
            input: [{ type: "function_call_output", call_id: "shell", output }],
          })
        ).outcome,
        outcome,
      );
    }
    const chat = {
      messages: [{ role: "tool", tool_call_id: "shell", content: uuid }],
    };
    assert.deepEqual(
      await runTurns(
        {
          ...pair,
          agent: "pi",
          client: "pi",
          routes: [
            {
              ...route,
              protocol: "chat-completions",
              clientDialectId: "openai.chat-completions",
            },
          ],
        },
        "/v1/chat/completions",
        initial,
        chat,
      ),
      { outcome: "passed" },
    );
    assert.deepEqual(
      await runTurns(
        {
          ...pair,
          agent: "claude-code",
          client: "claude-cli",
          routes: [
            {
              ...route,
              protocol: "messages",
              clientDialectId: "anthropic.messages",
            },
          ],
        },
        "/v1/messages",
        initial,
        {
          messages: [
            {
              role: "user",
              content: [
                { type: "tool_result", tool_use_id: "shell", content: uuid },
              ],
            },
          ],
        },
      ),
      { outcome: "passed" },
    );
    assert.equal(
      (await runTurns(pair, "/v1/chat/completions", initial, chat)).outcome,
      "failed",
    );
    const missing = {
      outcome: "failed",
      reason: "Missing unique matching call before the UUID tool result",
    };
    assert.deepEqual(await proof({ input: "title" }, result), missing);
    assert.deepEqual(await proof({ tools, input: "no call" }, result), missing);
    assert.deepEqual(await proof(initial, initial, result), missing);
    assert.deepEqual(
      await proof(
        initial,
        { input: [{ ...result.input[0], output: "prior" }] },
        result,
      ),
      missing,
    );
    for (const extra of [
      { call_id: undefined },
      { call_id: "other" },
      { type: "custom_tool_call_output" },
    ]) {
      assert.deepEqual(
        await proof(initial, { input: [{ ...result.input[0], ...extra }] }),
        missing,
      );
    }
    assert.deepEqual(await proof(result, initial), missing);
    assert.deepEqual(await proof({ tools, tool_choice: "required" }, result), {
      outcome: "failed",
      reason: "Tool choice was not automatic",
    });
    assert.deepEqual(
      await proof(initial, {
        ...result,
        input: [{ type: "message", text: uuid }],
      }),
      {
        outcome: "failed",
        reason: "Missing completed gateway turn with the UUID tool result",
      },
    );
  } finally {
    await closeServer(gateway);
  }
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

test("an unsuccessful proof retains public request metadata without raw evidence", () => {
  const trace = attemptTrace(
    [
      {
        path: "/v1/responses?private",
        route: {},
        status: 400,
        completed: true,
        disclosure: "missing",
        customTools: false,
        error_body: "private provider message",
        searchSources: [
          "https://vertexaisearch.cloud.google.com/grounding-api-redirect/private",
        ],
        searchFacts: {
          completedSearches: 1,
          searchForAnswer: true,
          lateSearch: false,
          officialSource: false,
          annotations: 1,
        },
        searchAnswerHash: "private-answer",
        searchLineage: {
          secondary: { query: "private-query", answer: "private-text" },
        },
        results: [{ key: "private-id", uuids: ["private output"] }],
        calls: { keys: ["private-id"], malformed: 1 },
        agentRequest: {
          api: "responses",
          requestId: "known",
          tools: 2,
          automatic: true,
          search: "cached",
        },
      },
    ],
    {
      hasTitle: true,
      hasUrl: false,
      searchAnswerHash: "private-answer",
      uuid: "private-other",
    },
  );
  assert.equal(trace[0]?.secondarySearch, true);
  assert.equal(trace[0]?.matchesClient, true);
  assert.equal(trace[0]?.clientUrl, false);
  assert.equal(trace[0]?.officialCitation, false);
  assert.equal(trace[0]?.googleRedirect, true);
  assert.equal(trace[0]?.ietfMirror, false);
  assert.equal(trace[0]?.requestId, "known");
  assert.equal(trace[0]?.searchCitations, 1);
  assert.equal(trace[0]?.toolCalls, 1);
  assert.equal(trace[0]?.malformedToolCalls, 1);
  assert.equal(trace[0]?.toolResults, 1);
  assert.equal(trace[0]?.returnedUuid, true);
  assert.equal(trace[0]?.matchesExecutedUuid, false);
  assert.doesNotMatch(JSON.stringify(trace), /private/u);
});

test("only an expected cached-search refusal before transport is a verified limitation", async () => {
  const gateway = createServer((_request, response) => {
    response.writeHead(422, { "x-tokedex-request-id": "refusal" });
    response.end("{}");
  });
  const baseUrl = await listenLoopback(gateway);
  const run = (
    targets: string[],
    dispatch: boolean,
    message: string,
    live = false,
  ) =>
    runCodingAgentPair(pair, {
      setup,
      mode: live ? "search" : "uuid",
      cachedOnlyTargets: live ? new Set(targets) : undefined,
      context: context(baseUrl),
      cachedTargets: new Set(targets),
      outgoingFor: () => (dispatch ? ["absent"] : []),
      failureOf: () => ({ kind: "Provider", code: "unsupported", message }),
      execute: async (_setup, _mode, _receipt, origin) => {
        await (
          await fetch(origin + "/v1/responses", {
            method: "POST",
            body: JSON.stringify({
              tools: [{ type: "web_search", external_web_access: live }],
            }),
          })
        ).text();
        throw new MatrixError("agent stopped");
      },
    });
  const text =
    "This route cannot preserve the requested web search. Choose a compatible model or turn off web search in your client if it supports that option.";
  try {
    assert.equal((await run([], false, text)).outcome, "unsupported-search");
    assert.equal((await run(["a"], false, text)).outcome, "failed");
    assert.equal((await run([], true, text)).outcome, "failed");
    assert.equal(
      (await run(["a"], false, text, true)).outcome,
      "unsupported-search",
    );
    assert.equal((await run([], false, text, true)).outcome, "failed");
    assert.equal((await run(["a"], true, text, true)).outcome, "failed");
    assert.equal((await run([], false, "unsupported tool")).outcome, "failed");
  } finally {
    await closeServer(gateway);
  }
});

test("a rate limited search turn blocks an otherwise successful UUID proof", () => {
  const turn = {
    requestId: "call",
    api: "responses",
    tools: 1,
    automatic: true,
    search: "cached",
    outgoingSearch: ["cached" as const],
    deployment: "host",
    status: 200,
  };
  assert.equal(
    preservationFailure([{ ...turn, status: 429 }, turn]),
    "Rate limited on a turn requesting web search",
  );
  assert.equal(
    preservationFailure([
      { ...turn, status: 429, searchTranslation: "omitted" },
    ]),
    "The gateway disclosed search omission",
  );
});
