// Every coding agent on every host of every model: the pairs the live sweep
// (coding-agents.integration.test.ts) runs. It loads nothing built, so a
// planner can list them from the committed catalogue alone.
import type { HeadlessAgentClient } from "./dimensions.ts";

type Client = "claude-cli" | "codex-cli" | "copilot-cli" | HeadlessAgentClient;
export type Protocol = "chat-completions" | "responses" | "messages";

const DIALECTS: Readonly<Record<Protocol, string>> = Object.freeze({
  "chat-completions": "openai.chat-completions",
  responses: "openai.responses",
  messages: "anthropic.messages",
});

/**
 * Each agent under its dashboard id: its matrix client, the APIs its setup
 * speaks, most preferred first.
 * `prefersNative` agents take the API a host speaks itself, where that is one
 * of theirs. The dashboard chooses the same way
 * (packages/gateway-dashboard/src/agent-configs.ts).
 */
export const CODING_AGENTS: Readonly<
  Record<
    string,
    {
      client: Client;
      protocols: readonly Protocol[];
      prefersNative?: true;
    }
  >
> = Object.freeze({
  "claude-code": {
    client: "claude-cli",
    protocols: ["messages"],
  },
  codex: {
    client: "codex-cli",
    protocols: ["responses"],
  },
  copilot: {
    client: "copilot-cli",
    protocols: ["chat-completions"],
  },
  opencode: {
    client: "opencode",
    protocols: ["chat-completions", "responses"],
  },
  pi: {
    client: "pi",
    protocols: ["chat-completions", "responses"],
  },
  "grok-build": {
    client: "grok-build",
    protocols: ["responses", "chat-completions"],
    prefersNative: true,
  },
  "kimi-code": {
    client: "kimi-code",
    protocols: ["messages", "responses"],
    prefersNative: true,
  },
  "mistral-vibe": {
    client: "mistral-vibe",
    protocols: ["responses"],
  },
  "deepseek-harness": {
    client: "deepseek-harness",
    protocols: ["chat-completions", "responses"],
  },
  mirror: {
    client: "mirror",
    protocols: ["responses", "chat-completions"],
    prefersNative: true,
  },
  cline: {
    client: "cline",
    protocols: ["chat-completions"],
  },
});

const FUNCTION_TOOLS = "tools.function-roundtrip";

/** The window a pair states when its model's hosts state none. */
const DEFAULT_CONTEXT_WINDOW = 64_000;

/**
 * Pairs whose host refuses something the agent always sends, where another
 * host of the model takes it: the gateway then serves the agent there, and
 * has nothing to serve a pin with.
 */
const REFUSED_BY_HOST: ReadonlySet<string> = new Set([
  // Kimi Code asks for a reasoning summary, which xAI's own Grok gives.
  "kimi-code/x-ai/grok-4.3@azure",
]);

/** The part of the compiled catalogue file pairs are read from. */
export type PairCatalogue = {
  compiled: {
    deployments: readonly {
      deploymentId: string;
      providerId: string;
      endpointId: string;
      limits?: { contextWindowTokens?: number; maxOutputTokens?: number };
      operations: readonly {
        effectiveBehaviorBindings: readonly { behaviorContractId: string }[];
      }[];
    }[];
    deploymentGroups: readonly {
      groupId: string;
      publicModelId: string;
      clientDialectId: string;
      enabled: boolean;
      deploymentIds: readonly string[];
      capabilities: readonly string[];
      operation: { providerDialectId: string };
    }[];
  };
};

/** The part a pair's price is read from: each endpoint's, for a million tokens. */
export type PriceCatalogue = {
  compiled: Pick<PairCatalogue["compiled"], "deployments">;
  modelMetadata: {
    endpoints: readonly {
      endpointId: string;
      prices?: { input?: string | number; output?: string | number };
    }[];
  };
};

/** The part of the resolved routers file pairs are read from. */
export type PairRouters = {
  routers: readonly {
    publicModelId: string;
    row?: {
      enabled: boolean;
      models: readonly {
        deploymentGroups: readonly {
          clientDialectId: string;
          groupId: string;
        }[];
      }[];
    };
  }[];
};

