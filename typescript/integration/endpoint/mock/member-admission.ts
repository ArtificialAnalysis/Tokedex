import { createInMemoryContinuationLeaseStore } from "@tokedex/core/ir";
import { createEngine } from "@tokedex/engine";
import { createUpstreamCapabilityAuthority } from "@tokedex/provider-configuration";
import { validateCompiledProviderConfiguration } from "@tokedex/provider-configuration/compiler";
import type { CanonicalResponseRequest } from "@tokedex/core/ir";

import { readCatalogue } from "../config/catalogue.ts";
import { clientDialectIdForProtocol } from "../targets/compiled-route.ts";
import {
  buildBehaviorRegistry,
  buildDirectAdapterRegistry,
  buildModelGroupStrategyRegistry,
  buildProjectionRegistry,
  buildRoutingStrategyRegistry,
} from "../../../packages/provider-runtime-assets/dist/trusted-registries.js";
import { COPILOT_REASONING_EFFORT } from "./copilot-admission.ts";
import type { MatrixCell } from "../matrix/cells.ts";

type Cell = Pick<
  MatrixCell,
  | "client"
  | "scenario"
  | "protocol"
  | "fidelity"
  | "reasoningToolEffort"
  | "reasoningToolAutoChoice"
>;

const SHELL_TOOL = Object.freeze({
  type: "function" as const,
  name: "bash",
  parameters: {
    type: "object",
    properties: { command: { type: "string" } },
    required: ["command"],
  },
});

// Chat clients that state a configured AA_ROUTER_INTEGRATION_REASONING_EFFORT
// on every request: Copilot by --effort, curl in each body
// (scenarios/bodies.ts withReasoningEffort), Stirrup by --reasoning-effort.
const EFFORT_FORWARDING_CLIENTS: ReadonlySet<string> = new Set([
  "copilot-cli",
  "curl",
  "stirrup-agent",
]);

/** The effort a Chat client states on every request, if any. */
function statedEffort(cell: Cell, reasoningEffort: string | undefined) {
  if (cell.client === "curl" && cell.reasoningToolEffort !== undefined)
    return cell.reasoningToolEffort;
  // Copilot CLI states medium without --effort.
  if (cell.client === "copilot-cli")
    return reasoningEffort ?? COPILOT_REASONING_EFFORT;
  return EFFORT_FORWARDING_CLIENTS.has(cell.client)
    ? reasoningEffort
    : undefined;
}

/** The tool choice a client forces on one fixture key, if any. */
function forcedToolChoice(cell: Cell, key: string) {
  // Copilot CLI summarizes with tool_choice none: every Copilot body in a
  // Chat recording does.
  if (cell.client === "copilot-cli" && key === "agent-summarize")
    return "none" as const;
  // Match the first turn in scenarios/reasoning-tool.ts.
  if (
    cell.client === "curl" &&
    cell.scenario === "agent-tool-turn" &&
    key === "agent-tool"
  )
    return cell.reasoningToolAutoChoice
      ? ("auto" as const)
      : ("required" as const);
  return undefined;
}

/**
 * Request controls a client always sends on one fixture key, whatever the
 * model replies. A route member that does not admit them never receives that
 * request, so it needs no fixture for it and a host-record run cannot record
 * it there. Agent scenarios declare tools on every request.
 */
function knownRequestControls(
  cell: Cell,
  key: string,
  reasoningEffort: string | undefined,
): Partial<CanonicalResponseRequest> | undefined {
  if (cell.protocol !== "chat-completions") return undefined;
  const effort = statedEffort(cell, reasoningEffort);
  const toolChoice = forcedToolChoice(cell, key);
  // Stirrup advertises its tools on every agent turn, including summarization.
  const stirrupTools =
    cell.client === "stirrup-agent" && cell.scenario.startsWith("agent-");
  if (effort === undefined && toolChoice === undefined && !stirrupTools)
    return undefined;
  return {
    ...(effort === undefined ? {} : { reasoning: { effort: effort as never } }),
    ...(cell.scenario.startsWith("agent-") ? { tools: [SHELL_TOOL] } : {}),
    ...(toolChoice === undefined ? {} : { toolChoice }),
  };
}

