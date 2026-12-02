import assert from "node:assert/strict";
import { test } from "vitest";

import {
  RESPONSE_REPRESENTATION_REFUSAL,
  requestRepresentationRefusal,
} from "@tokedex/engine";

import { MatrixError } from "../errors.ts";
import { isExpectedFidelityRejection } from "../matrix/expected-errors.ts";
import {
  errorDetails,
  failureBoundary,
  failureProviderDispatch,
  integrationDisposition,
} from "../report/classify.ts";
import { classifyFailure } from "../report/evidence-store.ts";

test("endpoint classifications keep edge, gateway, and provider limits distinct", () => {
  assert.equal(
    classifyFailure({
      body: "Forbidden",
      gatewayAttempted: true,
      providerDispatched: false,
      status: 403,
    }),
    "cloudflare_edge_admission_failure",
  );
  assert.equal(
    classifyFailure({
      clientOutput:
        '{"ok":false,"error_type":"PermissionDeniedError","error":"Your request was blocked."}',
      gatewayAttempted: true,
      providerDispatched: false,
    }),
    "cloudflare_edge_admission_failure",
  );
  assert.equal(
    classifyFailure({
      body: '{"error":{"code":"invalid_api_key","type":"invalid_request_error"}}',
      gatewayAttempted: true,
      providerDispatched: false,
      status: 401,
    }),
    "gateway_admission_failure",
  );
  assert.equal(
    classifyFailure({
      body: '{"error":{"code":"permission_denied","type":"permission_error"}}',
      gatewayAttempted: true,
      providerDispatched: false,
      status: 403,
    }),
    "gateway_admission_failure",
  );
  assert.equal(
    classifyFailure({
      body: '{"error":{"code":"rate_limited"}}',
      gatewayAttempted: true,
      providerDispatched: false,
      status: 429,
    }),
    "gateway_rate_limit",
  );
  // A Worker still starting asks to retry shortly; it is not a provider fault.
  for (const body of [
    '{"error":{"code":"release_not_ready","message":"this release is still starting; retry shortly"}}',
    '{"error":{"code":503,"status":"UNAVAILABLE","message":"this release is still starting; retry shortly"}}',
  ]) {
    assert.equal(
      classifyFailure({
        body,
        gatewayAttempted: true,
        providerDispatched: false,
        status: 503,
      }),
      "gateway_admission_failure",
      body,
    );
  }
  assert.equal(
    classifyFailure({
      body: "upstream provider rate limit",
      gatewayAttempted: true,
      providerDispatched: true,
      status: 429,
    }),
    "external_rate_limit",
  );
});

test("a compiled refusal matches a compiled rule only from a gateway that applies the caller's policy", () => {
  // A compiled strict refusal is a 422 naming the refused paths, never the
  // degradation codes.
  const rule = {
    clients: ["claude-cli"],
    exactPaths: true,
    paths: ["$.messages[1].content[0].signature"],
    protocols: ["messages"],
    runtimes: ["compiled"],
    scenarios: ["agent-tool-turn"],
    slugs: ["aa/anthropic"],
    status: 422,
  };
  const refusal = (paths: string) =>
    `HTTP 422 unsupported: request cannot be represented by this deployment without losing required state${paths}`;
  const row = {
    classification: "client_interface_unsupported",
    client: "claude-cli",
    fidelity: "strict",
    fidelity_header: "honoured" as const,
    http_status: 422,
    protocol: "messages",
    reason: refusal(": $.messages[1].content[0].signature"),
    scenario: "agent-tool-turn",
    slug: "aa/anthropic",
    target_runtime: "compiled",
  };
  assert.equal(isExpectedFidelityRejection(row, [rule]), true);
  // The legacy status, another path, or no path at all is not this refusal.
  assert.equal(
    isExpectedFidelityRejection({ ...row, http_status: 400 }, [rule]),
    false,
  );
  assert.equal(
    isExpectedFidelityRejection(
      { ...row, reason: refusal(": $.messages[1].content[0].thinking") },
      [rule],
    ),
    false,
  );
  assert.equal(
    isExpectedFidelityRejection({ ...row, reason: refusal("") }, [
      { ...rule, exactPaths: false },
    ]),
    false,
  );
  // A gateway that ignores the header refused at its group's default.
  assert.equal(
    isExpectedFidelityRejection({ ...row, fidelity_header: "ignored" }, [rule]),
    false,
  );
  const { fidelity_header: _recorded, ...unrecorded } = row;
  assert.equal(isExpectedFidelityRejection(unrecorded, [rule]), false);
});

