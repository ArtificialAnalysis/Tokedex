import assert from "node:assert/strict";
import { test } from "vitest";

import {
  assertFidelityRules,
  cachedSearchRefusal,
  FIDELITY_RULES,
  isExpectedClientLimitation,
  isExpectedFidelityRejection,
  isExpectedPublicContractRejection,
} from "../matrix/expected-errors.ts";
import { integrationDisposition } from "../report/classify.ts";
import type { DispositionRow } from "../report/types.ts";
import {
  boundedClientEvidence,
  clientLimitationEvidence,
  type JsonValue,
} from "../scenarios/agent-events.ts";

test("a rule may hold only a target it applies to to the refusal alone", () => {
  assert.doesNotThrow(() => assertFidelityRules(FIDELITY_RULES));
  const rule = {
    clients: ["codex-cli"],
    protocols: ["responses"],
    scenarios: ["agent-native-compaction"],
    slugs: ["gemini-3.8-flash"],
  };
  assert.doesNotThrow(() =>
    assertFidelityRules([
      { ...rule, runtimes: ["compiled"], refusalOnlyTargets: ["worker"] },
      {
        ...rule,
        targets: ["synthetic-owner"],
        refusalOnlyTargets: ["synthetic-owner"],
      },
    ]),
  );
  for (const [claim, target] of [
    [{ runtimes: ["legacy"] }, "worker-compiled"],
    [{ targets: ["worker"] }, "gateway"],
    [{ runtimes: ["compiled"], targets: ["worker-compiled"] }, "gateway"],
    [{ targets: ["synthetic-owner"] }, "different-owner"],
  ] as const) {
    assert.throws(
      () =>
        assertFidelityRules([
          { ...rule, ...claim, refusalOnlyTargets: [target] },
        ]),
      new RegExp(
        `refusal-only target ${target}, which it does not apply to`,
        "u",
      ),
    );
  }
});

const SUMMARY_REFUSAL = {
  clients: ["codex-cli"],
  fidelities: ["strict"],
  protocols: ["responses"],
  publicReason: "reasoning-summary-unadmitted",
  reasonFragments: ["in Codex set model_reasoning_summary"],
  runtimes: ["compiled"],
  scenarios: ["agent-tool-turn"],
  slugs: ["claude-haiku-5-5"],
  status: 422,
};

const summaryRefused: DispositionRow = {
  classification: "gateway_admission_failure",
  client: "codex-cli",
  fidelity: "strict",
  fidelity_header: "honoured",
  http_status: 422,
  protocol: "responses",
  provider_dispatched: "unknown",
  reason:
    'unexpected status 422 Unprocessable Entity: reasoning.summary is not supported by this model at the requested fidelity; omit it, send x-tokedex-fidelity-policy: best_effort where the model drops it, or in Codex set model_reasoning_summary = "none"',
  scenario: "agent-tool-turn",
  slug: "claude-haiku-5-5",
  target_kind: "gateway-compiled",
  target_runtime: "compiled",
};

