import { memberSlice } from "@tokedex/provider-configuration/group-operations";
import { PROVIDER_WIRES } from "@tokedex/llm-replay";
import { EndpointIntegrationError } from "../errors.ts";
import { COMPILED_NATIVE_WIRES } from "../mock/providers.ts";
import {
  CHAT_CONTROL_REQUIREMENTS,
  evaluateMemberBehavior,
  pairedBehaviorBindings,
} from "../../../packages/engine/src/contracts/request-behavior.ts";
import type {
  BehaviorContractDefinition,
  ParameterDomainDefinition,
} from "@tokedex/provider-configuration";
import type { CanonicalResponseRequest } from "@tokedex/core/ir";
import { CHAT_REASONING_OUTPUT } from "@tokedex/provider-configuration";

type ControlDegradation = {
  degradationId: string;
  operationId?: string;
  action?: string;
  semanticClass?: string;
  when?: { canonicalPath?: string; semanticFeatureId?: string };
  resultContract?: { kind?: string; reportCode?: string };
};

type BehaviorBinding = {
  behaviorContractId: string;
  parameterBindings: { parameterId: string; parameterDomainId: string }[];
};

export type CompiledAuthorityGroup = {
  groupId: string;
  enabled: boolean;
  discovery?: { listed?: boolean };
  addressable?: false;
  publicModelId: string;
  clientDialectId: string;
  capabilities?: string[];
  deploymentIds: string[];
  operations: {
    operationId?: string;
    providerDialectId: string;
    fidelityAdmission?: {
      requestModes: string[];
      degradationDecisions?: ControlDegradation[];
    };
    reviewedDegradationApprovals?: ControlDegradation[];
    effectiveBehaviorBindings?: BehaviorBinding[];
  }[];
  routingStrategy?: {
    routingStrategyId?: string;
  };
  totalNativeAttemptCeiling?: number;
};
export type CompiledAuthorityDeployment = {
  deploymentId: string;
  enabled: boolean;
  providerId: string;
  upstreamModelId: string;
  variants?: { reasoning?: string }[];
  limits?: {
    contextWindowTokens?: number;
    maxNativeAttempts?: number;
    maxOutputTokens?: number;
  };
  operations: {
    operationId: string;
    providerDialectId: string;
    effectiveBehaviorBindings: BehaviorBinding[];
    requiresExplicitToolChoice?: true;
    fidelityAdmission?: { degradationDecisions?: ControlDegradation[] };
    reviewedDegradationApprovals?: ControlDegradation[];
  }[];
};
export type CompiledAuthorityModelGroup = {
  modelGroupId: string;
  enabled: boolean;
  discovery?: { listed?: boolean };
  publicModelId: string;
  modelGroupStrategy: { modelGroupStrategyId: string };
  maxRequestNativeAttempts: number;
  clientDialects: {
    clientDialectId: string;
    candidates: { modelId: string; groupId: string }[];
    contextWindowTokens?: number;
  }[];
};
export type CompiledAuthorityDocument = {
  deploymentGroups: CompiledAuthorityGroup[];
  deployments: CompiledAuthorityDeployment[];
  modelGroups?: CompiledAuthorityModelGroup[];
  behaviorContractDefinitions?: {
    behaviorContractId: string;
    capabilityId: string;
  }[];
  parameterDomainDefinitions?: {
    parameterDomainId: string;
    parameterId?: string;
    domain: { kind: string; values?: string[] };
  }[];
};
/**
 * A deployment a route can pick, with the provider dialect and the fidelity
 * policies its group admits.
 */
export type CompiledRouteDeployment = CompiledAuthorityDeployment & {
  groupId?: string;
  providerDialectId: string;
  fidelityRequestModes: readonly string[];
  requiresExplicitToolChoice?: true;
  /** Selected member capabilities constrained by its public Group. */
  capabilities: readonly string[];
  /** The reviewed degradations that Group may report. */
  degradationIds: readonly string[];
  /** The request paths those degradations approximate. */
  approximatedPaths: readonly string[];
  /** Efforts admitted by both the selected member and its public Group. */
  reasoningEffortValues?: readonly string[];
  reasoningOutputObservation?: Readonly<Record<string, string>>;
};
/**
 * What one public model id reaches on one dialect: a DeploymentGroup, or a
 * ModelGroup whose deployments are its candidates' in candidate order.
 */
