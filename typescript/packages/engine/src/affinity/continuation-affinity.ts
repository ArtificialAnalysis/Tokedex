import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { supportsCompiledToolCustody } from './compiled-tool-custody.js';
import { type ReachableCredentials, unleasedToolResultsAdmissible } from '../continuation/unleased-tool-results.js';
import {
  canonicalStringify,
  continuationKeyId,
  continuationLookup,
  continuationLookupReferences,
  FidelityError,
  type CanonicalResponseRequest,
  type ContinuationLookupReference,
  type InputItem,
  type ProviderContinuationLease,
} from '@tokedex/core/ir';
import { CompiledProviderExcludedError, CompiledFidelityRefusal, CompiledProviderConfinementError, CompiledGroupError } from '../groups/compiled-group-errors.js';
import type { CompiledExecutionContext } from '../host/execution-context.js';
import { excludesProvider, assertProviderConfinement } from '../groups/provider-limits.js';
import { REQUEST_CREDENTIALS, type CredentialContext } from '../credentials/call-context.js';
import { type ContinuationCredentialPin, sameCredentialPin, keyAffinity, leaseCredentialPin, credentialKey } from '../credentials/credential-pins.js';
import type { CompiledServingReceipt } from '../contracts/receipts.js';
import { type ApprovedModelGroup, type CompiledPublicGroup, type CompiledPublicModelGroup, approvalOf } from '../groups/approved-groups.js';
import { lossPointReplay } from '../admission/behaviour-admission.js';
import { membersSpanContinuationDomains, sentKeyedReplayState } from '../admission/replay-state.js';
import { groupLeaseHome, routerLeaseHome, type LeaseHome } from '../admission/router-continuation.js';
import type { GroupDirectory } from '../loading/group-directory.js';
import type { KeySelection } from '../credentials/key-selection.js';
import { type CandidateSet, type ModelGroupScope, modelGroupProviderContext, affinityRefusal, sameLeaseTarget } from '../groups/model-group-scope.js';

/** What the leases of an earlier turn tie a follow-up to: a candidate, a deployment and a key. */
export class ContinuationAffinity {
  readonly #directory: GroupDirectory;
  readonly #keys: KeySelection;
  readonly #ports: Omit<LeaseHome, 'namespace'>;

  constructor(directory: GroupDirectory, keys: KeySelection, ports: Omit<LeaseHome, 'namespace'>) {
    this.#directory = directory;
    this.#keys = keys;
    this.#ports = ports;
  }