test("search admission supersedes older refusals and requires the matching request, complete error and no provider exchange", () => {
  const rules = [
    SUMMARY_REFUSAL,
    cachedSearchRefusal(
      {
        client: "codex-cli",
        protocol: "responses",
        scenario: "agent-tool-turn",
        slug: summaryRefused.slug!,
        fidelity: "strict",
      },
      "gateway-compiled",
    ),
  ];
  const error = {
    code: "unsupported",
    type: "invalid_request_error",
    message:
      "This route cannot preserve the requested web search. Choose a compatible model or turn off web search in your client if it supports that option.",
  };
  const answer = {
    path: "/v1/responses",
    status: 422,
    completed: true,
    cachedWebSearch: true,
    error_body: JSON.stringify({ error }),
  } as const;
  const row: DispositionRow = {
    ...summaryRefused,
    reason: error.message,
    serving_deployment_answered: false,
    provider_dispatched: false,
    proxy_model_requests: 1,
    proxy_answers: [answer],
    proxy_error_status: 422,
    proxy_error_code: error.code,
  };
  assert.equal(
    integrationDisposition(row, rules).outcome,
    "expected_public_contract_rejection",
  );
  assert.equal(integrationDisposition(summaryRefused, rules).green, false);
  const changes: Partial<DispositionRow>[] = [
    { provider_dispatched: true },
    { provider_dispatched: "unknown" },
    { serving_deployment_answered: true },
    { proxy_model_requests: 2 },
    { proxy_error_code: "wrong" },
    { proxy_answers: [answer, answer] },
    { proxy_answers: [{ ...answer, status: 400 }] },
    { proxy_answers: [{ ...answer, path: "/v1/chat/completions" }] },
    { proxy_answers: [{ ...answer, completed: false }] },
    { proxy_answers: [{ ...answer, cachedWebSearch: undefined }] },
    { proxy_answers: [{ ...answer, error_body: error.message }] },
    ...[{ code: "wrong" }, { message: "other" }, { type: "other" }].map(
      (change) => ({
        proxy_answers: [
          {
            ...answer,
            error_body: JSON.stringify({ error: { ...error, ...change } }),
          },
        ],
      }),
    ),
  ];
  for (const change of changes)
    assert.equal(
      integrationDisposition({ ...row, ...change }, rules).green,
      false,
      JSON.stringify(change),
    );
});

test("a compiled admission refusal a public-reason rule names is an expected refusal, and nothing else is", () => {
  const rules = [SUMMARY_REFUSAL];
  assert.equal(isExpectedPublicContractRejection(summaryRefused, rules), true);
  assert.deepEqual(integrationDisposition(summaryRefused, rules), {
    green: true,
    outcome: "expected_public_contract_rejection",
  });
  const changes: Partial<DispositionRow>[] = [
    { fidelity_header: "ignored" },
    { target_runtime: "legacy" },
    { http_status: 400 },
    { reason: "unexpected status 422 Unprocessable Entity: unsupported" },
    { fidelity: "best_effort" },
  ];
  for (const change of changes) {
    assert.equal(
      isExpectedPublicContractRejection(
        { ...summaryRefused, ...change },
        rules,
      ),
      false,
      JSON.stringify(change),
    );
  }
  // A dispatched request was not refused at admission, whatever it says.
  assert.equal(
    integrationDisposition(
      { ...summaryRefused, provider_dispatched: true },
      rules,
    ).outcome,
    "assertion_failure",
  );
  // A public-reason rule never stands in for a fidelity refusal.
  assert.equal(
    isExpectedFidelityRejection(
      { ...summaryRefused, classification: "sdk_ir_fidelity_failure" },
      rules,
    ),
    false,
  );
  // Wording that names the fidelity header reads as a fidelity refusal; the
  // public reason still names it an admission refusal.
  assert.deepEqual(
    integrationDisposition(
      { ...summaryRefused, classification: "sdk_ir_fidelity_failure" },
      rules,
    ),
    { green: true, outcome: "expected_public_contract_rejection" },
  );
  assert.equal(
    integrationDisposition(
      { ...summaryRefused, classification: "provider_request_failure" },
      rules,
    ).outcome,
    "assertion_failure",
  );
});

test("Codex's strict reasoning.summary on every route its unadmitted-summary rule names is an expected refusal on both compiled lanes", () => {
  const rule = FIDELITY_RULES.find(
    (candidate) =>
      candidate.publicReason === "reasoning-summary-unadmitted" &&
      candidate.clients.includes("codex-cli"),
  );
  assert.ok(rule !== undefined && rule.slugs.length > 0);
  for (const slug of rule.slugs) {
    for (const target_kind of ["gateway-compiled", "worker-compiled"]) {
      for (const scenario of ["agent-tool-turn", "agent-native-compaction"]) {
        const row = { ...summaryRefused, scenario, slug, target_kind };
        assert.deepEqual(
          integrationDisposition(row),
          { green: true, outcome: "expected_public_contract_rejection" },
          `${slug} ${target_kind} ${scenario}`,
        );
      }
    }
  }
});

