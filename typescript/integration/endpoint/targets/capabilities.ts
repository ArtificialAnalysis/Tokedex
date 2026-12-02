import { EndpointIntegrationError } from "../errors.ts";
import type { TargetKind } from "./types.ts";

/** Public gateway variants and their existing local policy identities. */
const TARGET_KINDS = Object.freeze([
  "worker",
  "gateway",
  "gateway-compiled",
  "worker-compiled",
  "compiled-client",
]);
const DEFAULT_TARGET_KIND = "gateway";

/**
 * Gateway variant facts used by preflight and local fixture composition. Authentication
 * envelopes, discovery schemas, and local-provider headers differ by gateway variant.
 * Worker capabilities discovery is public; Node gateways do not expose that route.
 * All targets execute compiled authority: it selects each upstream protocol,
 * deployment identity, and attempt budget. Cell dispositions use the same
 * compiled contracts, with existing gateway-variant-specific policy records selected by
 * policyTargetKind.
 */
const TARGET_CAPABILITIES = Object.freeze({
  worker: Object.freeze({
    unauthenticated: Object.freeze({ status: 401, code: "invalid_api_key" }),
    malformedBearer: Object.freeze({
      hosted: Object.freeze({ status: 401, code: "invalid_api_key" }),
      local: Object.freeze({ status: 403, code: "permission_denied" }),
    }),
    localProviderHeader: true,
    modelsAuth: "bearer",
    capabilitiesAuth: "public",
    runtime: "compiled",
    discovery: "managed",
    matrix: true,
    faultEvidence: "deployment-tag",
  }),
  gateway: Object.freeze({
    unauthenticated: Object.freeze({
      status: 401,
      code: "invalid_api_key",
    }),
    malformedBearer: Object.freeze({
      hosted: Object.freeze({ status: 401, code: "invalid_api_key" }),
      local: Object.freeze({ status: 401, code: "invalid_api_key" }),
    }),
    localProviderHeader: false,
    modelsAuth: "bearer",
    runtime: "compiled",
    discovery: "compiled",
    matrix: true,
    faultEvidence: "deployment-tag",
  }),
  "gateway-compiled": Object.freeze({
    unauthenticated: Object.freeze({
      status: 401,
      code: "invalid_api_key",
    }),
    malformedBearer: Object.freeze({
      hosted: Object.freeze({ status: 401, code: "invalid_api_key" }),
      local: Object.freeze({ status: 401, code: "invalid_api_key" }),
    }),
    localProviderHeader: false,
    modelsAuth: "bearer",
    runtime: "compiled",
    discovery: "compiled",
    matrix: true,
    faultEvidence: "deployment-tag",
  }),
  "worker-compiled": Object.freeze({
    unauthenticated: Object.freeze({ status: 401, code: "invalid_api_key" }),
    malformedBearer: Object.freeze({
      hosted: Object.freeze({ status: 401, code: "invalid_api_key" }),
      local: Object.freeze({ status: 403, code: "permission_denied" }),
    }),
    localProviderHeader: true,
    modelsAuth: "bearer",
    capabilitiesAuth: "public",
    runtime: "compiled",
    discovery: "managed",
    matrix: true,
    faultEvidence: "deployment-tag",
  }),
  // This is not a generic router-matrix target: it intentionally exposes only
  // the two native client contracts under a synthetic restricted virtual key.
  // Its driver is selected directly by the compiled-client compatibility QA.
  "compiled-client": Object.freeze({
    openaiWire: "responses",
    canonicalOpenAIResponses: true,
    unauthenticated: Object.freeze({ status: 401, code: "Unauthorized" }),
    malformedBearer: Object.freeze({
      hosted: Object.freeze({ status: 401, code: "Unauthorized" }),
      local: Object.freeze({ status: 401, code: "Unauthorized" }),
    }),
    localProviderHeader: false,
    modelsAuth: "bearer",
    capabilitiesAuth: "bearer",
    runtime: "compiled",
    discovery: "compiled",
    matrix: false,
    faultEvidence: "attempt-order",
  }),
});

/** Public targets share their gateway variant's existing compiled policy. */
function policyTargetKind(targetKind: string, runtime = "compiled") {
  if (runtime !== "compiled") return targetKind;
  if (targetKind === "worker") return "worker-compiled";
  if (targetKind === "gateway") return "gateway-compiled";
  return targetKind;
}

function assertTargetKind(kind: string): TargetKind {
  if (!TARGET_KINDS.includes(kind)) {
    throw new EndpointIntegrationError(
      `unknown target kind ${kind}; expected one of ${TARGET_KINDS.join(", ")}`,
    );
  }
  return kind as TargetKind;
}

const MATRIX_TARGET_KINDS = Object.freeze(
  TARGET_KINDS.filter((kind) => TARGET_CAPABILITIES[kind as TargetKind].matrix),
);

function assertMatrixTargetKind(kind: string): TargetKind {
  const validated = assertTargetKind(kind);
  if (!TARGET_CAPABILITIES[validated].matrix) {
    throw new EndpointIntegrationError(
      `the ${kind} target serves the compiled coding-review path, not the endpoint matrix; expected one of ${MATRIX_TARGET_KINDS.join(", ")}`,
    );
  }
  return validated;
}

/** The target named by AA_ROUTER_INTEGRATION_TARGET_KIND, defaulting to the gateway. */
function targetKindFromEnvironment(environment = process.env) {
  const configured = environment.AA_ROUTER_INTEGRATION_TARGET_KIND?.trim();
  if (!configured) return DEFAULT_TARGET_KIND;
  return assertTargetKind(configured);
}

export {
  DEFAULT_TARGET_KIND,
  MATRIX_TARGET_KINDS,
  TARGET_CAPABILITIES,
  TARGET_KINDS,
  assertMatrixTargetKind,
  assertTargetKind,
  targetKindFromEnvironment,
  policyTargetKind,
};
