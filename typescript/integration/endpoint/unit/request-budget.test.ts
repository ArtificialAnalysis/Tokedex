import assert from "node:assert/strict";
import { createServer } from "node:http";
import { afterAll, describe, onTestFinished, test } from "vitest";
import { brotliCompressSync, gzipSync } from "node:zlib";

import {
  REQUEST_REPRESENTATION_REFUSAL,
  RESPONSE_REPRESENTATION_REFUSAL,
} from "@tokedex/engine";

import { AgentCliSmokeError, runProcess } from "../clients/process.ts";
import { cellRequestBudget } from "../config/request-budgets.ts";
import { errorDetails } from "../report/classify.ts";
import {
  BUDGET_EXHAUSTED_STATUS,
  assertCustomToolDisclosure,
  openRequestBudget,
  spendRequestBudget,
  type TargetAnswer,
} from "../run/request-budget.ts";
import { admissionDigest } from "../run/model-group-admissions.ts";
import { preservationFailure } from "../run/search-preservation.ts";
import {
  budgetExhausted,
  cellTiming,
  failureClassification,
  replayedTargetRefusal,
} from "../run/run.ts";
import { closeServer, listenLoopback } from "../targets/http.ts";
import type { TargetError, RequestBudget } from "../run/request-budget.ts";
import type { MatrixCell } from "../matrix/cells.ts";