test("plain continuation signature loss is a precise fidelity refusal distinct from owned custody mismatch", () => {
  const row: DispositionRow = {
    classification: "sdk_ir_fidelity_failure",
    client: "http",
    fidelity: "strict",
    fidelity_header: "honoured",
    http_status: 422,
    protocol: "responses",
    provider_dispatched: false,
    scenario: "continuation-loss",
    slug: "google/gemini-3.8-flash",
    loss: "delayed",
    target_kind: "gateway",
    target_runtime: "compiled",
    reason:
      '{"error":{"code":"unsupported","message":"request cannot be represented by this deployment without losing required state: $.input[1].providerState"}}',
  };
  assert.deepEqual(integrationDisposition(row), {
    green: true,
    outcome: "expected_fidelity_rejection",
  });
  for (const changes of [
    { reason: "replayed-tool-signature-requires-best-effort" },
    { reason: row.reason!.replace("input[1]", "input[2]") },
    { reason: row.reason + " $.input[2].providerState" },
    { http_status: 400 },
    { fidelity: "best_effort" },
    { provider_dispatched: true },
    { loss: "restart", target_kind: "worker" },
    { classification: "gateway_admission_failure" },
  ])
    assert.equal(integrationDisposition({ ...row, ...changes }).green, false);
});

