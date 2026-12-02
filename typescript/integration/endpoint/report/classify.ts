const RESULT_CLASSIFICATIONS = Object.freeze([
  "pass",
  "coverage_debt",
  "client_interface_unsupported",
  "client_compaction_unavailable",
  "client_prerequisite_failure",
  "protocol_continuation_unsupported",
  "cloudflare_edge_admission_failure",
  "gateway_model_discovery_failure",
  "gateway_rate_limit",
  "gateway_admission_failure",
  "sdk_ir_fidelity_failure",
  "routing_or_affinity_failure",
  "gateway_state_or_persistence_failure",
  "provider_request_failure",
  "provider_semantic_failure",
  "provider_output_projection_failure",
  "client_execution_failure",
  "external_rate_limit",
  "external_provider_transient",
  "harness_failure",
  "inconclusive",
]);

import {
  REQUEST_REPRESENTATION_REFUSAL,
  RESPONSE_REPRESENTATION_REFUSAL,
} from "@tokedex/engine";

import { MatrixError } from "../errors.ts";
import { routeEvidence } from "../scenarios/route-evidence.ts";
import {
  isExpectedClientLimitation,
  isExpectedModelLimitation,
  isExpectedFidelityRejection,
  isExpectedPublicContractRejection,
} from "../matrix/expected-errors.ts";
import type { DispositionRow } from "./types.ts";
function integrationSupportability(classification: string, reason: string) {
  const owners: Record<string, string> = {
    coverage_debt: "recording_evidence",
    client_compaction_unavailable: "client",
    client_prerequisite_failure: "client",
    client_execution_failure: "client",
    client_interface_unsupported: "client",
    cloudflare_edge_admission_failure: "cloudflare_edge",
    external_provider_transient: "upstream_provider",
    external_rate_limit: "upstream_provider",
    gateway_admission_failure: "gateway",
    gateway_model_discovery_failure: "gateway_model_discovery",
    gateway_rate_limit: "gateway_rate_limit",
    gateway_state_or_persistence_failure: "gateway_state",
    inconclusive: "unknown",
    protocol_continuation_unsupported: "public_protocol",
    provider_output_projection_failure: "sdk_projection",
    provider_request_failure: "provider_or_sdk",
    provider_semantic_failure: "provider_semantics",
    routing_or_affinity_failure: "gateway_routing",
    sdk_ir_fidelity_failure: "sdk_ir",
  };
  return {
    confidence: "high",
    eventually_supportable: ![
      "client_interface_unsupported",
      "protocol_continuation_unsupported",
    ].includes(classification),
    observed_reason: reason.slice(-500),
    owner: owners[classification] ?? "unknown",
    required_change: "make the endpoint integration assertion pass",
    semantics: "integration_assertion",
  };
}

/**
 * The outcomes of a cell its provider served: a pass, at either evidence
 * level. Everything that counts served cells reads this one set.
 */
const SERVED_OUTCOMES: ReadonlySet<string> = new Set([
  "semantic_pass",
  "semantic_pass_reduced_evidence",
]);

/**
 * A served compaction cell whose client reported, as a rule names exactly,
 * that it never compacted. Green, but not a pass: nothing counts it as one.
 */
const EXPECTED_CLIENT_LIMITATION = "expected_client_limitation";

/**
 * A served cell the router relayed unchanged, where the client failed on the
 * model's answer exactly as a rule names. Green, but not a pass: nothing
 * counts it as one.
 */
const EXPECTED_MODEL_LIMITATION = "expected_model_limitation";

/**
 * A compiled refusal an approved parity exception names exactly. It lands in
 * the cell's family but is never green.
 */
const APPROVED_PARITY_EXCEPTION = "approved_parity_exception";

/** Whether a disposition lands in its family: green, or an approved exception. */
function dispositionAccepted(
  disposition: { green: boolean; outcome: string },
  family: ReadonlySet<string>,
) {
  return (
    family.has(disposition.outcome) &&
    (disposition.green || disposition.outcome === APPROVED_PARITY_EXCEPTION)
  );
}

const PRE_DISPATCH_REJECTIONS: ReadonlySet<string> = new Set([
  "expected_fidelity_rejection",
  "expected_public_contract_rejection",
]);

/**
 * Whether a failed attempt reached the provider, as its row records it. On a
 * compiled row only the gateway's phase wording rules a refusal pre-dispatch.
 * Legacy rows keep the output inference in `errorDetails`, deliberately: its
 * known error reads a response-side refusal as pre-dispatch, which inflates
 * legacy-green and so makes the compiled parity bar stricter, not looser.
 */
function failureProviderDispatch(
  runtime: string | undefined,
  details: ReturnType<typeof errorDetails>,
): boolean | "unknown" {
  if (runtime !== "compiled") return details.providerDispatched;
  // Only the client's own refusal proves the gateway was never reached; a
  // missing gateway signal does not (a reset after dispatch leaves none).
  if (details.clientRejectedBeforeGateway) return false;
  const text = `${details.body ?? ""}\n${details.output}`;
  if (text.includes(RESPONSE_REPRESENTATION_REFUSAL)) return true;
  if (text.includes(REQUEST_REPRESENTATION_REFUSAL)) return false;
  return details.dispatchObserved ? true : "unknown";
}