/** One API an agent can reach a pair's model through. */
export type CodingAgentRoute = {
  protocol: Protocol;
  clientDialectId: string;
  contextWindow: number;
  /** The least of its deployments' output limits, where one states any. */
  maxOutputTokens?: number;
  /** The deployments that can serve it, and the Group that lists them. */
  deploymentIds: readonly string[];
  groupId?: string;
};

export type CodingAgentPair = {
  /** `<agent>/<model>@<host>`, or `<agent>/<model>` for a router. */
  id: string;
  agent: string;
  model: string;
  /** The host the pair is pinned to; a router picks its own. */
  provider?: string;
  client: Client;
  /** Most preferred first. */
  routes: readonly CodingAgentRoute[];
};

function definedMinimum(values: readonly (number | undefined)[]) {
  const defined = values.filter((value) => value !== undefined);
  return defined.length === 0 ? undefined : Math.min(...defined);
}

type Deployment = PairCatalogue["compiled"]["deployments"][number];

/** Whether an agent can run on a deployment at all. */
const runsAgents = ({ operations }: Deployment) =>
  operations.some(({ effectiveBehaviorBindings }) =>
    effectiveBehaviorBindings.some(({ behaviorContractId }) =>
      /\.function-roundtrip\.v\d+$/u.test(behaviorContractId),
    ),
  );

/**
 * Every pair in the catalogue, by agent, then model, then host. A model whose
 * Groups take no function tools has none, nor has a host that takes none for
 * it. Each client receives the host’s actual context window. Nor has an
 * agent one on a host that serves the model on none of the agent's APIs.
 */
export function codingAgentPairs(
  catalogue: PairCatalogue,
  routers: PairRouters = { routers: [] },
): readonly CodingAgentPair[] {
  const { deployments, deploymentGroups } = catalogue.compiled;
  const byId = new Map(deployments.map((entry) => [entry.deploymentId, entry]));
  const byGroupId = new Map(
    deploymentGroups.map((group) => [group.groupId, group]),
  );
  const groups = new Map<string, (typeof deploymentGroups)[number]>();
  for (const group of deploymentGroups)
    if (group.enabled && group.capabilities.includes(FUNCTION_TOOLS))
      groups.set(`${group.publicModelId} ${group.clientDialectId}`, group);
  const models = [
    ...new Set([...groups.values()].map((group) => group.publicModelId)),
  ].sort();

  return Object.entries(CODING_AGENTS).flatMap(([agent, setup]) => {
    const { client } = setup;
    const hosted = models.flatMap((model) => {
      const served = setup.protocols.flatMap((protocol) => {
        const group = groups.get(`${model} ${DIALECTS[protocol]}`);
        return group === undefined ? [] : [{ protocol, group }];
      });
      const providers = [
        ...new Set(
          served.flatMap(({ group }) =>
            group.deploymentIds
              .map((id) => byId.get(id)!)
              .filter(runsAgents)
              .map(({ providerId }) => providerId),
          ),
        ),
      ].sort();
      return providers.map((provider) => {
        const reaching = served.flatMap(({ protocol, group }) => {
          const serving = group.deploymentIds
            .map((deploymentId) => byId.get(deploymentId)!)
            .filter(
              (deployment) =>
                deployment.providerId === provider && runsAgents(deployment),
            );
          const limits = serving.map((deployment) => deployment.limits);
          const maxOutputTokens = definedMinimum(
            limits.map((limit) => limit?.maxOutputTokens),
          );
          return serving.length === 0
            ? []
            : [
                {
                  native:
                    group.operation.providerDialectId === DIALECTS[protocol],
                  route: {
                    protocol,
                    clientDialectId: DIALECTS[protocol],
                    contextWindow:
                      definedMinimum(
                        limits.map((limit) => limit?.contextWindowTokens),
                      ) ?? DEFAULT_CONTEXT_WINDOW,
                    ...(maxOutputTokens === undefined
                      ? {}
                      : { maxOutputTokens }),
                    deploymentIds: serving.map(
                      (deployment) => deployment.deploymentId,
                    ),
                    groupId: group.groupId,
                  },
                },
              ];
        });
        const native = setup.prefersNative
          ? reaching.filter((entry) => entry.native)
          : [];
        return {
          id: `${agent}/${model}@${provider}`,
          agent,
          model,
          provider,
          client,
          routes: (native.length > 0 ? native : reaching).map(
            ({ route }) => route,
          ),
        };
      });
    });
    const routed = routers.routers.flatMap(({ publicModelId, row }) => {
      const members = row?.enabled
        ? row.models.flatMap((entry) => entry.deploymentGroups)
        : [];
      const protocols = setup.protocols.filter((id) =>
        members.some((group) => group.clientDialectId === DIALECTS[id]),
      );
      return protocols.length === 0
        ? []
        : [
            {
              id: `${agent}/${publicModelId}`,
              agent,
              model: publicModelId,
              client,
              routes: protocols.map((protocol) => ({
                protocol,
                clientDialectId: DIALECTS[protocol],
                contextWindow: DEFAULT_CONTEXT_WINDOW,
                deploymentIds: [
                  ...new Set(
                    members
                      .filter(
                        (group) => group.clientDialectId === DIALECTS[protocol],
                      )
                      .flatMap(
                        (group) =>
                          byGroupId.get(group.groupId)?.deploymentIds ?? [],
                      ),
                  ),
                ],
              })),
            },
          ];
    });
    return [...hosted, ...routed].filter(({ id }) => !REFUSED_BY_HOST.has(id));
  });
}