test("a client limitation rule holds only a row served on every turn under the policy its Group admits, whose client never tried to compact", () => {
  const rule = {
    clientLimitation: "native automatic compaction event was absent",
    clients: ["claude-cli"],
    protocols: ["messages"],
    runtimes: ["compiled"],
    scenarios: ["agent-native-compaction"],
    slugs: ["fixture-maker/model"],
  };
  const answered = {
    path: "/v1/messages",
    status: 200,
    route: { deployment: "fixture-deployment", fidelity_policy: "strict" },
    admitted_fidelity_policy: "strict",
    completed: true,
    terminal: "success",
  };
  // The client's two runs, the seed and the tool turn, as Claude Code streams them.
  const result = { type: "result", subtype: "success", is_error: false };
  const run: JsonValue[] = [
    { type: "system", subtype: "init" },
    { type: "assistant", message: { content: [] } },
    result,
  ];
  const runs: JsonValue[][] = [run, run];
  const produced = (
    invocations: JsonValue[][],
    recoveries = 0,
  ): Record<string, unknown> =>
    JSON.parse(
      boundedClientEvidence(
        "claude-cli",
        "native automatic compaction event was absent",
        invocations.flat(),
        { tool_turn: true, final_answer: true },
        clientLimitationEvidence(invocations, recoveries),
      ),
    ) as Record<string, unknown>;
  const evidence = produced(runs);
  const served: DispositionRow = {
    classification: "client_compaction_unavailable",
    client: "claude-cli",
    fidelity: "strict",
    fidelity_header: "honoured",
    protocol: "messages",
    provider_dispatched: true,
    // Client telemetry is not a model turn and is never judged as one.
    proxy_answers: [
      { path: "/api/hello", status: 200, route: {} },
      answered,
      answered,
    ],
    proxy_model_requests: 2,
    reason: JSON.stringify(evidence),
    scenario: "agent-native-compaction",
    serving_deployment_answered: true,
    slug: "fixture-maker/model",
    target_kind: "worker-compiled",
    target_runtime: "compiled",
  };
  assert.equal(isExpectedClientLimitation(served, [rule]), true);
  assert.deepEqual(integrationDisposition(served, [rule]), {
    green: true,
    outcome: "expected_client_limitation",
  });
  // A best_effort request on a strict-only Group is answered under strict.
  const clamped = { ...served, fidelity: "best_effort" };
  assert.equal(isExpectedClientLimitation(clamped, [rule]), true);
  // Ordinary prose that says "summary" is not a compaction attempt.
  assert.equal(
    isExpectedClientLimitation(
      {
        ...served,
        reason: JSON.stringify({
          ...evidence,
          raw_tail: ['{"type":"assistant","text":"Summary: READY"}'],
        }),
      },
      [rule],
    ),
    true,
  );
  const withEvidence = (change: Record<string, unknown>) => ({
    ...served,
    reason: JSON.stringify({ ...evidence, ...change }),
  });
  for (const [label, row] of Object.entries({
    "a failed turn": {
      ...served,
      proxy_answers: [answered, { ...answered, status: 422, route: {} }],
      proxy_error_status: 422,
    },
    "an earlier failed turn the client retried": {
      ...served,
      proxy_answers: [
        { ...answered, status: 422, route: {} },
        answered,
        answered,
      ],
    },
    "an unanswered turn": {
      ...served,
      proxy_answers: [
        answered,
        { ...answered, route: { fidelity_policy: "strict" } },
      ],
    },
    "a turn under another policy": {
      ...served,
      proxy_answers: [
        answered,
        {
          ...answered,
          route: { ...answered.route, fidelity_policy: "best_effort" },
        },
      ],
    },
    "a best_effort echo where the Group admits strict": {
      ...clamped,
      proxy_answers: [
        answered,
        {
          ...answered,
          route: { ...answered.route, fidelity_policy: "best_effort" },
        },
      ],
    },
    "a strict echo where the Group admits best_effort": {
      ...clamped,
      proxy_answers: [
        answered,
        { ...answered, admitted_fidelity_policy: "best_effort" },
      ],
    },
    "a deployment the route cannot pick": {
      ...served,
      proxy_answers: [
        answered,
        { ...answered, admitted_fidelity_policy: undefined },
      ],
    },
    "a model request reset before its answer, then two clean answers": {
      ...served,
      proxy_model_requests: 3,
    },
    "an answer cut short": {
      ...served,
      proxy_answers: [answered, { ...answered, completed: false }],
    },
    "a 200 stream that ended on an error frame": {
      ...served,
      proxy_answers: [answered, { ...answered, terminal: "error" }],
    },
    "a 200 answer with no success terminal": {
      ...served,
      proxy_answers: [answered, { ...answered, terminal: "missing" }],
    },
    "an error-bearing seed result": {
      ...served,
      reason: JSON.stringify(
        produced([[run[0]!, run[1]!, { ...result, is_error: true }], run]),
      ),
    },
    "an errored tool result inside a run": {
      ...served,
      reason: JSON.stringify(
        produced([
          run,
          [
            ...run.slice(0, 2),
            {
              type: "user",
              message: { content: [{ type: "tool_result", is_error: true }] },
            },
            result,
          ],
        ]),
      ),
    },
    "a run without a result, its result duplicated in another": {
      ...served,
      reason: JSON.stringify(produced([[...run, result], run.slice(0, 2)])),
    },
    "a third run without a successful result": {
      ...served,
      reason: JSON.stringify(produced([...runs, run.slice(0, 2)])),
    },
    "a seed repeated to recover": {
      ...served,
      reason: JSON.stringify(produced(runs, 1)),
    },
    "a compaction the client began": {
      ...served,
      reason: JSON.stringify(
        produced([
          run,
          [...run, { type: "system", subtype: "compact_boundary" }],
        ]),
      ),
    },
    "no producer account": withEvidence({ limitation: undefined }),
    "only one answered turn": {
      ...served,
      proxy_answers: [answered],
      proxy_model_requests: 1,
    },
    "no answer recorded": { ...served, proxy_answers: undefined },
    "no completed tool turn": withEvidence({
      completed: { final_answer: true },
    }),
    "no final answer": withEvidence({ completed: { tool_turn: true } }),
    "a compaction attempt": withEvidence({
      event_counts: {
        ...(evidence.event_counts as Record<string, number>),
        "system:compact_boundary": 1,
      },
    }),
    "a summary the client began": {
      ...served,
      reason: JSON.stringify(
        produced([run, [...run, { type: "system", subtype: "summarizing" }]]),
      ),
    },
    "a client error": withEvidence({ error_messages: ["refused"] }),
    "another client's report": withEvidence({ client: "copilot-cli" }),
    "another message": withEvidence({
      message: "native context summarization was not observed",
    }),
    "no dispatch": { ...served, provider_dispatched: false },
    "no serving deployment": { ...served, serving_deployment_answered: false },
    "another classification": {
      ...served,
      classification: "client_execution_failure",
    },
    "another model": { ...served, slug: "fixture-maker/other" },
    "the policy header ignored": { ...served, fidelity_header: "ignored" },
  } satisfies Record<string, DispositionRow>)) {
    assert.equal(isExpectedClientLimitation(row, [rule]), false, label);
    assert.equal(integrationDisposition(row, [rule]).green, false, label);
  }
  assert.throws(
    () => assertFidelityRules([{ ...rule, paths: ["$.x"] }]),
    /names a client limitation and a refusal/,
  );
  assert.throws(
    () => assertFidelityRules([{ ...rule, scenarios: ["agent-tool-turn"] }]),
    /outside compaction/,
  );
});

