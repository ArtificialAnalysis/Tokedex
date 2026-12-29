import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { followUpRetryDecision, followUpRetryFailure } from '../routing/follow-up-retry.js';
import { RouterError, type RouterErrorData } from '@tokedex/core';
import type { NamedFallbackObservationSession } from '../groups/named-fallback-observation.js';
import { reportReasoningChanges } from '../admission/reasoning-report.js';
import { fidelityReportHeader } from '../admission/fidelity.js';
import { MAX_BUFFERED_STREAM_BYTES } from '../continuation/response-store-limits.js';
import { compiledToolCustodyLossPoint, type CompiledToolCustodyTransaction } from '../affinity/compiled-tool-custody.js';
import {
  canonicalStringify,
  continuationKeyId,
  continuationLookupReferences,
  type CanonicalResponseRequest,
  type ContinuationLeaseStore,
  type FidelityDecision,
  type ProviderContinuationLease,
} from '@tokedex/core/ir';
import { approvedProviderHosted } from '../bindings/compiled-bindings.js';
import { mergeResponseProjectionReport } from '../admission/response-projection.js';
import { CompiledGroupError, admissionRefusal } from '../groups/compiled-group-errors.js';
import type { CompiledEnginePorts } from '../host/engine-ports.js';
import type { CompiledExecutionContext } from '../host/execution-context.js';
import { REQUEST_CREDENTIALS, type CredentialContext } from '../credentials/call-context.js';
import { sameCredentialPin, leaseCredentialPin } from '../credentials/credential-pins.js';
import { type CompiledGroupMember, deepFreeze, type CompiledPublicGroup, approvalOf, memberDeployment } from '../groups/approved-groups.js';
import { REQUEST_PROJECTION_OMISSIONS, REQUESTED_REASONING, carryRequestAdmission } from '../admission/request-admission-marks.js';
import { membersSpanContinuationDomains, groupReplayRetentionMs } from '../admission/replay-state.js';
import { reportCustomSearch } from '../admission/tool-projection.js';
import {
  ADMITTED_DEGRADATIONS,
  REQUEST_DEGRADATION_SET,
  degradationSetKey,
  assertFidelity,
  callerAdmitted,
  decisionWithProjectionDrops,
} from '../admission/fidelity-decisions.js';
import { memberFidelityAdmission } from '../admission/behaviour-admission.js';
import { compiledFailure } from '../credentials/provider-failures.js';
import { nativeCalls, attemptLeft, type RequestAttemptBudget } from '../contracts/attempt-budget.js';
import { groupLeaseHome, type LeaseHome } from '../admission/router-continuation.js';
import type { KeySelection } from '../credentials/key-selection.js';
import type { ServingReceipts } from '../affinity/serving-receipts.js';
import type { ContinuationAffinity } from '../affinity/continuation-affinity.js';
import { type ModelGroupScope, affinityRefusal } from '../groups/model-group-scope.js';
import { prepareMemberRequest } from '../admission/member-request.js';
import { hidesFailedResponse } from './stream-failure.js';

type CallPorts = Omit<LeaseHome, 'namespace'> & Pick<CompiledEnginePorts, 'authentication' | 'keepRaw' | 'observer' | 'secrets' | 'sleep'>;

/** `options`, telling `observe` the dialect of each attempt before it is sent: core names the serving member only once its output commits. */
export function observingAttempt<Options extends { readonly prepareCandidateRequest: (input: CanonicalResponseRequest, route: { readonly deploymentId?: string }) => CanonicalResponseRequest }>(
  group: CompiledPublicGroup, options: Options, observe: (providerDialectId: string) => void,
): Options {
  return { ...options, prepareCandidateRequest: (input: CanonicalResponseRequest, route: { readonly deploymentId?: string }) => {
    const prepared = options.prepareCandidateRequest(input, route);
    observe(memberSlice(group.group, memberDeployment(group, route.deploymentId!)).providerDialectId);
    return prepared;
  } };
}

/** What core is told about one call: its leases, retries, reports and the receipt it leaves. */
export class CallOptions {
  readonly #keys: KeySelection;
  readonly #affinity: ContinuationAffinity;
  readonly #receipts: ServingReceipts;
  readonly #ports: CallPorts;

  constructor(keys: KeySelection, affinity: ContinuationAffinity, receipts: ServingReceipts, ports: CallPorts) {
    this.#keys = keys;
    this.#affinity = affinity;
    this.#receipts = receipts;
    this.#ports = ports;
  }

