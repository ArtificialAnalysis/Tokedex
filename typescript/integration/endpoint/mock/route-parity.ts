/**
 * Cross-target route parity for one cell. Witnessed deployments must belong to the
 * cell's sealed route, and both targets must have served the same deployments in the
 * same order: every member routing policy (ordering, ranking, cheapest-first) is
 * deterministic, so the targets must agree.
 */

export type RouteMembership = {
  /** Every sealed deployment of the route. */
  deployments: ReadonlySet<string>;
};

export type RouteParityClass =
  "ROUTE_NONE" | "ROUTE_FOREIGN" | "ROUTE_MATCH" | "ROUTE_DIFFER";

export function routeClass(
  leftEntry: RouteMembership | undefined,
  rightEntry: RouteMembership | undefined,
  left: readonly string[],
  right: readonly string[],
): RouteParityClass {
  if (leftEntry === undefined || rightEntry === undefined) return "ROUTE_NONE";
  const foreign =
    left.some((deployment) => !leftEntry.deployments.has(deployment)) ||
    right.some((deployment) => !rightEntry.deployments.has(deployment));
  if (foreign) return "ROUTE_FOREIGN";
  if (left.length === 0 || right.length === 0) return "ROUTE_NONE";
  return left.length === right.length &&
    left.every((deployment, index) => deployment === right[index])
    ? "ROUTE_MATCH"
    : "ROUTE_DIFFER";
}

export function routeAllowed(parityClass: string) {
  return parityClass === "ROUTE_MATCH" || parityClass === "ROUTE_NONE";
}
