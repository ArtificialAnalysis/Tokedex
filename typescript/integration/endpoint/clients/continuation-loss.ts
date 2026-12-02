import assert from "node:assert/strict";
import { assertLiveResponse } from "./curl.ts";

import { ONE_SHOT_MARKER } from "../config/markers.ts";
import type { ContinuationLossCell } from "../matrix/continuation-loss-cells.ts";
import { continuationLossBody } from "../scenarios/continuation-loss.ts";
import { endpointUrl, textFrom } from "../scenarios/bodies.ts";
import { routeEvidence } from "../scenarios/route-evidence.ts";
import type {
  ContinuationLookupObservation,
  ContinuationPhase,
} from "../targets/continuation-loss-control.ts";
import { readProviderExchanges } from "../run/model-group-admissions.ts";

export const PLAIN_SIGNATURE_LOSS_MESSAGE =
  "request cannot be represented by this deployment without losing required state: $.input[1].providerState";

export type ContinuationCustody = "durable" | "embedded";

function assertContinuationRefusal(
  response: { status: number; responseText: string },
  providerCalls: number,
  message: string,
) {
  assert.equal(response.status, 422, response.responseText);
  const payload = JSON.parse(response.responseText);
  assert.equal(payload.error?.code, "unsupported", response.responseText);
  assert.equal(payload.error?.message, message, response.responseText);
  assert.equal(
    providerCalls,
    0,
    "required continuation refusal dispatched a provider",
  );
}

export function assertPlainSignatureLoss(
  response: { status: number; responseText: string },
  providerCalls: number,
) {
  assertContinuationRefusal(
    response,
    providerCalls,
    PLAIN_SIGNATURE_LOSS_MESSAGE,
  );
}

function expectedLossMechanism(
  cell: ContinuationLossCell,
  custody: ContinuationCustody,
): ContinuationPhase["mechanism"] {
  return cell.loss === "restart"
    ? custody === "durable"
      ? "durable-retained"
      : "embedded-restarted"
    : cell.loss === "delayed"
      ? "expired"
      : cell.loss === "config-change"
        ? "revision-replaced"
        : "model-namespace-changed";
}

export function assertContinuationLossLookup(
  cell: ContinuationLossCell,
  custody: ContinuationCustody,
  prepared: ContinuationPhase,
  changed: ContinuationPhase,
  lookup: ContinuationLookupObservation,
) {
  assert.equal(
    changed.mechanism,
    expectedLossMechanism(cell, custody),
    "loss mechanism does not match custody and requested mode",
  );
  const durable = cell.loss === "restart" && custody === "durable";
  assert.equal(
    lookup.ownerKey,
    changed.seedOwnerKey,
    "follow-up lookup changed the issued lease owner",
  );
  assert.equal(
    lookup.hits,
    durable ? 1 : 0,
    "actual HTTP continuation lookup did not observe the stated loss mechanism",
  );
  let expectedNamespace = prepared.seedPublicModelGroup;
  if (cell.loss === "config-change") {
    const parts = expectedNamespace.split("\0");
    assert.ok(
      parts[0] === "compiled" || parts[0] === "compiled-model-group",
      "issued lease namespace has no compiled revision component",
    );
    assert.equal(parts[1], prepared.priorRevision);
    parts[1] = changed.currentRevision;
    expectedNamespace = parts.join("\0");
  }
  assert.equal(
    lookup.publicModelGroup,
    expectedNamespace,
    "follow-up lookup addressed a different exact continuation namespace",
  );
  if (cell.loss === "config-change" || cell.loss === "model-switch") {
    assert.notEqual(lookup.publicModelGroup, changed.seedPublicModelGroup);
  } else {
    assert.equal(lookup.publicModelGroup, changed.seedPublicModelGroup);
  }
}

