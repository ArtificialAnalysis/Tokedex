import { allowed, cellParityClass } from "./parity-classes.ts";
import { cellRoute } from "./scope.ts";
import {
  routeAllowed,
  routeClass,
  type RouteMembership,
} from "./route-parity.ts";
import type { Scope, Disposition } from "./types.ts";
import type { MatrixCell } from "../matrix/cells.ts";
import type { SlugBinding } from "../targets/slug-bindings.ts";

/** What a cell addresses on one side, for route membership. */
function routeMembership(
  scope: Scope,
  cell: MatrixCell,
): RouteMembership | undefined {
  const route = cellRoute(scope, cell);
  if (route === undefined) return undefined;
  return {
    deployments: new Set(
      route.deployments.map((deployment) => deployment.deploymentId),
    ),
  };
}

type BindingRecord = { kind: string; request_model?: string };
type ParityCell = {
  allowed: boolean;
  bindings?: { left?: BindingRecord; right?: BindingRecord };
  cell_id: string;
  class: string;
  left: Disposition | null;
  right: Disposition | null;
  route?: { class: string; left: string[]; right: string[] };
};

/** A compiled binding as recorded beside one side of a parity cell. */
function bindingRecord(
  binding: SlugBinding | undefined,
): BindingRecord | undefined {
  if (binding === undefined) return undefined;
  return binding.kind === "unbound"
    ? { kind: binding.kind }
    : { kind: binding.kind, request_model: binding.requestModel };
}

/** Sorted unique serving deployment ids of one attempt row. */
function servedDeployments(row: { serving_routes?: unknown } | undefined) {
  const served = Array.isArray(row?.serving_routes) ? row.serving_routes : [];
  return [
    ...new Set(
      served
        .map((route) => (route as { deployment?: unknown } | null)?.deployment)
        .filter((deployment) => typeof deployment === "string"),
    ),
  ].sort();
}

/** One side of a cell's comparison: its run's scope, target and evidence. */
type ParitySide = {
  scope: Scope;
  target: string | undefined;
  disposition: Disposition | undefined;
  /** The run skipped this cell as current recording debt. */
  coverageDebt: boolean;
  /** Serving deployment ids, compared across targets only. */
  routes?: string[];
};

/**
 * One cell's parity record: its parity class and, across targets, its route
 * class, with `allowed` false when either falls outside the allowed classes.
 * `bindingCells` counts stand-in and unbound bindings of a compared cell.
 */
function compareCell({
  cellId,
  cell,
  left,
  right,
  crossTarget,
  bindingCells,
  routeCounts,
}: {
  cellId: string;
  cell: MatrixCell | undefined;
  left: ParitySide;
  right: ParitySide;
  crossTarget: boolean;
  bindingCells?: { standIn: number; unbound: number };
  routeCounts?: Record<string, number>;
}) {
  const leftBinding =
    cell === undefined ? undefined : left.scope.bindings.get(cell.slug);
  const rightBinding =
    cell === undefined ? undefined : right.scope.bindings.get(cell.slug);
  // Pinned cells carry live-only limitations replay cannot reproduce, and
  // a cell one target cannot serve by its frozen wire is documented in
  // scope.ts: both are reported, never compared.
  const parityClass = cellParityClass({
    cellId,
    left: left.disposition,
    right: right.disposition,
    targets: { left: left.target, right: right.target },
    pinnedCells: {
      left: left.scope.pinnedCells,
      right: right.scope.pinnedCells,
    },
    bindings: { left: leftBinding, right: rightBinding },
    families: {
      left: left.scope.families.get(cellId),
      right: right.scope.families.get(cellId),
    },
    tolerateRecordFlake: !crossTarget,
    coverageDebt: { left: left.coverageDebt, right: right.coverageDebt },
  });
  const pinned = parityClass === "PINNED";
  const bindings = {
    ...(bindingRecord(leftBinding) === undefined
      ? {}
      : { left: bindingRecord(leftBinding) }),
    ...(bindingRecord(rightBinding) === undefined
      ? {}
      : { right: bindingRecord(rightBinding) }),
  };
  if (!pinned && bindingCells !== undefined) {
    if ([leftBinding, rightBinding].some((b) => b?.kind === "stand-in")) {
      bindingCells.standIn += 1;
    }
    if ([leftBinding, rightBinding].some((b) => b?.kind === "unbound")) {
      bindingCells.unbound += 1;
    }
  }
  const record: ParityCell = {
    allowed: allowed(parityClass),
    ...(Object.keys(bindings).length === 0 ? {} : { bindings }),
    cell_id: cellId,
    class: parityClass,
    left: left.disposition ?? null,
    right: right.disposition ?? null,
  };
  if (
    crossTarget &&
    !pinned &&
    cell !== undefined &&
    left.routes !== undefined &&
    right.routes !== undefined
  ) {
    const routeParity = routeClass(
      routeMembership(left.scope, cell),
      routeMembership(right.scope, cell),
      left.routes,
      right.routes,
    );
    if (routeCounts !== undefined) {
      routeCounts[routeParity] = (routeCounts[routeParity] ?? 0) + 1;
    }
    record.route = {
      class: routeParity,
      left: left.routes,
      right: right.routes,
    };
    if (!routeAllowed(routeParity)) record.allowed = false;
  }
  return record;
}

export { bindingRecord, compareCell, routeMembership, servedDeployments };
export type { BindingRecord, ParityCell, ParitySide };