/** The tokens a pair takes, most of them the agent's own instructions and tools. */
const PAIR_TOKENS = { input: 30_000, output: 1_000 };
/** What a router's pair might cost, whatever it picks. */
const ROUTER_PAIR_USD = 0.1;

/** A pair's rough cost in US dollars at list prices, on its dearest deployment. */
export function pairCost({ compiled, modelMetadata }: PriceCatalogue) {
  const endpoints = new Map(
    compiled.deployments.map((entry) => [entry.deploymentId, entry.endpointId]),
  );
  const prices = new Map(
    modelMetadata.endpoints.map((entry) => [entry.endpointId, entry.prices]),
  );
  return ({ routes }: Pick<CodingAgentPair, "routes">) => {
    const costs = routes.flatMap(({ deploymentIds }) =>
      deploymentIds.map((id) => {
        const price = prices.get(endpoints.get(id) ?? "");
        return (
          (PAIR_TOKENS.input * Number(price?.input ?? 0) +
            PAIR_TOKENS.output * Number(price?.output ?? 0)) /
          1e6
        );
      }),
    );
    return costs.length === 0 ? ROUTER_PAIR_USD : Math.max(...costs);
  };
}

/**
 * The pairs a selection names: pair ids separated by spaces, commas or lines,
 * where `*` matches anything and an id without its `@<host>` means every
 * host. Each must match a pair, so a mistyped one fails instead of testing
 * nothing.
 */
export function selectPairs(
  pairs: readonly CodingAgentPair[],
  selection: string,
): readonly CodingAgentPair[] {
  const patterns = selection.split(/[\s,]+/u).filter(Boolean);
  const selected = new Set<CodingAgentPair>();
  for (const pattern of patterns) {
    const matcher = new RegExp(
      `^${pattern
        .split("*")
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"))
        .join(".*")}$`,
      "u",
    );
    const matched = pairs.filter(
      ({ id }) =>
        matcher.test(id) ||
        (!pattern.includes("@") && matcher.test(id.replace(/@[^@]*$/u, ""))),
    );
    if (matched.length === 0)
      throw new Error(`no coding-agent pair matches ${pattern}`);
    for (const pair of matched) selected.add(pair);
  }
  return pairs.filter((pair) => selected.has(pair));
}
