import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { isFollowUpTurn } from '../routing/follow-up-retry.js';
import { compiledAnthropicFallbackIntent } from '@tokedex/codecs/anthropic';
import { NativeFallbackWitness } from '../fallback/native-fallback-witness.js';
import {
  beginCompiledToolCustody,
  compiledToolCustodyLossPoint,
  compiledToolCustodyRestored,
  requiresCompiledToolCustody,
  supportsCompiledToolCustody,
  type CompiledToolCustodyTransaction,
} from '../affinity/compiled-tool-custody.js';
import { unleasedToolResultsAdmissible } from '../continuation/unleased-tool-results.js';
import {
  canonicalStringify,
  continuationLookupReferences,
  assertCanonicalResponseRequest,
  type CanonicalResponseRequest,
} from '@tokedex/core/ir';
import { CompiledProviderExcludedError, CompiledGroupError, CompiledModelUnavailableError, unsupportedRequestError } from '../groups/compiled-group-errors.js';
import type { CompiledExecutionContext } from '../host/execution-context.js';
import { excludesProvider, assertProviderConfinement } from '../groups/provider-limits.js';
import { REQUEST_CREDENTIALS, type RefusalContext, type CredentialContext } from '../credentials/call-context.js';
import { sameCredentialPin } from '../credentials/credential-pins.js';
import { type CompiledPublicGroup, approvalOf } from '../groups/approved-groups.js';
import { carryRequestAdmission, SLICE_SOURCES } from '../admission/request-admission-marks.js';
import { assertProviderContinuationMetadata, assertRoundtripToolControls } from '../admission/request-state.js';
import { groupReplayRetentionMs } from '../admission/replay-state.js';
import { lossPointReplay, assertedRequest } from '../admission/behaviour-admission.js';
import { assertPreservedFor, type MemberEligibility } from '../admission/member-eligibility.js';
import type { RequestAttemptBudget } from '../contracts/attempt-budget.js';
import { groupLeaseHome, type LeaseHome } from '../admission/router-continuation.js';
import type { GroupDirectory } from '../loading/group-directory.js';
import type { KeySelection } from '../credentials/key-selection.js';
import type { ServingReceipts } from '../affinity/serving-receipts.js';
import { receiptMember } from '../contracts/receipts.js';
import type { ContinuationAffinity } from '../affinity/continuation-affinity.js';
import type { NativeFallback } from '../fallback/native-fallback.js';
import type { FileAffinity } from '../affinity/file-affinity.js';
import { type NamedFallbackPlan, type ModelGroupScope, affinityRefusal } from '../groups/model-group-scope.js';
import { capabilityRefusal } from '../admission/member-request.js';

export function notifyUnleasedToolCallsServed(context: CompiledExecutionContext): void {
  try {
    context.onUnleasedToolCallsServed?.();
  } catch {
    // Gateway metadata observations cannot reject a served invocation.
  }
}

/** What one Group must hold true before it may call a provider: its pin, its keys, its leases, tool custody and budget. */
export class CallAdmission {
  readonly #directory: GroupDirectory;
  readonly #keys: KeySelection;
  readonly #eligibility: MemberEligibility;
  readonly #receipts: ServingReceipts;
  readonly #affinity: ContinuationAffinity;
  readonly #files: FileAffinity;
  readonly #fallback: NativeFallback;
  readonly #ports: Omit<LeaseHome, 'namespace'>;