async function stubTarget() {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(`${String(request.method)} ${String(request.url)}`);
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      response.writeHead(201, {
        "content-type": "text/event-stream",
        "x-tokedex-provider": "stub",
      });
      response.write(`data: ${body}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  const origin = await listenLoopback(server);
  return { origin, paths, close: () => closeServer(server) };
}

describe("the proxy requires actual custom-tool loss headers and preserves request and response bytes", () => {
  const loss = {
    code: "provider.degradation.anthropic.custom_tool_as_string_function",
    action: "approximate",
    path: "$.tools",
    target: "string_input_function_tool",
  };
  const decision = (degradations: unknown[], policy = "best_effort") =>
    JSON.stringify({
      policy,
      providerProfileId: "synthetic",
      fidelity: "lossy_transform",
      degradations,
    });
  const cases = [
    { name: "valid provider prefix", raw: decision([loss]), pass: true },
    {
      name: "valid generic code",
      raw: decision([
        {
          ...loss,
          code: "provider.degradation.custom_tool_as_string_function",
        },
      ]),
      pass: true,
    },
    { name: "missing", raw: undefined, pass: false },
    { name: "malformed JSON", raw: "{", pass: false },
    {
      name: "malformed decision",
      raw: '{"policy":"best_effort","degradations":{}}',
      pass: false,
    },
    { name: "no custom loss", raw: decision([]), pass: false },
    { name: "wrong policy", raw: decision([loss], "strict"), pass: false },
    {
      name: "missing decision shape",
      raw: JSON.stringify({ policy: "best_effort", degradations: [loss] }),
      pass: false,
    },
    ...["code", "action", "path", "target"].map((field) => ({
      name: `wrong ${field}`,
      raw: decision([{ ...loss, [field]: "wrong" }]),
      pass: false,
    })),
  ];
  let validAnswer: TargetAnswer | undefined;
  for (const scenario of cases)
    test(scenario.name, async () => {
      const body = JSON.stringify({
        tools: [{ type: "custom", custom: { name: "synthetic" } }],
      });
      const wire = "data: synthetic\n\ndata: [DONE]\n\n";
      let received = "";
      const server = createServer((request, response) => {
        request.on("data", (chunk: Buffer) => {
          received += chunk.toString("utf8");
        });
        request.on("end", () => {
          response.writeHead(200, {
            "x-tokedex-deployment": "synthetic-deployment",
            "x-tokedex-fidelity-policy": "best_effort",
            ...(scenario.raw === undefined
              ? {}
              : { "x-tokedex-fidelity-v1": scenario.raw }),
          });
          response.end(wire);
        });
      });
      const origin = await listenLoopback(server);
      const budget = await openRequestBudget(origin, 2);
      try {
        const answer = await fetch(`${budget.baseUrl}/v1/chat/completions`, {
          method: "POST",
          body,
        });
        assert.equal(await answer.text(), wire);
        assert.equal(received, body);
        assert.equal(
          budget.answers()[0]?.route.deployment,
          "synthetic-deployment",
        );
        assert.equal(budget.answers()[0]?.customTools, true);
        if (scenario.pass) {
          validAnswer = budget.answers()[0];
          assert.deepEqual(assertCustomToolDisclosure(budget.answers()), {
            custom_tool_disclosure_observed: true,
          });
        } else {
          assert.ok(validAnswer);
          assert.throws(
            () =>
              assertCustomToolDisclosure([validAnswer!, ...budget.answers()]),
            /lacks actual best_effort/u,
          );
          assert.throws(
            () => assertCustomToolDisclosure(budget.answers()),
            /lacks actual best_effort/u,
          );
        }
      } finally {
        await budget.close();
        server.closeAllConnections();
        await closeServer(server);
      }
    });
  afterAll(() => {
    assert.throws(
      () => assertCustomToolDisclosure([]),
      /no successful custom-bearing/u,
    );
  });
});

test("a Chat caller's custom tools served natively by a Responses deployment need no loss disclosure", () => {
  const answer = (deployment: string, fidelity: string): TargetAnswer =>
    ({
      path: "/v1/chat/completions",
      status: 200,
      customTools: true,
      disclosure: "present",
      completed: true,
      route: {
        deployment,
        fidelity_policy: "best_effort",
        fidelity_decision: {
          policy: "best_effort",
          fidelity,
          degradations: [],
        },
      },
    }) as unknown as TargetAnswer;
  assert.deepEqual(
    assertCustomToolDisclosure([
      answer("synthetic-responses--model-a--default", "native"),
      answer("synthetic-responses--model-a--default", "native"),
    ]),
    { custom_tools_native_observed: true },
  );
  assert.throws(
    () =>
      assertCustomToolDisclosure([
        answer("synthetic-chat-completions--model-a--default", "native"),
      ]),
    /lacks actual best_effort/u,
  );
  assert.throws(
    () =>
      assertCustomToolDisclosure([
        answer("synthetic-responses--model-a--default", "lossy_transform"),
      ]),
    /lacks actual best_effort/u,
  );
});

/** A recorded error without its body, for comparing status and code. */
function withoutBody(error: TargetError | undefined) {
  if (error === undefined) return undefined;
  const { body: _body, ...rest } = error;
  return rest;
}

test("the budget proxy keeps the target's last error and whether a deployment answered, without changing either answer", async () => {
  const answers = [
    {
      status: 200,
      headers: {
        "x-tokedex-deployment": "openai-responses--gpt-5.6-luna--default",
      },
      body: '{"ok":true}',
    },
    {
      status: 422,
      headers: {},
      body: '{"error":{"code":"unsupported","message":"request is not supported","type":"invalid_request_error"}}',
    },
    { status: 502, headers: {}, body: "upstream went away" },
  ];
  let next = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const answer = answers[next++]!;
      response.writeHead(answer.status, {
        "content-type": "application/json",
        ...answer.headers,
      });
      response.end(answer.body);
    });
  });
  const origin = await listenLoopback(server);
  onTestFinished(() => closeServer(server));
  const budget = await openRequestBudget(origin, 10);
  onTestFinished(budget.close);
  const send = () =>
    fetch(`${budget.baseUrl}/v1/messages`, { method: "POST", body: "{}" });

  assert.equal(budget.lastError(), undefined);
  assert.equal(budget.deploymentAnswered(), false, "nothing has answered yet");
  assert.equal(await (await send()).text(), '{"ok":true}');
  assert.equal(budget.deploymentAnswered(), true);
  assert.equal(budget.lastError(), undefined, "a success is no error");

  const refused = await send();
  assert.equal(refused.status, 422);
  assert.equal(
    await refused.text(),
    answers[1]!.body,
    "the client still gets the whole body",
  );
  assert.deepEqual(withoutBody(budget.lastError()), {
    status: 422,
    code: "unsupported",
  });
  assert.equal(budget.lastError()?.body, answers[1]!.body);

  // A body with no JSON error code keeps the status and no code.
  assert.equal((await send()).status, 502);
  assert.deepEqual(withoutBody(budget.lastError()), {
    status: 502,
    code: undefined,
  });
  assert.equal(budget.deploymentAnswered(), true);
  // Each request records its status and when it was sent and answered.
  const sent = budget.sent();
  assert.deepEqual(
    sent.map(({ status }) => status),
    [200, 422, 502],
  );
  for (const request of sent) {
    assert.ok(
      request.sentAt !== undefined &&
        request.answeredAt !== undefined &&
        request.sentAt <= request.answeredAt,
    );
  }
});

test("an answer without a deployment header is no evidence of dispatch either way", async () => {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(422, { "content-type": "application/json" });
      response.end('{"error":{"code":"unsupported"}}');
    });
  });
  const origin = await listenLoopback(server);
  onTestFinished(() => closeServer(server));
  const budget = await openRequestBudget(origin, 10);
  onTestFinished(budget.close);
  await (
    await fetch(`${budget.baseUrl}/v1/messages`, { method: "POST", body: "{}" })
  ).text();
  assert.equal(budget.deploymentAnswered(), false);
  assert.deepEqual(withoutBody(budget.lastError()), {
    status: 422,
    code: "unsupported",
  });
});

// The local Worker gzips its error bodies for clients that accept that.
test("the budget proxy reads the public code of a compressed error body", async () => {
  const body =
    '{"error":{"code":"unsupported","message":"request is not supported"}}';
  for (const [encoding, bytes, code] of [
    ["gzip", gzipSync(body), "unsupported"],
    ["br", brotliCompressSync(body), "unsupported"],
    ["gzip", Buffer.from("not gzip"), undefined],
    ["zstd", Buffer.from(body), undefined],
  ] as const) {
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        response.writeHead(422, {
          "content-type": "application/json",
          "content-encoding": encoding,
        });
        response.end(bytes);
      });
    });
    const origin = await listenLoopback(server);
    onTestFinished(() => closeServer(server));
    const budget = await openRequestBudget(origin, 10);
    onTestFinished(budget.close);
    await (
      await fetch(`${budget.baseUrl}/v1/messages`, {
        method: "POST",
        body: "{}",
      })
    )
      .arrayBuffer()
      .catch(() => undefined);
    assert.deepEqual(
      withoutBody(budget.lastError()),
      { status: 422, code },
      `${encoding} ${String(code)}`,
    );
  }
});

test("the budget proxy marks a refusal of the provider's answer, compressed or not", async () => {
  const envelope = (message: string) =>
    JSON.stringify({ error: { code: "unsupported", message } });
  for (const [label, body, headers, expected] of [
    [
      "response phase",
      envelope(RESPONSE_REPRESENTATION_REFUSAL),
      {},
      { status: 422, code: "unsupported", responseRefusal: true },
    ],
    [
      "response phase, gzipped",
      gzipSync(envelope(RESPONSE_REPRESENTATION_REFUSAL)),
      { "content-encoding": "gzip" },
      { status: 422, code: "unsupported", responseRefusal: true },
    ],
    [
      "request phase",
      envelope(`${REQUEST_REPRESENTATION_REFUSAL}: $.reasoning.effort`),
      {},
      { status: 422, code: "unsupported" },
    ],
  ] as const) {
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        response.writeHead(422, {
          "content-type": "application/json",
          ...headers,
        });
        response.end(body);
      });
    });
    const origin = await listenLoopback(server);
    onTestFinished(() => closeServer(server));
    const budget = await openRequestBudget(origin, 10);
    onTestFinished(budget.close);
    await (
      await fetch(`${budget.baseUrl}/v1/responses`, {
        method: "POST",
        body: "{}",
      })
    ).arrayBuffer();
    assert.deepEqual(withoutBody(budget.lastError()), expected, label);
  }
});

test("the replay proxy witnesses an ordinary cached search declaration without retaining the request", async () => {
  const target = await stubTarget();
  onTestFinished(target.close);
  const search = { type: "web_search", external_web_access: false };
  const cases = [
    [{ tools: [search] }, true],
    [
      {
        input: [
          { type: "additional_tools", role: "developer", tools: [search] },
        ],
      },
      true,
    ],
    [{ tools: [{ type: "function", name: "web_search" }] }, false],
    [{ tools: [{ ...search, external_web_access: true }] }, false],
    [{ tools: [search], tool_choice: "none" }, false],
    [{ tools: [search, search] }, false],
  ] as const;
  const budget = await openRequestBudget(target.origin, cases.length);
  onTestFinished(budget.close);
  for (const [body, expected] of cases) {
    await (
      await fetch(`${budget.baseUrl}/v1/responses`, {
        method: "POST",
        body: JSON.stringify(body),
      })
    ).arrayBuffer();
    const answer = budget.answers().at(-1);
    assert.equal(
      answer?.cachedWebSearch === true,
      expected,
      JSON.stringify(body),
    );
    assert.equal(answer?.agentRequest, undefined);
  }
});

test("the budget proxy forwards a cell's requests unchanged and counts them", async () => {
  const target = await stubTarget();
  onTestFinished(target.close);
  const budget = await openRequestBudget(`${target.origin}/base/`, 3);
  onTestFinished(budget.close);
  assert.match(budget.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/base$/u);
  const response = await fetch(`${budget.baseUrl}/v1/responses`, {
    body: '{"input":"hi"}',
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("x-tokedex-provider"), "stub");
  assert.equal(
    await response.text(),
    'data: {"input":"hi"}\n\ndata: [DONE]\n\n',
  );
  assert.deepEqual(target.paths, ["POST /base/v1/responses"]);
  assert.equal(budget.requests(), 1);
  assert.equal(budget.exhausted(), false);
  assert.equal(budget.signal.aborted, false);
});

test("a provider-pinned cell's budget proxy sends its pin on every request, whatever the client sent", async () => {
  const pins: (string | string[] | undefined)[] = [];
  const server = createServer((request, response) => {
    pins.push(request.headers["x-tokedex-provider"]);
    request.resume();
    request.on("end", () => response.end("{}"));
  });
  const origin = await listenLoopback(server);
  onTestFinished(() => closeServer(server));
  const pinned = await openRequestBudget(origin, 3, undefined, [
    "fixture-host",
    "other-host",
  ]);
  onTestFinished(pinned.close);
  const unpinned = await openRequestBudget(origin, 3);
  onTestFinished(unpinned.close);
  const headers: Record<string, string>[] = [
    {},
    { "x-tokedex-provider": "client-choice" },
  ];
  for (const header of headers) {
    await (
      await fetch(`${pinned.baseUrl}/v1/messages`, {
        body: "{}",
        headers: header,
        method: "POST",
      })
    ).text();
  }
  await (
    await fetch(`${unpinned.baseUrl}/v1/messages`, {
      body: "{}",
      method: "POST",
    })
  ).text();
  assert.deepEqual(pins, [
    "fixture-host, other-host",
    "fixture-host, other-host",
    undefined,
  ]);
});

test("agent evidence pairs each request with its serving deployment in submission order", async () => {
  const gotFirst = Promise.withResolvers<void>();
  const finishFirst = Promise.withResolvers<void>();
  const server = createServer((request, response) => {
    const first = request.url === "/v1/responses";
    response.setHeader("x-tokedex-request-id", first ? "one" : "two");
    response.setHeader("x-tokedex-deployment", first ? "first" : "second");
    if (first) {
      gotFirst.resolve();
      void finishFirst.promise.then(() => response.end("{}"));
    } else response.end("{}");
  });
  const origin = await listenLoopback(server);
  onTestFinished(() => closeServer(server));
  const budget = await openRequestBudget(
    origin,
    2,
    undefined,
    undefined,
    "codex",
  );
  onTestFinished(budget.close);
  const send = async (path: string, input: unknown[] = []) =>
    (
      await fetch(budget.baseUrl + path, {
        method: "POST",
        body: JSON.stringify({ input }),
      })
    ).text();
  const first = send("/v1/responses", [
    {
      type: "additional_tools",
      role: "developer",
      tools: [
        {
          type: "namespace",
          name: "functions",
          tools: [{ type: "custom", name: "exec" }],
        },
        { type: "web_search", external_web_access: false },
      ],
    },
    { type: "additional_tools", role: "user", tools: [{ type: "web_search" }] },
  ]);
  await gotFirst.promise;
  await send("/v1/messages");
  finishFirst.resolve();
  await first;
  assert.deepEqual(
    budget
      .answers()
      .map(({ agentRequest: turn }) => [
        turn?.requestId,
        turn?.deployment,
        turn?.api,
        turn?.tools,
        turn?.search,
      ]),
    [
      ["one", "first", "responses", 2, "cached"],
      ["two", "second", "messages", 0, "absent"],
    ],
  );
});

test("search diagnostics report filter direction without recording the domains", async () => {
  const target = await stubTarget();
  onTestFinished(target.close);
  const budget = await openRequestBudget(
    target.origin,
    2,
    undefined,
    undefined,
    "codex",
  );
  onTestFinished(budget.close);
  for (const key of ["allowed_domains", "blocked_domains"]) {
    await (
      await fetch(budget.baseUrl + "/v1/messages", {
        method: "POST",
        body: JSON.stringify({
          tools: [
            {
              type: "web_search_20250305",
              name: "web_search",
              [key]: ["private.example"],
            },
          ],
        }),
      })
    ).text();
  }
  const requests = budget.answers().map((turn) => turn.agentRequest);
  assert.deepEqual(
    requests.map((item) => item?.domainFilter),
    ["allow", "block"],
  );
  assert.doesNotMatch(JSON.stringify(requests), /private/u);
});

test("nested search loss cannot be hidden by a retry or successful fallback", async () => {
  const target = await stubTarget();
  onTestFinished(target.close);
  const cached = { type: "web_search", external_web_access: false };
  const namespace = {
    type: "namespace",
    name: "research",
    config: { tools: [cached] },
  };
  const cases = [
    { tools: [namespace] },
    { tools: [{ ...namespace, tools: [cached], config: { tools: [] } }] },
    { tools: [{ type: "tool_search", config: { tools: [namespace] } }] },
    { tools: [{ type: "deferred", tools: [namespace] }] },
    {
      input: [
        { type: "additional_tools", role: "developer", tools: [namespace] },
      ],
    },
    { instructions: [{ type: "tool_search_output", tools: [namespace] }] },
    { tool_choice: { type: "allowed_tools", config: { tools: [cached] } } },
    {
      tool_choice: {
        type: "allowed_tools",
        tools: [cached],
        config: { tools: [] },
      },
    },
  ];
  const budget = await openRequestBudget(
    target.origin,
    cases.length,
    undefined,
    undefined,
    "codex",
  );
  onTestFinished(budget.close);
  for (const body of cases) {
    await (
      await fetch(budget.baseUrl + "/v1/responses", {
        method: "POST",
        body: JSON.stringify(body),
      })
    ).text();
    const request = budget.answers().at(-1)?.agentRequest;
    assert.ok(request);
    assert.equal(request.search, "cached");
    const turn = { ...request, requestId: "turn", deployment: "example" };
    const retry = { ...turn, requestId: "retry", search: "absent" };
    for (const outgoingSearch of [["absent"], ["absent", "cached"]] as const) {
      assert.match(
        preservationFailure([{ ...turn, outgoingSearch }, retry]) ?? "",
        /did not preserve/u,
      );
    }
  }
});

test("the budget proxy records each forwarded request's admission digest and answer", async () => {
  const target = await stubTarget();
  onTestFinished(target.close);
  const budget = await openRequestBudget(target.origin, 3);
  onTestFinished(budget.close);
  const bodies = ['{\n  "model": "aa/fast"\n}', '{"model":"aa/fast"}'];
  for (const [index, body] of bodies.entries()) {
    await (
      await fetch(`${budget.baseUrl}/v1/chat/completions`, {
        body,
        headers: {
          "content-type": "application/json",
          ...(index === 0 ? { "x-tokedex-fidelity-policy": " strict " } : {}),
        },
        method: "POST",
      })
    ).text();
  }
  await (await fetch(`${budget.baseUrl}/v1/models`)).text();
  // Over the limit: refused, never forwarded, so never recorded.
  await (
    await fetch(`${budget.baseUrl}/v1/chat/completions`, {
      body: "{}",
      method: "POST",
    })
  ).text();
  const observed = budget.observed();
  assert.equal(observed.length, 4);
  assert.deepEqual(
    observed.map(({ method, path, status, forwarded }) => ({
      method,
      path,
      status,
      forwarded,
    })),
    [
      {
        method: "POST",
        path: "/v1/chat/completions",
        status: 201,
        forwarded: true,
      },
      {
        method: "POST",
        path: "/v1/chat/completions",
        status: 201,
        forwarded: true,
      },
      { method: "GET", path: "/v1/models", status: 201, forwarded: true },
      {
        method: "POST",
        path: "/v1/chat/completions",
        status: BUDGET_EXHAUSTED_STATUS,
        forwarded: false,
      },
    ],
  );
  assert.ok(
    observed
      .slice(0, 3)
      .every((request) => request.digest && request.answeredAt !== undefined),
  );
  assert.equal(observed[3]?.digest, "");
  assert.ok(
    observed.every(
      (request) => !("body" in request) && !("headers" in request),
    ),
  );
  const digest = (
    method: string,
    path: string,
    policy: string | undefined,
    body: string,
  ) => admissionDigest(method, path, policy, [Buffer.from(body)]);
  assert.deepEqual(
    budget
      .sent()
      .map(({ sentAt: _sent, answeredAt: _answered, ...request }) => request),
    [
      {
        method: "POST",
        path: "/v1/chat/completions",
        digest: digest("POST", "/v1/chat/completions", "strict", bodies[0]!),
        status: 201,
      },
      {
        method: "POST",
        path: "/v1/chat/completions",
        digest: digest("POST", "/v1/chat/completions", undefined, bodies[1]!),
        status: 201,
      },
      {
        method: "GET",
        path: "/v1/models",
        digest: digest("GET", "/v1/models", undefined, ""),
        status: 201,
      },
    ],
  );
});

test("a client that keeps re-sending is stopped at its budget with a named reason", async () => {
  const target = await stubTarget();
  onTestFinished(target.close);
  const limit = cellRequestBudget("agent-native-compaction");
  const budget = await openRequestBudget(target.origin, limit);
  onTestFinished(budget.close);
  const loopingClient = `
    for (;;) {
      await fetch(process.argv[1] + "/v1/responses", { method: "POST", body: "{}" })
        .then((response) => response.text())
        .catch(() => undefined);
    }`;
  const caught = await runProcess(
    process.execPath,
    ["--input-type=module", "-e", loopingClient, budget.baseUrl],
    { processTimeoutMs: 60_000, signal: budget.signal },
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(caught instanceof AgentCliSmokeError);
  assert.match(caught.message, /was interrupted/u);
  assert.equal(target.paths.length, limit, "the target saw only the budget");
  assert.ok(budget.exhausted());

  const refused = await fetch(`${budget.baseUrl}/v1/responses`, {
    method: "POST",
  });
  assert.equal(refused.status, BUDGET_EXHAUSTED_STATUS);
  assert.match(await refused.text(), /request budget exhausted/u);

  const cell = {
    client: "codex-cli",
    scenario: "agent-native-compaction",
  } as MatrixCell;
  const failure = budgetExhausted(cell, budget, caught);
  assert.match(
    failure.message,
    new RegExp(
      `^request budget exhausted: codex-cli sent \\d+ requests to the target; agent-native-compaction allows ${String(limit)} per cell$`,
      "u",
    ),
  );
  // The harness names its own guard's classification; nothing is inferred.
  const details = errorDetails(failure);
  assert.equal(details.classification, "client_execution_failure");
  assert.equal(
    failureClassification(details, "unknown"),
    "client_execution_failure",
  );
});

test("a client that finishes over its budget still fails", async () => {
  const target = await stubTarget();
  onTestFinished(target.close);
  const send = (baseUrl: string, times: number) => async () => {
    for (let sent = 0; sent < times; sent += 1) {
      await (await fetch(`${baseUrl}/v1/responses`, { method: "POST" })).text();
    }
    return "finished";
  };
  const within = await openRequestBudget(target.origin, 2);
  assert.equal(
    await spendRequestBudget(within, send(within.baseUrl, 2)),
    "finished",
  );
  const over = await openRequestBudget(target.origin, 2);
  await assert.rejects(
    spendRequestBudget(over, send(over.baseUrl, 3)),
    /finished over its request budget/u,
  );
  assert.equal(over.requests(), 3);
  assert.equal(target.paths.length, 4, "the third request never reached it");
});

test("a cell's queue wait is recorded apart from its run time", () => {
  assert.deepEqual(cellTiming(1_000, 271_000, 272_500), {
    elapsed_ms: 1_500,
    queued_ms: 270_000,
  });
  assert.deepEqual(cellTiming(1_000, undefined, 1_400), {
    elapsed_ms: 400,
    queued_ms: 0,
  });
});

// Copilot's own report of the compiled gateway refusing its Messages request
// (offline, 2026-09-28).
const COPILOT_REFUSAL = [
  {
    type: "model.call_failure",
    data: {
      model: "aa/openai-fast",
      statusCode: 422,
      apiEndpoint: "/v1/messages",
      transport: "http",
      failureKind: "api",
      isByok: true,
      errorMessage:
        '{"code":"unsupported","type":"invalid_request_error","message":"request is not supported"}',
      requestFingerprint: { messageCount: 3, toolResultMessageCount: 0 },
    },
  },
  {
    type: "model.model_call_failure",
    data: {
      kind: "model_call_failure",
      modelCall: {
        model: "aa/openai-fast",
        status: 422,
        error:
          '{"code":"unsupported","type":"invalid_request_error","message":"request is not supported"}',
        api_endpoint: "/v1/messages",
        failure_kind: "api",
      },
    },
  },
]
  .map((event) => JSON.stringify(event))
  .join("\n");

test("a mocked compiled refusal the proxy recorded is judged by its own status, not as a provider failure", () => {
  const details = errorDetails(new Error(COPILOT_REFUSAL));
  const budget = (answered: boolean, error: TargetError | undefined) =>
    ({
      deploymentAnswered: () => answered,
      lastError: () => error,
    }) as unknown as RequestBudget;
  const replay = {
    AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY: "mocked-replay-v1",
  };
  const refusal = { status: 422, code: "unsupported" };
  // Copilot's request fingerprint is not dispatch evidence.
  assert.equal(details.providerDispatched, false);
  assert.equal(
    failureClassification(details, "unknown"),
    "gateway_admission_failure",
  );
  // Output that does read as dispatch yields to the proxy's record.
  const dispatchLike = { ...details, providerDispatched: true };
  assert.equal(
    failureClassification(dispatchLike, "unknown"),
    "provider_request_failure",
  );
  assert.equal(
    failureClassification(dispatchLike, "unknown", refusal),
    "gateway_admission_failure",
  );
  assert.deepEqual(
    replayedTargetRefusal(
      replay,
      "compiled",
      "unknown",
      budget(false, refusal),
    ),
    refusal,
  );
  assert.equal(
    failureClassification(details, "unknown", refusal),
    "gateway_admission_failure",
  );
  // Only a mocked compiled row whose dispatch is unknown, with the gateway's own
  // 422 and code and no deployment answering, is judged this way.
  for (const [environment, runtime, dispatched, recorded] of [
    [{}, "compiled", "unknown", budget(false, refusal)],
    [replay, "legacy", "unknown", budget(false, refusal)],
    [replay, "compiled", true, budget(false, refusal)],
    [replay, "compiled", "unknown", budget(true, refusal)],
    [
      replay,
      "compiled",
      "unknown",
      budget(false, { status: 422, code: undefined }),
    ],
    [
      replay,
      "compiled",
      "unknown",
      budget(false, { status: 429, code: "rate_limited" }),
    ],
    // The gateway refused the provider's answer: a provider was reached.
    [
      replay,
      "compiled",
      "unknown",
      budget(false, { ...refusal, responseRefusal: true }),
    ],
    [replay, "compiled", "unknown", undefined],
  ] as const) {
    assert.equal(
      replayedTargetRefusal(environment, runtime, dispatched, recorded),
      undefined,
    );
  }
});

test(
  "the proxy keeps a whole Chat answer's text presence and the names of the tools it called, bounded",
  { tags: "manual" },
  checkBoundedChatAnswer,
);

async function checkBoundedChatAnswer() {
  const chunk = (delta: unknown) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`;
  const bodies: Record<string, { type: string; body: string }> = {
    // A streamed call names its tool once, then streams its arguments.
    "/v1/chat/completions?stream": {
      type: "text/event-stream",
      body:
        chunk({ role: "assistant", content: "" }) +
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call_1",
              function: { name: "finish", arguments: "" },
            },
          ],
        }) +
        chunk({ tool_calls: [{ index: 0, function: { arguments: "{}" } }] }) +
        "data: [DONE]\n\n",
    },
    "/v1/chat/completions?buffered": {
      type: "application/json",
      body: JSON.stringify({
        choices: [
          {
            index: 0,
            message: {
              content: "done",
              tool_calls: [
                { id: "call_1", function: { name: "lookup", arguments: "{}" } },
              ],
            },
          },
        ],
      }),
    },
    "/v1/chat/completions?long": {
      type: "application/json",
      body: JSON.stringify({
        choices: [
          {
            index: 0,
            message: {
              content: null,
              tool_calls: [
                {
                  id: "call_1",
                  function: { name: "x".repeat(129), arguments: "{}" },
                },
              ],
            },
          },
        ],
      }),
    },
  };
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const answer = bodies[String(request.url)]!;
      response.writeHead(200, {
        "content-type": answer.type,
        "x-tokedex-deployment": "synthetic-deployment",
      });
      response.end(answer.body);
    });
  });
  const origin = await listenLoopback(server);
  const budget = await openRequestBudget(origin, 10);
  try {
    for (const path of Object.keys(bodies)) {
      const answer = await fetch(`${budget.baseUrl}${path}`, {
        method: "POST",
        body: "{}",
      });
      await answer.text();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(
      budget.answers().map((answer) => answer.output),
      [
        { text: false, tool_calls: ["finish"] },
        { text: true, tool_calls: ["lookup"] },
        // A name past the bound is kept empty, so no rule can match it.
        { text: false, tool_calls: [""] },
      ],
    );
  } finally {
    await budget.close();
    await closeServer(server);
  }
}

