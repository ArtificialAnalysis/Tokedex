import { TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID } from "@tokedex/engine";
import type {
  CompiledRoute,
  CompiledRouteDeployment,
} from "../targets/compiled-route.ts";
import type { MatrixCell } from "../matrix/cells.ts";

type RouteFacts = Pick<CompiledRoute, "deployments"> | undefined;
type ClientTurn = Pick<MatrixCell, "client" | "protocol" | "scenario">;
type EffortTurn = ClientTurn & Pick<MatrixCell, "fidelity">;

// Copilot declares apply_patch as a custom tool on its Chat tool turn.
const CUSTOM_TOOL_TURNS = Object.freeze([
  {
    client: "copilot-cli",
    protocol: "chat-completions",
    scenario: "agent-tool-turn",
  },
]);

// Copilot states this effort on every request when the cell sets none.
const COPILOT_REASONING_EFFORT = "medium";

function sendsCustomTool(cell: ClientTurn) {
  return CUSTOM_TOOL_TURNS.some(
    (turn) =>
      turn.client === cell.client &&
      turn.protocol === cell.protocol &&
      turn.scenario === cell.scenario,
  );
}

const servedBy = (
  route: RouteFacts,
  test: (deployment: CompiledRouteDeployment) => boolean,
) =>
  route !== undefined &&
  route.deployments.length > 0 &&
  route.deployments.every(test);

/**
 * Whether a route takes function tools but no member takes a custom round
 * trip or its string-function approximation, so the engine refuses the custom
 * tool at admission whatever fidelity the cell asks for. A member narrowed out
 * of tool round trips takes neither, so it leaves the refusal standing.
 */
function customToolUnadmitted(cell: ClientTurn, route: RouteFacts) {
  return (
    sendsCustomTool(cell) &&
    route !== undefined &&
    route.deployments.some((deployment) =>
      deployment.capabilities.includes("tools.function-roundtrip"),
    ) &&
    servedBy(
      route,
      (deployment) =>
        !deployment.capabilities.includes("tools.custom-roundtrip") &&
        !deployment.degradationIds.includes("custom-tool-as-string-function"),
    )
  );
}

function effortPinnedWithTools(deployment: CompiledRouteDeployment) {
  return (
    deployment.degradationIds.includes(
      TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID,
    ) && deployment.approximatedPaths.includes("$.reasoning.effort")
  );
}

function canDropEffort(cell: EffortTurn, deployment: CompiledRouteDeployment) {
  return (
    cell.fidelity === "best_effort" &&
    deployment.degradationIds.includes("drop-unbound-reasoning-effort")
  );
}

/**
 * Whether Copilot's effort is outside the bound domains and no unbound
 * member may drop it at the requested fidelity. Members that pin effort
 * none for tools have a separate refusal rule.
 */
function copilotEffortUnadmitted(cell: EffortTurn, route: RouteFacts) {
  return (
    cell.client === "copilot-cli" &&
    route !== undefined &&
    route.deployments.some(
      (deployment) => deployment.reasoningEffortValues !== undefined,
    ) &&
    servedBy(
      route,
      (deployment) =>
        !effortPinnedWithTools(deployment) &&
        (deployment.reasoningEffortValues === undefined ||
        (deployment.reasoningEffortValues.length === 1 &&
          deployment.reasoningEffortValues[0] === "none" &&
          deployment.operations?.some((operation) =>
            operation.effectiveBehaviorBindings.some(
              ({ behaviorContractId }) =>
                behaviorContractId ===
                  "behavior.chat.disable-thinking-switch.v1" ||
                behaviorContractId ===
                  "behavior.chat.reasoning-off-by-default.v1",
            ),
          ))
          ? !canDropEffort(cell, deployment)
          : !deployment.reasoningEffortValues.includes(
              COPILOT_REASONING_EFFORT,
            )),
    )
  );
}

/**
 * Whether no member binds an effort or may drop an unbound one at the
 * requested fidelity, so the engine refuses Copilot's stated effort.
 */
function copilotEffortUnbound(cell: EffortTurn, route: RouteFacts) {
  return (
    cell.client === "copilot-cli" &&
    servedBy(
      route,
      (deployment) =>
        deployment.reasoningEffortValues === undefined &&
        !canDropEffort(cell, deployment) &&
        !effortPinnedWithTools(deployment),
    )
  );
}

/**
 * Whether the engine refuses strict Copilot's tool turn for its effort before
 * its custom tool. On a route that pins effort none for tools, strict refuses
 * the stated effort; best effort states none for the caller instead.
 */
function strictEffortRefusedFirst(
  cell: ClientTurn & Pick<MatrixCell, "fidelity">,
  route: RouteFacts,
) {
  return (
    cell.fidelity === "strict" &&
    sendsCustomTool(cell) &&
    servedBy(route, effortPinnedWithTools)
  );
}

export {
  COPILOT_REASONING_EFFORT,
  copilotEffortUnadmitted,
  copilotEffortUnbound,
  customToolUnadmitted,
  sendsCustomTool,
  strictEffortRefusedFirst,
};
