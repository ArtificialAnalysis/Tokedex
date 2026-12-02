import { prepareEndpointIntegrationRun } from "../run/run.ts";
import { resolveIntegrationTarget } from "../run/target.ts";
import { startTarget } from "../targets/index.ts";
import type { ReplaySide } from "./session.ts";

/**
 * The self-host Node gateway as a replay target, served in-process against
 * the replay proxy, with its embedded continuation custody.
 */
function gatewaySide(
  kind: "gateway" | "gateway-compiled" = "gateway",
): ReplaySide {
  return {
    kind,
    startTarget: (options) => startTarget(kind, options),
    prepareRun: async (environment) =>
      prepareEndpointIntegrationRun({
        environment,
        target: await resolveIntegrationTarget(environment),
        continuationCustody: "embedded",
        continuationHttpBoundary: "authenticated-entrypoint",
      }),
  };
}

/**
 * The public replay entry's target: the gateway, or the variant
 * AA_ROUTER_REPLAY_TARGETS names.
 */
function publicReplaySide(environment: NodeJS.ProcessEnv = process.env) {
  const kind = environment.AA_ROUTER_REPLAY_TARGETS?.trim() || "gateway";
  if (kind !== "gateway" && kind !== "gateway-compiled") {
    throw new Error(
      `the public replay entry drives gateway or gateway-compiled, not ${kind}; Worker replays use the Worker app's endpoint projects`,
    );
  }
  return gatewaySide(kind);
}

export { gatewaySide, publicReplaySide };
