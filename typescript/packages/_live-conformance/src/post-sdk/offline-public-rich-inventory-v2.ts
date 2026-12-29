import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID } from '@tokedex/engine';
import { openAiCompatibleHost } from '../../../providers/openai-compatible/src/hosts.js';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import {
  POST_SDK_REVIEWED_CLIENT_DIALECTS_V2,
  POST_SDK_SUPPORTED_PROVIDER_DIALECTS_V2,
  type PostSdkReviewedClientDialectV2,
  type PostSdkSupportedProviderDialectV2,
  postSdkEndpointMembersV2,
  postSdkMemberCellIdV2,
} from './offline-public-text-stream-inventory-v2.js';
import { nativeRequestPredicateFromCompiledV2 } from './external-gateway-contract-v2.js';

export type PostSdkOfflinePublicRichCellV2 = Readonly<{
  readonly id: string;
  readonly groupId: string;
  readonly deploymentId: string;
  readonly operationId: string;
  readonly canonicalModelId: string;
  readonly publicModelId: string;
  readonly upstreamModelId: string;
  readonly clientDialectId: PostSdkReviewedClientDialectV2;
  readonly providerDialectId: PostSdkSupportedProviderDialectV2;
  readonly projectionContractId: string;
  readonly projectionContractVersion: string;
  /** Contracts exercised by this transcript, including required Google tool replay state. */
  readonly behaviorContractIds: readonly string[];
  readonly parameterValues: readonly Readonly<{ behaviorContractId: string; parameterId: string; value: string }>[];
  /** The role of the format instruction inserted before this transcript’s first user message. */
  readonly chatInstructionRole?: 'system' | 'developer';
  readonly requiresExplicitToolChoice?: true;
  /** Bound Chat conventions that change the transcript's native messages. */
  readonly chatConventionIds: readonly ChatTranscriptConventionId[];
  /** The native URLs the relay predicate seals for this cell's deployment, buffered and streamed. */
  readonly nativeUrl: string;
  readonly nativeStreamUrl: string;
}>;

const CHAT_TRANSCRIPT_CONVENTION_IDS = ['behavior.chat.kimi-tool-call-ids.v1', 'behavior.chat.tool-call-format-instruction.v1', 'behavior.chat.unfenced-tool-calls.v1', 'behavior.chat.tool-message-text.v1', 'behavior.chat.json-tool-call-format-instruction.v1'] as const;
export type ChatTranscriptConventionId = typeof CHAT_TRANSCRIPT_CONVENTION_IDS[number];

function includes<const T extends string>(values: readonly T[], value: string): value is T {
  return values.some((candidate) => candidate === value);
}

/**
 * One canonical, three-public-turn tool transcript for every enabled listed
 * public Group. Capability admission is resolved through the compiled
 * behavior definitions: neither provider nor model spelling selects a case.
 */
