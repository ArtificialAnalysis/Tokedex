import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { orderByProviders } from '../groups/provider-pin.js';
import { countInputTokens } from '@tokedex/core';
import { assertCompiledAnthropicCountControls } from '@tokedex/codecs/anthropic';
import {
  assertCanonicalRequestBounds,
  type CanonicalResponseRequest,
  type FidelityDecision,
  type FidelityPolicy,
} from '@tokedex/core/ir';
import {
  CompiledProviderExcludedError,
  CompiledProviderConfinementError,
  CompiledGroupError,
  CompiledModelUnavailableError,
  unsupportedRequestError,
  admissionRefusal,
} from '../groups/compiled-group-errors.js';
import type { CompiledExecutionContext } from '../host/execution-context.js';
import type { PinServability } from '../routing/pin-servability.js';
import { excludesProvider, assertProviderConfinement } from '../groups/provider-limits.js';
import { type CredentialContext, snapshotExecutionContext } from '../credentials/call-context.js';
import { addressedRefusal } from '../admission/candidate-refusals.js';
import { type CompiledInputTokenCount, type CompiledPublicGroup, CompiledPublicModelGroup, type CompiledPublicTarget } from '../groups/approved-groups.js';
import { admittedFidelityPolicy } from '../admission/behaviour-admission.js';
import { assertPreservedFor, memberProvider, candidateAdmission, type MemberEligibility } from '../admission/member-eligibility.js';
import type { RequestAttemptBudget } from '../contracts/attempt-budget.js';
import { Owners, type ForeignSide } from '../groups/owners.js';
import type { GroupDirectory } from '../loading/group-directory.js';
import type { KeySelection } from '../credentials/key-selection.js';
import type { TransportSelection } from '../routing/transport-selection.js';
import type { ServingReceipts } from '../affinity/serving-receipts.js';
import { receiptMember } from '../contracts/receipts.js';
import type { MemberRouter } from './member-router.js';
import type { CallOptions } from './call-options.js';
import type { FileAffinity } from '../affinity/file-affinity.js';
import { type ModelGroupScope, modelGroupProviderContext } from '../groups/model-group-scope.js';
import { prepareMemberRequest, capabilityRefusal } from '../admission/member-request.js';
import type { ModelGroupWalk } from './model-group-walk.js';

interface TokenCountParts {
  readonly directory: GroupDirectory;
  readonly keys: KeySelection;
  readonly eligibility: MemberEligibility;
  readonly transports: TransportSelection;
  readonly pins: PinServability;
  readonly receipts: ServingReceipts;
  readonly files: FileAffinity;
  readonly members: MemberRouter;
  readonly calls: CallOptions;
  readonly walk: ModelGroupWalk;
}

/** Counts the input tokens a request would cost, on the deployment that would serve it. */
export class TokenCount {
  readonly #directory: GroupDirectory;
  readonly #keys: KeySelection;
  readonly #eligibility: MemberEligibility;
  readonly #transports: TransportSelection;
  readonly #pins: PinServability;
  readonly #receipts: ServingReceipts;
  readonly #files: FileAffinity;
  readonly #members: MemberRouter;
  readonly #calls: CallOptions;
  readonly #walk: ModelGroupWalk;
  readonly #owners: Owners<TokenCount>;

  constructor(parts: TokenCountParts, foreign: ForeignSide<TokenCount> | undefined) {
    this.#directory = parts.directory;
    this.#keys = parts.keys;
    this.#eligibility = parts.eligibility;
    this.#transports = parts.transports;
    this.#pins = parts.pins;
    this.#receipts = parts.receipts;
    this.#files = parts.files;
    this.#members = parts.members;
    this.#calls = parts.calls;
    this.#walk = parts.walk;
    this.#owners = new Owners(this, foreign);
  }