  async assertContinuation(group: CompiledPublicGroup, request: CanonicalResponseRequest, context: CompiledExecutionContext, scope: ModelGroupScope | undefined, unleasedEligible: boolean, ownedLossPoint: boolean): Promise<'leased' | 'unleased' | 'partial-hit'> {
    const references = [
      ...continuationLookupReferences(request),
      ...(context.lookupReferences ?? []),
    ];
    const home = scope?.origin.leases ?? groupLeaseHome(this.#ports, group);
    const leases = references.length === 0 ? [] : await home.continuationStore.resolve(continuationLookup(context.ownerKey, home.namespace, references));
    // A lease pins its turn to the deployment that served it: one on a
    // provider this call excludes is refused as the exclusion, never moved to
    // another host the Group also has.
    if ((context.excludedProviders !== undefined || context.providerConfinement !== undefined) && leases.length > 0) {
      const members = new Map(this.#directory.reachableGroups(group).flatMap((reached) => approvalOf(reached).members.map((member) => [member.deploymentId, member.binding.deployment] as const)));
      for (const lease of leases) {
        const deployment = members.get((lease.nativeWitness?.dispatchTarget ?? lease.target).originDeploymentId);
        if (context.providerConfinement?.length && deployment === undefined) throw new CompiledProviderConfinementError(context.providerConfinement[0]!.source);
        if (deployment !== undefined) assertProviderConfinement(context, [deployment]);
        if (deployment !== undefined && excludesProvider(context, deployment)) {
          throw new CompiledProviderExcludedError({ foreignMember: scope !== undefined && group.tenantId !== scope.handle.tenantId });
        }
      }
    }
    const credentials = (context as CredentialContext)[REQUEST_CREDENTIALS];
    const pin = await this.continuationCredentialPin(group, leases, context, context.requiredServingReceipt);
    if (pin !== undefined && credentials !== undefined) credentials.continuation = pin;
    if (references.length === 0) return 'leased';
    if (unleasedEligible && leases.length === 0) return 'unleased';
    if (ownedLossPoint && lossPointReplay(group) && leases.length === 0 && references.every((reference) => reference.key.type === 'tool_call')) return 'leased';
    if (ownedLossPoint) throw new CompiledGroupError('owned loss-point public references require an empty lookup', { kind: 'UnsupportedRequest', publicReason: 'continuation-state-unavailable' });
    const missing = references.filter((reference) => !leases.some((lease) => (
      lease.keys.some((key) => continuationKeyId(key) === continuationKeyId(reference.key))
    )));
    if (missing.length === 0) return 'leased';
    // Gemini accepts a turn in which one call is signed. The leased calls go
    // with their restored signatures, and best effort puts Gemini's
    // placeholder on a turn whose first call is unsigned, so it goes on
    // pinned to the leases that resolved.
    if (scope === undefined && lossPointReplay(group) && request.fidelity === 'best_effort' && missing.length < references.length
      && missing.every((reference) => reference.key.type === 'tool_call')) return 'partial-hit';
    if (missing[0]!.key.type === 'tool_call') throw new CompiledGroupError('tool result continuation state is unavailable', {
      kind: 'UnsupportedRequest', publicReason: 'continuation-state-unavailable',
    });
    throw new CompiledGroupError(`continuation lease is missing for ${missing[0]!.path}`, { kind: 'NotFound' });
  }

  /** Reconcile the owner-scoped lease and receipt before selecting any dispatch route. */
  async continuationCredentialPin(
    group: CompiledPublicGroup,
    leases: readonly ProviderContinuationLease[],
    context: CredentialContext,
    receipt?: CompiledServingReceipt,
  ): Promise<ContinuationCredentialPin | undefined> {
    const targets = leases.map(leaseCredentialPin);
    const receiptTarget = receipt === undefined || receipt.kind === 'provider-managed' ? undefined : receipt.serving;
    if (receiptTarget !== undefined) targets.push(receiptTarget);
    if (targets.length === 0) return undefined;
    const members = new Map(this.#directory.reachableGroups(group).flatMap((reached) => approvalOf(reached).members.map((member) => [member.deploymentId, { tenantId: reached.tenantId, deployment: member.binding.deployment }] as const)));
    const unavailable = (): never => {
      if (leases.length === 0 && receiptTarget !== undefined) {
        throw new CompiledGroupError('compiled continuation target credential is unavailable', { kind: 'NotFound' });
      }
      throw affinityRefusal('router.continuation.affinity_unavailable', '$', 'The credential that served this continuation is unavailable.');
    };
    let pin: ContinuationCredentialPin | undefined;
    for (const target of targets) {
      const member = members.get(target.deploymentId);
      const tracked = member !== undefined && this.#keys.tracksCredentialAffinity(member.tenantId, member.deployment);
      if (!tracked) {
        if (target.credentialAffinity !== undefined) unavailable();
        if (target !== receiptTarget && member !== undefined && this.#keys.pooled(context, member.tenantId, member.deployment)) {
          throw affinityRefusal('router.continuation.affinity_unavailable', '$', 'The leased target has several provider keys and the lease names none.');
        }
      } else {
        pin ??= target;
      }
    }
    if (pin === undefined) return undefined;
    if (targets.some((target) => !sameCredentialPin(pin, target))) {
      throw affinityRefusal('router.continuation.affinity_conflict', '$', 'Continuation records name different provider deployments or credentials.');
    }
    const member = members.get(pin.deploymentId)!;
    if (!this.#keys.dispatchable(context, member.tenantId, member.deployment)) unavailable();
    const listing = this.#keys.requestCandidates(context, member.tenantId, member.deployment);
    const { deploymentId, credentialAffinity } = pin;
    if (credentialAffinity === undefined) {
      if (listing?.pooled === true) unavailable();
      return { deploymentId };
    }
    for (const candidate of listing?.candidates ?? []) {
      if (candidate.enabled && await keyAffinity(member.deployment, candidate) === credentialAffinity) {
        return { deploymentId, credentialAffinity, candidateId: candidate.candidateId };
      }
    }
    return unavailable();
  }

  /**
   * Distinct credentials for unleased tool-result admission. A route requiring
   * an owned lease may have served with a retired key even when one remains.
   */
  reachableCredentials({ candidates, modelGroup }: CandidateSet, context: CredentialContext): ReachableCredentials & { readonly requiresLease: boolean } {
    let requiresLease = false;
    const targets = candidates.flatMap((candidate) => {
      const candidateContext = modelGroup === undefined ? context : modelGroupProviderContext(modelGroup, candidate, context);
      return this.#directory.reachableGroups(candidate).flatMap((group) => {
        const { members } = approvalOf(group);
        const keyed = members.map(({ binding: { deployment } }) => {
          const keys = this.#keys.keyedIdentities(candidateContext, group.tenantId, deployment, credentialKey);
          if (keys.length > 0 && this.#keys.credentialAffinity(group.tenantId, deployment) === 'require-lease') requiresLease = true;
          return { slice: memberSlice(group.group, deployment), keys, readers: keys };
        });
        if (!membersSpanContinuationDomains(group, members)) return keyed;
        const readers = [canonicalStringify([...new Set(keyed.flatMap(({ keys }) => keys))].toSorted())];
        return keyed.map((target) => ({ ...target, readers }));
      });
    });
    return {
      requiresLease,
      count: new Set(targets.flatMap(({ keys }) => keys)).size,
      sent: (item: InputItem, request: CanonicalResponseRequest) => new Set(targets
        .flatMap(({ slice, readers }) => (sentKeyedReplayState(slice, item, request) ? readers : []))).size,
    };
  }

  /**
   * Tool-result affinity before ranking: every trailing tool result needs an owned
   * lease in this ModelGroup's namespace, the leases name one target, and that
   * target pins the candidate that served it.
   */
  async modelGroupLeasePin(
    handle: CompiledPublicModelGroup,
    approved: ApprovedModelGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
  ): Promise<CompiledPublicGroup | undefined> {
    const references = [...continuationLookupReferences(request), ...(context.lookupReferences ?? [])];
    if (references.length === 0) return undefined;
    const reachable = this.reachableCredentials(approved, context);
    const unleasedEligible = !reachable.requiresLease && context.requiredServingReceipt === undefined
      && unleasedToolResultsAdmissible(request, references, [], reachable, supportsCompiledToolCustody(handle));
    const home = routerLeaseHome(this.#ports, handle);
    const leases = await home.continuationStore.resolve(continuationLookup(context.ownerKey, home.namespace, references));
    const leaseFor = (reference: ContinuationLookupReference) => leases.find((lease) => (
      lease.keys.some((key) => continuationKeyId(key) === continuationKeyId(reference.key))
    ));
    if (unleasedEligible && leases.length === 0) return undefined;
    const missing = references.find((reference) => leaseFor(reference) === undefined);
    if (missing !== undefined) {
      const issue = { code: 'router.continuation.affinity_missing', path: missing.path, feature: 'provider continuation affinity', fidelity: 'unsupported' as const, reason: 'No owned continuation lease in this ModelGroup resolves this item.' };
      if (missing.key.type === 'tool_call') throw new CompiledFidelityRefusal([issue], 'continuation-state-unavailable');
      throw new FidelityError([issue], 'request');
    }
    const resolved = references.map((reference) => ({ reference, target: leaseFor(reference)!.nativeWitness?.dispatchTarget ?? leaseFor(reference)!.target }));
    const [first, ...rest] = resolved;
    const conflicting = rest.filter(({ target }) => !sameLeaseTarget(target, first!.target));
    if (conflicting.length > 0) {
      throw affinityRefusal(
        'router.continuation.affinity_conflict', conflicting[0]!.reference.path, 'The continuation leases name different targets.',
        [first!.reference.path, ...conflicting.slice(1).map(({ reference }) => reference.path)],
      );
    }
    const candidate = approved.candidates.find((entry) => this.#directory.reachableGroups(entry).some((group) => (
      group.deploymentIds.includes(first!.target.originDeploymentId)
    )));
    if (candidate === undefined) {
      throw affinityRefusal('router.continuation.affinity_unavailable', first!.reference.path, 'The leased target is no longer a candidate of this ModelGroup.');
    }
    return candidate;
  }
}
