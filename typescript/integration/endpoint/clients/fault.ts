import { randomUUID } from "node:crypto";

import { endpointUrl, textFrom } from "../scenarios/bodies.ts";
import {
  faultMarker,
  faultRequestBody,
  judgeFaultCell,
  streamCompleted,
} from "../scenarios/fault.ts";
import { routeEvidence } from "../scenarios/route-evidence.ts";
import type { FaultCell } from "../matrix/fault-cells.ts";
import type { FaultBudget, FaultLedger } from "../scenarios/fault.ts";

const ROUTE_HEADERS = Object.freeze([
  "x-tokedex-deployment",
  "x-tokedex-fidelity-policy",
  "x-tokedex-fidelity-v1",
  "x-tokedex-local-provider",
  "x-tokedex-model",
  "x-tokedex-provider",
  "x-tokedex-strategy",
]);

/**
 * Send one fault cell's request, then read what the replay double saw for
 * it. Each execution gets its own nonce, so a rerun never inherits an
 * earlier attempt's ledger.
 */
async function sendFaultRequest({
  cell,
  requestModel,
  baseUrl,
  requestHeaders,
  ledgerOrigin,
  budget,
  signal = undefined,
}: {
  cell: FaultCell;
  requestModel: string;
  baseUrl: string;
  requestHeaders: Record<string, string>;
  ledgerOrigin: string;
  budget: FaultBudget;
  signal?: AbortSignal;
}) {
  const nonce = randomUUID();
  const stream = cell.fault === "mid-stream-reset";
  let status = 0;
  let body = "";
  let headers: Record<string, string> = {};
  try {
    const response = await fetch(endpointUrl(baseUrl, cell.protocol), {
      body: JSON.stringify(
        faultRequestBody(
          cell.protocol,
          requestModel,
          faultMarker(cell.fault, budget.memberAttempts, nonce),
          stream,
        ),
      ),
      headers: {
        ...requestHeaders,
        ...(cell.protocol === "messages"
          ? { "anthropic-version": "2023-06-01" }
          : {}),
        "content-type": "application/json",
        "x-tokedex-fidelity-policy": cell.fidelity,
      },
      method: "POST",
      ...(signal === undefined ? {} : { signal }),
    });
    status = response.status;
    headers = Object.fromEntries(
      ROUTE_HEADERS.flatMap((name) => {
        const value = response.headers.get(name);
        return value === null ? [] : [[name, value]];
      }),
    );
    try {
      body = await response.text();
    } catch {
      // A reset after commitment ends the body early; what arrived stays.
    }
  } catch {
    // No answer at all: status 0 fails every cell that expects one.
  }
  let text = body;
  let completed = false;
  if (stream) {
    completed = status === 200 && streamCompleted(cell.protocol, body);
  } else if (status === 200) {
    try {
      text = textFrom(cell.protocol, JSON.parse(body));
      completed = true;
    } catch {
      completed = false;
    }
  }
  const route = routeEvidence({ headers, responseText: body, status });
  const ledger = await fetch(`${ledgerOrigin}/_ledger/${nonce}`).then(
    async (response) => (await response.json()) as FaultLedger | null,
    () => null,
  );
  return {
    ledger,
    route,
    status,
    observation: { completed, deployment: route.deployment, status, text },
  };
}

async function executeFaultCell(
  options: Parameters<typeof sendFaultRequest>[0],
) {
  const result = await sendFaultRequest(options);
  const verdict = judgeFaultCell({
    budget: options.budget,
    fault: options.cell.fault,
    ledger: result.ledger ?? undefined,
    observation: result.observation,
  });
  return { ...result, verdict };
}

export { executeFaultCell };