export type CompiledRoute = {
  /** The DeploymentGroup's id, or for a ModelGroup route the ModelGroup's. */
  groupId: string;
  strategy: string;
  /** The most native attempts one request may make across the group. */
  attemptCeiling: number | undefined;
  deployments: readonly CompiledRouteDeployment[];
  /** The window the route advertises, or undefined when it seals none. */
  contextWindowTokens: number | undefined;
};
/** The compiled dialect each matrix protocol addresses. */
const CLIENT_DIALECT_IDS_BY_PROTOCOL: Readonly<Record<string, string>> =
  Object.freeze({
    "chat-completions": "openai.chat-completions",
    messages: "anthropic.messages",
    responses: "openai.responses",
  });

function clientDialectIdForProtocol(protocol: string) {
  const dialect = CLIENT_DIALECT_IDS_BY_PROTOCOL[protocol];
  if (dialect === undefined) {
    throw new EndpointIntegrationError(`no compiled dialect for ${protocol}`);
  }
  return dialect;
}

/**
 * Same-identity conjunction, like the engine's pairedBehaviorBindings:
 * omission at either ceiling removes the effort parameter. Undefined when
 * no paired effort remains or a domain is not an enum.
 */
function reasoningEffortValues(
  authority: CompiledAuthorityDocument,
  ceiling: readonly BehaviorBinding[],
  member: readonly BehaviorBinding[],
) {
  const domains = member
    .flatMap((binding) => {
      const restriction = ceiling.find(
        (candidate) =>
          candidate.behaviorContractId === binding.behaviorContractId,
      );
      const memberEffort = binding.parameterBindings.filter(
        (parameter) => parameter.parameterId === "reasoning.effort",
      );
      const publicEffort =
        restriction?.parameterBindings.filter(
          (parameter) => parameter.parameterId === "reasoning.effort",
        ) ?? [];
      return memberEffort.length === 0 || publicEffort.length === 0
        ? []
        : [...memberEffort, ...publicEffort];
    })
    .map(
      (parameter) =>
        authority.parameterDomainDefinitions?.find(
          (definition) =>
            definition.parameterDomainId === parameter.parameterDomainId,
        )?.domain,
    );
  if (
    domains.length === 0 ||
    domains.some((domain) => domain?.kind !== "enum")
  ) {
    return undefined;
  }
  const [first, ...rest] = domains.map((domain) => domain!.values ?? []);
  return first!.filter((value) =>
    rest.every((values) => values.includes(value)),
  );
}

/**
 * A deployment whose compiled auth profile signs each request (AWS SigV4).
 * The replay double serves no signed member yet: it cannot replay a signed
 * stream or a signed fault exchange. So a replay session leaves such a member
 * unready, its Group replays through its other members, and the member needs
 * no replay fixture and is no fault target.
 */
function signsEachRequest(deployment: {
  readonly operations?: readonly object[] | undefined;
}) {
  return (
    deployment.operations?.some(
      (operation) =>
        (operation as { authProfile?: { type?: unknown } }).authProfile
          ?.type === "aws-sigv4",
    ) ?? false
  );
}

/**
 * A deployment whose compiled auth profile first exchanges its key for an
 * access token (Vertex's service account). The replay double fronts no token
 * endpoint, so a replay session can't authorize such a member.
 */
function exchangesToken(deployment: {
  readonly operations?: readonly object[] | undefined;
}) {
  return (
    deployment.operations?.some(
      (operation) =>
        (operation as { authProfile?: { type?: unknown } }).authProfile
          ?.type === "oauth2-jwt-bearer",
    ) ?? false
  );
}

/**
 * A deployment the replay double has no recordings for in an ordinary
 * session: it signs each request, or its recorder wire's origin is a tenant
 * template. A replay session binds it no slot and leaves it unready, so its
 * Group replays through its other members, and it needs no replay fixture
 * and is no fault target. A session whose cells pin a Group to such a member
 * names it in `ready`: only those cells reach it, and its recordings serve
 * them. A member that exchanges its key for a token stays unready even then:
 * no recording serves the exchange.
 */
