import type { CompiledClientProfile } from "@tokedex/engine";
import {
  agentConnection,
  agentSetup,
  agentSetupModels,
  codingAgentSupportsModel,
  CODING_AGENTS,
} from "../../../packages/gateway-dashboard/src/agent-configs.ts";
import {
  CLIENT_DIALECTS,
  type CatalogueModelRow,
} from "../../../packages/gateway-dashboard/src/model-choice.ts";
import type {
  CodingAgentPair,
  CodingAgentRoute,
} from "../matrix/coding-agent-pairs.ts";

export type CodingAgentSetup = {
  agent: string;
  route: CodingAgentRoute;
  connection: ReturnType<typeof agentConnection>;
  generate: (origin: string) => ReturnType<typeof agentSetup>;
};

export class UnsupportedSetup extends Error {}

/** Use the full row from this gateway. The absence of Chat, for example,
 * determines whether Cline and Copilot leave effort to the router. */
export function codingAgentSetup(
  pair: CodingAgentPair,
  profileOf: (
    model: string,
    dialect: string,
  ) => CompiledClientProfile | undefined,
): CodingAgentSetup {
  const { agent, model, routes } = pair;
  const id = CODING_AGENTS.find((candidate) => candidate === agent);
  if (!id || id === "cursor")
    throw new Error(`Unknown headless client ${agent}`);
  const profiles: Record<string, CompiledClientProfile> = {};
  for (const dialect of Object.values(CLIENT_DIALECTS)) {
    const profile = profileOf(model, dialect);
    if (profile) profiles[dialect] = profile;
  }
  const row: CatalogueModelRow = {
    id: model,
    kind: pair.router ? "model-group" : "group",
    clientDialects: Object.keys(profiles),
    clientProfiles: profiles,
  };
  if (!row.clientDialects.length)
    throw new UnsupportedSetup(
      `No deployment advertised for ${pair.id} with these credentials`,
    );
  if (!codingAgentSupportsModel(id, row))
    throw new UnsupportedSetup(
      `Connect has no ordinary automatic tool selection setup for ${pair.id}`,
    );
  const context = {
    catalogue: [row],
    models: agentSetupModels(id, [row], null),
    token: null,
  };
  const connection = agentConnection(id, context);
  const { profile, api } = connection;
  const route = routes.find((r) => r.clientDialectId === CLIENT_DIALECTS[api]);
  if (!route || !profile || connection.singleTool || connection.explicitOnly)
    throw new Error(
      `No planned ordinary route for Connect's ${api} setup for ${pair.id}`,
    );
  return {
    route: {
      ...route,
      contextWindow: profile.contextWindowTokens ?? route.contextWindow,
    },
    connection,
    agent,
    generate: (origin: string) => agentSetup(id, { ...context, origin }),
  };
}