/** The members of a cell's Group that admit one fixture key's request. */
type MemberAdmission = (
  cell: Cell,
  publicModelId: string,
  key: string,
) => ReadonlySet<string> | undefined;

/**
 * Engine admission over the catalogue file's own sealed registries: the
 * predicate routing uses, with credentials never opened and nothing sent.
 * Undefined for a key with no known controls (every member may receive it).
 */
function memberAdmission(
  cataloguePath: string,
  reasoningEffort: string | undefined,
): MemberAdmission {
  const { compiled, registries } = readCatalogue(cataloguePath);
  if (registries.modelGroupStrategy === undefined)
    throw new Error("the catalogue carries no ModelGroup strategy registry");
  const capabilities = createUpstreamCapabilityAuthority(
    registries.behaviorContract,
    { adapterRegistry: registries.adapter },
  );
  const admit = () => undefined;
  const engine = createEngine({
    mode: "compiled",
    compiled: {
      input: compiled,
      composition: {
        adapters: buildDirectAdapterRegistry(
          registries.adapter,
          admit,
          compiled.deployments,
        ),
        projections: buildProjectionRegistry(
          registries.projectionContract,
          admit,
        ),
        routingStrategies: buildRoutingStrategyRegistry(
          registries.routingStrategy,
          admit,
        ),
        modelGroupStrategies: buildModelGroupStrategyRegistry(
          registries.modelGroupStrategy,
          admit,
        ),
        behaviors: buildBehaviorRegistry(
          registries.behaviorContract,
          admit,
          registries.adapter,
        ),
        validator: {
          validate: (input) =>
            validateCompiledProviderConfiguration(input, capabilities),
        },
      },
      ports: {
        authentication: {
          isReady: () => true,
          resolve: () => {
            throw new Error("member admission opens no credential");
          },
        },
        continuationStore: createInMemoryContinuationLeaseStore(),
        fetchImpl: async () => {
          throw new Error("member admission sends nothing");
        },
      },
    },
  });
  // Many cells and every resolved scope ask about the same request, and the
  // engine's answer depends on nothing else: admit each request once.
  const admitted = new Map<string, ReadonlySet<string>>();
  return (cell, publicModelId, key) => {
    const controls = knownRequestControls(cell, key, reasoningEffort);
    if (controls === undefined) return undefined;
    const clientDialectId = clientDialectIdForProtocol(cell.protocol);
    const request = {
      model: publicModelId,
      input: "hello",
      fidelity: cell.fidelity as "strict" | "best_effort",
      ...controls,
    };
    const requestKey = JSON.stringify([clientDialectId, request]);
    let deploymentIds = admitted.get(requestKey);
    if (deploymentIds === undefined) {
      deploymentIds = new Set(
        engine.admittingDeploymentIds(
          { tenantId: compiled.tenantId, clientDialectId, publicModelId },
          request,
        ),
      );
      admitted.set(requestKey, deploymentIds);
    }
    return deploymentIds;
  };
}

export type { MemberAdmission };

/** Whether a cell can carry a known control on some fixture key. */
function carriesKnownControls(
  cell: Cell,
  reasoningEffort: string | undefined,
): boolean {
  return (
    knownRequestControls(cell, "agent-tool", reasoningEffort) !== undefined ||
    knownRequestControls(cell, "agent-summarize", reasoningEffort) !== undefined
  );
}

const cached = new Map<string, MemberAdmission>();

/** One admission engine per catalogue file and configured effort. */
function cachedMemberAdmission(
  cataloguePath: string,
  reasoningEffort: string | undefined,
): MemberAdmission {
  const key = JSON.stringify([cataloguePath, reasoningEffort ?? null]);
  let admission = cached.get(key);
  if (admission === undefined) {
    admission = memberAdmission(cataloguePath, reasoningEffort);
    cached.set(key, admission);
  }
  return admission;
}

/** The map key of one cell's fixture key. */
function admissionKey(cellId: string, key: string): string {
  return `${cellId}\u0000${key}`;
}

export {
  admissionKey,
  cachedMemberAdmission,
  carriesKnownControls,
  knownRequestControls,
};