function replayUnready(
  deployment: {
    readonly deploymentId?: string;
    readonly providerId: string;
    readonly operations?: readonly object[] | undefined;
  },
  ready: ReadonlySet<string> = new Set(),
) {
  if (exchangesToken(deployment)) return true;
  if (
    deployment.deploymentId !== undefined &&
    ready.has(deployment.deploymentId)
  )
    return false;
  if (signsEachRequest(deployment)) return true;
  return (
    deployment.operations?.some((operation) => {
      const wire =
        COMPILED_NATIVE_WIRES[
          (operation as { providerDialectId?: string }).providerDialectId ?? ""
        ];
      return PROVIDER_WIRES.some(
        (entry) =>
          entry.provider === deployment.providerId &&
          entry.wire === wire &&
          entry.upstreamBase.includes("{"),
      );
    }) ?? false
  );
}

/**
 * A route as a request's provider pin narrows it: only the members on the
 * pinned providers, as the gateway's `x-tokedex-provider` header admits them.
 * An unpinned cell keeps its whole route.
 */
function pinnedRoute<
  T extends {
    readonly deployments: readonly { readonly providerId: string }[];
  },
>(route: T, providers: readonly string[] | undefined): T {
  return providers === undefined
    ? route
    : {
        ...route,
        deployments: route.deployments.filter((deployment) =>
          providers.includes(deployment.providerId),
        ),
      };
}

/**
 * The member a continuation fixture seeds its lease on: the route's last one
 * that replay serves. A replay session leaves the others unready, so a lease
 * on one of them could never be resumed.
 */
function continuationSeedDeployment(route: CompiledRoute) {
  return route.deployments
    .filter((deployment) => !replayUnready(deployment))
    .at(-1);
}

/**
 * The line a replay session prints naming each enabled member it leaves
 * unready and why, or undefined when it leaves none.
 */
function replayUnreadyLine(
  deployments: readonly {
    readonly deploymentId: string;
    readonly providerId: string;
    readonly enabled?: boolean;
    readonly operations?: readonly object[] | undefined;
  }[],
  ready: ReadonlySet<string> = new Set(),
) {
  const named = deployments
    .filter(
      (deployment) =>
        deployment.enabled !== false && replayUnready(deployment, ready),
    )
    .map(
      (deployment) =>
        `${deployment.deploymentId} (${signsEachRequest(deployment) ? "signs each request" : exchangesToken(deployment) ? "exchanges its key for a token" : "no reviewed recorder wire"})`,
    )
    .sort();
  return named.length === 0
    ? undefined
    : `replay leaves ${named.length} member(s) unready, replaying their Groups through the other members: ${named.join(", ")}`;
}

/** A group's enabled deployments, each with the facts of the slice that serves it. */
function groupDeployments(
  authority: CompiledAuthorityDocument,
  group: CompiledAuthorityGroup,
): CompiledRouteDeployment[] {
  return group.deploymentIds.flatMap((deploymentId) => {
    const deployment = authority.deployments.find(
      (candidate) => candidate.deploymentId === deploymentId,
    );
    if (deployment === undefined) {
      throw new EndpointIntegrationError(
        `compiled group ${group.groupId} names missing deployment ${deploymentId}`,
      );
    }
    const slice = memberSlice(group, deployment);
    const decisions = slice.fidelityAdmission?.degradationDecisions ?? [];
    const groupFacts = {
      groupId: group.groupId,
      providerDialectId: slice.providerDialectId,
      degradationIds: decisions.map((decision) => decision.degradationId),
      approximatedPaths: [
        ...new Set(
          decisions.flatMap((decision) =>
            decision.action !== "approximate" ||
            decision.when?.canonicalPath === undefined
              ? []
              : [decision.when.canonicalPath],
          ),
        ),
      ],
      fidelityRequestModes: slice.fidelityAdmission?.requestModes ?? [],
    };
    const operation = deployment.operations?.find(
      (candidate) => candidate.operationId === slice.operationId,
    );
    if (operation === undefined) {
      throw new EndpointIntegrationError(
        `compiled group ${group.groupId} deployment ${deploymentId} is missing operation ${slice.operationId}`,
      );
    }
    const publicBindings = slice.effectiveBehaviorBindings ?? [];
    const memberBindings = operation.effectiveBehaviorBindings.filter(
      (binding) =>
        publicBindings.some(
          (ceiling) =>
            ceiling.behaviorContractId === binding.behaviorContractId,
        ),
    );
    const boundCapabilities = new Set(
      (authority.behaviorContractDefinitions ?? [])
        .filter((definition) =>
          memberBindings.some(
            (binding) =>
              binding.behaviorContractId === definition.behaviorContractId,
          ),
        )
        .map((definition) => definition.capabilityId),
    );
    const capabilities = (group.capabilities ?? []).filter((capability) =>
      boundCapabilities.has(capability),
    );
    const efforts = reasoningEffortValues(
      authority,
      publicBindings,
      memberBindings,
    );
    const observation = memberBindings.find(
      (binding) =>
        binding.behaviorContractId === CHAT_REASONING_OUTPUT.behaviorContractId,
    );
    const publicObservation = publicBindings.find(
      (binding) =>
        binding.behaviorContractId === CHAT_REASONING_OUTPUT.behaviorContractId,
    );
    const observed = Object.fromEntries(
      (observation?.parameterBindings ?? []).flatMap((parameter) => {
        const publicParameter = publicObservation?.parameterBindings.find(
          (entry) => entry.parameterId === parameter.parameterId,
        );
        const domain = (id: string | undefined) =>
          authority.parameterDomainDefinitions?.find(
            (entry) => entry.parameterDomainId === id,
          )?.domain;
        const memberDomain = domain(parameter.parameterDomainId);
        const publicDomain = domain(publicParameter?.parameterDomainId);
        if (memberDomain?.kind !== "enum" || publicDomain?.kind !== "enum")
          return [];
        const values =
          memberDomain.values?.filter((value) =>
            publicDomain.values?.includes(value),
          ) ?? [];
        if (values.length !== 1)
          throw new EndpointIntegrationError(
            "contradictory Chat reasoning output observation",
          );
        return [[parameter.parameterId, values[0]!]];
      }),
    );
    return deployment.enabled === true
      ? [
          {
            ...deployment,
            ...groupFacts,
            ...(operation.requiresExplicitToolChoice
              ? { requiresExplicitToolChoice: true as const }
              : {}),
            capabilities,
            reasoningOutputObservation: observed,
            ...(efforts === undefined
              ? {}
              : { reasoningEffortValues: Object.freeze(efforts) }),
          },
        ]
      : [];
  });
}

