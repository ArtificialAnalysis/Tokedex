import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { providerAllowed } from '../contracts/provider-confinement.js';
import type { CompiledDeployment, CompiledModelGroup } from '@tokedex/provider-configuration';
import { resolveCompiledEndpoint } from '../bindings/compiled-bindings.js';
import { nativeBatchCapability, nativeBatchOrigin, type CompiledBatchCapability } from '../batch/native-batch.js';
import type { CompiledEnginePorts } from '../host/engine-ports.js';
import type { CompiledDiscoveryContext } from '../host/execution-context.js';
import { type CredentialContext, snapshotCallCredentials } from '../credentials/call-context.js';
import { type CompiledGroupMember, APPROVED_GROUPS, APPROVED_MODEL_GROUPS, type CompiledPublicGroup, approvalOf, rankedCandidates } from '../groups/approved-groups.js';
import type {
  CompiledClientProfile,
  CompiledGroupInventory,
  ModelGroupReadiness,
  ModelGroupReadinessInput,
  CompiledModelGroupInventory,
  CompiledDeploymentProfile,
} from '../host/inventory-types.js';
import { hasQualifyingMember, deploymentEfforts, groupClientProfile, scopedRanking, groupRoute, modelGroupRoute } from '../admission/client-profiles.js';
import type { MemberEligibility } from '../admission/member-eligibility.js';
import type { GroupDirectory } from '../loading/group-directory.js';
import type { TransportSelection } from '../routing/transport-selection.js';
import { modelGroupProviderLayers, modelGroupProviderContext } from '../groups/model-group-scope.js';

/** One inspection's readiness answers, by tenant and deployment. */
export type DiscoverableMemo = Map<string, boolean>;

type InventoryPorts = Pick<CompiledEnginePorts, 'authentication' | 'nativeBatch' | 'slotResolver'>;

/** What a host can list: the Groups, routers and deployments, and which of them could serve a call now. */
export class GroupInventory {
  readonly #directory: GroupDirectory;
  readonly #eligibility: MemberEligibility;
  readonly #transports: TransportSelection;
  readonly #ports: InventoryPorts;

  constructor(directory: GroupDirectory, eligibility: MemberEligibility, transports: TransportSelection, ports: InventoryPorts) {
    this.#directory = directory;
    this.#eligibility = eligibility;
    this.#transports = transports;
    this.#ports = ports;
  }