  /**
   * Count the input tokens this Group's first eligible deployment would be
   * sent, after the same admission and projection as `respond`. Fallback
   * Groups are not consulted: nothing is generated, so nothing can fail over.
   * Nothing is stored either, so no tool custody or continuation is restored:
   * a turn that replays private tool history is counted in its public form.
   * A ModelGroup counts against its first candidate in authored order whose
   * count is not refused as a request it cannot serve, so the count may come
   * from a different tokenizer than the model that later serves the request.
   * A count spends no native attempt, so any such refusal moves on.
   */
  async countTokens(target: CompiledPublicTarget, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<CompiledInputTokenCount> {
    assertCanonicalRequestBounds(request);
    context = snapshotExecutionContext(context);
    if (!(target instanceof CompiledPublicModelGroup)) {
      const root = await this.#transports.servingTransport(target, request, context);
      this.#pins.assertPinServable(root, context, request, 'count');
      return this.#countPreparedTokens(root, this.#eligibility.preparedRequest(root, request, context), context);
    }
    this.#pins.assertPinServable(target, context, request, 'count');
    const approved = this.#directory.admittedModelGroup(target, context);
    this.#eligibility.assertSearchOrigin(approved.candidates, request, context, approved.modelGroup);
    const requested = request.fidelity ?? 'best_effort';
    const origin = this.#walk.modelGroupOrigin(target, context);
    const pinned = context.requiredServingReceipt === undefined ? undefined : origin.receiptTarget(context.requiredServingReceipt).candidate;
    let firstRefusal: unknown;
    // Each candidate's refusal, in authored order, or the request its keyless
    // admitting members would count. Once readiness has been read, the first
    // refusal from a candidate this call can dispatch to answers in place of
    // those missing keys, as it does for respond and stream.
    const walked: { readonly owner: TokenCount; readonly candidate: CompiledPublicGroup; readonly context: CredentialContext; readonly refusal?: unknown; readonly prepared?: CanonicalResponseRequest }[] = [];
    let unavailable = false;
    let excluded = false;
    let confined: CompiledProviderConfinementError | undefined;
    for (const candidate of approved.candidates) {
      if (pinned !== undefined && candidate !== pinned) continue;
      const { policy, request: candidateRequest } = candidateAdmission(candidate, request);
      const candidateContext = modelGroupProviderContext(approved.modelGroup, candidate, context);
      const owner = this.#owners.ofGroup(candidate);
      try {
        if (policy === undefined) throw unsupportedRequestError(`Group ${candidate.group.groupId} rejects fidelity policy ${requested}`);
        return await owner.#countPreparedTokens(candidate, this.#eligibility.preparedRequest(candidate, candidateRequest, candidateContext), candidateContext, { handle: target, origin });
      } catch (error) {
        if (error instanceof CompiledProviderConfinementError) { confined ??= error; continue; }
        if (error instanceof CompiledProviderExcludedError) { excluded = true; continue; }
        if (error instanceof CompiledGroupError && error.kind === 'NotFound') {
          unavailable = true;
          if (policy !== undefined) walked.push({ owner, candidate, context: candidateContext, prepared: this.#eligibility.preparedRequest(candidate, candidateRequest) });
          continue;
        }
        if (!admissionRefusal(error)) throw error;
        firstRefusal ??= error;
        walked.push({ owner, candidate, context: candidateContext, refusal: error });
      }
    }
    // As the plan for respond and stream: once exclusion emptied a candidate
    // that admitted the count, the exclusion outranks readiness and another
    // candidate's refusal.
    if (confined !== undefined) throw confined;
    if (excluded) throw new CompiledProviderExcludedError();
    if (unavailable) {
      for (const entry of pinned === undefined ? walked : []) {
        const refusal = entry.prepared !== undefined ? entry.owner.#eligibility.readyMemberRefusal(entry.candidate, entry.prepared, entry.context, 'count')
          : entry.owner.#eligibility.eligibleMembers(entry.candidate, entry.context).length > 0 ? entry.refusal : undefined;
        if (refusal !== undefined) throw addressedRefusal(refusal, target.publicModelId);
      }
      throw new CompiledModelUnavailableError('no credential-ready count candidate with valid endpoint configuration');
    }
    throw addressedRefusal(firstRefusal, target.publicModelId);
  }

  async #countPreparedTokens(
    root: CompiledPublicGroup,
    publicRequest: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    scope?: Pick<ModelGroupScope, 'handle' | 'origin'>,
  ): Promise<CompiledInputTokenCount> {
    const serving = context.requiredServingReceipt === undefined ? root : scope === undefined
      ? this.#receipts.validateServingReceipt(root, context.requiredServingReceipt)
      : scope.origin.receiptTarget(context.requiredServingReceipt).serving;
    const receipt = context.requiredServingReceipt;
    const pinnedDeploymentId = receipt === undefined ? undefined : receiptMember(receipt).deploymentId;
    // A count binds file references as execution does, in the same order, so
    // it never counts on an account that could not serve them.
    const filePin = pinnedDeploymentId === undefined ? {} : { deploymentId: pinnedDeploymentId };
    const bindFileReferences = () => (scope === undefined ? this.#files.bindFileReferences({ candidates: [root] }, publicRequest, context, filePin)
      : scope.origin.bindFileReferences(publicRequest, filePin));
    if (pinnedDeploymentId !== undefined) bindFileReferences();
    // A count names the first member of the caller's order that can count it.
    const capable = orderByProviders(this.#eligibility.capableMembers(serving, publicRequest, pinnedDeploymentId, context, 'count'), context.providerOrder, memberProvider);
    if (pinnedDeploymentId === undefined) bindFileReferences();
    const members = capable.filter((candidate) => this.#keys.dispatchable(context, root.tenantId, candidate.binding.deployment));
    if (members.length === 0) {
      assertProviderConfinement(context, capable.map((member) => member.binding.deployment), publicRequest, this.#eligibility.pinAlternativesIn(root.tenantId, context, publicRequest, () => (
        scope === undefined && pinnedDeploymentId === undefined ? this.#eligibility.readyMemberRefusal(serving, publicRequest, context, 'count') : undefined
      )));
      if (capable.length === 0) {
        const refusal = capabilityRefusal(serving, publicRequest, scope?.handle.publicModelId);
        if (refusal !== undefined) throw refusal;
        throw unsupportedRequestError('no member admits the complete count request');
      }
      const refusal = pinnedDeploymentId === undefined ? this.#eligibility.unavailableInputRefusal(serving, publicRequest, context, scope?.handle.publicModelId) : undefined;
      if (refusal !== undefined) throw refusal;
      // A ModelGroup count moves on to its next candidate, and names the exclusion only if none counts.
      if (capable.some((candidate) => excludesProvider(context, candidate.binding.deployment))) throw new CompiledProviderExcludedError();
      const readyRefusal = scope === undefined && pinnedDeploymentId === undefined ? this.#eligibility.readyMemberRefusal(serving, publicRequest, context, 'count') : undefined;
      if (readyRefusal !== undefined) throw readyRefusal;
      throw new CompiledModelUnavailableError('no credential-ready count deployment with valid endpoint configuration');
    }
    let firstUnsupported: unknown;
    for (const member of members) {
      const preparedRequest = prepareMemberRequest(serving, member, publicRequest, 'count');
      assertPreservedFor(preparedRequest, root, scope?.handle.publicModelId ?? root.group.publicModelId);
      const slice = memberSlice(serving.group, member.binding.deployment);
      if (slice.providerDialectId === 'anthropic.messages') assertCompiledAnthropicCountControls(preparedRequest, { clientDialectId: root.group.clientDialectId, requestContractId: slice.requestContractId });
      const budget: RequestAttemptBudget = { maximum: root.group.totalNativeAttemptCeiling, used: 0 };
      const groupBudget: RequestAttemptBudget = { maximum: root.group.totalNativeAttemptCeiling, used: 0 };
      const options = this.#calls.callOptions(root, root, budget, groupBudget, context, preparedRequest);
      const router = this.#members.router(serving, preparedRequest, context, budget, groupBudget, 'count', undefined, undefined, undefined, member);
      let unsupported = false;
      // A caller's admission may raise the count's policy to strict.
      let raised: FidelityPolicy | undefined;
      const routes = router.routes.map((route) => ({ ...route, provider: { ...route.provider,
        analyzeRequest: (input: CanonicalResponseRequest, policy?: FidelityPolicy) => {
          const analysis = route.provider.analyzeRequest!(input, policy);
          unsupported = analysis.fidelity === 'unsupported';
          return analysis;
        },
      } }));
      try {
        const counted = await countInputTokens({ ...router, routes }, preparedRequest, {
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(context.remainingMs === undefined ? {} : { remainingMs: context.remainingMs }),
          ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
          ...(options.promptCachePlacement === undefined ? {} : { promptCachePlacement: options.promptCachePlacement }),
          admitFidelity: async (decision: FidelityDecision) => {
            const admitted = await options.admitFidelity(decision, member);
            if (admitted.policy !== decision.policy) raised = admitted.policy;
            return admitted;
          },
        });
        return { inputTokens: counted.inputTokens, estimated: counted.estimated, policy: raised ?? admittedFidelityPolicy(root, publicRequest.fidelity) };
      } catch (error) {
        // Only analyzer refusal advances the authored walk. Transport failures
        // retain Core's count-estimator and request-refusal semantics.
        if (!unsupported) throw error;
        firstUnsupported ??= error;
      }
    }
    throw firstUnsupported;
  }
}
