import { assertTargetKind } from "./capabilities.ts";

/**
 * One contract for every target:
 *   startTarget(kind, { providerProxyOrigin, live, commitSha,
 *   reuseLocalState }) resolves to
 *   { kind, baseUrl, bearer, expectedReleaseEnvironment, providerMode, stop }.
 * A target whose process can die mid-run may also expose
 * `unexpectedExitDetected` and `unexpectedExitClassification`, which let the
 * orchestrator abort the matrix and decide whether the exit earns a restart.
 * Nothing about the kind reaches the matrix or the cell dispositions; only
 * the preflight consults the kind's capability descriptor.
 *
 * Each public driver is imported when its kind is requested. Worker launch
 * composition belongs to the app endpoint entry, not this dispatcher.
 */
type CompiledTarget = Awaited<ReturnType<typeof startCompiledClientTargetType>>;
import type { Target, TargetOptions } from "./types.ts";
import type { startCompiledClientTarget as startCompiledClientTargetType } from "./compiled-client.ts";

function startTarget(
  kind: "compiled-client",
  options?: TargetOptions,
): Promise<CompiledTarget>;
function startTarget(kind: string, options?: TargetOptions): Promise<Target>;
async function startTarget(
  kind: string,
  options: TargetOptions = {},
): Promise<Target | CompiledTarget> {
  switch (assertTargetKind(kind)) {
    case "worker":
    case "worker-compiled":
      throw new Error(
        "Worker targets start from the managed Worker's own endpoint replay",
      );
    case "gateway": {
      const { startGatewayTarget } = await import("./gateway.ts");
      return startGatewayTarget(options);
    }
    case "gateway-compiled": {
      const { startCompiledGatewayTarget } =
        await import("./gateway-compiled.ts");
      return startCompiledGatewayTarget(options);
    }
    case "compiled-client": {
      const { startCompiledClientTarget } =
        await import("./compiled-client.ts");
      return startCompiledClientTarget(options);
    }
    default:
      throw new Error(`unreachable target kind ${kind}`);
  }
}

export { startTarget };
export {
  DEFAULT_TARGET_KIND,
  TARGET_CAPABILITIES,
  TARGET_KINDS,
  assertTargetKind,
  targetKindFromEnvironment,
} from "./capabilities.ts";
