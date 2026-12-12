import type { FidelityRule } from "./expected-error-rules.ts";

type RouterCoverage = Readonly<{
  /** Stirrup's strict Responses tool turn runs on this router. */
  stirrupAgentToolTurn: boolean;
  /** The continuation-loss cells run on this router. */
  continuationLoss: boolean;
  /** Reviewed refusals of this router's cells; each rule names only this router. */
  expectedRefusals: readonly Readonly<Omit<FidelityRule, "slugs">>[];
}>;

const ROUTER_DEFAULTS = Object.freeze({
  stirrupAgentToolTurn: true,
  continuationLoss: true,
  expectedRefusals: Object.freeze([]),
});
const LEVEL_DEFAULTS = Object.freeze({
  stirrupAgentToolTurn: false,
  continuationLoss: false,
  expectedRefusals: Object.freeze([]),
});

/**
 * The endpoint suite's expectations for each listed built-in router, keyed by
 * public id. The matrix runs exactly these routers and refuses an installed
 * router definition without an entry here, so adding a router means deciding
 * its coverage in this one place. The key order is the matrix order.
 */
export const ROUTER_COVERAGE: Readonly<Record<string, RouterCoverage>> =
  Object.freeze({
    "aa/cheapest": ROUTER_DEFAULTS,
    "aa/fastest": ROUTER_DEFAULTS,
    "aa/most-intelligent": ROUTER_DEFAULTS,
    "aa/cheapest-30-intelligence": LEVEL_DEFAULTS,
    // Astra serves Copilot's custom apply_patch tool at medium effort on
    // strict Chat for cheapest-40, cheapest-50 and fastest-40.
    "aa/cheapest-40-intelligence": LEVEL_DEFAULTS,
    "aa/cheapest-50-intelligence": LEVEL_DEFAULTS,
    "aa/most-intelligent-under-1-dollars-per-task": LEVEL_DEFAULTS,
    "aa/most-intelligent-under-5-dollars-per-task": LEVEL_DEFAULTS,
    "aa/fastest-40-intelligence": LEVEL_DEFAULTS,
    "aa/fastest-under-1-dollars-per-task": LEVEL_DEFAULTS,
  });

export const ROUTER_SLUGS: readonly string[] = Object.freeze(
  Object.keys(ROUTER_COVERAGE),
);

export function routerSlugsWith(
  aspect: "stirrupAgentToolTurn" | "continuationLoss",
): readonly string[] {
  return Object.freeze(
    Object.entries(ROUTER_COVERAGE)
      .filter(([, coverage]) => coverage[aspect])
      .map(([slug]) => slug),
  );
}

export function routerRefusalRules(): readonly Readonly<FidelityRule>[] {
  return Object.entries(ROUTER_COVERAGE).flatMap(([slug, coverage]) =>
    coverage.expectedRefusals.map((rule) =>
      Object.freeze({ ...rule, slugs: Object.freeze([slug]) }),
    ),
  );
}