export function createPostSdkOfflinePublicRichInventoryV2(
  compiled: CompiledProviderConfiguration,
): readonly PostSdkOfflinePublicRichCellV2[] {
  const capabilityByContract = new Map(compiled.behaviorContractDefinitions.map((item) => [item.behaviorContractId, item.capabilityId]));
  const domainById = new Map(compiled.parameterDomainDefinitions.map((item) => [item.parameterDomainId, item.domain]));
  const deployments = new Map(compiled.deployments.map((item) => [item.deploymentId, item]));
  const output: PostSdkOfflinePublicRichCellV2[] = [];
  const slices = [...compiled.deploymentGroups].sort((a, b) => a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0)
    .flatMap((group) => group.operations.map((operation) => ({ group, operation })));
  for (const { group, operation } of slices) {
    if (!group.enabled || !group.discovery.listed || !includes(POST_SDK_REVIEWED_CLIENT_DIALECTS_V2, group.clientDialectId)) continue;
    // Named by postSdkSkippedGroupsV2.
    if (!includes(POST_SDK_SUPPORTED_PROVIDER_DIALECTS_V2, operation.providerDialectId)) continue;
    const endpointMembers = postSdkEndpointMembersV2(group.deploymentIds, deployments);
    const members = endpointMembers.filter((deploymentId) => {
      const deployment = deployments.get(deploymentId);
      return deployment === undefined || memberSlice(group, deployment) === operation;
    }).map((deploymentId) => {
      const deployment = deployments.get(deploymentId);
      const selected = deployment?.operations.find((item) => item.operationId === operation.operationId);
      if (deployment === undefined || selected === undefined || deployment.modelId !== group.canonicalModelId || selected.nativeOperationId !== operation.nativeOperationId || selected.providerDialectId !== operation.providerDialectId) throw new Error(`offline public rich inventory requires the selected compiled operation for ${group.groupId}`);
      return { deploymentId, deployment, selected };
    });
    const behaviorContractIds = operation.effectiveBehaviorBindings.map((item) => item.behaviorContractId);
    const transcriptContracts = behaviorContractIds.filter((id) => {
      const capability = capabilityByContract.get(id);
      return capability === 'tools.function-roundtrip' || capability === 'conversation.history';
    });
    const capabilities = new Set(transcriptContracts.map((id) => capabilityByContract.get(id)));
    // A reviewed route that admits no function tools has no rich transcript to
    // exercise, whether or not it admits history.
    if (!capabilities.has('tools.function-roundtrip')) continue;
    if (!capabilities.has('conversation.history')) throw new Error(`offline public rich inventory requires history admission for ${group.groupId}`);
    const parameterValues: Array<Readonly<{ behaviorContractId: string; parameterId: string; value: string }>> = [];
    // A route that pins effort `none` for tools serves function tools exactly
    // only alongside that stated effort, so the transcript must state it.
    const effortBindings = operation.effectiveBehaviorBindings
      .filter((binding) => capabilityByContract.get(binding.behaviorContractId) === 'reasoning.control')
      .flatMap((binding) => binding.parameterBindings
        .filter((parameter) => parameter.parameterId === 'reasoning.effort')
        .map((parameter) => ({ behaviorContractId: binding.behaviorContractId, domain: domainById.get(parameter.parameterDomainId) })));
    if (operation.fidelityAdmission.degradationDecisions.some((decision) => decision.degradationId === TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID)) {
      if (group.clientDialectId !== 'openai.chat-completions') throw new Error(`offline public rich inventory cannot state effort none for tools on ${group.clientDialectId} for ${group.groupId}`);
      if (effortBindings.length === 0 || !effortBindings.every(({ domain }) => domain?.kind === 'enum' && domain.values.includes('none'))) throw new Error(`offline public rich inventory requires effort none admitted where tools pin it for ${group.groupId}`);
      for (const { behaviorContractId } of effortBindings) {
        if (!transcriptContracts.includes(behaviorContractId)) transcriptContracts.push(behaviorContractId);
        parameterValues.push(Object.freeze({ behaviorContractId, parameterId: 'reasoning.effort', value: 'none' }));
      }
    }
    if (operation.providerDialectId === 'google.generate-content') {
      const contractId = 'behavior.google.generate-content.opaque-signed-tool-continuation.v1';
      const definition = compiled.behaviorContractDefinitions.find((item) => item.behaviorContractId === contractId);
      if (!behaviorContractIds.includes(contractId) || definition?.capabilityId !== 'continuation.signed-tool-state'
        || definition.phase !== 'replay'
        || !definition.requiredBehaviorContractIds.every((id) => transcriptContracts.includes(id))
        || definition.parameterRequirements.length !== 1
        || definition.parameterRequirements[0]?.parameterId !== 'continuation.signed-state-kind'
        || !definition.parameterRequirements[0]?.required) {
        throw new Error(`offline public rich inventory requires the installed Google signed-tool replay contract for ${group.groupId}`);
      }
      transcriptContracts.push(contractId);
      parameterValues.push(Object.freeze({ behaviorContractId: contractId, parameterId: 'continuation.signed-state-kind', value: 'thought-signature' }));
    }
    for (const { deploymentId, deployment, selected } of members) {
      const sealedUrl = (stream: boolean) => nativeRequestPredicateFromCompiledV2({ deployment, operation: selected, stream }).url;
      const chatConventionIds = selected.effectiveBehaviorBindings.map((binding) => binding.behaviorContractId).filter((id) => includes(CHAT_TRANSCRIPT_CONVENTION_IDS, id));
      const leadingSystem = selected.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === 'behavior.chat.leading-system-message.v1');
      const chatInstructionRole = leadingSystem ? 'system' : openAiCompatibleHost(deployment.providerId)?.instructionsRole ?? 'developer';
      output.push(Object.freeze({ id: `${postSdkMemberCellIdV2(group.groupId, deploymentId, endpointMembers, deployments)}.tool-history-replay`, groupId: group.groupId, deploymentId, operationId: operation.operationId, canonicalModelId: group.canonicalModelId, publicModelId: group.publicModelId, upstreamModelId: deployment.upstreamModelId, clientDialectId: group.clientDialectId, providerDialectId: operation.providerDialectId, projectionContractId: group.projectionContract.projectionContractId, projectionContractVersion: group.projectionContract.projectionContractVersion, behaviorContractIds: Object.freeze([...transcriptContracts]), parameterValues: Object.freeze([...parameterValues]), chatConventionIds: Object.freeze(chatConventionIds), ...(chatConventionIds.includes('behavior.chat.tool-call-format-instruction.v1') ? { chatInstructionRole } : {}), ...(selected.requiresExplicitToolChoice ? { requiresExplicitToolChoice: true } : {}), nativeUrl: sealedUrl(false), nativeStreamUrl: sealedUrl(true) }));
    }
  }
  return Object.freeze(output);
}