  constructor(
    directory: GroupDirectory,
    keys: KeySelection,
    eligibility: MemberEligibility,
    receipts: ServingReceipts,
    affinity: ContinuationAffinity,
    files: FileAffinity,
    fallback: NativeFallback,
    ports: Omit<LeaseHome, 'namespace'>,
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

  /** What every Group execution admits once its request is prepared: preservation, continuation, its pin and its budget. */
  async admitExecution(
    root: CompiledPublicGroup,
    preparedRequest: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    scope: ModelGroupScope | undefined,
    originalRequest: CanonicalResponseRequest,
    custody: CompiledToolCustodyTransaction | undefined,
  ): Promise<{
    readonly unleasedToolCalls: boolean;
    readonly partialToolCallHit: boolean;
    readonly assertUnleasedRequest?: () => void;
    readonly pinnedServing: CompiledPublicGroup | undefined;
    readonly namedFallbackPlan: NamedFallbackPlan | undefined;
    readonly nativeWitness: NativeFallbackWitness | undefined;
    readonly budget: RequestAttemptBudget;
    /** The request carries state from an earlier turn, so a failing deployment is retried in place before the walk moves on. */
    readonly followUp: boolean;
  }> {
    assertPreservedFor(preparedRequest, root, scope?.handle.publicModelId ?? root.group.publicModelId);
    const pinnedDeploymentId = context.requiredServingReceipt === undefined ? undefined : receiptMember(context.requiredServingReceipt).deploymentId;
    const target = this.#receipts.pinnedServing(root, context, scope) ?? root;
    // A ModelGroup bound its file references across every candidate when it
    // planned. A Group binds them after the input refusals a model owes its
    // caller, except that a continuation pinned where they cannot be read
    // conflicts first, since its pin cannot move.
    const bindFileReferences = () => this.#files.bindFileReferences({ candidates: [root] }, preparedRequest, context, pinnedDeploymentId === undefined ? {} : { deploymentId: pinnedDeploymentId });
    if (scope === undefined && pinnedDeploymentId !== undefined) bindFileReferences();
    const capable = this.#eligibility.capableMembers(target, preparedRequest, pinnedDeploymentId, context);
    if (capable.length === 0) {
      const refusal = capabilityRefusal(target, preparedRequest, scope?.handle.publicModelId);
      if (refusal !== undefined) throw refusal;
      throw unsupportedRequestError(`Group ${target.group.groupId} has no member admitting the complete request`);
    }
    if (scope === undefined && pinnedDeploymentId === undefined) bindFileReferences();
    if (!capable.some((member) => this.#keys.dispatchable(context, target.tenantId, member.binding.deployment))) {
      assertProviderConfinement(context, capable.map((member) => member.binding.deployment), preparedRequest, this.#eligibility.pinAlternativesIn(target.tenantId, context, preparedRequest, () => (
        scope === undefined && pinnedDeploymentId === undefined ? this.#eligibility.readyMemberRefusal(target, preparedRequest, context) : undefined
      )));
      const refusal = pinnedDeploymentId === undefined ? this.#eligibility.unavailableInputRefusal(target, preparedRequest, context, scope?.handle.publicModelId) : undefined;
      if (refusal !== undefined) throw refusal;
      const effortRefusal = pinnedDeploymentId === undefined ? this.#eligibility.reachableEffortRefusal(target, preparedRequest, context) : undefined;
      if (effortRefusal !== undefined) throw effortRefusal;
      if (capable.some((member) => excludesProvider(context, member.binding.deployment))) throw new CompiledProviderExcludedError();
      const readyRefusal = scope === undefined && pinnedDeploymentId === undefined ? this.#eligibility.readyMemberRefusal(target, preparedRequest, context) : undefined;
      if (readyRefusal !== undefined) throw readyRefusal;
      throw pinnedDeploymentId === undefined ? new CompiledModelUnavailableError(`Group ${target.group.groupId} has no credential-ready deployment with valid endpoint configuration`) : new CompiledGroupError('compiled native continuation target is unavailable', { kind: 'NotFound' });
    }
    const namedFallbackPlan = scope?.namedFallbackPlan ?? this.#fallback.namedFallbackAdmission(root, preparedRequest, context);
    const home = scope?.origin.leases ?? groupLeaseHome(this.#ports, root);
    const nativeWitness = namedFallbackPlan === undefined ? undefined : new NativeFallbackWitness({
      request: preparedRequest, association: namedFallbackPlan.association, authorityDigest: root.configurationContentDigest,
      members: namedFallbackPlan.members, store: home.continuationStore, ownerKey: context.ownerKey,
      namespace: home.namespace,
      now: home.now ?? Date.now,
      ttlMs: Math.min(groupReplayRetentionMs(root) ?? home.leaseTtlMs ?? 5 * 60_000, home.continuationStorageTtlMs ?? Number.POSITIVE_INFINITY),
      randomUuid: home.randomUuid ?? (() => crypto.randomUUID()),
      ...(context.signal === undefined ? {} : { signal: context.signal }),
      ...(context.lookupReferences === undefined ? {} : { lookupReferences: context.lookupReferences }),
    });
    const facts = () => canonicalStringify({ input: originalRequest.input, preparedInput: preparedRequest.input,
      ...(originalRequest.instructions === undefined ? {} : { instructions: originalRequest.instructions }),
      ...(preparedRequest.instructions === undefined ? {} : { preparedInstructions: preparedRequest.instructions }),
      references: context.lookupReferences ?? [],
    });
    const capturedFacts = facts();
    const assertUnleasedRequest = () => {
      if (facts() !== capturedFacts) throw new CompiledGroupError('unleased continuation input changed during admission', { kind: 'UnsupportedRequest', publicReason: 'continuation-state-unavailable' });
    };
    const references = [...continuationLookupReferences(preparedRequest), ...(context.lookupReferences ?? [])];
    const reachable = scope === undefined ? this.#affinity.reachableCredentials({ candidates: [root] }, context) : scope.origin.reachableCredentials();
    // A receipt pins dispatch to the deployment that served the stored
    // response, so that deployment's credential is the only one reachable.
    const servingReceipt = context.requiredServingReceipt;
    const reachableCredentials = servingReceipt === undefined ? reachable : { ...reachable, count: 1 };
    const custodyHolder = supportsCompiledToolCustody(scope?.handle ?? root);
    const unleasedEligible = !reachable.requiresLease && (servingReceipt === undefined || (scope === undefined && servingReceipt.kind === undefined && lossPointReplay(root)))
      && unleasedToolResultsAdmissible(originalRequest, references, [], reachableCredentials, custodyHolder)
      && unleasedToolResultsAdmissible(preparedRequest, references, [], reachableCredentials, custodyHolder);
    await nativeWitness?.admit();
    const continuation = await this.#affinity.assertContinuation(root, preparedRequest, context, scope, unleasedEligible, compiledToolCustodyLossPoint(custody));
    const credentialPin = (context as CredentialContext)[REQUEST_CREDENTIALS]?.continuation;
    const unleasedToolCalls = continuation === 'unleased';
    if (namedFallbackPlan !== undefined) {
      context.signal?.throwIfAborted();
      // Recheck the boolean readiness port after awaited witness reads/hashes,
      // before any candidate's eager route factories receive a credential closure.
      for (const member of namedFallbackPlan.members) for (const binding of [member.primary, ...member.targets]) {
        if (!this.#keys.dispatchable(context, root.tenantId, binding.deployment)) throw unsupportedRequestError('native fallback target became unavailable before dispatch');
        // The provider continues its own fallback chain under the key that began it, and the plan names none.
        if (this.#keys.pooled(context, root.tenantId, binding.deployment)) throw unsupportedRequestError('native fallback cannot choose among the provider keys of a pooled deployment');
      }
      compiledAnthropicFallbackIntent(preparedRequest, namedFallbackPlan.association);
    }
    if (unleasedToolCalls || compiledToolCustodyLossPoint(custody)) {
      context.signal?.throwIfAborted();
      assertUnleasedRequest();
    }
    const maximum = root.group.routing.maxRequestNativeAttempts ?? root.group.totalNativeAttemptCeiling;
    return {
      // Engine-held state makes a follow-up: a serving receipt, a continuation lease, or tool custody restored from signed history.
      followUp: isFollowUpTurn(originalRequest, servingReceipt !== undefined || references.length > 0 || compiledToolCustodyRestored(custody)),
      unleasedToolCalls,
      partialToolCallHit: continuation === 'partial-hit',
      ...(unleasedToolCalls || compiledToolCustodyLossPoint(custody) ? { assertUnleasedRequest } : {}),
      namedFallbackPlan,
      nativeWitness,
      pinnedServing: this.#receipts.pinnedServing(root, context, scope) ?? (credentialPin === undefined ? undefined
        : this.#directory.reachableGroups(root).find((candidate) => candidate.deploymentIds.includes(credentialPin.deploymentId))),
      budget: { maximum, used: 0, ...(scope === undefined ? {} : { parent: scope.budget }) },
    };
  }

  async beginToolCustody(
    root: CompiledPublicGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    scope?: ModelGroupScope,
  ): Promise<CompiledToolCustodyTransaction | undefined> {
    const storage = context.publicToolReplayStorage;
    if (storage === undefined || !supportsCompiledToolCustody(root)) return undefined;
    if (storage.ownerKey !== context.ownerKey) throw unsupportedRequestError('public tool custody owner differs from execution owner');
    if (!requiresCompiledToolCustody(request)) return undefined;
    // Admission remains before reservation and all credential/route activity.
    const admitted = scope?.preparedRequest ?? this.#eligibility.preparedRequest(root, request, context);
    const home = scope?.origin.leases ?? groupLeaseHome(this.#ports, root);
    const custody = await beginCompiledToolCustody({
      group: root, request: admitted, ownerKey: context.ownerKey, publicToolStore: storage.store,
      nativeContinuationStore: home.continuationStore,
      ...(scope === undefined ? {} : { modelGroup: scope.handle }),
      continuationNamespace: home.namespace,
      now: home.now ?? storage.now,
      leaseTtlMs: Math.min(
        groupReplayRetentionMs(root) ?? (home.leaseTtlMs ?? 5 * 60_000),
        home.continuationStorageTtlMs ?? Number.POSITIVE_INFINITY,
        storage.ttlMs,
      ),
    });
    carryRequestAdmission(admitted, custody.request);
    return custody;
  }

  toolCustodyContext(group: CompiledPublicGroup, context: CompiledExecutionContext, custody: CompiledToolCustodyTransaction | undefined): CompiledExecutionContext {
    const restored = custody?.requiredServingReceipt;
    if (restored === undefined) return context;
    const previous = context.requiredServingReceipt;
    if (previous !== undefined
      && approvalOf(group).members.some((member) => this.#keys.tracksCredentialAffinity(group.tenantId, member.binding.deployment))
      && (previous.kind === 'provider-managed' || !sameCredentialPin(previous.serving, restored.serving))) {
      throw affinityRefusal('router.continuation.affinity_conflict', '$', 'The stored response and tool history name different provider deployments or credentials.');
    }
    return { ...context, requiredServingReceipt: restored };
  }

  preparedCustodyRequest(root: CompiledPublicGroup, custody: CompiledToolCustodyTransaction, context: RefusalContext): CanonicalResponseRequest {
    // The public envelope was already canonicalized before custody lookup.
    // Re-running a source fingerprint check after trusted history restoration
    // would mistake the private native history for caller-authored input.
    const slice = singleWireOperation(root.group);
    const request = carryRequestAdmission(custody.request, assertedRequest(root, slice, custody.request));
    // Preparing it again for another member would lose the history custody restored.
    SLICE_SOURCES.delete(request);
    assertProviderContinuationMetadata(request);
    assertRoundtripToolControls(root, slice, request);
    this.#eligibility.publicRequestBehavior(root, slice, request, context);
    assertCanonicalResponseRequest(request);
    return request;
  }
}
