import {
  type CanonicalResponseRequest,
  nativeRequestPreservation,
  assertNativeRequestPreservation,
  type FidelityPolicy,
} from '@tokedex/core/ir';
import { type CompiledPublicGroup, type CompiledGroupMember, approvalOf } from '../groups/approved-groups.js';
import {
  unsupportedRequestError,
  CompiledGroupError,
  searchRefusal,
  admissionRefusal,
} from '../groups/compiled-group-errors.js';
import type { CompiledDeployment, CompiledGroupOperation, CompiledModelGroup } from '@tokedex/provider-configuration';
import { memberSlice, retiringLast } from '@tokedex/provider-configuration/group-operations';
import {
  carryRequestAdmission,
  SLICE_SOURCES,
} from './request-admission-marks.js';
import type { CompiledExecutionContext } from '../host/execution-context.js';
import { contextFitMembers } from './context-fit.js';
import { hasRawSignedSearch } from '../continuation/search-replay.js';
import { addressedGroupRoutes } from '@tokedex/provider-configuration/address-routes';
import { providerAllowed } from '../contracts/provider-confinement.js';
import { orderByProviders } from '../groups/provider-pin.js';
import { providerFileUrlOwner, requestedFileReferences } from '@tokedex/codecs/internal/input-modalities';
import { prepareDocumentParts, prepareImageUrlParts } from '@tokedex/core/provider-utils';
import { documentUrlsFetchedFor, INLINE_IMAGE_ONLY_CAPABILITY } from './document-input.js';
import { GatewayError } from '../contracts/errors.js';
import { approvedCompiledCapabilityIds } from '../bindings/compiled-bindings.js';
import type { CompiledEnginePorts } from '../host/engine-ports.js';
import { excludesProvider, withoutRequestPin, type PinAlternatives } from '../groups/provider-limits.js';
import type { RefusalContext, CredentialContext } from '../credentials/call-context.js';
import { type MemberRefusal, addressedRefusal } from './candidate-refusals.js';
import { searchGrant, signedSearchRefusal } from './hosted-search.js';
import { refusingRequestCapabilities } from './request-state.js';
import {
  takesToolChoice,
  type RequestBehaviorAdmission,
} from './behaviour-admission.js';
import { groupClientProfile } from './client-profiles.js';
import type { DocumentPreparation } from '../execution/key-walk.js';
import type { GroupDirectory } from '../loading/group-directory.js';
import type { KeySelection } from '../credentials/key-selection.js';
import { receiptMember } from '../contracts/receipts.js';
import { modelGroupProviderContext } from '../groups/model-group-scope.js';
import { memberRefusal } from './member-request.js';
import { preparedForView, publicRequestBehavior } from './slice-request.js';
import { historyNeeds, memberView, sliceMembers, sliceViews, type SliceView } from './slice-view.js';

// A preserved native request must match the projection it was admitted
// through, under the public model the caller addressed, and the projection of
// each Group that then serves it.
export function assertPreservedFor(request: CanonicalResponseRequest, group: CompiledPublicGroup, admittedAs?: string): void {
  if (nativeRequestPreservation(request) === undefined) return;
  try {
    assertNativeRequestPreservation(request, {
      clientDialectId: group.group.clientDialectId,
      requestContractId: group.group.projectionContract.requestContractId,
    }, admittedAs);
  } catch {
    throw unsupportedRequestError(admittedAs === undefined
      ? 'native request preservation is incompatible with this serving Group'
      : 'native request preservation is incompatible with the admitted public Group');
  }
}

export function memberProvider(member: { readonly binding: { readonly deployment: CompiledDeployment } }): string {
  return member.binding.deployment.providerId;
}