test("an unserved-only strict refusal holds only a cell refused on its first model request, on the two compiled lanes", () => {
  const rule = {
    clients: ["copilot-cli"],
    exactPaths: true,
    fidelities: ["strict"],
    paths: ["$.reasoning.effort"],
    protocols: ["chat-completions"],
    refusalOnlyTargets: ["gateway-compiled", "worker-compiled"],
    runtimes: ["compiled"],
    scenarios: ["agent-native-compaction"],
    slugs: ["fixture-maker/model"],
    status: 422,
    targets: ["gateway-compiled", "worker-compiled"],
    unservedOnly: true as const,
  };
  const refusal = {
    path: "/v1/chat/completions",
    status: 422,
    route: {},
    completed: true,
    error_body:
      "request cannot be represented by this deployment without losing required state: $.reasoning.effort",
  };
  const refused: DispositionRow = {
    classification: "sdk_ir_fidelity_failure",
    client: "copilot-cli",
    fidelity: "strict",
    fidelity_header: "honoured",
    http_status: 422,
    protocol: "chat-completions",
    provider_dispatched: false,
    proxy_answers: [refusal],
    proxy_error_status: 422,
    proxy_model_requests: 1,
    reason:
      "request cannot be represented by this deployment without losing required state: $.reasoning.effort",
    scenario: "agent-native-compaction",
    serving_deployment_answered: false,
    slug: "fixture-maker/model",
    target_kind: "gateway-compiled",
    target_runtime: "compiled",
  };
  for (const target_kind of ["gateway-compiled", "worker-compiled"]) {
    assert.equal(
      isExpectedFidelityRejection({ ...refused, target_kind }, [rule]),
      true,
      target_kind,
    );
  }
  // A served seed, then the 422: something was dispatched first.
  const servedSeed = {
    path: "/v1/chat/completions",
    status: 200,
    route: { deployment: "fixture-deployment", fidelity_policy: "strict" },
  };
  for (const [label, row] of Object.entries({
    "a served seed then the 422": {
      ...refused,
      proxy_answers: [servedSeed, refusal],
      serving_deployment_answered: true,
    },
    "a served seed the flag missed": {
      ...refused,
      proxy_answers: [servedSeed, refusal],
    },
    "no answer recorded": { ...refused, proxy_answers: undefined },
    "a 503, then the 422 on retry": {
      ...refused,
      proxy_answers: [{ ...refusal, status: 503, error_body: "busy" }, refusal],
      proxy_model_requests: 2,
    },
    "a proxy 503 the client reports as a 422": {
      ...refused,
      proxy_answers: [{ ...refusal, status: 503, error_body: "busy" }],
      proxy_error_status: 503,
    },
    "the same refusal retried": {
      ...refused,
      proxy_answers: [refusal, refusal],
      proxy_model_requests: 2,
    },
    "a request with no answer before the refusal": {
      ...refused,
      proxy_model_requests: 2,
    },
    "a 422 whose own body names another path": {
      ...refused,
      proxy_answers: [{ ...refusal, error_body: "lossy: $.tools" }],
    },
    "a 422 whose body names a late extra path past its display text": {
      ...refused,
      proxy_answers: [
        {
          ...refusal,
          error_body: `${refusal.error_body}; ${"x".repeat(600)} $.tools`,
        },
      ],
    },
    "a 422 whose own body names no path": {
      ...refused,
      proxy_answers: [{ ...refusal, error_body: undefined }],
    },
    "a legacy lane": {
      ...refused,
      target_kind: "gateway",
      target_runtime: "legacy",
    },
  } satisfies Record<string, DispositionRow>)) {
    assert.equal(isExpectedFidelityRejection(row, [rule]), false, label);
    assert.equal(integrationDisposition(row, [rule]).green, false, label);
  }
});

