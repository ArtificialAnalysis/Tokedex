import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CatalogueRuntime } from "@tokedex/provider-configuration/catalogue-file";
import type { SpendCall, SpendGuard } from "@tokedex/llm-replay";
import { ONE_SHOT_PROMPT } from "../config/markers.ts";
import { NON_AGENT_OUTPUT_TOKENS } from "../scenarios/bodies.ts";
import {
  captureBudgetCheck,
  type CaptureBudget,
} from "./capture-accounting.ts";
import { captureBody, validateSentParameters } from "./capture-parameters.ts";
import { COMPILED_NATIVE_WIRES } from "./providers.ts";
import { cappedCall, previewReservation } from "./spend-guard.ts";
import type { TargetOptions } from "../targets/types.ts";

export type CaptureSelection = {
  groupId: string;
  deploymentId: string;
  witness: { provider: string; model: string; dialect: string };
  atom: [string, string, string, unknown];
  budget: CaptureBudget;
};
export type CaptureBindingSelection = Omit<CaptureSelection, "budget">;

/**
 * No replacement Group, fallback, retry, or member selection. A Group that
 * also holds other hosts' members is served through its member-proof route,
 * which pins the one selected member to one attempt.
 */
export function bindCapture(
  compiled: CatalogueRuntime["compiled"],
  selection: CaptureBindingSelection,
) {
  const group = compiled.deploymentGroups.find(
    (entry) => entry.groupId === selection.groupId,
  );
  const deployment = compiled.deployments.find(
    (entry) => entry.deploymentId === selection.deploymentId,
  );
  const witness = selection.witness;
  const wire = COMPILED_NATIVE_WIRES[witness.dialect];
  if (
    !group ||
    !deployment ||
    !wire ||
    !group.enabled ||
    group.addressable === false ||
    group.discovery.listed !== true ||
    !group.publicModelId ||
    !deployment.enabled ||
    group.clientDialectId !== witness.dialect ||
    group.clientDialectId !== witness.dialect ||
    singleWireOperation(group).providerDialectId !== witness.dialect ||
    deployment.providerId !== witness.provider ||
    deployment.upstreamModelId !== witness.model ||
    !group.deploymentIds.includes(deployment.deploymentId) ||
    group.routing.fallbackRules.length !== 0 ||
    // No retry: at most one attempt per member.
    group.routing.maxTotalNativeAttempts > group.deploymentIds.length ||
    group.totalNativeAttemptCeiling > group.deploymentIds.length ||
    selection.atom[0] !== singleWireOperation(group).operationId ||
    selection.atom[1] !== singleWireOperation(group).nativeOperationId ||
    selection.atom[2] !== "basic-response" ||
    !deployment.operations.some(
      (operation) =>
        operation.operationId === singleWireOperation(group).operationId &&
        operation.nativeOperationId ===
          singleWireOperation(group).nativeOperationId &&
        operation.providerDialectId === witness.dialect,
    )
  )
    throw new Error(
      "capture requires the exact enabled public native Group/member with no fallback and one attempt",
    );
  if (Object.hasOwn(selection, "maxOutputTokens"))
    throw new Error("capture uses the maintained one-shot output budget");
  const model = group.publicModelId;
  const cap = NON_AGENT_OUTPUT_TOKENS;
  const body = captureBody(
    wire,
    wire === "generate-content"
      ? {
          contents: [{ role: "user", parts: [{ text: ONE_SHOT_PROMPT }] }],
          generationConfig: { maxOutputTokens: cap },
        }
      : wire === "responses"
        ? {
            model,
            input: ONE_SHOT_PROMPT,
            max_output_tokens: cap,
            stream: false,
          }
        : {
            model,
            messages: [{ role: "user", content: ONE_SHOT_PROMPT }],
            [wire === "messages" ? "max_tokens" : "max_completion_tokens"]: cap,
            stream: false,
          },
    selection.atom[3],
  );
  const path =
    wire === "generate-content"
      ? `/v1/models/${encodeURIComponent(model)}:generateContent`
      : wire === "messages"
        ? "/v1/messages"
        : wire === "responses"
          ? "/v1/responses"
          : "/v1/chat/completions";
  const memberProof = {
    groupId: group.groupId,
    deploymentId: deployment.deploymentId,
    dialect: witness.dialect,
  };
  return { group, deployment, wire, path, body, memberProof };
}

export type CaptureExchange = {
  provider: string;
  wire: string;
  requestModel: string | undefined;
  host: string;
  path: string;
  body: Record<string, unknown>;
};

/** Each gate is single-use even when the first call is refused. */
export function captureForwardGate(
  selection: CaptureBindingSelection,
  wire: string,
  expected?: CaptureExchange,
  requireRoute = false,
) {
  let attempts = 0;
  let observed: CaptureExchange | undefined;
  const routes: {
    deploymentId: string | undefined;
    requestId: string;
    attempt: number;
    routeIndex: number;
  }[] = [];
  const observe: NonNullable<TargetOptions["captureObserver"]> = (event) => {
    if (event.stage === "route-select")
      routes.push({
        deploymentId: event.route.deploymentId,
        requestId: event.requestId,
        attempt: event.attempt,
        routeIndex: event.routeIndex,
      });
  };
  const routeMatches = () =>
    !requireRoute ||
    (routes.length === 1 &&
      routes[0].deploymentId === selection.deploymentId &&
      !!routes[0].requestId &&
      routes[0].attempt === 0 &&
      routes[0].routeIndex === 0);
  return {
    observe,
    check(exchange: CaptureExchange) {
      if (++attempts !== 1) return { refuse: "capture-second-forward" };
      if (!routeMatches()) return { refuse: "capture-route-selection-drift" };
      if (
        exchange.provider !== selection.witness.provider ||
        exchange.wire !== wire ||
        exchange.requestModel !== selection.witness.model ||
        (expected && !isDeepStrictEqual(exchange, expected))
      )
        return { refuse: "capture-binding-drift" };
      try {
        validateSentParameters(wire, exchange.body, selection.atom[3]);
      } catch {
        return { refuse: "capture-parameter-drift" };
      }
      observed = structuredClone(exchange);
      return undefined;
    },
    result() {
      if (attempts !== 1 || !observed || !routeMatches())
        throw new Error(
          "capture did not produce exactly one bound provider request",
        );
      return observed;
    },
  };
}

export function captureReservation(
  selection: CaptureSelection,
  call: SpendCall,
  prices?: Parameters<typeof previewReservation>[1],
) {
  const reservation = nativeReservation(call, prices);
  captureBudgetCheck(selection.budget, call.provider, reservation.holdUsd);
  return reservation;
}

export function nativeReservation(
  call: SpendCall,
  prices?: Parameters<typeof previewReservation>[1],
) {
  const reservation = previewReservation(call, prices);
  if (
    reservation.injectedCap ||
    cappedCall(call).cap !== NON_AGENT_OUTPUT_TOKENS
  )
    throw new Error("capture native encoder lost the explicit output cap");
  return {
    ...reservation,
    sha256: createHash("sha256")
      .update(JSON.stringify(reservation.body))
      .digest("hex"),
  };
}

/** A bound live reservation cannot drift from the closed-loopback plan. */
export function boundCaptureSpend(
  expected: SpendCall,
  spend: SpendGuard,
): SpendGuard {
  let used = false;
  return {
    async reserve(call) {
      if (used) return { refused: "capture-second-reservation" };
      used = true;
      if (!isDeepStrictEqual(call, expected))
        return { refused: "capture-reservation-drift" };
      return spend.reserve(call);
    },
  };
}
