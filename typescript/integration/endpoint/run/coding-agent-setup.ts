// How a coding agent is set up for one model: the API it calls, and the limits
// and thinking effort its config states. It follows the rules of the
// dashboard's generated setups (packages/gateway-dashboard/src/agent-configs.ts),
// written out again here so that the sweep runs what they should produce.
import type { CompiledClientProfile } from "@tokedex/engine";

import type { ModelSettings } from "../clients/types.ts";
import type {
  CodingAgentPair,
  CodingAgentRoute,
} from "../matrix/coding-agent-pairs.ts";

export type CodingAgentSetup = {
  route: CodingAgentRoute;
  settings: ModelSettings;
};

/** A moderate effort where the model takes one. */
const EFFORT_PREFERENCE = ["medium", "high", "low", "minimal", "xhigh", "max"];
const SUMMARY_PREFERENCE = ["auto", "concise", "detailed"];
/** The agents whose requests no translated model takes whole. */
const BEST_EFFORT_AGENTS = ["claude-code", "codex"];

/** The efforts of a model's that an agent can be set to. */
function agentEfforts(agent: string, efforts: readonly string[]) {
  return efforts.filter(
    (effort) =>
      effort !== "none" &&
      (agent !== "cline" ||
        ["low", "medium", "high", "xhigh"].includes(effort)) &&
      ((agent !== "claude-code" && agent !== "mirror") || effort !== "minimal"),
  );
}

const preferred = (efforts: readonly string[]) =>
  EFFORT_PREFERENCE.find((effort) => efforts.includes(effort));

/**
 * The setup for a pair: on its first route whose model takes a thinking
 * effort, or else its first. `profileOf` is what the gateway lists for the
 * pair's model on an API.
 */
export function codingAgentSetup(
  { agent, model, routes }: CodingAgentPair,
  profileOf: (
    model: string,
    clientDialectId: string,
  ) => CompiledClientProfile | undefined,
): CodingAgentSetup {
  const setups = routes.map((route) => {
    const profile = profileOf(model, route.clientDialectId);
    const efforts = agentEfforts(agent, profile?.reasoningEfforts ?? []);
    const effort = preferred(efforts);
    const maxOutputTokens = route.maxOutputTokens ?? profile?.maxOutputTokens;
    return {
      route,
      settings: {
        ...(BEST_EFFORT_AGENTS.includes(agent) &&
        profile?.fidelityModes.includes("best_effort") === true
          ? { fidelity: "best_effort" as const }
          : {}),
        ...(profile?.requiresExplicitToolChoice
          ? { requiresExplicitToolChoice: true as const }
          : {}),
        efforts,
        ...(effort === undefined ? {} : { effort }),
        adaptiveThinking:
          effort !== undefined &&
          profile?.reasoningModes.includes("adaptive") === true,
        reasoningSummary:
          SUMMARY_PREFERENCE.find((summary) =>
            profile?.reasoningSummaries?.includes(summary),
          ) ?? "none",
        subAgents: !(
          model.startsWith("openai/") && profile?.toolSearch !== true
        ),
        ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      },
    };
  });
  return (
    setups.find(({ settings }) => settings.effort !== undefined) ?? setups[0]!
  );
}