test(
  "the proxy reads each answer's dialect terminal and keeps a refusal's whole body",
  { tags: "manual" },
  checkDialectTerminalsAndRefusal,
);

async function checkDialectTerminalsAndRefusal() {
  const late = `${"x".repeat(600)} $.tools`;
  const bodies: Record<string, { status: number; type: string; body: string }> =
    {
      "/v1/messages": {
        status: 200,
        type: "text/event-stream",
        body: 'event: message_start\ndata: {"type":"message_start"}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
      },
      "/v1/messages?error": {
        status: 200,
        type: "text/event-stream",
        body: 'event: message_start\ndata: {"type":"message_start"}\n\nevent: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
      },
      "/v1/messages?open": {
        status: 200,
        type: "text/event-stream",
        body: 'event: message_start\ndata: {"type":"message_start"}\n\n',
      },
      "/v1/chat/completions": {
        status: 200,
        type: "text/event-stream",
        body: 'data: {"choices":[]}\n\ndata: [DONE]\n\n',
      },
      "/v1/responses": {
        status: 200,
        type: "application/json",
        body: '{"status":"completed","output":[]}',
      },
      "/v1/chat/completions?refuse": {
        status: 422,
        type: "application/json",
        body: JSON.stringify({
          error: { message: `lossy: $.reasoning.effort; ${late}` },
        }),
      },
    };
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const answer = bodies[String(request.url)]!;
      response.writeHead(answer.status, {
        "content-type": answer.type,
        "x-tokedex-deployment": "synthetic-deployment",
      });
      response.end(answer.body);
    });
  });
  const origin = await listenLoopback(server);
  const budget = await openRequestBudget(origin, 10);
  try {
    for (const path of Object.keys(bodies)) {
      const answer = await fetch(`${budget.baseUrl}${path}`, {
        method: "POST",
        body: "{}",
      });
      await answer.text();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    const answers = budget.answers();
    assert.deepEqual(
      answers.map((answer) => [
        answer.status,
        answer.terminal,
        answer.completed,
      ]),
      [
        [200, "success", true],
        // A Messages stream that closed cleanly on HTTP 200 still failed.
        [200, "error", true],
        [200, "missing", true],
        [200, "success", true],
        [200, "success", true],
        [422, undefined, true],
      ],
    );
    // The refusal keeps its whole body, past any display prefix.
    assert.ok(answers[5]!.error_body?.includes(late));
  } finally {
    await budget.close();
    await closeServer(server);
  }
}

