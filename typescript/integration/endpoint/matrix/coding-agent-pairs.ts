// Every coding agent on every host of every model: the pairs the live sweep
// (coding-agents.integration.test.ts) runs. It loads nothing built, so a
// planner can list them from the committed catalogue alone.
import { singleWireOperation } from "../../../packages/provider-configuration/src/group-operations.ts";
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
 * speaks, and any further API it can use on a ranked router. These are
 * candidates. Connect chooses the actual API from the live profiles.
 */
export const CODING_AGENTS: Readonly<
  Record<
    string,
    {
      client: Client;
      protocols: readonly Protocol[];
      routerProtocols?: readonly Protocol[];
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
    routerProtocols: ["messages"],
  },
  opencode: {
    client: "opencode",
    protocols: ["chat-completions", "responses"],
  },
  pi: {
    client: "pi",
    protocols: ["chat-completions", "responses"],
    routerProtocols: ["messages"],
  },
  "grok-build": {
    client: "grok-build",
    protocols: ["responses", "chat-completions"],
  },
  "kimi-code": {
    client: "kimi-code",
    protocols: ["messages", "responses"],
    routerProtocols: ["chat-completions"],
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
  },
  cline: {
    client: "cline",
    protocols: ["chat-completions"],
    routerProtocols: ["responses"],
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
        operationId: string;
        fidelityAdmission?: {
          degradationDecisions: readonly (readonly unknown[])[];
        };
        requiresExplicitToolChoice?: true;
        maxToolDefinitions?: number;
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
      operations: { operationId: string; providerDialectId: string }[];
    }[];
  };
};