// The same rule a DeploymentGroup applies to a requested policy: best effort
// clamps to strict on a strict-only candidate, and any other unadmitted
// policy leaves the candidate out.
function candidateFidelityPolicy(group: CompiledPublicGroup, requested: FidelityPolicy): FidelityPolicy | undefined {
  const modes = group.group.operations.flatMap((slice) => slice.fidelityAdmission.requestModes);
  if (modes.includes(requested)) return requested;
  return requested === 'best_effort' && modes.includes('strict') ? 'strict' : undefined;
}

// Apply the same request policy to each candidate, bounded by its own ceiling.
export function candidateAdmission(candidate: CompiledPublicGroup, request: CanonicalResponseRequest): { readonly policy: FidelityPolicy | undefined; readonly request: CanonicalResponseRequest } {
  const policy = candidateFidelityPolicy(candidate, request.fidelity ?? 'best_effort');
  return { policy, request: carryRequestAdmission(request, { ...request, fidelity: policy ?? request.fidelity ?? 'best_effort' }) };
}

/** Whether a Group would have to keep, as canonical history, a stored turn too large for its record. */
export function storedTurnTooLarge(group: CompiledPublicGroup, context: CompiledExecutionContext): boolean {
  return context.storedTurnExceedsCanonicalHistory === true && group.group.continuationPolicyId === 'canonical-history';
}

export function fitPreferredMembers(
  request: CanonicalResponseRequest,
  members: readonly CompiledGroupMember[],
  selection: {
    readonly purpose: 'execute' | 'count';
    readonly pinnedDeploymentId: string | undefined;
    readonly lookupReferences: CompiledExecutionContext['lookupReferences'];
  },
): readonly CompiledGroupMember[] {
  return selection.purpose === 'execute' && selection.pinnedDeploymentId === undefined && (selection.lookupReferences?.length ?? 0) === 0
    ? contextFitMembers(request, members) : members;
}

type EligibilityPorts = Pick<CompiledEnginePorts, 'documentFetch' | 'documentLimits' | 'operatorOrderedGroups' | 'now'>;

/** Whether a member of a Group can serve a request, the request it would be sent, and why it cannot. */
export class MemberEligibility {
  readonly #directory: GroupDirectory;
  readonly #keys: KeySelection;
  readonly #ports: EligibilityPorts;

  constructor(directory: GroupDirectory, keys: KeySelection, ports: EligibilityPorts) {
    this.#directory = directory;
    this.#keys = keys;
    this.#ports = ports;
  }