test(
  "an answer the client abandoned before its end is not complete",
  { tags: "manual" },
  checkAbandonedAnswer,
);

async function checkAbandonedAnswer() {
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write('event: message_start\ndata: {"type":"message_start"}\n\n');
    setTimeout(() => {
      response.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    }, 200);
  });
  const origin = await listenLoopback(server);
  const budget = await openRequestBudget(origin, 2);
  const controller = new AbortController();
  try {
    const answer = await fetch(`${budget.baseUrl}/v1/messages`, {
      method: "POST",
      body: "{}",
      signal: controller.signal,
    });
    await answer.body?.getReader().read();
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(budget.answers()[0]?.completed, false);
  } finally {
    await budget.close();
    await closeServer(server);
  }
}

test("an answer the client leaves on its success terminal is complete, and one it leaves earlier is not", async () => {
  const toolCall = `data: ${JSON.stringify({
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_1",
              function: { name: "bash", arguments: "{}" },
            },
          ],
        },
      },
    ],
  })}\n\n`;
  const bodies: Record<string, string> = {
    "/v1/chat/completions?terminal": `${toolCall}data: [DONE]\n\n`,
    "/v1/chat/completions?earlier": toolCall,
  };
  let targetClosed = () => {};
  // The target never ends a body, so the proxy can only learn what an answer
  // was from what the client had been sent when it left.
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(bodies[String(request.url)]);
    response.on("close", () => {
      targetClosed();
    });
  });
  const origin = await listenLoopback(server);
  const budget = await openRequestBudget(origin, 2);
  try {
    for (const [path, body] of Object.entries(bodies)) {
      // The proxy closes its request to the target once it has seen the
      // client leave, so the target's close follows the proxy's own reading.
      const closed = new Promise<void>((resolve) => {
        targetClosed = resolve;
      });
      const controller = new AbortController();
      const answer = await fetch(`${budget.baseUrl}${path}`, {
        method: "POST",
        body: "{}",
        signal: controller.signal,
      });
      const reader = answer.body!.getReader();
      let received = 0;
      while (received < Buffer.byteLength(body)) {
        const { done, value } = await reader.read();
        assert.equal(done, false);
        received += value!.length;
      }
      controller.abort();
      await closed;
    }
    assert.deepEqual(
      budget.answers().map(({ completed, terminal, output }) => ({
        completed,
        terminal,
        output,
      })),
      [
        {
          completed: true,
          terminal: "success",
          output: { text: false, tool_calls: ["bash"] },
        },
        { completed: false, terminal: undefined, output: undefined },
      ],
    );
  } finally {
    await budget.close();
    await closeServer(server);
  }
});