  /**
   * Deployment ids, sorted and distinct, of every admitted Group's members
   * whose endpoint configuration and credentials are ready now, by the
   * predicate routing uses with no caller exclusion. With a credential scope
   * (a workspace), only the keys that scope may use count. Dispatches nothing.
   */
  readyDeploymentIds(credentialScope?: string): readonly string[] {
    const ready = new Set<string>();
    const context: CredentialContext | undefined = credentialScope === undefined ? undefined : { credentialScope };
    for (const group of this.#directory.groups()) {
      for (const member of approvalOf(group).members) {
        if (this.#eligibility.discoverable(context, group.tenantId, member.binding.deployment)) ready.add(member.deploymentId);
      }
    }
    return Object.freeze([...ready].sort());
  }

  /** Inspect bindings only: never prepares a request, lists scoped keys, or dispatches. */
  inspectModelGroup(input: ModelGroupReadinessInput): ModelGroupReadiness {
    return this.#inspectModelGroup(input);
  }

  #inspectModelGroup(input: ModelGroupReadinessInput, context?: CredentialContext): ModelGroupReadiness {
    const candidates = input.members.map((member) => {
      const group = this.#directory.candidateGroup(member.groupId);
      let reason: string | undefined;
      if (group === undefined || group.group.canonicalModelId !== member.modelId) reason = 'missing-group';
      else if (!group.group.enabled) reason = 'disabled';
      else {
        const layers = member.providers === undefined ? [] : [{ source: 'router preview provider limit', providers: member.providers }];
        const permitted = approvalOf(group).members.filter(({ binding: { deployment } }) => providerAllowed(layers, deployment.providerId));
        if (permitted.length === 0) reason = 'provider-filter';
        else if (!permitted.some(({ binding: { deployment } }) => this.#eligibility.discoverable(context, group.tenantId, deployment))) reason = 'not-ready';
      }
      return Object.freeze({ modelId: member.modelId, groupId: member.groupId, available: reason === undefined, ...(reason === undefined ? {} : { reason }) });
    });
    const ready = new Set(candidates.filter((candidate) => candidate.available).map((candidate) => candidate.modelId));
    const pick = input.rankedModels.find((modelId) => ready.has(modelId));
    return Object.freeze({ candidates: Object.freeze(candidates), ...(pick === undefined ? {} : { pick }) });
  }

  listed(): readonly CompiledPublicGroup[] {
    return this.#directory.groups().filter((group) => group.group.enabled && group.group.discovery.listed && this.#eligibility.eligibleMembers(this.#transports.availableTransport(group)).length > 0);
  }

  all(scope?: CompiledDiscoveryContext): readonly CompiledGroupInventory[] {
    const context = scope === undefined ? undefined : snapshotCallCredentials(scope);
    const memo: DiscoverableMemo = new Map();
    return Object.freeze(this.#directory.groups().map((group) => {
      const alternateId = group.group.routing.whenUnavailableGroupId;
      const alternate = alternateId === undefined ? undefined : this.#directory.group(alternateId);
      const primary = this.#discoveryMembers(group, context, [], memo);
      const serving = primary.length === 0 && alternate?.group.enabled ? alternate : group;
      const ready = serving === group ? primary : this.#discoveryMembers(serving, context, [], memo);
      const reachable = alternate?.group.enabled ? [...this.#directory.reachableGroups(group), ...this.#directory.reachableGroups(alternate)] : this.#directory.reachableGroups(group);
      return Object.freeze({
        ...groupRoute(group, ready, serving),
        deploymentIds: Object.freeze(this.#eligibility.orderedMembers(group).map((member) => member.deploymentId)),
        available: ready.length > 0,
        readyProviderIds: this.#readyProviders(reachable, context, [], memo),
        nativeBatch: this.#batchCapabilities([group], group.group.enabled),
      });
    }));
  }

  /**
   * Every enabled deployment an admitted Group or its fallbacks reaches, with
   * the facts a model's providers are listed by and whether a call with
   * `scope` could dispatch to it now. Inspection only.
   */
  deploymentProfiles(scope?: CompiledDiscoveryContext): readonly CompiledDeploymentProfile[] {
    const context = scope === undefined ? undefined : snapshotCallCredentials(scope);
    const profiles = new Map<string, { deployment: CompiledDeployment; tenantId: string; groups: CompiledDeploymentProfile['groups'][number][]; efforts: Set<string>; batch: boolean }>();
    for (const group of this.#directory.groups()) {
      if (!group.group.enabled) continue;
      const approval = APPROVED_GROUPS.get(group);
      if (approval === undefined) continue;
      for (const { binding: { deployment } } of approval.members) {
        const operation = memberSlice(group.group, deployment);
        const entry = profiles.get(deployment.deploymentId)
          ?? { deployment, tenantId: group.tenantId, groups: [], efforts: new Set<string>(), batch: false };
        entry.groups.push(Object.freeze({ groupId: group.group.groupId, publicModelId: group.group.publicModelId, clientDialectId: group.group.clientDialectId, addressable: group.group.addressable !== false }));
        const deploymentOperation = deployment.operations.find((candidate) => candidate.operationId === operation.operationId);
        for (const effort of deploymentEfforts(approval, operation, deployment, deploymentOperation)) entry.efforts.add(effort);
        entry.batch ||= deploymentOperation !== undefined && nativeBatchCapability(deployment, deploymentOperation, this.#ports.nativeBatch)?.status === 'supported';
        profiles.set(deployment.deploymentId, entry);
      }
    }
    return Object.freeze([...profiles.values()].map(({ deployment, tenantId, groups, efforts, batch }) => Object.freeze({
      deploymentId: deployment.deploymentId,
      providerId: deployment.providerId,
      providerApiId: deployment.providerApiId,
      endpointId: deployment.endpointId,
      upstreamModelId: deployment.upstreamModelId,
      ready: this.#eligibility.discoverable(context, tenantId, deployment),
      ...(deployment.limits.contextWindowTokens === undefined ? {} : { contextWindowTokens: deployment.limits.contextWindowTokens }),
      ...(deployment.limits.maxOutputTokens === undefined ? {} : { maxOutputTokens: deployment.limits.maxOutputTokens }),
      reasoningEfforts: Object.freeze([...efforts]),
      nativeBatch: batch,
      groups: Object.freeze(groups),
    })));
  }

  modelGroups(scope?: CompiledDiscoveryContext): readonly CompiledModelGroupInventory[] {
    const context = scope === undefined ? undefined : snapshotCallCredentials(scope);
    const memo: DiscoverableMemo = new Map();
    return Object.freeze(this.#directory.modelGroups.map((handle) => {
      const configured = APPROVED_MODEL_GROUPS.get(handle)!;
      const availableMembers = (group: CompiledPublicGroup) => {
        const layers = modelGroupProviderLayers(configured.modelGroup, configured.modelGroup.models.find((member) => member.modelId === group.group.canonicalModelId));
        return this.#discoveryMembers(group, context, layers, memo);
      };
      const approved = scopedRanking(configured, availableMembers);
      // Only a member some ranked slot can serve makes the group ready; an
      // unsendable reasoning-off member stays a candidate for admission alone.
      const servable = approved.efforts === undefined ? undefined : new Set(approved.efforts.scored);
      const readiness = this.#inspectModelGroup({
        rankedModels: handle.enabled ? approved.selection.ranked.map((member) => member.modelId) : [],
        members: approved.dialect.candidates.map((candidate) => {
          const member = approved.modelGroup.models.find((entry) => entry.modelId === candidate.modelId);
          const layers = modelGroupProviderLayers(approved.modelGroup, member);
          const group = this.#directory.candidateGroup(candidate.groupId)!;
          const providers = [...new Set(approvalOf(group).members.map(({ binding: { deployment } }) => deployment.providerId))]
            .filter((provider) => providerAllowed(layers, provider));
          return { ...candidate, providers };
        }),
      }, context);
      const readyModels = new Set(readiness.candidates.filter(({ available, modelId }) => available
        && (servable === undefined || servable.has(modelId))).map(({ modelId }) => modelId));
      const readyProfiles = new Map<CompiledPublicGroup, CompiledClientProfile>();
      const profileFor = groupClientProfile;
      for (const group of approved.candidates) {
        const modelId = group.group.canonicalModelId;
        if (!readyModels.has(modelId)) continue;
        const members = availableMembers(group);
        const profile = members.length === 0 ? undefined : profileFor(group, members);
        if (approved.efforts?.disabledOnly.includes(modelId) && !profile?.reasoningEfforts.includes('none')) readyModels.delete(modelId);
        else if (profile !== undefined) readyProfiles.set(group, profile);
      }
      const ready = approved.candidates.some(({ group }) => readyModels.has(group.canonicalModelId));
      const unavailableReason = approved.providerConfined ? 'no-ready-candidate' as const : !hasQualifyingMember(approved) ? 'no-qualifying-member' as const : ready ? undefined : 'no-ready-candidate' as const;
      return Object.freeze({
        ...modelGroupRoute(handle, approved, (group) => readyProfiles.get(group), availableMembers),
        available: unavailableReason === undefined,
        readyProviderIds: Object.freeze([...new Set(approved.dialect.candidates.flatMap((candidate) => {
          const group = this.#directory.candidateGroup(candidate.groupId);
          const layers = modelGroupProviderLayers(approved.modelGroup, approved.modelGroup.models.find((member) => member.modelId === group?.group.canonicalModelId));
          if (group === undefined) return [];
          return this.#readyProviders(this.#directory.reachableGroups(group), context, layers, memo);
        }))].sort()),
        nativeBatch: this.#batchCapabilities(rankedCandidates(approved).filter((group) => !this.#directory.owners.isForeign(group)), handle.enabled, approved.modelGroup),
        ...(unavailableReason === undefined ? {} : { unavailableReason }),
        readiness,
      });
    }));
  }

  /**
   * `discoverable`, asked once per deployment for one inspection: every Group
   * and fallback that names a deployment, and both `available` and the ready
   * providers, share the answer, since a call's credentials can't change
   * during one listing.
   */
  #discoverableOnce(memo: DiscoverableMemo, context: CredentialContext | undefined, tenantId: string, deployment: CompiledDeployment): boolean {
    const key = `${tenantId}\0${deployment.deploymentId}`;
    const known = memo.get(key);
    if (known !== undefined) return known;
    const answer = this.#eligibility.discoverable(context, tenantId, deployment);
    memo.set(key, answer);
    return answer;
  }

  #discoveryMembers(group: CompiledPublicGroup, context: CredentialContext | undefined, layers: ReturnType<typeof modelGroupProviderLayers>, memo: DiscoverableMemo): readonly CompiledGroupMember[] {
    return approvalOf(group).members.filter(({ binding: { deployment } }) => (
      providerAllowed(layers, deployment.providerId) && this.#discoverableOnce(memo, context, group.tenantId, deployment)
    ));
  }

  /**
   * The providers of the Groups' members a call with `context` could dispatch
   * to now, sorted; a router's provider `layers` narrow them without making
   * the inspection a request that lists credentials.
   */
  #readyProviders(groups: readonly CompiledPublicGroup[], context: CredentialContext | undefined, layers: ReturnType<typeof modelGroupProviderLayers> = [], memo: DiscoverableMemo = new Map()): readonly string[] {
    return Object.freeze([...new Set(groups.flatMap((group) => APPROVED_GROUPS.get(group)?.members
      .filter(({ binding: { deployment } }) => providerAllowed(layers, deployment.providerId) && this.#discoverableOnce(memo, context, group.tenantId, deployment))
      .map(({ binding: { deployment } }) => deployment.providerId) ?? []))].sort());
  }

  #batchCapabilities(groups: readonly CompiledPublicGroup[], enabled: boolean, modelGroup?: CompiledModelGroup): readonly CompiledBatchCapability[] {
    const candidates: CompiledBatchCapability[] = [];
    for (const group of groups) {
      const context: CredentialContext | undefined = modelGroup === undefined ? undefined : modelGroupProviderContext(modelGroup, group, {});
      for (const { binding: { deployment } } of approvalOf(group).members) {
        if (!providerAllowed(context?.providerConfinement, deployment.providerId)) continue;
        const operation = deployment.operations.find((entry) => entry.operationId === memberSlice(group.group, deployment).operationId);
        if (operation === undefined) continue;
        const capability = nativeBatchCapability(deployment, operation, this.#ports.nativeBatch);
        if (capability === undefined) continue;
        let unavailableReason = capability.unavailableReason;
        if (!enabled || !group.group.enabled) unavailableReason = 'disabled';
        if (unavailableReason === undefined) {
          const identity = { tenantId: group.tenantId, deployment };
          if (this.#ports.authentication.isReady(identity) !== true) unavailableReason = 'credentials-unavailable';
          else if (nativeBatchOrigin(deployment, resolveCompiledEndpoint(identity, this.#ports.slotResolver), this.#ports.nativeBatch) === undefined) {
            unavailableReason = 'batch-configuration-unavailable';
          }
        }
        candidates.push(Object.freeze({ ...capability, available: unavailableReason === undefined, ...(unavailableReason === undefined ? {} : { unavailableReason }) }));
      }
    }
    // A public operation is usable if any admitted candidate can serve it. An
    // unverified alternative never turns a reviewed unsupported route runnable.
    const operations = [...new Set(candidates.map((candidate) => candidate.operation))];
    return Object.freeze(operations.map((operation) => {
      const matches = candidates.filter((candidate) => candidate.operation === operation);
      return matches.find((candidate) => candidate.available)
        ?? matches.find((candidate) => candidate.status === 'supported')
        ?? matches.find((candidate) => candidate.status === 'unverified')
        ?? matches[0]!;
    }));
  }
}