/** A group's route window, the fact that gates its compaction cells. */
export function groupContextWindowTokens(
  authority: CompiledAuthorityDocument,
  group: CompiledAuthorityGroup,
) {
  return largestWindow(groupDeployments(authority, group));
}

/** The largest sealed window (a Group advertises what its most capable member serves), or undefined when any deployment seals none. */
function largestWindow(deployments: readonly CompiledRouteDeployment[]) {
  if (deployments.length === 0) return undefined;
  const windows = deployments.map(
    (deployment) => deployment.limits?.contextWindowTokens,
  );
  return windows.every((window) => typeof window === "number")
    ? Math.max(...windows)
    : undefined;
}

/**
 * The fidelity policy a route's serving deployment answers a request for
 * `requested` with, as the engine resolves it: the policy its group admits,
 * with best effort clamped to strict on a strict-only group. Undefined when
 * the deployment is not one the route can pick.
 */
function admittedFidelityPolicy(
  route: CompiledRoute,
  deploymentId: string | undefined,
  requested: string,
) {
  const deployment = route.deployments.find(
    (deployment) => deployment.deploymentId === deploymentId,
  );
  return deployment && admittedEntryFidelityPolicy(deployment, requested);
}

export function admittedEntryFidelityPolicy(
  deployment: Pick<CompiledRouteDeployment, "fidelityRequestModes">,
  requested: string,
) {
  const modes = deployment.fidelityRequestModes;
  if (modes === undefined) return undefined;
  if (modes.includes(requested)) return requested;
  return requested === "best_effort" && modes.includes("strict")
    ? "strict"
    : undefined;
}