  callOptions(
    root: CompiledPublicGroup,
    retryGroup: CompiledPublicGroup,
    requestBudget: RequestAttemptBudget,
    groupBudget: RequestAttemptBudget,
    context: CompiledExecutionContext,
    request: CanonicalResponseRequest,
    scope?: ModelGroupScope,
    namedSession?: NamedFallbackObservationSession,
    unleasedToolCalls = false,
    onUnleasedToolCallsServed?: () => void,
    custody?: CompiledToolCustodyTransaction,
    assertUnleasedRequest?: () => void,
    partialToolCallHit = false,
    followUp?: 'create' | 'stream',
  ) {
    const ownedLossPoint = compiledToolCustodyLossPoint(custody);
    // A provider-managed fallback chain is not retried in place.
    const ownedCredentialAffinity = approvalOf(retryGroup).members.some((member) => this.#keys.tracksCredentialAffinity(retryGroup.tenantId, member.binding.deployment));
    const followUpRetry = followUp === undefined || namedSession !== undefined || ownedCredentialAffinity ? undefined : retryGroup.group.routingStrategy.followUpRetry;
    const inputFacts = (value: CanonicalResponseRequest) => canonicalStringify({ input: value.input, ...(value.instructions === undefined ? {} : { instructions: value.instructions }) });
    const preparedInput = ownedLossPoint ? inputFacts(request) : undefined;
    let candidateRequest: CanonicalResponseRequest | undefined;
    let candidateMember: CompiledGroupMember | undefined;
    const assertCandidateInput = () => {
      assertUnleasedRequest?.();
      if (ownedLossPoint && candidateRequest !== undefined && inputFacts(candidateRequest) !== preparedInput) throw new CompiledGroupError('owned loss-point input materialized recorded state', { kind: 'UnsupportedRequest', publicReason: 'continuation-state-unavailable' });
    };
    // A router's leases live by its own ports, whichever configuration serves the candidate.
    const home = scope?.origin.leases ?? groupLeaseHome(this.#ports, root);
    const { continuationStore, namespace } = home;
    const credentials = (context as CredentialContext)[REQUEST_CREDENTIALS];
    const putLease = (lease: ProviderContinuationLease) => {
      const credentialAffinity = credentials?.signed.get(lease.target.originDeploymentId)?.credentialAffinity;
      return continuationStore.put(credentialAffinity === undefined ? lease : { ...lease, credentialAffinity });
    };
    const ownedStore: ContinuationLeaseStore = {
      put: putLease,
      consume: (lookup) => continuationStore.consume(lookup),
      resolve: async (lookup) => {
        if (lookup.ownerKey !== context.ownerKey || lookup.publicModelGroup !== namespace) throw new CompiledGroupError('owned loss-point lookup scope changed', { kind: 'UnsupportedRequest', publicReason: 'continuation-state-unavailable' });
        const leases = await continuationStore.resolve(lookup);
        if (leases.length !== 0) throw new CompiledGroupError('owned loss-point public references require an empty lookup', { kind: 'UnsupportedRequest', publicReason: 'continuation-state-unavailable' });
        context.signal?.throwIfAborted();
        assertCandidateInput();
        return Object.freeze([]);
      },
    };
    // Core looks leases up again after admission; one that appears only then is held to the same rule.
    const activeReferences = new Set([...continuationLookupReferences(request), ...(context.lookupReferences ?? [])].map(({ key }) => continuationKeyId(key)));
    const leasedKeyStore: ContinuationLeaseStore = this.#ports.authentication.candidates === undefined && !ownedCredentialAffinity ? continuationStore : {
      put: putLease,
      consume: (lookup) => continuationStore.consume(lookup),
      resolve: async (lookup) => {
        const leases = await continuationStore.resolve(lookup);
        if (lookup.keys.some((key) => activeReferences.has(continuationKeyId(key)))) {
          const observed = await this.#affinity.continuationCredentialPin(root, leases, context, context.requiredServingReceipt);
          if (!sameCredentialPin(credentials?.continuation, observed)) {
            throw affinityRefusal('router.continuation.affinity_conflict', '$', 'Continuation routing changed during admission.');
          }
        } else if (ownedCredentialAffinity) {
          // Restoring an optional, earlier provider signature can never widen the active turn's pin.
          return leases.filter((lease) => sameCredentialPin(credentials?.continuation, leaseCredentialPin(lease)));
        } else {
          await this.#affinity.continuationCredentialPin(retryGroup, leases, context);
        }
        return leases;
      },
    };
    const observers = [
      ...(this.#ports.observer === undefined ? [] : [this.#ports.observer]),
      ...(context.observer === undefined ? [] : [context.observer]),
    ];
    const replayRetentionMs = groupReplayRetentionMs(retryGroup);
    const spansContinuationDomains = membersSpanContinuationDomains(retryGroup, approvalOf(retryGroup).members);
    const secrets = context.secrets ?? this.#ports.secrets;
    const storageCeilingMs = Math.min(
      home.continuationStorageTtlMs ?? Number.POSITIVE_INFINITY,
      context.publicToolReplayStorage?.ttlMs ?? Number.POSITIVE_INFINITY,
    );
    return {
      ...(context.signal === undefined ? {} : { signal: context.signal }),
      // No native call starts past the call's deadline, though its timer may not have fired yet.
      ...(context.remainingMs === undefined ? {} : { remainingMs: context.remainingMs }),
      ...(secrets === undefined ? {} : { secrets }),
      ...(observers.length === 0 ? {} : { observers }),
      ...(context.requestIdOverride === undefined ? {} : { requestIdOverride: context.requestIdOverride }),
      ...(this.#ports.keepRaw === true && context.captureRaw !== undefined ? { captureRaw: context.captureRaw } : {}),
      ...(context.observeUsage === undefined ? {} : { observeUsage: context.observeUsage }),
      ...(this.#ports.keepRaw === true && context.captureRawEvent !== undefined ? {
        captureRawEvent: context.captureRawEvent,
        rawEventBudgetBytes: MAX_BUFFERED_STREAM_BYTES,
        ...(context.onRawEventsTruncated === undefined ? {} : { onRawEventsTruncated: context.onRawEventsTruncated }),
      } : {}),
      failedResponseIsFailure: hidesFailedResponse(root.group.clientDialectId),
      // A Messages caller already says where to cache; add nothing of our own.
      ...(root.group.clientDialectId === 'anthropic.messages' ? { promptCachePlacement: 'caller' as const } : {}),
      promptCacheScope: context.ownerKey,
      prepareCandidateRequest: (input: CanonicalResponseRequest, route: { readonly deploymentId?: string }) => {
        candidateRequest = input;
        assertCandidateInput();
        const member = approvalOf(retryGroup).members.find((entry) => entry.deploymentId === route.deploymentId);
        if (member === undefined) throw new CompiledGroupError('candidate route has no admitted member');
        candidateMember = member;
        try {
          carryRequestAdmission(request, input);
          candidateRequest = prepareMemberRequest(retryGroup, member, input);
          return candidateRequest;
        } catch (error) {
          if (!admissionRefusal(error)) throw error;
          // The analyzer reports unsupported and lets Core continue its walk.
          return input;
        }
      },
      ...(context.onServingReceipt === undefined || namedSession !== undefined ? {} : {
        onDeploymentSelected: (selection: { readonly deploymentId: string }) => {
          const signed = credentials?.signed.get(selection.deploymentId);
          const receipt = this.#receipts.servingReceipt(root, retryGroup, selection.deploymentId, scope?.handle, this.#receipts.selectionReceipt(scope));
          context.onServingReceipt?.(deepFreeze({
            ...receipt,
            ...(signed === undefined ? {} : { providerKey: signed.key }),
            ...(signed?.credentialAffinity === undefined ? {} : { serving: { ...receipt.serving, credentialAffinity: signed.credentialAffinity } }),
          }));
        },
      }),
      ...(namedSession === undefined ? { continuation: {
        store: ownedLossPoint ? ownedStore : leasedKeyStore,
        unleasedToolCalls: unleasedToolCalls || ownedLossPoint ? 'unpinned' as const : 'refuse' as const,
        ...(unleasedToolCalls && onUnleasedToolCallsServed !== undefined ? { onUnleasedToolCallsServed } : {}),
        ...(partialToolCallHit ? { toolCallLossPoint: true as const } : {}),
        ownerKey: context.ownerKey,
        publicModelGroup: namespace,
        ...(context.lookupReferences === undefined ? {} : { lookupReferences: context.lookupReferences }),
        ...(replayRetentionMs === undefined
          ? (home.leaseTtlMs === undefined ? {} : { leaseTtlMs: home.leaseTtlMs })
          : { leaseTtlMs: Math.min(replayRetentionMs, storageCeilingMs) }),
        ...(home.now === undefined ? {} : { now: home.now }),
        ...(home.randomUuid === undefined ? {} : { randomUuid: home.randomUuid }),
      } } : { continuationSession: namedSession }),
      // A follow-up turn retries the deployment it is on, so the provider's
      // prompt cache for the conversation is kept, before failover decides
      // whether the walk moves on. A retry is part of the visit: it charges no
      // budget, and only the request's native call cap bounds it.
      ...(followUpRetry === undefined || followUp === undefined ? {} : {
        retryWait: (data: RouterErrorData, attempt: number): number | undefined => {
          const decision = followUpRetryDecision({
            operation: followUp,
            followUp: true,
            policy: followUpRetry,
            triesOnDeployment: attempt + 1,
            nativeCalls: nativeCalls(requestBudget),
            committed: false,
            remainingMs: context.remainingMs?.() ?? null,
            failure: followUpRetryFailure(data, compiledFailure(new RouterError(data), request, candidateMember?.binding.deployment)),
          });
          return decision.action === 'retry' ? decision.waitMs : undefined;
        },
        ...(this.#ports.sleep === undefined ? {} : { sleep: this.#ports.sleep }),
      }),
      // Core owns the ordered members of this one sealed Group. It cannot
      // cross into another Group; the Engine does that only after exhaustion.
      failover: (data: RouterErrorData) => {
        // Stop at either ceiling before Core enters another member, preserving
        // the last provider failure instead of throwing a budget guard error.
        if (!attemptLeft(requestBudget, groupBudget)) return false;
        // Another domain's member may be the host that signed the refused state.
        if (spansContinuationDomains && data.kind === 'Provider' && data.signedStateRejected === true) return true;
        const failure = compiledFailure(new RouterError(data), request, candidateMember?.binding.deployment);
        return failure !== undefined && retryGroup.group.routing.withinGroupRetryableFailureClasses.includes(failure);
      },
      admitFidelity: async (decision: FidelityDecision, countingMember?: CompiledGroupMember) => {
        const prepared = candidateRequest ?? request;
        const member = candidateMember ?? countingMember;
        const attempted = member === undefined ? undefined : memberSlice(retryGroup.group, member.binding.deployment);
        const merged = reportReasoningChanges(decisionWithProjectionDrops(prepared, decision),
          REQUESTED_REASONING.get(prepared), prepared,
          attempted?.providerDialectId === 'anthropic.messages' ? member?.binding.deployment : undefined);
        const servingOperation = candidateMember?.binding.deployment.operations.find((operation) => operation.operationId === attempted?.operationId);
        assertFidelity(root, merged, servingOperation === undefined ? undefined : memberFidelityAdmission(servingOperation.fidelityAdmission, retryGroup.group.projectionContract.fidelityCeiling));
        if (scope === undefined && !REQUEST_DEGRADATION_SET.has(request)) REQUEST_DEGRADATION_SET.set(request, degradationSetKey(merged.degradations));
        const reported = member !== undefined && attempted !== undefined && approvedProviderHosted(member.binding)
          ? reportCustomSearch(merged, attempted.providerDialectId)
          : merged;
        fidelityReportHeader(reported);
        // A fallback may serve on a wire the root has no slice for; any root slice that admits the policy then speaks for it.
        const rootSlice = root.group.operations.find((slice) => slice.providerDialectId === attempted?.providerDialectId)
          ?? root.group.operations.find((slice) => slice.fidelityAdmission.requestModes.includes(merged.policy));
        if (rootSlice === undefined) throw new CompiledGroupError(`Group ${root.group.groupId} admits no ${merged.policy} fidelity`);
        await approvalOf(root).projection.admitFidelity({ tenantId: root.tenantId, group: root.group, operation: rootSlice, decision: merged });
        context.signal?.throwIfAborted();
        const admitted = context.admitFidelity === undefined ? reported : await callerAdmitted(root, reported, context.admitFidelity, merged);
        context.signal?.throwIfAborted();
        ADMITTED_DEGRADATIONS.set(candidateRequest ?? request, Object.freeze(admitted.degradations.map((loss) => structuredClone(loss))));
        context.onFidelityDecision?.(admitted);
        const omissions = REQUEST_PROJECTION_OMISSIONS.get(candidateRequest ?? request) ?? [];
        if (omissions.length > 0) {
          const report = mergeResponseProjectionReport(admitted, omissions);
          fidelityReportHeader(report);
          context.onResponseProjectionReport?.(report);
        }
        if (assertUnleasedRequest !== undefined) {
          context.signal?.throwIfAborted();
          assertCandidateInput();
        }
        return admitted;
      },
    };
  }
}
