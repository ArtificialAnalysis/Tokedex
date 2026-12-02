import { createHash } from "node:crypto";

import {
  FIDELITY_RULES,
  type FidelityRule,
} from "../matrix/expected-error-rules.ts";
import { integrationDisposition } from "./classify.ts";
import { latestAttempts } from "./evidence-store.ts";
import type { DispositionRow, Route } from "./types.ts";
function artifactSha256(document: string) {
  return createHash("sha256").update(document).digest("hex");
}

function integrationEvidenceCoordinates<T extends { id: string }>(cell: T) {
  return { ...cell, cell_id: cell.id };
}

function integrationSummary(
  cells: readonly { id: string }[],
  attempts: readonly (DispositionRow & {
    cell_id: string;
  })[],
  preflightErrors: readonly string[],
  prerequisiteErrors: readonly string[] = [],
  fidelityRules: readonly Readonly<FidelityRule>[] = FIDELITY_RULES,
) {
  const latest = latestAttempts(attempts);
  const counts: Record<string, number> = {};
  const outcomes: Record<string, number> = {};
  let greenCells = 0;
  for (const cell of cells) {
    const row = latest.get(cell.id);
    if (row === undefined) {
      counts.missing = (counts.missing ?? 0) + 1;
      outcomes.missing = (outcomes.missing ?? 0) + 1;
      continue;
    }
    counts[row.classification] = (counts[row.classification] ?? 0) + 1;
    const disposition = integrationDisposition(row, fidelityRules);
    outcomes[disposition.outcome] = (outcomes[disposition.outcome] ?? 0) + 1;
    if (disposition.green) greenCells += 1;
  }
  return {
    assertion_failures:
      cells.length -
      greenCells +
      preflightErrors.length +
      prerequisiteErrors.length,
    counts,
    green_cells: greenCells,
    missing_cells: cells.length - latest.size,
    outcomes,
    preflight_errors: preflightErrors,
    prerequisite_errors: prerequisiteErrors,
    recorded_cells: latest.size,
    total_attempts: attempts.length,
    total_cells: cells.length,
    unresolved_cells: cells.length - greenCells,
  };
}

function servingRoutes(
  result:
    | {
        routes?: (Route | undefined)[];
        route?: Route;
      }
    | undefined,
) {
  const candidates =
    Array.isArray(result?.routes) && result.routes.length > 0
      ? result.routes
      : [result?.route];
  const routes = candidates.filter(
    (route) => route && typeof route === "object",
  );
  return routes.map((route) => ({ ...route, request_count: 1 }));
}

function responseErrorCode(details: {
  body?: string;
  output: string;
}): unknown {
  try {
    return JSON.parse(details.body ?? "")?.error?.code;
  } catch {
    return details.output.match(
      /["']?code["']?\s*[:=]\s*\\?["']([a-z0-9_.-]+)\\?["']/iu,
    )?.[1];
  }
}

function hasRouteEvidence(route: Route | undefined) {
  return (
    route !== undefined &&
    Object.values(route).some((value) => value !== undefined)
  );
}

export {
  artifactSha256,
  hasRouteEvidence,
  integrationEvidenceCoordinates,
  integrationSummary,
  responseErrorCode,
  servingRoutes,
};
