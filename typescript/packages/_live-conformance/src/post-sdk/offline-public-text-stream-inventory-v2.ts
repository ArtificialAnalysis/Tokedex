import { deploymentOperation, memberSlice } from '@tokedex/provider-configuration/group-operations';
import type { CompiledProviderConfiguration } from "@tokedex/provider-configuration";
import { nativeRequestPredicateFromCompiledV2 } from "./external-gateway-contract-v2.js";

/** The three reviewed client dialects; native Google remains outside this inventory. */
export const POST_SDK_REVIEWED_CLIENT_DIALECTS_V2 = [
  "anthropic.messages",
  "openai.chat-completions",
  "openai.responses",
] as const;

export type PostSdkReviewedClientDialectV2 = typeof POST_SDK_REVIEWED_CLIENT_DIALECTS_V2[number];

export const POST_SDK_SUPPORTED_PROVIDER_DIALECTS_V2 = [
  "anthropic.messages",
  "google.generate-content",
  "openai.chat-completions",
  "openai.responses",
] as const;

export type PostSdkSupportedProviderDialectV2 = typeof POST_SDK_SUPPORTED_PROVIDER_DIALECTS_V2[number];

export type PostSdkOfflinePublicTextStreamCellV2 = Readonly<{
  readonly id: string;
  readonly groupId: string;
  readonly deploymentId: string;
  readonly providerId: string;
  readonly canonicalModelId: string;
  readonly publicModelId: string;
  readonly upstreamModelId: string;
  readonly clientDialectId: PostSdkReviewedClientDialectV2;
  readonly providerDialectId: PostSdkSupportedProviderDialectV2;
  readonly stream: boolean;
  /** The native URL and credential header the relay predicate seals for this cell. */
  readonly nativeUrl: string;
  readonly nativeAuthorizationHeader: string;
}>;

function isReviewedClientDialect(value: string): value is PostSdkReviewedClientDialectV2 {
  return POST_SDK_REVIEWED_CLIENT_DIALECTS_V2.some((dialect) => dialect === value);
}

function isSupportedProviderDialect(value: string): value is PostSdkSupportedProviderDialectV2 {
  return POST_SDK_SUPPORTED_PROVIDER_DIALECTS_V2.some((protocol) => protocol === value);
}

/** A listed public Group the post-SDK inventories leave out, and why. */
export type PostSdkSkippedGroupV2 = Readonly<{
  groupId: string;
  providerDialectId: string;
  reason: "unsupported-provider-dialect";
}>;

/**
 * The enabled, listed public Groups whose provider dialect this suite has no
 * native fixtures for (Cohere's cohere.chat): both inventories skip them, and
 * this names each one with its reason.
 */
export function postSdkSkippedGroupsV2(compiled: CompiledProviderConfiguration): readonly PostSdkSkippedGroupV2[] {
  return compiled.deploymentGroups
    .filter((group) => group.enabled && group.discovery.listed && isReviewedClientDialect(group.clientDialectId))
    .flatMap((group) => group.operations.filter((slice) => !isSupportedProviderDialect(slice.providerDialectId))
      .map((slice) => ({ groupId: group.groupId, providerDialectId: slice.providerDialectId, reason: "unsupported-provider-dialect" as const })))
    .sort((left, right) => (left.groupId < right.groupId ? -1 : left.groupId > right.groupId ? 1 : 0));
}

// Auth profiles that present no static key: AWS SigV4 signs each request, and
// an OAuth 2.0 JWT bearer exchange (Vertex's service account) first trades its
// credential for an access token.
const NO_STATIC_KEY_PROFILES: ReadonlySet<unknown> = new Set(["aws-sigv4", "oauth2-jwt-bearer"]);

/**
 * A deployment whose compiled auth profile presents no static key: it signs
 * each request (AWS SigV4) or exchanges its credential for a token first.
 * The offline gateway double holds static-key wire contracts only, so such a
 * member has no offline cell yet.
 */
export function postSdkWithoutStaticKeyV2(deployment: { readonly operations?: readonly object[] }): boolean {
  return deployment.operations?.some(
    (operation) => NO_STATIC_KEY_PROFILES.has((operation as { authProfile?: { type?: unknown } }).authProfile?.type),
  ) ?? false;
}

/**
 * One deployment per distinct endpoint of a Group, in member order.
 * Deployments of one endpoint share every fact the inventories read, so the
 * first stands for them; members on different endpoints each get their own cells. The artifact
 * runners never execute a Group on several hosts, so these cells are the only
 * check of its members' native facts. A member whose compiled auth profile
 * presents no static key (AWS SigV4, a token exchange) is left out: the
 * offline gateway double holds static-key wire contracts only, so it has no
 * cell yet.
 */