/** Evaluate concrete tool-loop controls with the engine's retained loss approval. */
export function admitsReasoningToolControls(
  authority: CompiledAuthorityDocument,
  deployment: CompiledRouteDeployment,
  requested: string,
  effort?: string,
  turn?: "required" | "none" | "auto",
) {
  const group = authority.deploymentGroups.find(
    (group) => group.groupId === deployment.groupId,
  );
  if (group === undefined) return false;
  const policy = admittedEntryFidelityPolicy(deployment, requested);
  if (policy === undefined) return false;
  const slice = memberSlice(group, deployment);
  const operation = deployment.operations?.find(
    (operation) => operation.operationId === slice.operationId,
  );
  if (operation === undefined) return false;
  const definitions = new Map(
    authority.behaviorContractDefinitions?.map((entry) => [
      entry.behaviorContractId,
      entry as BehaviorContractDefinition,
    ]),
  );
  const domains = new Map(
    authority.parameterDomainDefinitions?.map((entry) => [
      entry.parameterDomainId,
      entry as ParameterDomainDefinition,
    ]),
  );
  const controls = CHAT_CONTROL_REQUIREMENTS.filter((control) =>
    (turn === undefined ? (["required", "none"] as const) : [turn]).some(
      (toolChoice) =>
        control.requested({ toolChoice } as CanonicalResponseRequest),
    ),
  );
  const ceiling = slice.effectiveBehaviorBindings ?? [];
  const results = evaluateMemberBehavior(
    [
      { capabilityId: "tools.function-roundtrip", parameters: [] },
      { capabilityId: "conversation.history", parameters: [] },
      ...controls.map((control) => ({
        capabilityId: control.capabilityId,
        parameters: [["control.honoring", "EXACT"]] as const,
      })),
      ...(effort === undefined
        ? []
        : [
            {
              capabilityId: "reasoning.control",
              parameters: [["reasoning.effort", effort]] as const,
            },
          ]),
    ],
    ceiling,
    pairedBehaviorBindings(ceiling, operation.effectiveBehaviorBindings),
    definitions,
    domains,
    {
      "control.honoring": "EXACT",
      ...(effort === undefined ? {} : { "reasoning.effort": effort }),
    },
    slice.operationId ?? "",
  );
  return (
    results.length > 0 &&
    results.every((result) => {
      if (result.kind === "supported") return true;
      if (result.kind !== "domain-mismatch" || policy !== "best_effort")
        return false;
      const control = controls.find(
        (entry) => entry.capabilityId === result.capabilityId,
      );
      if (control === undefined) return false;
      return (
        slice.fidelityAdmission?.degradationDecisions?.some(
          (decision) =>
            matchesControlDegradation(decision, control) &&
            slice.reviewedDegradationApprovals?.some(
              (retained) =>
                JSON.stringify(retained) === JSON.stringify(decision),
            ) &&
            memberRetainsDegradation(
              authority,
              deployment.deploymentId,
              decision,
            ),
        ) === true
      );
    })
  );
}

function matchesControlDegradation(
  decision: ControlDegradation,
  control: (typeof CHAT_CONTROL_REQUIREMENTS)[number],
) {
  return (
    decision.operationId === "chat.completions" &&
    decision.when?.semanticFeatureId === control.semanticFeatureId &&
    decision.when?.canonicalPath === control.path &&
    matchesControlLossResult(decision, control.reportCode)
  );
}

function matchesControlLossResult(
  decision: ControlDegradation,
  reportCode: string,
) {
  return (
    decision.semanticClass === "operational" &&
    decision.action === "forward_unhonoured" &&
    decision.resultContract?.kind === "reported-degradation" &&
    decision.resultContract?.reportCode === reportCode
  );
}

function memberRetainsDegradation(
  authority: CompiledAuthorityDocument,
  id: string,
  decision: ControlDegradation,
) {
  const member = authority.deployments.find(
    (member) => member.deploymentId === id,
  );
  return (
    member?.enabled === false ||
    member?.operations
      ?.find((operation) => operation.operationId === decision.operationId)
      ?.reviewedDegradationApprovals?.some(
        (retained) => JSON.stringify(retained) === JSON.stringify(decision),
      )
  );
}

/** Unknown preserves admission. Observed omission never means effort `none`. */
export function reasoningToolPolicy(
  authority: CompiledAuthorityDocument,
  route: CompiledRoute,
  fidelity: string,
): { excluded: boolean; effort?: string; allowAbsentReasoning?: true } {
  const policy = reasoningToolObservationPolicy(route);
  if (policy.effort !== undefined)
    assertReasoningToolWitness(authority, route, fidelity, policy.effort);
  return policy;
}