test("a compiled refusal's phase decides whether the provider was dispatched", () => {
  const refused = (output: string, details = {}) =>
    errorDetails(
      new MatrixError(output, {
        clientOutput: output,
        gatewayAttempted: true,
        status: 422,
        ...details,
      }),
    );
  const request = `HTTP 422 unsupported: ${requestRepresentationRefusal(["$.include"])}`;
  const response = `HTTP 422 unsupported: ${RESPONSE_REPRESENTATION_REFUSAL}`;
  const other = "HTTP 422 unsupported: something else went wrong";
  // Matches the rule below, but names no phase.
  const vague = "HTTP 422 unsupported: this cannot be represented";
  // A rule that would accept either phase's wording, so only the dispatch
  // finding decides.
  const rule = {
    clients: ["curl"],
    protocols: ["responses"],
    reasonFragments: ["cannot be represented"],
    runtimes: ["compiled"],
    scenarios: ["non-agent-one-shot"],
    slugs: ["aa/google"],
    status: 422,
  };
  const row = (reason: string, dispatched: boolean | "unknown") => ({
    classification: "sdk_ir_fidelity_failure",
    client: "curl",
    fidelity: "strict",
    fidelity_header: "honoured" as const,
    http_status: 422,
    protocol: "responses",
    provider_dispatched: dispatched,
    reason,
    scenario: "non-agent-one-shot",
    slug: "aa/google",
    target_runtime: "compiled",
  });
  const fallback = [
    {
      fixture: "google/gemini/one-shot",
      requested_model: "a",
      served_model: "b",
    },
  ];
  const cases = [
    {
      output: request,
      dispatched: false,
      outcome: "expected_fidelity_rejection",
      withFallback: "expected_fidelity_rejection",
    },
    {
      output: response,
      dispatched: true,
      outcome: "assertion_failure",
      withFallback: "replay_fallback",
    },
    {
      output: other,
      dispatched: "unknown",
      outcome: "assertion_failure",
      withFallback: "replay_fallback",
    },
    {
      output: vague,
      dispatched: "unknown",
      outcome: "assertion_failure",
      withFallback: "replay_fallback",
    },
  ] as const;
  for (const { output, dispatched, outcome, withFallback } of cases) {
    const found = failureProviderDispatch("compiled", refused(output));
    assert.equal(found, dispatched, output);
    assert.equal(
      integrationDisposition(row(output, found), [rule]).outcome,
      outcome,
      output,
    );
    assert.equal(
      integrationDisposition(
        { ...row(output, found), replay_fallback: fallback },
        [rule],
      ).outcome,
      withFallback,
      output,
    );
  }
  // Observed dispatch still counts, and a request that never reached the
  // gateway never reached a provider.
  assert.equal(
    failureProviderDispatch(
      "compiled",
      refused(other, { providerDispatched: true }),
    ),
    true,
  );
  // Only the client's own refusal proves the gateway was never reached. A
  // missing gateway signal is unknown: a reset after dispatch leaves none.
  const detailsOf = (output: string) =>
    errorDetails(new MatrixError(output, { clientOutput: output }));
  const clientRefusal = detailsOf('Prompt is too long {"input_tokens":0}');
  assert.equal(failureProviderDispatch("compiled", clientRefusal), false);
  assert.equal(failureBoundary(clientRefusal, false), "client_pre_dispatch");
  for (const output of [
    "the client crashed before sending anything",
    "Error: socket hang up",
    "read ECONNRESET",
    "stream disconnected before completion",
  ]) {
    const details = detailsOf(output);
    assert.equal(
      failureProviderDispatch("compiled", details),
      "unknown",
      output,
    );
    assert.equal(
      failureBoundary(details, "unknown"),
      "dispatch_unknown",
      output,
    );
  }
  // A phase-worded refusal stopped at the gateway or after the provider.
  assert.equal(failureBoundary(refused(request), false), "gateway_or_edge");
  assert.equal(
    failureBoundary(refused(response), true),
    "after_provider_dispatch",
  );
  // A legacy row keeps the output inference, whatever the wording.
  const legacy = refused(
    "HTTP 400: request cannot be represented by any configured provider profile",
    { status: 400 },
  );
  assert.equal(failureProviderDispatch(undefined, legacy), false);
  assert.equal(failureProviderDispatch("legacy", legacy), false);
  assert.equal(
    failureProviderDispatch(undefined, refused(response)),
    refused(response).providerDispatched,
  );
  assert.equal(failureProviderDispatch(undefined, refused(other)), false);
  // A legacy reset keeps its inferred pre-dispatch boundary.
  const legacyReset = detailsOf("Error: socket hang up");
  assert.equal(failureProviderDispatch(undefined, legacyReset), false);
  assert.equal(failureBoundary(legacyReset, false), "client_pre_dispatch");
});