export function postSdkEndpointMembersV2(
  deploymentIds: readonly string[],
  deployments: ReadonlyMap<string, { readonly endpointId: string; readonly operations?: readonly object[] }>,
): readonly string[] {
  const seen = new Set<string>();
  return deploymentIds.filter((id) => {
    const deployment = deployments.get(id);
    if (deployment !== undefined && postSdkWithoutStaticKeyV2(deployment)) return false;
    // A missing deployment stays, so the caller refuses it by name.
    const endpoint = deployments.get(id)?.endpointId ?? `missing:${id}`;
    if (seen.has(endpoint)) return false;
    seen.add(endpoint);
    return true;
  });
}

/**
 * A member keeps its Group's id when it is the Group's one endpoint, or the
 * one a run can reach (it needs no tenant slot) among several; any other
 * member adds its deployment. A host that needs a slot joining a Group thus
 * leaves its reachable member's cells, and their recorded titles, as they were.
 */
export function postSdkMemberCellIdV2(
  groupId: string,
  deploymentId: string,
  members: readonly string[],
  deployments: ReadonlyMap<string, { readonly slotResolverRefs?: Readonly<Record<string, unknown>> | undefined }>,
): string {
  const reachable = members.filter((id) => Object.keys(deployments.get(id)?.slotResolverRefs ?? {}).length === 0);
  return members.length === 1 || (reachable.length === 1 && reachable[0] === deploymentId) ? groupId : `${groupId}.${deploymentId}`;
}

/**
 * Enumerates buffered text for enabled, listed public Groups and adds a
 * streamed cell only when the selected operation admits trusted streaming.
 * The caller supplies compiled authority; this helper never routes by
 * provider/model name.
 */
export function createPostSdkOfflinePublicTextStreamInventoryV2(
  compiled: CompiledProviderConfiguration,
): readonly PostSdkOfflinePublicTextStreamCellV2[] {
  const capabilityByBehavior = new Map(
    compiled.behaviorContractDefinitions.map((definition) => [
      definition.behaviorContractId,
      definition.capabilityId,
    ]),
  );
  const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const cells: PostSdkOfflinePublicTextStreamCellV2[] = [];

  for (const group of [...compiled.deploymentGroups].sort((left, right) => (
    left.groupId < right.groupId ? -1 : left.groupId > right.groupId ? 1 : 0
  ))) {
    if (!group.enabled || !group.discovery.listed || !isReviewedClientDialect(group.clientDialectId)) continue;
    const members = postSdkEndpointMembersV2(group.deploymentIds, deployments);
    for (const deploymentId of members) {
      const deployment = deployments.get(deploymentId);
      if (deployment === undefined) throw new Error(`offline public inventory requires the selected compiled operation for ${group.groupId}`);
      const operation = memberSlice(group, deployment);
      // Named by postSdkSkippedGroupsV2.
      if (!isSupportedProviderDialect(operation.providerDialectId)) continue;
      const admitsStreaming = operation.effectiveBehaviorBindings.some((binding) => (
        capabilityByBehavior.get(binding.behaviorContractId) === "streaming.lifecycle"
      ));
      if (
        deployment.operations.length !== 1
        || deploymentOperation(deployment).operationId !== operation.operationId
        || deploymentOperation(deployment).nativeOperationId !== operation.nativeOperationId
        || deploymentOperation(deployment).providerDialectId !== operation.providerDialectId
      ) throw new Error(`offline public inventory requires the selected compiled operation for ${group.groupId}`);
      const identity = {
        groupId: group.groupId,
        deploymentId,
        providerId: deployment.providerId,
        canonicalModelId: group.canonicalModelId,
        publicModelId: group.publicModelId,
        upstreamModelId: deployment.upstreamModelId,
        clientDialectId: group.clientDialectId,
        providerDialectId: operation.providerDialectId,
      } as const;
      const wire = (stream: boolean) => {
        const predicate = nativeRequestPredicateFromCompiledV2({ deployment, operation: deploymentOperation(deployment), stream });
        return { stream, nativeUrl: predicate.url, nativeAuthorizationHeader: predicate.authorizationHeader };
      };
      const id = postSdkMemberCellIdV2(group.groupId, deploymentId, members, deployments);
      cells.push({ id: `${id}.buffered`, ...identity, ...wire(false) });
      if (admitsStreaming) cells.push({ id: `${id}.streamed`, ...identity, ...wire(true) });
    }
  }
  return Object.freeze(cells);
}