export function reasoningToolObservationPolicy(route: CompiledRoute): {
  excluded: boolean;
  effort?: string;
  allowAbsentReasoning?: true;
} {
  const observations = route.deployments.map(
    (deployment) => deployment.reasoningOutputObservation ?? {},
  );
  const missing = (value: string | undefined) =>
    value !== undefined && value !== "nonempty";
  if (
    observations.some(
      (observation) =>
        missing(observation["observation.tool-call.omitted.output"]) &&
        missing(observation["observation.tool-call.explicit.output"]),
    )
  ) {
    return { excluded: true };
  }
  // A recorded omitted-effort absence is not an empty reasoning string, and
  // cannot grant an unknown sibling permission to omit its reasoning.
  if (
    observations.length > 0 &&
    observations.every(
      (observation) =>
        ["absent", "null"].includes(
          observation["observation.tool-call.omitted.output"] ?? "",
        ) && observation["observation.tool-call.explicit.output"] === undefined,
    )
  )
    return { excluded: false, allowAbsentReasoning: true };
  const needsEffort = observations.some((observation) =>
    missing(observation["observation.tool-call.omitted.output"]),
  );
  if (!needsEffort) return { excluded: false };
  const witnesses = [
    ...new Set(
      observations
        .filter((observation) =>
          missing(observation["observation.tool-call.omitted.output"]),
        )
        .map((observation) => {
          if (
            observation["observation.tool-call.explicit.output"] !==
              "nonempty" ||
            observation["observation.final.explicit.output"] !== "nonempty"
          )
            throw new EndpointIntegrationError(
              "observed Chat omission requires an evidenced nonempty explicit tool and final turn",
            );
          return observation["observation.witness-effort"];
        }),
    ),
  ];
  const effort = witnesses.length === 1 ? witnesses[0] : undefined;
  if (effort === undefined || effort === "none") {
    throw new EndpointIntegrationError(
      "observed Chat reasoning witness cannot be admitted unchanged by every group/member on both tool turns",
    );
  }
  return { excluded: false, effort };
}

function assertReasoningToolWitness(
  authority: CompiledAuthorityDocument,
  route: CompiledRoute,
  fidelity: string,
  effort: string,
) {
  if (
    !route.deployments.every(
      (deployment) =>
        deployment.reasoningEffortValues?.includes(effort) &&
        admitsReasoningToolControls(authority, deployment, fidelity, effort),
    )
  ) {
    throw new EndpointIntegrationError(
      "observed Chat reasoning witness cannot be admitted unchanged by every group/member on both tool turns",
    );
  }
}

/** Forcing a tool must not turn off the reasoning this cell checks. */
export function reasoningToolChoice(route: CompiledRoute) {
  return route.deployments.every((member) =>
    member.operations?.some(
      (operation) =>
        operation.operationId === "chat.completions" &&
        operation.fidelityAdmission?.degradationDecisions?.some(
          (decision) =>
            decision.degradationId ===
            "pin-reasoning-effort-none-with-forced-tool-choice",
        ),
    ),
  )
    ? "auto"
    : "required";
}

/** First-turn selection is per deployment, including members of one Group. */
export function reasoningToolRoute(
  authority: CompiledAuthorityDocument,
  route: CompiledRoute,
  fidelity: string,
  effort?: string,
): CompiledRoute | undefined {
  const choice = reasoningToolChoice(route);
  const deployments = route.deployments.filter(
    (deployment) =>
      deployment.capabilities.includes("tools.function-roundtrip") &&
      admitsReasoningToolControls(
        authority,
        deployment,
        fidelity,
        effort,
        choice,
      ),
  );
  return deployments.length === 0 ? undefined : { ...route, deployments };
}

/** Never hide a selectable first-turn member that cannot resume the second turn. */
export function reasoningToolSelection(
  authority: CompiledAuthorityDocument,
  raw: CompiledRoute,
  fidelity: string,
) {
  // The Chat control rules can't judge a member on another API, which the engine may still pick.
  if (
    raw.deployments.some(
      (deployment) =>
        deployment.providerDialectId !== "openai.chat-completions" &&
        deployment.capabilities.includes("tools.function-roundtrip"),
    )
  )
    return undefined;
  const initial = reasoningToolRoute(authority, raw, fidelity);
  if (initial === undefined) return undefined;
  const observed = reasoningToolObservationPolicy(initial);
  if (observed.excluded) return undefined;
  const route =
    observed.effort === undefined
      ? initial
      : reasoningToolRoute(authority, raw, fidelity, observed.effort);
  if (route === undefined) {
    throw new EndpointIntegrationError(
      "observed Chat reasoning witness cannot be admitted unchanged by every group/member on both tool turns",
    );
  }
  const policy = reasoningToolPolicy(authority, route, fidelity);
  if (policy.excluded) return undefined;
  if (policy.effort !== observed.effort) {
    throw new EndpointIntegrationError(
      "reasoning witness changed its request-selectable observation cohort",
    );
  }
  if (
    !route.deployments.every((deployment) =>
      admitsReasoningToolControls(
        authority,
        deployment,
        fidelity,
        policy.effort,
        "none",
      ),
    )
  )
    return undefined;
  return { route, policy };
}