test("native client status formats retain gateway and dispatch boundaries", () => {
  for (const [output, status] of [
    [
      "unexpected status 503 Service Unavailable: Authorization data is invalid., cf-ray: example-SIN",
      503,
    ],
    ['{"error_status":503,"error":"server_error"}', 503],
    ['{"statusCode":403,"errorMessage":"403 Forbidden"}', 403],
  ] as [string, number][]) {
    const details = errorDetails(new Error(output));
    assert.equal(details.status, status);
    assert.equal(details.gatewayAttempted, true);
    assert.equal(details.providerDispatched, false);
  }
});

test("explicit dispatch evidence wins over a 401 or 403 status", () => {
  const details = errorDetails(
    new MatrixError("provider rejected credentials", {
      gatewayAttempted: true,
      providerDispatched: true,
      response: {
        headers: {},
        responseText: '{"error":{"type":"authentication_error"}}',
        status: 401,
      },
    }),
  );
  assert.equal(details.providerDispatched, true);
});

test("a served-faithfully admission rejection is not mistaken for provider dispatch", () => {
  const details = errorDetails(
    new Error(
      "HTTP 400 The request cannot be served faithfully by any configured provider profile (provider.fidelity.google.reasoning_display).",
    ),
  );
  assert.equal(details.gatewayAttempted, true);
  assert.equal(details.providerDispatched, false);
  assert.equal(
    classifyFailure({
      clientOutput: details.output,
      gatewayAttempted: details.gatewayAttempted,
      providerDispatched: details.providerDispatched,
      status: details.status,
    }),
    "sdk_ir_fidelity_failure",
  );
});

// A gateway-only rule refusing Copilot's strict Responses tool turn at
// exactly $.reasoning.effort, for the disposition machinery below.
const COPILOT_EFFORT_RULE = Object.freeze({
  clients: Object.freeze(["copilot-cli"]),
  exactPaths: true,
  fidelities: Object.freeze(["strict"]),
  paths: Object.freeze(["$.reasoning.effort"]),
  protocols: Object.freeze(["responses"]),
  refusalOnlyTargets: Object.freeze(["gateway-compiled"]),
  runtimes: Object.freeze(["compiled"]),
  scenarios: Object.freeze(["agent-tool-turn"]),
  slugs: Object.freeze(["aa/anthropic"]),
  status: 422,
  targets: Object.freeze(["gateway-compiled"]),
});

test("a served-faithfully phrase cannot erase authoritative provider dispatch", () => {
  const details = errorDetails(
    new MatrixError("provider returned a faithful-profile phrase", {
      clientOutput:
        "HTTP 400 The request cannot be served faithfully by any configured provider profile (provider.fidelity.google.reasoning_display).",
      gatewayAttempted: true,
      providerDispatched: true,
      response: {
        headers: { "x-tokedex-provider": "google" },
        responseText:
          "The request cannot be served faithfully by any configured provider profile (provider.fidelity.google.reasoning_display).",
        status: 503,
      },
    }),
  );
  assert.equal(details.providerDispatched, true);
  assert.equal(
    classifyFailure({
      body: details.body,
      clientOutput: details.output,
      gatewayAttempted: details.gatewayAttempted,
      providerDispatched: details.providerDispatched,
      status: details.status,
    }),
    "provider_output_projection_failure",
  );
});

