import { providerAllowed } from '../contracts/provider-confinement.js';
import { orderByProviders } from '../groups/provider-pin.js';
import type { StrategyTreeSelectionKeys } from '@tokedex/provider-configuration/strategy';
import { ResponseContinuationInputTooLargeError, ResponseContinuationKeyError } from '../continuation/response-store-limits.js';
import { supportsCompiledToolCustody } from '../affinity/compiled-tool-custody.js';
import { hasPublicToolReplayHandles, publicToolReplayRecordAuthority } from '../continuation/public-tool-replay.js';
import { nativeRequestPreservationCapability, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { operatorRoute } from '../groups/operator-route.js';
import {
  CompiledProviderExcludedError,
  CompiledGroupError,
  CompiledModelUnavailableError,
  unsupportedRequestError,
  searchRefusal,
  admissionRefusalCode,
  admissionRefusal,
} from '../groups/compiled-group-errors.js';
import type { CompiledEnginePorts } from '../host/engine-ports.js';
import type { CompiledExecutionContext } from '../host/execution-context.js';
import { excludesProvider, withoutRequestPin, type PinAlternatives, assertProviderConfinement } from '../groups/provider-limits.js';
import type { CredentialContext } from '../credentials/call-context.js';
import { addressedRefusal, markUnreadyWalkRefusal, unreadyWalkRefusal, AuthoredFirstRefusal } from '../admission/candidate-refusals.js';
import { receiptMember, type CompiledModelGroupAdmission } from '../contracts/receipts.js';
import { type ApprovedModelGroup, type CompiledPublicGroup, type CompiledPublicModelGroup, approvalOf, rankedCandidates } from '../groups/approved-groups.js';
import { PROJECTION_DEGRADATIONS } from '../admission/request-admission-marks.js';
import { sameProtocolTarget, hasReasoningControl } from '../admission/request-state.js';
import {
  type RequestRanking,
  requestRanking,
  statedEffortSlot,
  effortSlotRefusal,
  effortSlotAdmissionRefusal,
  withRankedEffort,
  groupClientProfile,
  scopedRanking,
} from '../admission/client-profiles.js';
import { candidateAdmission, storedTurnTooLarge, type MemberEligibility } from '../admission/member-eligibility.js';
import type { Owners } from '../groups/owners.js';
import type { GroupDirectory } from '../loading/group-directory.js';
import type { KeySelection } from '../credentials/key-selection.js';
import type { ServingReceipts } from '../affinity/serving-receipts.js';
import type { ContinuationAffinity } from '../affinity/continuation-affinity.js';
import type { NativeFallback } from '../fallback/native-fallback.js';
import type { FileAffinity } from '../affinity/file-affinity.js';
import { type ModelGroupSelectionState, type ModelGroupPlan, modelGroupProviderContext, affinityRefusal } from '../groups/model-group-scope.js';
import { takesToolChoice } from '../admission/behaviour-admission.js';

/** Ranks a router's candidates for one request, applies the pins it carries, and admits those that can serve it. */
export class ModelGroupPlanner {
  readonly #directory: GroupDirectory;
  readonly #keys: KeySelection;
  readonly #eligibility: MemberEligibility;
  readonly #receipts: ServingReceipts;
  readonly #affinity: ContinuationAffinity;
  readonly #files: FileAffinity;
  readonly #fallback: Owners<NativeFallback>;
  readonly #ports: Pick<CompiledEnginePorts, 'now'>;

  constructor(
    directory: GroupDirectory,
    keys: KeySelection,
    eligibility: MemberEligibility,
    receipts: ServingReceipts,
    affinity: ContinuationAffinity,
    files: FileAffinity,
    fallback: Owners<NativeFallback>,
    ports: Pick<CompiledEnginePorts, 'now'>,
  ) {
    this.#directory = directory;
    this.#keys = keys;
    this.#eligibility = eligibility;
    this.#receipts = receipts;
    this.#affinity = affinity;
    this.#files = files;
    this.#fallback = fallback;
    this.#ports = ports;
  }

  /**
   * Pins, ranks and admits once, before any credential or route. Every
   * candidate checks the same requested policy against its own ceiling.
   */
  async modelGroupPlan(
    handle: CompiledPublicModelGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    custody: boolean,
  ): Promise<ModelGroupPlan> {
    try {
      return await this.#rankedModelGroupPlan(handle, request, context, custody);
    } catch (error) {
      if (!unreadyWalkRefusal(error) && (!(error instanceof CompiledGroupError) || (error.kind !== 'NotFound' && !effortSlotAdmissionRefusal(error) && !searchRefusal(error)))) throw error;
      const configured = this.#directory.admittedModelGroup(handle, context);
      const approved = scopedRanking(configured, (group) => this.#eligibility.eligibleMembers(group, modelGroupProviderContext(configured.modelGroup, group, context)));
      const ranking = this.#onlyReadyOffRanking(approved, approved.candidates, request, context);
      if (ranking === undefined) throw error;
      return this.#rankedModelGroupPlan(handle, request, context, custody, ranking);
    }
  }

  async #rankedModelGroupPlan(
    handle: CompiledPublicModelGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    custody: boolean,
    onlyOff?: RequestRanking,
  ): Promise<ModelGroupPlan> {
    const configured = this.#directory.admittedModelGroup(handle, context);
    this.#eligibility.assertSearchOrigin(configured.candidates, request, context, configured.modelGroup);
    const admittedGroup = scopedRanking(configured, (group) => this.#eligibility.eligibleMembers(group, modelGroupProviderContext(configured.modelGroup, group, context)));
    // Pins read only the admitted candidates, so they resolve before the ranking can refuse.
    const custodyPin = custody ? await this.#modelGroupCustodyPin(handle, admittedGroup, request, context) : undefined;
    const receiptTarget = context.requiredServingReceipt === undefined ? undefined : this.#receipts.validateModelGroupReceipt(handle, context.requiredServingReceipt);
    const receiptPin = receiptTarget?.candidate;
    const leasePin = custodyPin === undefined ? await this.#affinity.modelGroupLeasePin(handle, admittedGroup, request, context) : undefined;
    if (receiptPin !== undefined && leasePin !== undefined && receiptPin !== leasePin) {
      throw affinityRefusal('router.continuation.affinity_conflict', '$', 'The continuation receipt and its leases name different candidates.');
    }
    const pin = custodyPin ?? receiptPin ?? leasePin;
    // A retry may select reasoning off because a different member qualifies.
    // A continuation can use that setting only when its own pin qualifies.
    const offRanking = pin === undefined ? onlyOff : this.#onlyReadyOffRanking(admittedGroup, [pin], request, context);
    const ranking = offRanking ?? requestRanking(handle, admittedGroup, request, pin?.group.canonicalModelId, this.budgetDroppingCandidates(admittedGroup, request),
      this.effortDroppingCandidates(admittedGroup, request));
    // Every later step reads the ranking this request uses.
    const approved: ApprovedModelGroup = ranking.selection === admittedGroup.selection ? admittedGroup : { ...admittedGroup, selection: ranking.selection };
    const receipt = context.requiredServingReceipt;
    const pinnedDeploymentId = receipt === undefined ? undefined : receiptMember(receipt).deploymentId;
    const capableMembers = (candidate: CompiledPublicGroup, prepared: CanonicalResponseRequest, admission?: CredentialContext, members?: { deploymentId: string; degradations: readonly string[] }[]) =>
      this.#eligibility.capableMembers(receiptTarget?.serving ?? candidate, prepared, pinnedDeploymentId, admission, 'execute',
        members === undefined ? undefined : (member, effective) => {
          const codes = (PROJECTION_DEGRADATIONS.get(effective) ?? []).map((loss) => loss.code);
          members.push({ deploymentId: member.deploymentId, degradations: Object.freeze([...new Set(codes)]) });
        });
    const searchRefusals: { candidate: CompiledPublicGroup; context: CredentialContext; error: CompiledGroupError }[] = [];
    const requested = request.fidelity ?? 'best_effort';
    const outcomes: CompiledModelGroupAdmission[] = [];
    const admitted: ModelGroupPlan['admitted'][number][] = [];
    const refusals = new AuthoredFirstRefusal(approved.candidates);
    const candidateRefusals = new Map<CompiledPublicGroup, unknown>();
    // Candidates that would admit the turn but cannot store it; the caller
    // could still have them serve it unstored.
    let tooLargeToStore = false;
    // Every ranked member refused only for the slot's effort: the slot cannot be served.
    let refusedForEffortSlot = true;
    // Otherwise the caller hears a member's own refusal, not a slot's effort refusal.
    const otherRefusals = new AuthoredFirstRefusal(approved.candidates);
    const keys = new Map<CompiledPublicGroup, StrategyTreeSelectionKeys>();
    for (const member of approved.selection.explanation.members) {
      if (member.outcome === 'ranked') {
        const candidate = approved.candidates.find((candidate) => candidate.group.canonicalModelId === member.model);
        if (candidate !== undefined) keys.set(candidate, member.metrics);
      }
    }
    const perDialect = operatorRoute(approved.modelGroup);
    const candidates = rankedCandidates(approved);
    const ordered = pin !== undefined ? [pin] : perDialect
      ? orderByProviders(candidates, context.providerOrder, (candidate) => approvalOf(candidate).members[0]?.binding.deployment.providerId ?? '')
      : candidates;
    // A foreign member every provider authority of this call leaves out is skipped with that reason.
    let foreignExcluded = false;
    for (const candidate of ordered) {
      const candidateContext = modelGroupProviderContext(approved.modelGroup, candidate, context);
      if (this.#directory.owners.isForeign(candidate) && approvalOf(candidate).members.every(({ binding: { deployment } }) => (
        excludesProvider(candidateContext, deployment) || !providerAllowed(candidateContext.providerConfinement, deployment.providerId)
      ))) {
        foreignExcluded = true;
        outcomes.push({ modelId: candidate.group.canonicalModelId, groupId: candidate.group.groupId, admitted: false,
          code: 'provider_excluded', reason: `Group ${candidate.group.groupId} serves through a provider this request excludes` });
        continue;
      }
      const { policy, request: candidateRequest } = candidateAdmission(candidate, request);
      try {
        if (policy === undefined) throw unsupportedRequestError(`Group ${candidate.group.groupId} rejects fidelity policy ${requested}`);
        const prepared = withRankedEffort(this.#eligibility.preparedRequest(candidate, candidateRequest, candidateContext), ranking, candidate.group.canonicalModelId);
        // Observe the exact inputs already prepared for admission, including a
        // fallback that may never run. Do not repeat qualification or read a key.
        const members = context.includeModelGroupMemberFidelity ? [] as { deploymentId: string; degradations: readonly string[] }[] : undefined;
        if (capableMembers(candidate, prepared, candidateContext, members).length === 0) throw unsupportedRequestError(`Group ${candidate.group.groupId} has no member admitting the complete request`);
        const namedFallbackPlan = this.#fallback.ofGroup(candidate).namedFallbackAdmission(candidate, prepared, candidateContext, approved);
        if (storedTurnTooLarge(candidate, context)) {
          tooLargeToStore = true;
          outcomes.push({
            modelId: candidate.group.canonicalModelId, groupId: candidate.group.groupId, admitted: false,
            code: 'canonical_history_too_large', reason: `Group ${candidate.group.groupId} keeps canonical history, which cannot hold this stored turn`,
          });
          continue;
        }
        admitted.push({ context: candidateContext, candidate, request: candidateRequest, prepared, ...(namedFallbackPlan === undefined ? {} : { namedFallbackPlan }) });
        outcomes.push({ modelId: candidate.group.canonicalModelId, groupId: candidate.group.groupId, admitted: true, ...(members === undefined ? {} : { members: Object.freeze(members) }) });
      } catch (error) {
        if (!admissionRefusal(error)) throw error;
        refusals.note(candidate, error);
        candidateRefusals.set(candidate, error);
        if (searchRefusal(error)) searchRefusals.push({ candidate, context: candidateContext, error });
        if (!effortSlotAdmissionRefusal(error)) {
          refusedForEffortSlot = false;
          otherRefusals.note(candidate, error);
        }
        outcomes.push({
          modelId: candidate.group.canonicalModelId, groupId: candidate.group.groupId, admitted: false,
          code: admissionRefusalCode(error), reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // Before ranking, once each candidate has owed its own input refusals:
    // file references bind across every candidate, so neither ranking nor a
    // move to the next candidate can reach another account. A pinned
    // candidate that cannot read them conflicts, even when it refused.
    if (admitted.length > 0 || pin !== undefined) {
      this.#files.bindFileReferences(approved, request, context, {
        ...(pin === undefined ? {} : { candidate: pin }),
        ...(pinnedDeploymentId === undefined ? {} : { deploymentId: pinnedDeploymentId }),
      });
    }
    context.onModelGroupAdmission?.(Object.freeze(outcomes));
    // Sending store: false would let a refused canonical-history candidate
    // serve, so that refusal is the one the caller can act on.
    if (admitted.length === 0) {
      if (tooLargeToStore) throw new ResponseContinuationInputTooLargeError();
      if (foreignExcluded && refusals.refused === undefined) throw new CompiledProviderExcludedError({ foreignMember: true });
      if (pin === undefined && admittedGroup.efforts !== undefined && ordered.length > 0) {
        if (refusedForEffortSlot) throw effortSlotRefusal(handle, admittedGroup.efforts, request);
        throw addressedRefusal(otherRefusals.refused?.error, handle.publicModelId);
      }
      throw addressedRefusal(refusals.refused?.error, handle.publicModelId);
    }
    // A candidate this caller's exclusion leaves no member of drops out here,
    // as an unready one does, so the walk routes around it.
    const ready = admitted.filter((entry) => capableMembers(entry.candidate, entry.prepared).some((member) => this.#keys.dispatchable(entry.context, entry.candidate.tenantId, member.binding.deployment)));
    if (ready.length === 0) {
      if (tooLargeToStore) throw new ResponseContinuationInputTooLargeError();
      // A ranked, enabled Group refused search. An unavailable Group
      // elsewhere in the catalogue must not turn that refusal into a 404.
      const unsupported = searchRefusals.find((entry) => this.#eligibility.eligibleMembers(entry.candidate, entry.context).length > 0);
      if (unsupported !== undefined) throw unsupported.error;
      // The candidates this call can dispatch to refused the request, so
      // the first of them, in authored order as for any refusal, answers for
      // it, not the missing keys of the candidates that admit it.
      const readyRefusal = () => {
        if (pin !== undefined) return undefined;
        for (const candidate of approved.candidates) {
          const entry = admitted.find((admittedEntry) => admittedEntry.candidate === candidate);
          const refusal = entry !== undefined
            ? this.#eligibility.readyMemberRefusal(candidate, entry.prepared, entry.context)
            : this.#eligibility.eligibleMembers(candidate, modelGroupProviderContext(approved.modelGroup, candidate, context)).length > 0 ? candidateRefusals.get(candidate) : undefined;
          if (refusal !== undefined) return markUnreadyWalkRefusal(addressedRefusal(refusal, handle.publicModelId));
        }
        return undefined;
      };
      // A pin refusal recommends only a member this call could dispatch to without its pin.
      const servable = new Set(admitted.flatMap((entry) => {
        const authority = withoutRequestPin(entry.context);
        return capableMembers(entry.candidate, entry.prepared)
          .filter((member) => takesToolChoice(member.binding.deployment, entry.prepared) && this.#keys.dispatchable(authority, entry.candidate.tenantId, member.binding.deployment))
          .map((member) => member.deploymentId);
      }));
      const alternatives: PinAlternatives = { servable: (deployment) => servable.has(deployment.deploymentId), refusal: readyRefusal };
      assertProviderConfinement(context, admitted.flatMap((entry) => capableMembers(entry.candidate, entry.prepared).map((member) => member.binding.deployment)), request, alternatives);
      for (const entry of admitted) {
        assertProviderConfinement(entry.context, capableMembers(entry.candidate, entry.prepared).map((member) => member.binding.deployment), request, alternatives);
      }
      // Ahead of the lease refusal, so a turn pinned by lease, receipt or both
      // to an excluded provider is refused as the caller's exclusion.
      if (admitted.some((entry) => capableMembers(entry.candidate, entry.prepared).some((member) => excludesProvider(context, member.binding.deployment)))) {
        throw new CompiledProviderExcludedError();
      }
      if (leasePin !== undefined) throw affinityRefusal('router.continuation.affinity_unavailable', '$', 'The leased target is no longer a ready candidate of this ModelGroup.');
      const refused = readyRefusal();
      if (refused !== undefined) throw refused;
      throw new CompiledModelUnavailableError(`ModelGroup ${handle.modelGroupId} has no credential-ready candidate with valid endpoint configuration`);
    }
    const byModel = new Map(ready.map((entry) => [entry.candidate.group.canonicalModelId, entry]));
    const ranked = ordered.flatMap((candidate) => {
      const entry = byModel.get(candidate.group.canonicalModelId);
      return entry === undefined ? [] : [entry];
    });
    // A named native fallback may serve another member even when continuation
    // pins dispatch. Capture that member's ranking facts before the provider call.
    const rankedOrder = admitted.some((entry) => entry.namedFallbackPlan?.kind === 'named')
      ? this.#rankedReceiptCandidates(approved, request, admitted, context, ranking)
      : [...ranked.map((entry) => entry.candidate), ...ordered.filter((candidate) => !ranked.some((entry) => entry.candidate === candidate))];
    // A pinned member the request's ranking leaves out still has a position: it serves the turn.
    const receiptOrder = pin === undefined || rankedOrder.includes(pin) ? rankedOrder : [...rankedOrder, pin];
    // Receipt positions describe the authored strategy population, including
    // semantic refusals, rather than renumbering an admitted subset.
    const positions = new Map((pin === undefined ? ordered : receiptOrder).map((candidate, index) => [candidate, index + 1]));
    const selection: ModelGroupSelectionState = {
      strategy: { source: approved.modelGroup.strategySource, id: approved.modelGroup.modelGroupStrategy.modelGroupStrategyId, digest: approved.modelGroup.modelGroupStrategy.strategyDigest },
      positions, keys, attempts: [],
    };
    return {
      approved,
      budget: { maximum: Math.min(approved.modelGroup.maxRequestNativeAttempts, approved.dialect.totalNativeAttemptCeiling), used: 0 },
      pinned: pin !== undefined,
      selection,
      admitted: Object.freeze(ranked),
    };
  }

  /** The candidate a restored public tool custody record names, before it is restored. */
  async #modelGroupCustodyPin(
    handle: CompiledPublicModelGroup,
    approved: ApprovedModelGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
  ): Promise<CompiledPublicGroup | undefined> {
    const storage = context.publicToolReplayStorage;
    if (storage === undefined || !hasPublicToolReplayHandles(request.input)) return undefined;
    const authority = await publicToolReplayRecordAuthority(context.ownerKey, request.input, storage.store, this.#ports.now ?? storage.now);
    if (authority === undefined) return undefined;
    const candidate = approved.candidates.find((entry) => entry.group.groupId === authority.groupId);
    if (candidate === undefined || authority.modelGroupId !== handle.modelGroupId || !supportsCompiledToolCustody(candidate)) {
      throw new ResponseContinuationKeyError('Public tool replay handle is outside the requested authority.');
    }
    return candidate;
  }

  #onlyReadyOffRanking(approved: ApprovedModelGroup, candidates: readonly CompiledPublicGroup[], request: CanonicalResponseRequest, context: CompiledExecutionContext): RequestRanking | undefined {
    const efforts = approved.efforts;
    if (!efforts?.disabledOnly.length || hasReasoningControl(request) || request.reasoning?.summary != null) return undefined;
    // The scored model and the deployment that accepts none must both be in this call's scope.
    let canDisable = false;
    for (const candidate of candidates) {
      const modelId = candidate.group.canonicalModelId;
      if (!efforts.scored.includes(modelId)) continue;
      const members = this.#eligibility.eligibleMembers(candidate, modelGroupProviderContext(approved.modelGroup, candidate, context));
      if (!members.length) continue;
      if (!efforts.disabledOnly.includes(modelId) || (candidate.group.operations.some((slice) => sameProtocolTarget(candidate, slice)) && nativeRequestPreservationCapability(request) !== undefined)) return undefined;
      if (groupClientProfile(candidate, members).reasoningEfforts.includes('none')) canDisable = true;
    }
    if (!canDisable) return undefined;
    const selection = efforts.disabled.selection;
    return { selection, sends: new Map(selection.ranked.map(({ modelId }) => [modelId, 'none'])) };
  }

  /**
   * The effort-aware candidates that, at best effort, drop a manual thinking
   * budget sent without an effort: the same public preparation planning runs
   * removes it through the Group's reviewed drop and discloses it. A
   * candidate that takes the budget, or refuses it, is not among them.
   */
  budgetDroppingCandidates(approved: ApprovedModelGroup, request: CanonicalResponseRequest): ReadonlySet<string> {
    const dropped = new Set<string>();
    if (approved.efforts === undefined || request.reasoning?.effort != null || request.reasoning?.budgetTokens == null) return dropped;
    for (const candidate of approved.candidates) {
      const admission = candidateAdmission(candidate, request);
      if (admission.policy !== 'best_effort') continue;
      try {
        const prepared = this.#eligibility.preparedRequest(candidate, admission.request);
        if (prepared.reasoning?.budgetTokens == null) dropped.add(candidate.group.canonicalModelId);
      } catch (error) {
        if (!admissionRefusal(error)) throw error;
      }
    }
    return dropped;
  }

  /**
   * At best effort, when no candidate ranked in a stated effort's slot can
   * serve it, the effort-aware candidates whose public preparation drops that
   * effort through the Group's reviewed drop; undefined when one can, or the
   * request is strict. A ranked candidate serves the slot when it prepares at
   * its own fidelity policy, keeping the effort or dropping it; only a refusal
   * of the effort itself leaves it unable to. A strict-only candidate, or one
   * that replays the native request, is never among those returned.
   */
  effortDroppingCandidates(approved: ApprovedModelGroup, request: CanonicalResponseRequest): ReadonlySet<string> | undefined {
    const requested = request.reasoning?.effort;
    if (approved.efforts === undefined || requested == null || requested === 'none' || request.fidelity === 'strict') return undefined;
    const ranked = new Set(statedEffortSlot(approved.efforts, requested).ranking.selection.ranked.map((member) => member.modelId));
    const dropped = new Set<string>();
    for (const candidate of approved.candidates) {
      const modelId = candidate.group.canonicalModelId;
      const { policy, request: candidateRequest } = candidateAdmission(candidate, request);
      if (policy === undefined) {
        if (ranked.has(modelId)) return undefined;
        continue;
      }
      try {
        const prepared = this.#eligibility.preparedRequest(candidate, candidateRequest);
        if (ranked.has(modelId)) return undefined;
        if (policy === 'best_effort' && prepared.reasoning?.effort == null && nativeRequestPreservationCapability(prepared) === undefined) dropped.add(modelId);
      } catch (error) {
        if (!admissionRefusal(error)) throw error;
        if (ranked.has(modelId) && !effortSlotAdmissionRefusal(error)) return undefined;
      }
    }
    return dropped;
  }

  /** Receipt members in strategy order; ties fall back to authored order. */
  #rankedReceiptCandidates(approved: ApprovedModelGroup, request: CanonicalResponseRequest, admitted: ModelGroupPlan['admitted'], context: CompiledExecutionContext, ranking: RequestRanking): readonly CompiledPublicGroup[] {
    // Receipt population only: these exact bindings already admitted their
    // effective named-target requests. They need not admit the primary's
    // unoverridden controls, and must never become engine dispatch candidates.
    const targets = new Set(admitted.flatMap((entry) => entry.namedFallbackPlan?.kind === 'named'
      ? entry.namedFallbackPlan.members.flatMap((member) => member.targets) : []));
    const requests = new Map<CompiledPublicGroup, CanonicalResponseRequest>();
    for (const candidate of approved.candidates) {
      try {
        const admission = candidateAdmission(candidate, request);
        if (admission.policy !== undefined) requests.set(candidate, withRankedEffort(this.#eligibility.preparedRequest(candidate, admission.request), ranking, candidate.group.canonicalModelId));
      } catch (error) {
        if (!admissionRefusal(error)) throw error;
      }
    }
    const members = new Map(approved.candidates.map((candidate) => [candidate, [...new Set([
      ...(requests.has(candidate) ? this.#eligibility.capableMembers(candidate, requests.get(candidate)!).map((member) => member.binding) : []),
      ...approvalOf(candidate).members.filter((member) => targets.has(member.binding)).map((member) => member.binding),
    ])].filter((binding) => this.#keys.dispatchable(modelGroupProviderContext(approved.modelGroup, candidate, context), candidate.tenantId, binding.deployment))]));
    const ready = approved.candidates.filter((candidate) => members.get(candidate)!.length > 0);
    const byModel = new Map(ready.map((candidate) => [candidate.group.canonicalModelId, candidate]));
    return approved.selection.ranked.flatMap((member) => byModel.has(member.modelId) ? [byModel.get(member.modelId)!] : []);
  }
}