  /**
   * The request as some of the Group's members admit it. A continuation is
   * prepared for the member it is pinned to; any other request for the first
   * slice that admits it and the most of its conversation, and `memberRequest`
   * prepares it again for a member on another slice or one that takes less.
   */
  preparedRequest(group: CompiledPublicGroup, request: CanonicalResponseRequest, context?: RefusalContext): CanonicalResponseRequest {
    const receipt = context?.requiredServingReceipt;
    const pinned = receipt === undefined ? undefined : receiptMember(receipt).deploymentId;
    const pinnedMember = approvalOf(group).members.find((member) => member.deploymentId === pinned);
    const needs = historyNeeds(request);
    const viewOf = (member: CompiledGroupMember): SliceView => memberView(group, memberSlice(group.group, member.binding.deployment), needs, member);
    const views = pinnedMember === undefined ? group.group.operations.flatMap((slice) => sliceViews(group, slice, needs)) : [viewOf(pinnedMember)];
    const refusals = new Map<string, unknown>();
    for (const view of views) {
      try {
        const prepared = preparedForView(group, view, needs, request, (refused) => this.#firstMemberRefusal(group, refused, context));
        if (views.length > 1 || needs.size > 0) SLICE_SOURCES.set(prepared, { group, view, needs, request, prepared: new Map() });
        return prepared;
      } catch (error) {
        if (!admissionRefusal(error)) throw error;
        refusals.set(view.key, error);
      }
    }
    if (views.length === 1) throw refusals.get(views[0]!.key);
    throw this.#firstMemberRefusal(group, this.orderedMembers(group).flatMap((member) => {
      const { key } = viewOf(member);
      return refusals.has(key) ? [{ member, error: refusals.get(key) }] : [];
    }), context);
  }

  publicRequestBehavior(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest, context?: RefusalContext): RequestBehaviorAdmission {
    return publicRequestBehavior(group, slice, sliceMembers(group, slice), request, (refused) => this.#firstMemberRefusal(group, refused, context));
  }

  capableMembers(group: CompiledPublicGroup, request: CanonicalResponseRequest, pinnedDeploymentId?: string, admission?: CredentialContext, purpose: 'execute' | 'count' = 'execute', observe?: (member: CompiledGroupMember, prepared: CanonicalResponseRequest) => void): readonly CompiledGroupMember[] {
    const refusals: MemberRefusal[] = [];
    const references = requestedFileReferences(request);
    const capable = this.orderedMembers(group).filter((member) => {
      if (pinnedDeploymentId !== undefined && member.deploymentId !== pinnedDeploymentId) return false;
      const refused = memberRefusal(group, member, request, references, purpose, observe);
      if (refused === undefined) return true;
      if (admission !== undefined && refused.surfaces) refusals.push({ member, error: refused.error });
      return false;
    });
    // Only initial admission surfaces semantic refusals. A later fallback probe
    // must not replace the actual upstream failure that caused the walk.
    if (admission !== undefined && refusals.length > 0) {
      const ready = (member: CompiledGroupMember) => this.#keys.dispatchable(admission, group.tenantId, member.binding.deployment);
      if (capable.length === 0) throw this.#firstMemberRefusal(group, refusals, admission);
      // A credential on an incompatible member and a search grant on a
      // different, unavailable one do not jointly make this Group usable.
      const refusedSearch = refusals.filter(({ error }) => searchRefusal(error));
      if (refusedSearch.length > 0 && !capable.some(ready)) {
        const refusal = refusedSearch.find(({ member }) => ready(member));
        if (refusal !== undefined) throw refusal.error;
      }
    }
    return capable;
  }

  // Both public behavior checks and member preparation may reject every
  // sibling for different reasons. Only consult readiness to break that tie.
  #firstMemberRefusal(group: CompiledPublicGroup, refusals: readonly MemberRefusal[], context?: RefusalContext): unknown {
    const first = refusals[0]?.error;
    if (context === undefined || refusals.length < 2) return first;
    const receipt = context.requiredServingReceipt;
    const pinned = receipt === undefined ? undefined : receiptMember(receipt).deploymentId;
    if (pinned !== undefined) return refusals.find(({ member }) => member.deploymentId === pinned)?.error ?? first;
    const ordered = orderByProviders(refusals, context.providerOrder, ({ member }) => memberProvider(member));
    return ordered.find(({ member }) => this.#keys.dispatchable(context, group.tenantId, member.binding.deployment))?.error ?? first;
  }

  /**
   * The refusal of the first member this call can dispatch to, in the
   * caller's provider order, for a Group whose admitting members it cannot
   * dispatch to. Those members' missing keys are not what keeps the request
   * from being served: the members that have keys refuse it, so the caller
   * hears why and can change the request. `undefined` when no member is
   * ready, so the Group stays unavailable.
   */
  readyMemberRefusal(group: CompiledPublicGroup, request: CanonicalResponseRequest, context: CredentialContext, purpose: 'execute' | 'count' = 'execute'): unknown {
    const ready = orderByProviders(this.eligibleMembers(group, context), context.providerOrder, memberProvider);
    if (ready.length === 0) return undefined;
    const references = requestedFileReferences(request);
    for (const member of ready) {
      const refused = memberRefusal(group, member, request, references, purpose);
      if (refused?.error !== undefined) return refused.error;
    }
    return unsupportedRequestError(`Group ${group.group.groupId} has no ready member admitting the complete request`);
  }

  /**
   * Fetches a request's document URLs, before a member's native attempt is
   * charged, when its wire carries documents only inline.
   */
  documentPreparation(group: CompiledPublicGroup, member: CompiledGroupMember): DocumentPreparation | undefined {
    const { documentFetch: fetchDocument, documentLimits: limits } = this.#ports;
    const slice = memberSlice(group.group, member.binding.deployment);
    const operation = member.binding.deployment.operations.find((candidate) => candidate.operationId === slice.operationId);
    if (operation === undefined) return undefined;
    const documents = fetchDocument !== undefined && documentUrlsFetchedFor(operation.providerDialectId);
    // A member reviewed to read image bytes only inline is sent each image URL
    // as the image it serves; with no fetch, or a URL it cannot be sent, the
    // request is refused before the provider is called.
    const images = approvedCompiledCapabilityIds(member.binding, slice.operationId).includes(INLINE_IMAGE_ONLY_CAPABILITY);
    if (!documents && !images) return undefined;
    return async (request, signal) => {
      const aborted = signal === undefined ? {} : { signal };
      const prepared = documents ? await prepareDocumentParts(request, { fetchDocument, ...limits, ...aborted }) : request;
      return images ? prepareImageUrlParts(prepared, {
        fetchImage: fetchDocument,
        // A provider's own file URL is its owner's to read; file references are bound to that account.
        sentAsIs: (url) => providerFileUrlOwner(url) !== undefined,
        ...(limits?.maxDocuments === undefined ? {} : { maxImages: limits.maxDocuments }),
        ...(limits?.maxTotalDocumentBytes === undefined ? {} : { maxTotalImageBytes: limits.maxTotalDocumentBytes }),
        ...aborted,
      }) : prepared;
    };
  }

  /** Blame an input only if no ready member accepts all the requested inputs.
   * Otherwise the member's refusal identifies the control that actually failed. */
  unavailableInputRefusal(group: CompiledPublicGroup, request: CanonicalResponseRequest, context: CredentialContext, addressed?: string): GatewayError | undefined {
    const candidates = this.orderedMembers(group).map((member) => {
      const slice = memberSlice(group.group, member.binding.deployment);
      return { member, slice, required: refusingRequestCapabilities(request, slice.providerDialectId) };
    });
    // Plain text has no input refusal to attribute. Do not probe credentials again.
    if (candidates.every(({ required }) => required.length === 0)) return undefined;
    let first: GatewayError | undefined;
    for (const { member, slice, required } of orderByProviders(candidates, context.providerOrder, ({ member }) => memberProvider(member))) {
      if (!this.#keys.dispatchable(context, group.tenantId, member.binding.deployment)) continue;
      const approved = approvedCompiledCapabilityIds(member.binding, slice.operationId);
      const missing = required.find(([capabilityId]) => !approved.includes(capabilityId));
      if (missing === undefined) return undefined;
      first ??= missing[1](group, slice, request);
    }
    return first && addressedRefusal(first, addressed);
  }

  /** Members this call may dispatch to; ModelGroup inventory supplies authored limits only. */
  orderedMembers(group: CompiledPublicGroup): readonly CompiledGroupMember[] {
    const members = approvalOf(group).members;
    if (members.length < 2 || group.group.routingStrategy.routingStrategyId !== 'routing.ordered.v1'
      || this.#ports.operatorOrderedGroups?.has(group.group.groupId)) return members;
    return retiringLast(members, (this.#ports.now ?? Date.now)(), (member) => member.binding.deployment.deprecatedAt);
  }

  eligibleMembers(group: CompiledPublicGroup, context?: CredentialContext): readonly CompiledGroupMember[] {
    return this.orderedMembers(group).filter((member) => this.#keys.dispatchable(context, group.tenantId, member.binding.deployment));
  }

  /**
   * The refusal for a stated effort that no member this request can reach
   * admits, when one of them admits the rest of the request. It names the
   * efforts those members admit. A member that binds no effort never takes an
   * effort request: nothing is dropped and nothing is dispatched.
   */
  reachableEffortRefusal(group: CompiledPublicGroup, request: CanonicalResponseRequest, context: CredentialContext): CompiledGroupError | undefined {
    const effort = request.reasoning?.effort;
    if (effort == null) return undefined;
    const reachable = this.eligibleMembers(group, context);
    if (reachable.length === 0) return undefined;
    const omitEffort = (input: CanonicalResponseRequest): CanonicalResponseRequest => {
      if (input.reasoning?.effort == null) return input;
      const { effort: _effort, ...reasoning } = input.reasoning;
      return { ...input, reasoning };
    };
    const withoutEffort = omitEffort(request);
    const source = SLICE_SOURCES.get(request);
    if (source !== undefined) {
      // Probe each sibling on its own wire. A cached projection still carries
      // the original effort, while a bare clone bypasses sibling projection.
      SLICE_SOURCES.set(withoutEffort, { ...source, request: omitEffort(source.request), prepared: new Map() });
    }
    const ids = new Set(reachable.map((member) => member.deploymentId));
    if (!this.capableMembers(group, withoutEffort).some((member) => ids.has(member.deploymentId))) return undefined;
    const offered = groupClientProfile(group, reachable).reasoningEfforts;
    return new CompiledGroupError(`Group ${group.group.groupId} has no reachable member admitting reasoning effort ${String(effort)}`, {
      kind: 'UnsupportedRequest', publicReason: 'reasoning-effort-value-unadmitted',
      ...(offered.length === 0 ? {} : { publicValues: offered }), publicFieldOmitted: false,
    });
  }

  discoverable(context: CredentialContext | undefined, tenantId: string, deployment: CompiledDeployment): boolean {
    try {
      return this.#keys.dispatchable(context, tenantId, deployment);
    } catch (error) {
      // A host can refuse a pooled deployment for an undeclared workspace. Other deployments may still be usable.
      if (context !== undefined && error instanceof GatewayError && error.kind === 'Forbidden') return false;
      throw error;
    }
  }

  /**
   * What a pin refusal over one Group's admitting members may recommend: the
   * members this call could dispatch to without its pin. `refusal` answers
   * when none qualifies.
   */
  pinAlternativesIn(tenantId: string, context: CredentialContext, request: CanonicalResponseRequest, refusal: () => unknown): PinAlternatives {
    const authority = withoutRequestPin(context);
    return { servable: (deployment) => takesToolChoice(deployment, request) && this.#keys.dispatchable(authority, tenantId, deployment), refusal };
  }

  // Native results supplied outside the gateway have no authenticated issuer.
  // Check the whole address before credential readiness or a retry can narrow
  // it to a different deployment. Protected results carry their own pin.
  assertSearchOrigin(roots: readonly CompiledPublicGroup[], request: CanonicalResponseRequest, context: CredentialContext, modelGroup?: CompiledModelGroup): void {
    if (!hasRawSignedSearch(request)) return;
    const issuers = new Set<string>();
    for (const root of roots) {
      const scope = modelGroup === undefined ? context : modelGroupProviderContext(modelGroup, root, context);
      const transports = modelGroup === undefined
        ? [root, ...addressedGroupRoutes(root.group.routing).map(({ groupId }) => this.#directory.group(groupId)!)] : [root];
      for (const transport of transports) for (const group of this.#directory.reachableGroups(transport)) {
        for (const { binding: { deployment } } of approvalOf(group).members) {
          if (!providerAllowed(scope.providerConfinement, deployment.providerId) || excludesProvider(scope, deployment)) continue;
          const operation = deployment.operations.find((entry) => entry.operationId === memberSlice(group.group, deployment).operationId);
          // The caller may have omitted fidelity. The current turn's default
          // cannot tell us which deployment signed the previous one.
          if (operation?.providerDialectId !== 'anthropic.messages' || !searchGrant(group, operation.fidelityAdmission)) continue;
          issuers.add(deployment.deploymentId);
          if (issuers.size > 1) throw signedSearchRefusal();
        }
      }
    }
  }
}
