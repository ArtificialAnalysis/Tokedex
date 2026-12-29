import assert from "node:assert/strict";
import { test } from "vitest";

import {
  assertFidelityRules,
  FIDELITY_RULES,
  isExpectedFidelityRejection,
  isExpectedPublicContractRejection,
} from "../matrix/expected-errors.ts";
import { integrationDisposition } from "../report/classify.ts";
import type { DispositionRow } from "../report/types.ts";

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

test("a strict Chat tool echo refusal requires the served call and the exact undispatched second answer", () => {
  const path = "/v1/chat/completions";
  const rule = {
    clients: ["stirrup-agent"],
    protocols: ["chat-completions"],
    scenarios: ["agent-tool-turn"],
    slugs: ["example"],
    fidelities: ["strict"],
    targets: ["gateway-compiled"],
    status: 422,
    paths: ["$.input[4]"],
    exactPaths: true,
    toolEchoRefusalAfter: "initial",
  };
  const error = {
    type: "invalid_request_error",
    code: "unsupported",
    message:
      "request cannot be represented by this deployment without losing required state: $.input[4]",
  };
  const first = {
    path,
    status: 200,
    completed: true,
    terminal: "success",
    route: { deployment: "initial", fidelity_policy: "strict" },
    admitted_fidelity_policy: "strict",
    output: { text: false, tool_calls: ["exec_command"] },
  };
  const second = {
    path,
    status: 422,
    completed: true,
    strictChatToolEcho: true as const,
    error_body: JSON.stringify({ error }),
  };
  const row: DispositionRow = {
    classification: "sdk_ir_fidelity_failure",
    client: "stirrup-agent",
    protocol: "chat-completions",
    scenario: "agent-tool-turn",
    slug: "example",
    fidelity: "strict",
    fidelity_header: "honoured",
    target_kind: "gateway",
    target_runtime: "compiled",
    http_status: 422,
    provider_dispatched: false,
    serving_deployment_answered: true,
    reason: error.message,
    proxy_error_code: "unsupported",
    proxy_error_status: 422,
    proxy_model_requests: 2,
    proxy_answers: [first, second],
  };
  const verdict = (change: Partial<DispositionRow>) =>
    integrationDisposition({ ...row, ...change }, [rule]);
  assert.deepEqual(verdict({}), {
    green: true,
    outcome: "expected_fidelity_rejection",
  });
  for (const change of [
    { fidelity: "best_effort" },
    { provider_dispatched: true },
    { replay_fallback: ["other"] },
    { proxy_model_requests: 3 },
    { proxy_answers: [second] },
    { proxy_answers: [{ ...first, output: undefined }, second] },
    {
      proxy_answers: [
        { ...first, route: { deployment: "other", fidelity_policy: "strict" } },
        second,
      ],
    },
    { proxy_answers: [first, { ...second, strictChatToolEcho: undefined }] },
    { proxy_answers: [first, { ...second, route: { deployment: "other" } }] },
    {
      proxy_answers: [
        first,
        {
          ...second,
          error_body: JSON.stringify({
            error: { ...error, message: "Other refusal: $.input[4]" },
          }),
        },
      ],
    },
  ])
    assert.equal(verdict(change).green, false);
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