test("a refused compaction summary requires the client's failure and matching gateway replies", () => {
  const path = "$.toolChoice";
  const reason = `422 request cannot be represented by this deployment without losing required state: ${path}`;
  const rule = {
    clientLimitation: reason,
    compactionRefusalPath: path,
    clients: ["copilot-cli"],
    protocols: ["chat-completions"],
    scenarios: ["agent-native-compaction"],
    slugs: ["fixture-maker/model"],
    runtimes: ["compiled"],
  };
  const progress = {
    runs: 2,
    successful_runs: 2,
    recoveries: 0,
    compaction_attempted: true,
    errored: true,
  };
  const evidence = {
    message: reason,
    client: "copilot-cli",
    completed: { tool_turn: true, final_answer: true },
    limitation: progress,
    event_counts: { "session.compaction_complete": 1 },
  };
  const answered = {
    path: "/v1/chat/completions",
    status: 200,
    terminal: "success",
    completed: true,
    route: { deployment: "fixture", fidelity_policy: "strict" },
    admitted_fidelity_policy: "strict",
  };
  const refused = {
    path: answered.path,
    copilotSummary: true,
    status: 422,
    completed: true,
    error_body: reason,
  };
  const row: DispositionRow = {
    classification: "client_compaction_unavailable",
    client: "copilot-cli",
    protocol: "chat-completions",
    scenario: "agent-native-compaction",
    slug: "fixture-maker/model",
    fidelity: "strict",
    target_runtime: "compiled",
    fidelity_header: "honoured",
    serving_deployment_answered: true,
    reason: JSON.stringify(evidence),
    proxy_error_status: 422,
    proxy_error_code: "unsupported",
    proxy_model_requests: 2,
    proxy_answers: [answered, refused],
  };
  assert.equal(isExpectedClientLimitation(row, [rule]), true);
  const followedBy = (last: typeof answered) => ({
    ...row,
    proxy_model_requests: 3,
    proxy_answers: [answered, refused, last],
  });
  assert.equal(isExpectedClientLimitation(followedBy(answered), [rule]), true);
  const recoveredSummary = { ...answered, copilotSummary: true };
  assert.equal(
    isExpectedClientLimitation(followedBy(recoveredSummary), [rule]),
    false,
  );
  for (const changes of [
    { proxy_answers: [answered, { ...refused, copilotSummary: false }] },
    {
      reason: JSON.stringify({
        ...evidence,
        limitation: { ...progress, errored: false },
      }),
    },
    {
      reason: JSON.stringify({
        ...evidence,
        completed: { tool_turn: true, final_answer: false },
      }),
    },
    {
      proxy_answers: [
        answered,
        { ...refused, error_body: reason + " and $.other" },
      ],
    },
    { proxy_answers: [answered, { ...refused, status: 503 }] },
    { proxy_answers: [{ ...answered, terminal: "error" }, refused] },
    { proxy_model_requests: 3 },
  ])
    assert.equal(
      isExpectedClientLimitation({ ...row, ...changes }, [rule]),
      false,
    );
});