test("a native client process timeout is classified at the client boundary", () => {
  assert.equal(
    classifyFailure({
      clientOutput: "/managed/python timed out",
      gatewayAttempted: true,
      providerDispatched: false,
    }),
    "client_execution_failure",
  );
});

test("integration disposition accepts only assertions and precise documented compiled rejections", () => {
  assert.deepEqual(
    integrationDisposition({
      classification: "pass",
      evidence_level: "semantic_only",
    }),
    { green: true, outcome: "semantic_pass_reduced_evidence" },
  );
  const refusal = {
    client: "copilot-cli",
    classification: "sdk_ir_fidelity_failure",
    fidelity: "strict",
    protocol: "responses",
    provider_dispatched: false,
    scenario: "agent-tool-turn",
    slug: "aa/anthropic",
    target_kind: "gateway",
    target_runtime: "compiled",
    fidelity_header: "honoured",
    http_status: 422,
    reason: requestRepresentationRefusal(["$.reasoning.effort"]),
  } as const;
  const expected = { green: true, outcome: "expected_fidelity_rejection" };
  const failed = { green: false, outcome: "assertion_failure" };
  assert.deepEqual(
    integrationDisposition(refusal, [COPILOT_EFFORT_RULE]),
    expected,
  );
  for (const reason of [
    "HTTP 422: fidelity error at $.reasoning.effort",
    "Error code: 422 - fidelity error at $.reasoning.effort",
    'fidelity error at $.reasoning.effort {"error_status":422}',
    'HTTP 422: {"error":{"details":{"issues":[{"path":"$.reasoning.effort"}]}}}',
  ]) {
    for (const http_status of [undefined, null]) {
      assert.deepEqual(
        integrationDisposition({ ...refusal, http_status, reason }, [
          COPILOT_EFFORT_RULE,
        ]),
        expected,
      );
    }
  }
  for (const changed of [
    { http_status: undefined },
    { http_status: 400 },
    { fidelity: "best_effort" },
    { fidelity_header: "ignored" as const },
    { provider_dispatched: true },
    { target_kind: "worker" },
    { target_runtime: "legacy" },
    { protocol: "messages" },
    { scenario: "non-agent-one-shot" },
    { slug: "aa/openai-fast" },
    { reason: "HTTP 422: generic fidelity error" },
    { reason: "HTTP 422: fidelity error at $.reasoning.mode" },
    {
      reason:
        "HTTP 422: fidelity error at $.reasoning.effort, $.reasoning.mode",
    },
  ]) {
    assert.deepEqual(
      integrationDisposition({ ...refusal, ...changed }, [COPILOT_EFFORT_RULE]),
      failed,
      JSON.stringify(changed),
    );
  }
  for (const classification of [
    "cloudflare_edge_admission_failure",
    "gateway_model_discovery_failure",
    "gateway_state_or_persistence_failure",
    "provider_output_projection_failure",
    "provider_semantic_failure",
    "external_provider_transient",
  ]) {
    assert.deepEqual(
      integrationDisposition({ classification, reason: classification }),
      failed,
    );
  }
});

test("a compiled row is judged only by rules drawn from compiled evidence", () => {
  const rejection = {
    client: "claude-cli",
    classification: "sdk_ir_fidelity_failure",
    fidelity: "strict",
    protocol: "messages",
    provider_dispatched: false,
    reason:
      "HTTP 400 unsupported_request: provider.fidelity.openai.manual_thinking_mode",
    scenario: "agent-tool-turn",
    slug: "aa/openai-fast",
  };
  assert.deepEqual(integrationDisposition(rejection), {
    green: false,
    outcome: "assertion_failure",
  });
  assert.deepEqual(
    integrationDisposition({ ...rejection, target_runtime: "compiled" }),
    { green: false, outcome: "assertion_failure" },
  );
});