function listed(group: { enabled: boolean; discovery?: { listed?: boolean } }) {
  return group.enabled === true && group.discovery?.listed === true;
}

/**
 * The enabled, listed compiled group or ModelGroup a public model id
 * addresses on one matrix protocol, with its enabled deployments, or
 * undefined.
 */
function compiledRoute(
  authority: CompiledAuthorityDocument,
  publicModelId: string,
  protocol: string,
): CompiledRoute | undefined {
  const dialect = clientDialectIdForProtocol(protocol);
  const group = authority.deploymentGroups.find(
    (candidate) =>
      listed(candidate) &&
      candidate.addressable !== false &&
      candidate.publicModelId === publicModelId &&
      candidate.clientDialectId === dialect,
  );
  if (group !== undefined) {
    const deployments = groupDeployments(authority, group);
    return Object.freeze({
      groupId: group.groupId,
      strategy: group.routingStrategy?.routingStrategyId ?? "unknown",
      attemptCeiling: group.totalNativeAttemptCeiling,
      deployments: Object.freeze(deployments),
      contextWindowTokens: largestWindow(deployments),
    });
  }
  const modelGroup = (authority.modelGroups ?? []).find(
    (candidate) =>
      listed(candidate) && candidate.publicModelId === publicModelId,
  );
  const modelGroupDialect = modelGroup?.clientDialects.find(
    (candidate) => candidate.clientDialectId === dialect,
  );
  if (modelGroup === undefined || modelGroupDialect === undefined) {
    return undefined;
  }
  const deployments = modelGroupDialect.candidates.flatMap(({ groupId }) => {
    const member = authority.deploymentGroups.find(
      (candidate) => candidate.groupId === groupId,
    );
    if (member === undefined) {
      throw new EndpointIntegrationError(
        `compiled ModelGroup ${modelGroup.modelGroupId} names missing group ${groupId}`,
      );
    }
    return groupDeployments(authority, member);
  });
  return Object.freeze({
    groupId: modelGroup.modelGroupId,
    strategy: modelGroup.modelGroupStrategy.modelGroupStrategyId,
    attemptCeiling: modelGroup.maxRequestNativeAttempts,
    deployments: Object.freeze(deployments),
    contextWindowTokens:
      deployments.length === 0
        ? undefined
        : modelGroupDialect.contextWindowTokens,
  });
}

/**
 * The candidates of the ModelGroup a public model id reaches on one matrix
 * protocol, each with the upstream models its enabled deployments serve, or
 * undefined when the id reaches a DeploymentGroup or nothing there.
 */
function modelGroupCandidates(
  authority: CompiledAuthorityDocument,
  publicModelId: string,
  protocol: string,
) {
  const route = compiledRoute(authority, publicModelId, protocol);
  const modelGroup = (authority.modelGroups ?? []).find(
    (candidate) =>
      listed(candidate) &&
      candidate.publicModelId === publicModelId &&
      candidate.modelGroupId === route?.groupId,
  );
  const dialect = modelGroup?.clientDialects.find(
    (candidate) =>
      candidate.clientDialectId === clientDialectIdForProtocol(protocol),
  );
  if (dialect === undefined) return undefined;
  return dialect.candidates.flatMap(({ groupId }) => {
    const member = authority.deploymentGroups.find(
      (candidate) => candidate.groupId === groupId,
    );
    if (member === undefined) return [];
    return [
      {
        groupId,
        upstreamModelIds: [
          ...new Set(
            groupDeployments(authority, member).map(
              (deployment) => deployment.upstreamModelId,
            ),
          ),
        ],
      },
    ];
  });
}

export {
  CLIENT_DIALECT_IDS_BY_PROTOCOL,
  admittedFidelityPolicy,
  compiledRoute,
  continuationSeedDeployment,
  groupDeployments,
  modelGroupCandidates,
  pinnedRoute,
  replayUnready,
  replayUnreadyLine,
  signsEachRequest,
  clientDialectIdForProtocol,
};