/** Endpoint list prices in USD per million tokens and per hosted tool unit. */
export type PriceCatalogue = {
  compiled: Pick<PairCatalogue["compiled"], "deployments">;
  modelMetadata: {
    endpoints: readonly {
      endpointId: string;
      prices?: {
        input?: string | number;
        output?: string | number;
        toolCalls?: { web_search?: string | number };
      };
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
  /** `<agent>/<model>@<host>`, or `<agent>/<model>` for an unpinned router. */
  id: string;
  agent: string;
  model: string;
  /** Absent for a router using every available host. */
  provider?: string;
  router?: true;
  client: Client;
  /** Candidate routes in client API order. */
  routes: readonly CodingAgentRoute[];
  /**
   * The host serves the model only buffered, and every agent streams its
   * turns: the gateway refuses the pair before dispatch, so it is listed and
   * never run. Its routes name the buffered members.
   */
  unsupported?: "streaming";
};

function definedMinimum(values: readonly (number | undefined)[]) {
  const defined = values.filter((value) => value !== undefined);
  return defined.length === 0 ? undefined : Math.min(...defined);
}

type Deployment = PairCatalogue["compiled"]["deployments"][number];

/** The same operation must both serve function calls and allow automatic selection. */
function runsAgents(deployment: Deployment, operationId: string) {
  return deployment.operations.some(
    (operation) =>
      operation.operationId === operationId &&
      !operation.requiresExplicitToolChoice &&
      operation.maxToolDefinitions !== 1 &&
      operation.effectiveBehaviorBindings.some(({ behaviorContractId }) =>
        /\.function-roundtrip\.v\d+$/u.test(behaviorContractId),
      ),
  );
}

const STREAMING = /\.streaming\.v\d+$/u;

function streams(deployment: Deployment, operationId: string) {
  return deployment.operations.some(
    (operation) =>
      operation.operationId === operationId &&
      operation.effectiveBehaviorBindings.some(({ behaviorContractId }) =>
        STREAMING.test(behaviorContractId),
      ),
  );
}

/**
 * Each host's routes from its members that stream, or, for a host with none,
 * from its buffered members, marked as a pair no agent can use.
 */
function hostRoutes(
  candidates: readonly {
    protocol: Protocol;
    serving: readonly Deployment[];
    streaming: ReadonlySet<Deployment>;
    groupId?: string;
  }[],
) {
  const streamed = new Map<string, CodingAgentRoute[]>();
  const buffered = new Map<string, CodingAgentRoute[]>();
  for (const { protocol, serving, streaming, groupId } of candidates) {
    for (const [provider, members] of Map.groupBy(
      serving,
      (member) => member.providerId,
    )) {
      const live = members.filter((member) => streaming.has(member));
      const into = live.length ? streamed : buffered;
      const routes = into.get(provider) ?? [];
      routes.push(
        planningRoute(protocol, live.length ? live : members, groupId),
      );
      into.set(provider, routes);
    }
  }
  return [...new Set([...streamed.keys(), ...buffered.keys()])]
    .sort()
    .map((provider) => {
      const routes = streamed.get(provider);
      return routes
        ? { provider, routes }
        : {
            provider,
            routes: buffered.get(provider)!,
            unsupported: "streaming" as const,
          };
    });
}

function planningRoute(
  protocol: Protocol,
  serving: readonly Deployment[],
  groupId?: string,
): CodingAgentRoute {
  const limits = serving.map((deployment) => deployment.limits);
  const maxOutputTokens = definedMinimum(
    limits.map((limit) => limit?.maxOutputTokens),
  );
  return {
    protocol,
    clientDialectId: DIALECTS[protocol],
    contextWindow:
      definedMinimum(limits.map((limit) => limit?.contextWindowTokens)) ??
      DEFAULT_CONTEXT_WINDOW,
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    deploymentIds: serving.map((deployment) => deployment.deploymentId),
    ...(groupId === undefined ? {} : { groupId }),
  };
}

/**
 * Named models are pinned to each host. Router pins are opt-in only. Use
 * every Group for a model and API, since separate Groups may reach different
 * hosts and catalogue order must not decide which one gets exercised.
 */
export function codingAgentPairs(
  catalogue: PairCatalogue,
  routers: PairRouters = { routers: [] },
  { isolatedRouters = false, mixedModels = false } = {},
): readonly CodingAgentPair[] {
  const { deployments, deploymentGroups } = catalogue.compiled;
  const byId = new Map(deployments.map((entry) => [entry.deploymentId, entry]));
  // A catalogue that binds no streaming at all (an invented one) says nothing
  // about it, so only one that binds some leaves its buffered hosts unused.
  const statesStreaming = deploymentGroups.some((group) =>
    group.deploymentIds.some((id) =>
      streams(byId.get(id)!, singleWireOperation(group).operationId),
    ),
  );
  const eligible = deploymentGroups.flatMap((group) => {
    if (!group.enabled || !group.capabilities.includes(FUNCTION_TOOLS))
      return [];
    const { operationId } = singleWireOperation(group);
    const serving = group.deploymentIds
      .map((id) => byId.get(id)!)
      .filter((deployment) => runsAgents(deployment, operationId));
    const streaming = new Set(
      serving.filter(
        (deployment) => !statesStreaming || streams(deployment, operationId),
      ),
    );
    return serving.length === 0 ? [] : [{ ...group, serving, streaming }];
  });
  const groups = Map.groupBy(eligible, (group) => group.publicModelId);
  const byGroupId = new Map(eligible.map((group) => [group.groupId, group]));
  const models = [...groups.keys()].sort();
  return Object.entries(CODING_AGENTS).flatMap(([agent, setup]) => {
    const { client } = setup;
    const hosted = models.flatMap((model) =>
      hostRoutes(
        setup.protocols.flatMap((protocol) =>
          groups
            .get(model)!
            .filter((group) => group.clientDialectId === DIALECTS[protocol])
            .map((group) => ({ ...group, protocol })),
        ),
      ).map(({ provider, ...routes }) => ({
        id: `${agent}/${model}@${provider}`,
        agent,
        model,
        provider,
        client,
        ...routes,
      })),
    );
    // Only an explicit selector may bill a mixed named route. An ordinary
    // model wildcard still exercises each host in isolation.
    const mixedNamed: CodingAgentPair[] = mixedModels
      ? models.flatMap((model) => {
          const routes = setup.protocols.flatMap((protocol) => {
            const serving = new Set(
              groups
                .get(model)!
                .flatMap((group) =>
                  group.clientDialectId === DIALECTS[protocol]
                    ? [...group.streaming]
                    : [],
                ),
            );
            return serving.size ? [planningRoute(protocol, [...serving])] : [];
          });
          return routes.length
            ? [
                {
                  id: agent + "/" + model + "@all-providers",
                  model,
                  agent,
                  client,
                  routes,
                },
              ]
            : [];
        })
      : [];
    const routed = routers.routers.flatMap(({ publicModelId: model, row }) => {
      if (!row?.enabled) return [];
      const protocols = [...setup.protocols, ...(setup.routerProtocols ?? [])];
      const groups = row.models.flatMap((entry) => entry.deploymentGroups);
      const candidates = protocols.flatMap((protocol) => {
        const members = groups.flatMap(({ clientDialectId, groupId }) =>
          clientDialectId === DIALECTS[protocol]
            ? [byGroupId.get(groupId)]
            : [],
        );
        const serving = new Set(
          members.flatMap((group) => group?.serving ?? []),
        );
        const streaming = new Set(
          members.flatMap((group) => [...(group?.streaming ?? [])]),
        );
        return serving.size
          ? [{ protocol, serving: [...serving], streaming }]
          : [];
      });
      // The router itself sends a streamed turn only to members that stream.
      const live = candidates.flatMap(({ protocol, streaming }) =>
        streaming.size ? [{ protocol, serving: [...streaming] }] : [],
      );
      if (!candidates.length) return [];
      const id = `${agent}/${model}`;
      const mixed: CodingAgentPair = {
        id,
        agent,
        model,
        client,
        router: true,
        routes: live.map(({ protocol, serving }) =>
          planningRoute(protocol, serving),
        ),
      };
      const isolated = hostRoutes(candidates).map(
        ({ provider, ...routes }) => ({
          ...mixed,
          id: `${id}@${provider}`,
          provider,
          ...routes,
        }),
      );
      if (!isolatedRouters) return live.length ? [mixed] : [];
      return [...(live.length ? [mixed] : []), ...isolated];
    });
    return [...hosted, ...mixedNamed, ...routed].filter(
      ({ id }) => !REFUSED_BY_HOST.has(id),
    );
  });
}

// Compute negative expectations independently of the gateway's decision.
// A missing binding on one fallback does not imply the whole route must refuse.
export function cachedSearchTargets({
  compiled,
}: PairCatalogue): ReadonlySet<string> {
  const targets = new Set<string>();
  for (const deployment of compiled.deployments) {
    if (
      deployment.operations.some(
        (operation) =>
          operation.effectiveBehaviorBindings.some(({ behaviorContractId }) =>
            /^behavior\.openai\.responses\.(cached-)?web-search\.v1$/u.test(
              behaviorContractId,
            ),
          ) ||
          operation.fidelityAdmission?.degradationDecisions.some(
            ([name, caller]) =>
              name === "translate-cached-web-search" &&
              caller === DIALECTS.responses,
          ),
      )
    )
      targets.add(deployment.deploymentId);
  }
  return targets;
}

// A live-search helper can run alongside ordinary text turns. Only expect
// its refusal on routes whose every operation positively states cached-only
// support and has no separate live translation.
export function searchTargets(catalogue: PairCatalogue) {
  const cachedOnlyTargets = new Set<string>();
  for (const { deploymentId, operations } of catalogue.compiled.deployments) {
    if (
      operations.length &&
      operations.every(
        (op) =>
          op.effectiveBehaviorBindings.some(
            (b) =>
              b.behaviorContractId ===
              "behavior.openai.responses.cached-web-search.v1",
          ) &&
          !op.effectiveBehaviorBindings.some(
            (b) =>
              b.behaviorContractId ===
              "behavior.openai.responses.web-search.v1",
          ) &&
          !op.fidelityAdmission?.degradationDecisions.some(
            ([name]) => typeof name === "string" && name.includes("web-search"),
          ),
      )
    )
      cachedOnlyTargets.add(deploymentId);
  }
  return { cachedTargets: cachedSearchTargets(catalogue), cachedOnlyTargets };
}

/** The tokens a pair takes, most of them the agent's own instructions and tools. */
const PAIR_TOKENS = { input: 30_000, output: 1_000 };
/** What a router's pair might cost, whatever it picks. */
const ROUTER_PAIR_USD = 0.1;

type PairEstimate = {
  estimateUsd: number;
  /** One unit on the deployment supplying the estimate, including explicit zero. */
  searchFeeUsd?: number;
  /** At least one search-capable candidate lacks a usable rate. */
  unknownSearchFee: boolean;
};

function supportsHostedSearch(deployment: Deployment) {
  return deployment.operations.some(
    (operation) =>
      operation.effectiveBehaviorBindings.some(({ behaviorContractId }) =>
        /\.(?:google-search|(?:cached-)?web-search)\.v\d+$/u.test(
          behaviorContractId,
        ),
      ) ||
      operation.fidelityAdmission?.degradationDecisions.some(
        ([name]) =>
          typeof name === "string" &&
          /^translate-(?:cached|hosted)-web-search(?:-explicit)?$/u.test(name),
      ),
  );
}

/**
 * Reserve the highest combined estimate on one deployment. Only a search
 * proof plans one billable search unit. Actual query counts can vary.
 */
export function pairCost(
  { compiled, modelMetadata }: PriceCatalogue,
  mode: "smoke" | "uuid" | "search" = "smoke",
) {
  const prices = new Map(
    modelMetadata.endpoints.map((entry) => [entry.endpointId, entry.prices]),
  );
  const costs = new Map<string, PairEstimate>();
  for (const deployment of compiled.deployments) {
    const price = prices.get(deployment.endpointId);
    const tokens =
      (PAIR_TOKENS.input * Number(price?.input ?? 0) +
        PAIR_TOKENS.output * Number(price?.output ?? 0)) /
      1e6;
    const search = mode === "search" && supportsHostedSearch(deployment);
    const rate = price?.toolCalls?.web_search;
    const fee = Number(rate);
    const priced =
      search &&
      Number.isFinite(fee) &&
      fee >= 0 &&
      (typeof rate === "number" ||
        (typeof rate === "string" && rate.trim() !== ""));
    costs.set(deployment.deploymentId, {
      estimateUsd:
        (Number.isFinite(tokens) && tokens > 0 ? tokens : 0) +
        (priced ? fee : 0),
      ...(priced ? { searchFeeUsd: fee } : {}),
      unknownSearchFee: search && !priced,
    });
  }
  type Pair = Pick<CodingAgentPair, "routes" | "unsupported">;
  function details({ routes, unsupported }: Pair): PairEstimate {
    // A pair the gateway refuses before dispatch is never run.
    if (unsupported !== undefined)
      return { estimateUsd: 0, unknownSearchFee: false };
    let dearest: PairEstimate | undefined;
    let unknownSearchFee = false;
    let hasTokenCost = false;
    for (const { deploymentIds } of routes) {
      for (const id of deploymentIds) {
        const cost = costs.get(id);
        if (!cost) continue;
        unknownSearchFee ||= cost.unknownSearchFee;
        hasTokenCost ||= cost.estimateUsd > (cost.searchFeeUsd ?? 0);
        if (
          !dearest ||
          cost.estimateUsd > dearest.estimateUsd ||
          (cost.estimateUsd === dearest.estimateUsd &&
            (cost.searchFeeUsd ?? -1) > (dearest.searchFeeUsd ?? -1))
        )
          dearest = cost;
      }
    }
    // Keep the token reserve when all hosts have free or missing token rates.
    // The fee for search is additional even on a free-token host.
    return {
      ...dearest,
      estimateUsd:
        (dearest?.estimateUsd ?? 0) + (hasTokenCost ? 0 : ROUTER_PAIR_USD),
      unknownSearchFee,
    };
  }
  return Object.assign((pair: Pair) => details(pair).estimateUsd, { details });
}

/**
 * The pairs a selection names: pair ids separated by spaces, commas or lines,
 * where `*` matches anything and an id without its `@<host>` means every
 * host for named models. Provider-isolated routers require both the router
 * namespace and an explicit @host pattern. Existing wildcards stay bounded.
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
    const isolatedRouter = pattern.includes("/aa/") && pattern.includes("@");
    const matched = pairs.filter(({ id, router, provider }) => {
      if (id.endsWith("@all-providers") && !pattern.endsWith("@all-providers"))
        return false;
      if (router && provider !== undefined && !isolatedRouter) return false;
      return (
        matcher.test(id) ||
        (!pattern.includes("@") && matcher.test(id.replace(/@[^@]*$/u, "")))
      );
    });
    if (matched.length === 0) {
      if (REFUSED_BY_HOST.has(pattern))
        throw new Error(
          `${pattern} requires a reasoning summary the pinned host refuses`,
        );
      throw new Error(`no coding-agent pair matches ${pattern}`);
    }
    for (const pair of matched) selected.add(pair);
  }
  return pairs.filter((pair) => selected.has(pair));
}