export async function executeContinuationLossCell({
  cell,
  baseUrl,
  controlUrl,
  exchangeOrigin,
  requestHeaders,
  deployments,
  custody,
  fidelityEcho,
  allowLocalProvider,
  chatEffort,
}: {
  cell: ContinuationLossCell;
  baseUrl: string;
  controlUrl: string;
  exchangeOrigin: string;
  requestHeaders: Record<string, string>;
  deployments: ReadonlySet<string>;
  custody: ContinuationCustody;
  fidelityEcho: (deployment: string | undefined) => string | undefined;
  allowLocalProvider?: boolean;
  chatEffort?: "none";
}) {
  const control = async <T>(
    phase: "prepare" | "inspect-present" | "transition" | "inspect" | "cancel",
  ): Promise<T> => {
    const response = await fetch(controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ phase, cellId: cell.id }),
    });
    assert.equal(
      response.status,
      200,
      `continuation ${phase}: ${await response.clone().text()}`,
    );
    return response.json() as Promise<T>;
  };
  const send = async (callId: string, fidelity: string, state?: "thinking") => {
    const response = await fetch(endpointUrl(baseUrl, cell.protocol), {
      method: "POST",
      headers: {
        ...requestHeaders,
        "content-type": "application/json",
        "x-tokedex-fidelity-policy": fidelity,
        ...(cell.protocol === "messages"
          ? { "anthropic-version": "2023-06-01" }
          : {}),
      },
      body: JSON.stringify(
        continuationLossBody(
          cell.protocol,
          cell.slug,
          callId,
          state,
          chatEffort,
        ),
      ),
    });
    const responseText = await response.text();
    const headers = Object.fromEntries(response.headers);
    return {
      status: response.status,
      responseText,
      headers,
      route: routeEvidence({ status: response.status, headers, responseText }),
    };
  };
  try {
    const prepared = await control<ContinuationPhase>("prepare");
    assert.equal(prepared.mechanism, "seed");
    assert.equal(prepared.originalLeaseHits, 1);
    assert.equal(prepared.seedCalls, 1);
    const controlBefore = await readProviderExchanges(exchangeOrigin);
    assert.ok(
      controlBefore,
      "continuation scope requires the actual provider exchange ledger",
    );
    const present = await send(prepared.callId, "best_effort");
    const controlAfter = await readProviderExchanges(exchangeOrigin);
    assert.ok(controlAfter);
    const controlProviderCalls = controlAfter.length - controlBefore.length;
    assert.equal(
      controlProviderCalls,
      1,
      "present-lease control must dispatch exactly once",
    );
    assert.equal(
      present.status,
      200,
      `present-lease control: ${present.responseText}`,
    );
    assert.equal(
      present.route.deployment,
      prepared.seedDeployment,
      "present lease did not pin the seeded non-default member",
    );
    assert.ok(
      textFrom(cell.protocol, JSON.parse(present.responseText)).includes(
        ONE_SHOT_MARKER,
      ),
      "present control produced no ordinary answer",
    );
    const presentLookup =
      await control<ContinuationLookupObservation>("inspect-present");
    assert.deepEqual(
      presentLookup,
      {
        ownerKey: prepared.seedOwnerKey,
        publicModelGroup: prepared.seedPublicModelGroup,
        hits: 1,
      },
      "present HTTP did not resolve the exact issued owner/namespace lease",
    );
    const changed = await control<ContinuationPhase>("transition");
    assert.equal(
      changed.seedOwnerKey,
      prepared.seedOwnerKey,
      "loss transition changed the authenticated lease owner",
    );
    assert.equal(
      changed.mechanism,
      expectedLossMechanism(cell, custody),
      "loss mechanism does not match custody and requested mode",
    );
    assert.equal(changed.seedCalls, 1);
    assert.notEqual(
      changed.callId,
      prepared.callId,
      "loss phase reused a consumed control lease",
    );
    if (cell.loss === "config-change")
      assert.notEqual(changed.currentRevision, changed.priorRevision);
    if (cell.loss === "model-switch")
      assert.notEqual(changed.seedModel, cell.slug);
    if (cell.loss === "restart")
      assert.equal(changed.instanceAfter, changed.instanceBefore + 1);
    const durable = cell.loss === "restart" && custody === "durable";
    const before = await readProviderExchanges(exchangeOrigin);
    assert.ok(
      before,
      "continuation scope requires the actual provider exchange ledger",
    );
    const answer = await send(changed.callId, cell.fidelity, cell.state);
    const after = await readProviderExchanges(exchangeOrigin);
    assert.ok(after);
    const providerCalls = after.length - before.length;
    let lookup: ContinuationLookupObservation;
    try {
      lookup = await control<ContinuationLookupObservation>("inspect");
    } catch (error) {
      throw new Error(
        `follow-up HTTP ${answer.status}: ${answer.responseText}; route ${JSON.stringify(answer.route)}; ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    assertContinuationLossLookup(cell, custody, prepared, changed, lookup);
    const refusal =
      cell.slug === "google/gemini-3.8-flash" &&
      cell.fidelity === "strict" &&
      !durable;
    if (refusal) {
      assert.equal(answer.status, 422, answer.responseText);
      assertPlainSignatureLoss(answer, providerCalls);
      assert.equal(
        providerCalls,
        0,
        "required continuation refusal dispatched a provider",
      );
    } else {
      assert.equal(answer.status, 200, answer.responseText);
      assert.ok(
        textFrom(cell.protocol, JSON.parse(answer.responseText)).includes(
          ONE_SHOT_MARKER,
        ),
        "loss phase produced no ordinary answer",
      );
      assert.equal(
        providerCalls,
        1,
        "one plain tool follow-up must dispatch exactly once",
      );
      assertLiveResponse(answer, cell, {
        fidelityEcho,
        allowLocalProvider: allowLocalProvider === true,
      });
      assert.ok(
        answer.route.deployment !== undefined &&
          deployments.has(answer.route.deployment),
        "follow-up serving deployment is outside the current compiled root",
      );
      assert.ok(
        answer.route.provider && answer.route.provider_model,
        "follow-up omitted actual provider identity",
      );
      if (durable)
        assert.equal(
          answer.route.deployment,
          changed.seedDeployment,
          "restart lost its durable pin",
        );
    }
    return {
      prepared,
      changed,
      lookup,
      presentLookup,
      presentRoute: present.route,
      route: answer.route,
      status: answer.status,
      providerCalls,
      controlProviderCalls,
      refusal,
      refusalClassification: "sdk_ir_fidelity_failure" as const,
      reason: refusal
        ? answer.responseText
        : `served client-owned trailing tool result after ${changed.mechanism}`,
    };
  } catch (error) {
    try {
      await control("cancel");
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `${error instanceof Error ? error.message : String(error)}; continuation fixture cleanup failed`,
        { cause: error },
      );
    }
    throw error;
  }
}
