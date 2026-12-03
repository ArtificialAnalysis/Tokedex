import type { FidelityRule } from "./expected-error-rules.ts";

type RouterCoverage = Readonly<{
  /** Stirrup's strict Responses tool turn runs on this router. */
  stirrupAgentToolTurn: boolean;
  /** The continuation-loss cells run on this router. */
  continuationLoss: boolean;
  /** Reviewed refusals of this router's cells; each rule names only this router. */
  expectedRefusals: readonly Readonly<Omit<FidelityRule, "slugs">>[];
}>;

// Copilot's Chat tool turn states effort medium and declares apply_patch as a
// custom tool. At medium, aa/cheapest-40-intelligence ranks Gemini 4 Hydrogen
// ahead of Opus 5.5, whose Chat Group takes no custom tool; Hydrogen takes it
// only reshaped, so strict alone is refused and best effort is served by
// Hydrogen. aa/cheapest-30-intelligence also ranks Sonnet 5.5, which takes
// it only reshaped, so strict alone is refused and best effort is served.
// Neither refusal reaches a provider: an SDK replay with a recording fetch
// made no upstream call. Mocked compiled runs
// endpoint-2026-11-24T03-17-52-979Z-93c976d2 (gateway) and
// endpoint-2026-11-24T03-17-53-499Z-f7004b1b (Worker) refused all three;
// replays of the six level cells alone,
// endpoint-2026-11-24T03-35-43-946Z-9e404e4c (gateway) and
// endpoint-2026-11-24T03-36-59-042Z-57b796a6 (Worker), made provider calls
// only for the served aa/cheapest-30-intelligence best-effort cell.
function copilotCustomToolRefusal(
  fidelities: readonly string[],
): Readonly<Omit<FidelityRule, "slugs">> {
  return Object.freeze({
    clients: Object.freeze(["copilot-cli"]),
    fidelities: Object.freeze(fidelities),
    protocols: Object.freeze(["chat-completions"]),
    publicReason: "unadmitted-tool",
    // Client output may escape the quotes around the type.
    reasonFragments: Object.freeze([
      "] of type ",
      "custom",
      "is not supported by this model",
    ]),
    refusalOnlyTargets: Object.freeze(["gateway-compiled", "worker-compiled"]),
    runtimes: Object.freeze(["compiled"]),
    scenarios: Object.freeze(["agent-tool-turn"]),
    status: 422,
  });
}

const ROUTER_DEFAULTS = Object.freeze({
  stirrupAgentToolTurn: true,
  continuationLoss: true,
  expectedRefusals: Object.freeze([]),
});
const LEVEL_DEFAULTS = Object.freeze({
  stirrupAgentToolTurn: false,
  continuationLoss: false,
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
    "aa/cheapest-30-intelligence": Object.freeze({
      ...LEVEL_DEFAULTS,
      expectedRefusals: Object.freeze([copilotCustomToolRefusal(["strict"])]),
    }),
    "aa/cheapest-40-intelligence": Object.freeze({
      ...LEVEL_DEFAULTS,
      expectedRefusals: Object.freeze([copilotCustomToolRefusal(["strict"])]),
    }),
    // At Copilot's medium on Chat, Gemini 4 Neon reaches 50 and takes the
    // custom tool only reshaped, so strict is refused at admission, naming the
    // tool, and best effort is served by Neon.
    "aa/cheapest-50-intelligence": Object.freeze({
      ...LEVEL_DEFAULTS,
      expectedRefusals: Object.freeze([
        Object.freeze({
          clients: Object.freeze(["copilot-cli"]),
          fidelities: Object.freeze(["strict"]),
          protocols: Object.freeze(["chat-completions"]),
          publicReason: "tool-requires-best-effort",
          reasonFragments: Object.freeze(["custom", "only at best effort"]),
          refusalOnlyTargets: Object.freeze([
            "gateway-compiled",
            "worker-compiled",
          ]),
          runtimes: Object.freeze(["compiled"]),
          scenarios: Object.freeze(["agent-tool-turn"]),
          status: 422,
        }),
      ]),
    }),
    // The cost-ceiling routers' Copilot Chat tool turns need no rule of their
    // own: strict is the general best-effort-only refusal and best effort is
    // served, on the gateway and the Worker.
    "aa/most-intelligent-under-1-dollars-per-task": Object.freeze({
      ...LEVEL_DEFAULTS,
      expectedRefusals: Object.freeze([]),
    }),
    "aa/most-intelligent-under-5-dollars-per-task": Object.freeze({
      ...LEVEL_DEFAULTS,
      expectedRefusals: Object.freeze([]),
    }),
    // Keeps aa/cheapest-40-intelligence's threshold and is served the same
    // way: strict is refused at the custom tool and best effort is served by
    // Gemini 4 Hydrogen.
    "aa/fastest-40-intelligence": Object.freeze({
      ...LEVEL_DEFAULTS,
      expectedRefusals: Object.freeze([copilotCustomToolRefusal(["strict"])]),
    }),
    "aa/fastest-under-1-dollars-per-task": Object.freeze({
      ...LEVEL_DEFAULTS,
      expectedRefusals: Object.freeze([]),
    }),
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