/**
 * Where a failed attempt stopped, as its row records it. A legacy row's
 * dispatch is always a boolean, so its boundary is unchanged.
 */
function failureBoundary(
  details: ReturnType<typeof errorDetails>,
  dispatched: boolean | "unknown",
) {
  if (dispatched === "unknown") return "dispatch_unknown";
  if (!details.gatewayAttempted) return "client_pre_dispatch";
  return dispatched ? "after_provider_dispatch" : "gateway_or_edge";
}

/**
 * Whether the provider may have answered: anything but a positive
 * pre-dispatch finding, unless a 2xx says it did.
 */
function providerMayHaveAnswered(row: DispositionRow) {
  const status = Number(row.http_status);
  return (
    row.provider_dispatched !== false ||
    (Number.isInteger(status) && status >= 200 && status < 300)
  );
}

/**
 * The row as the target that served it: its own `target_kind`, or, for a
 * row recorded before rows named their target, the target of the run that
 * holds it. Without it a target-scoped rule would not match such a row.
 */
function withRunTarget<T extends DispositionRow>(row: T, runTarget: string): T {
  return row.target_kind === undefined
    ? { ...row, target_kind: runTarget }
    : row;
}

function integrationDisposition(
  row: DispositionRow,
  rules?: Parameters<typeof isExpectedFidelityRejection>[1],
) {
  if (row.classification === "coverage_debt")
    return { green: false, outcome: "coverage_debt" };
  const disposition = cellDisposition(row, rules);
  // A compiled cell a replay answered from another model's recording proves
  // transport only, whatever its own verdict, so it is never green (a pass
  // always reached the provider). Only a refusal known to precede dispatch
  // never met a recording and keeps its own outcome. A legacy row records
  // its fallbacks for the report and parity only: the runtime is being
  // retired, and its dispositions stay as they were.
  if (
    row.target_runtime === "compiled" &&
    Array.isArray(row.replay_fallback) &&
    row.replay_fallback.length > 0 &&
    providerMayHaveAnswered(row) &&
    !PRE_DISPATCH_REJECTIONS.has(disposition.outcome)
  ) {
    return { green: false, outcome: "replay_fallback" };
  }
  return disposition;
}

function cellDisposition(
  row: DispositionRow,
  rules?: Parameters<typeof isExpectedFidelityRejection>[1],
) {
  if (row.parity_exception?.matched === true) {
    return { green: false, outcome: APPROVED_PARITY_EXCEPTION };
  }
  // A fallback the double cannot tell from a retry proves no failover, so
  // nothing that counts green rows may count it.
  if (row.evidence_level === "member-unproven") {
    return { green: false, outcome: "failover_unproven" };
  }
  if (row.classification === "pass") {
    return {
      green: true,
      outcome:
        row.evidence_level === "semantic_only"
          ? "semantic_pass_reduced_evidence"
          : "semantic_pass",
    };
  }
  if (
    row.evidence_kind === "pinned_client_capability_audit" &&
    [
      "client_interface_unsupported",
      "protocol_continuation_unsupported",
    ].includes(row.classification)
  ) {
    return { green: true, outcome: "expected_static_limitation" };
  }
  if (row.evidence_kind === "expected_target_limitation") {
    return { green: true, outcome: "expected_target_limitation" };
  }
  if (isExpectedClientLimitation(row, rules)) {
    return { green: true, outcome: EXPECTED_CLIENT_LIMITATION };
  }
  if (isExpectedModelLimitation(row, rules)) {
    return { green: true, outcome: EXPECTED_MODEL_LIMITATION };
  }
  if (
    row.classification === "sdk_ir_fidelity_failure" &&
    row.provider_dispatched === false &&
    isExpectedFidelityRejection(row, rules)
  ) {
    return { green: true, outcome: "expected_fidelity_rejection" };
  }
  // A public reason is named only at admission. Its wording may mention the
  // fidelity header, which reads as a fidelity refusal, so either class counts.
  if (
    (row.classification === "gateway_admission_failure" ||
      row.classification === "sdk_ir_fidelity_failure") &&
    row.provider_dispatched !== true &&
    isExpectedPublicContractRejection(row, rules)
  ) {
    return { green: true, outcome: "expected_public_contract_rejection" };
  }
  return { green: false, outcome: "assertion_failure" };
}

function errorDetails(error: unknown) {
  const details = error instanceof MatrixError ? error.details : {};
  const classification = details.classification;
  const response = details.response;
  const output =
    details.clientOutput ??
    (error instanceof Error ? error.message : String(error));
  const outputStatusMatch = output.match(
    /(?:(?:unexpected status|API Error:|Error code:|HTTP)\s*(\d{3})(?!\d)|["']?(?:statusCode|error_status|api_error_status)["']?\s*:\s*(\d{3})(?!\d)|["']?error["']?\s*:\s*\\?["'](\d{3})(?!\d))/iu,
  );
  const outputStatus = outputStatusMatch
    ?.slice(1)
    .find((value) => value !== undefined);
  // Copilot emits the gateway's HTTP result inside a `modelCall` event rather
  // than as its own top-level error envelope. This is deliberately narrower
  // than accepting an arbitrary nested `status`: transcript metadata must not
  // become transport evidence.
  const modelCallStatus = output.match(
    /["']modelCall["']\s*:\s*\{[^{}]*?["']status["']\s*:\s*(\d{3})(?!\d)/iu,
  )?.[1];
  let rootEnvelopeStatus;
  try {
    const parsed = JSON.parse(output);
    const candidate = parsed?.status;
    const numericStatus =
      candidate === null || candidate === "" || typeof candidate === "boolean"
        ? undefined
        : Number(candidate);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "error" in parsed &&
      typeof numericStatus === "number" &&
      Number.isInteger(numericStatus) &&
      numericStatus >= 100 &&
      numericStatus <= 599
    ) {
      rootEnvelopeStatus = numericStatus;
    }
  } catch {}
  const status =
    response?.status ??
    (outputStatus === undefined
      ? modelCallStatus === undefined
        ? rootEnvelopeStatus
        : Number(modelCallStatus)
      : Number(outputStatus));
  const clientRejectedBeforeGateway =
    /Prompt is too long/iu.test(output) &&
    /["']?input_tokens["']?\s*:\s*0/iu.test(output);
  const gatewayRejectedBeforeDispatch =
    /each tool must be an object with type \\?["']function\\?["']/iu.test(
      output,
    );
  const authoritativeProviderDispatch =
    details.providerDispatched === true ||
    Boolean(response && routeEvidence(response).provider);
  // Both legacy projection and current admission paths make the same
  // pre-dispatch promise. Recognize the complete fixed envelope before the
  // provider-name heuristic below, otherwise a safe `provider.fidelity.*`
  // reason is misreported as an upstream dispatch. An observed route or
  // explicit dispatch flag is authoritative, however: provider output can
  // legitimately contain the same safe wording.
  const sdkRejectedBeforeDispatch =
    !authoritativeProviderDispatch &&
    (/request cannot be represented by any configured provider profile/iu.test(
      output,
    ) ||
      (status === 400 &&
        /request cannot be served faithfully by any configured provider profile/iu.test(
          output,
        )));
  // ToolResult is matched as a whole, cased word: Copilot's request
  // fingerprint carries "toolResultMessageCount" on every error, dispatched
  // or not.
  const heuristicProviderDispatch =
    /x-tokedex-provider|provider_error|upstream|tool calls\s+│\s+[1-9]/iu.test(
      output,
    ) || /\bToolResult\b/u.test(output);
  const admissionRejectedBeforeDispatch =
    !authoritativeProviderDispatch &&
    ([401, 403].some((candidate) => candidate === status) ||
      /authorization data is invalid|authorization_unavailable/iu.test(output));
  const providerDispatched =
    !clientRejectedBeforeGateway &&
    !gatewayRejectedBeforeDispatch &&
    !sdkRejectedBeforeDispatch &&
    !admissionRejectedBeforeDispatch &&
    (authoritativeProviderDispatch || heuristicProviderDispatch);
  const gatewayAttempted =
    !clientRejectedBeforeGateway &&
    (gatewayRejectedBeforeDispatch ||
      sdkRejectedBeforeDispatch ||
      details.gatewayAttempted === true ||
      response !== undefined ||
      status !== undefined ||
      /gateway|worker|provider|request|cf-ray|error code:\s*\d{3,4}/iu.test(
        output,
      ));
  const body = response?.responseText;
  return {
    ...(classification === undefined ? {} : { classification }),
    output,
    providerDispatched,
    dispatchObserved: authoritativeProviderDispatch,
    clientRejectedBeforeGateway,
    clientCompactions: details.clientCompactions,
    clientSeed: details.clientSeed,
    gatewayAttempted,
    status,
    body,
    route: response ? routeEvidence(response) : undefined,
  };
}

function boundedFailureReason(output: string, limit = 32_000) {
  const errorLines = output
    .split(/\r?\n/u)
    .filter((line) => /["']?(?:error|message)["']?\s*:/iu.test(line));
  const evidence = errorLines.length > 0 ? errorLines.join("\n") : output;
  return evidence.slice(-limit);
}

export {
  APPROVED_PARITY_EXCEPTION,
  EXPECTED_CLIENT_LIMITATION,
  EXPECTED_MODEL_LIMITATION,
  SERVED_OUTCOMES,
  RESULT_CLASSIFICATIONS,
  dispositionAccepted,
  boundedFailureReason,
  errorDetails,
  failureBoundary,
  failureProviderDispatch,
  integrationDisposition,
  integrationSupportability,
  withRunTarget,
};
