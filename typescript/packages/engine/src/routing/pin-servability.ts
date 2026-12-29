import { type CompiledPublicGroup, APPROVED_GROUPS, APPROVED_MODEL_GROUPS, CompiledPublicModelGroup, type CompiledPublicTarget } from '../groups/approved-groups.js';
import type { CompiledDeployment } from '@tokedex/provider-configuration';
import type { CredentialContext } from '../credentials/call-context.js';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { providerAllowed } from '../contracts/provider-confinement.js';
import { PROVIDER_ORDER_HEADER, PROVIDER_PIN_HEADER, refuseUnknownProviders, requestProviderPin } from '../groups/provider-pin.js';
import { CompiledProviderNotServedError, unsupportedRequestError, admissionRefusal } from '../groups/compiled-group-errors.js';
import { excludesProvider, withoutRequestPin } from '../groups/provider-limits.js';
import { receiptMember, type CompiledServingReceipt } from '../contracts/receipts.js';
import { candidateAdmission, type MemberEligibility } from '../admission/member-eligibility.js';
import type { Owners } from '../groups/owners.js';
import type { GroupDirectory } from '../loading/group-directory.js';
import type { KeySelection } from '../credentials/key-selection.js';
import { modelGroupProviderContext } from '../groups/model-group-scope.js';
import { takesToolChoice } from '../admission/behaviour-admission.js';

/** A member a request's provider pin can name, with the Group and provider context its walk reaches it through. */
export type PinMember = {
  readonly tenantId: string;
  readonly group: CompiledPublicGroup;
  readonly deployment: CompiledDeployment;
  readonly context: CredentialContext;
  /** Reached as a router candidate, under the candidate's own fidelity policy. */
  readonly candidate: boolean;
  /** In the Group the walk starts from, not one of its same-model fallbacks. */
  readonly root: boolean;
};

/** The request a Group would admit, prepared, or the refusal it answers instead. */
export type PinGroupRequest = { readonly prepared?: CanonicalResponseRequest; readonly refusal?: unknown };

/** Whether anything can serve a request whose caller names its providers, and which providers could instead. */
export class PinServability {
  readonly #directory: GroupDirectory;
  readonly #keys: KeySelection;
  readonly #owners: Owners<MemberEligibility>;
  #pinnedProviders: ReadonlySet<string> | undefined;

  constructor(directory: GroupDirectory, keys: KeySelection, owners: Owners<MemberEligibility>) {
    this.#directory = directory;
    this.#keys = keys;
    this.#owners = owners;
  }

  /** Every provider a deployment of this configuration, or of a router's foreign member, is on. */
  #knownProviders(): ReadonlySet<string> {
    this.#pinnedProviders ??= new Set([...this.#directory.groups(), ...this.#directory.owners.foreignGroups()]
      .flatMap((group) => APPROVED_GROUPS.get(group)?.members.map((member) => member.binding.deployment.providerId) ?? []));
    return this.#pinnedProviders;
  }

  /**
   * Every member a target can reach, each with its Group and the provider
   * context its walk uses: a Group's own and its fallback Groups', or each
   * router candidate's under the router's own provider limits. Structural
   * only: readiness and the request's admission are not consulted.
   */
  #pinMembers(target: CompiledPublicTarget, context: CredentialContext): readonly PinMember[] {
    const membersOf = (root: CompiledPublicGroup, memberContext: CredentialContext, candidate: boolean) => this.#directory.reachableGroups(root).flatMap((group) => (
      APPROVED_GROUPS.get(group)?.members.map((member) => ({ tenantId: group.tenantId, group, deployment: member.binding.deployment, context: memberContext, candidate, root: group === root })) ?? []
    ));
    if (!(target instanceof CompiledPublicModelGroup)) return membersOf(target, context, false);
    const approved = APPROVED_MODEL_GROUPS.get(target);
    if (approved === undefined) return [];
    return approved.dialect.candidates.flatMap((candidate) => {
      const group = this.#directory.candidateGroup(candidate.groupId);
      return group === undefined ? [] : membersOf(group, modelGroupProviderContext(approved.modelGroup, group, context), true);
    });
  }

  /**
   * The request one reachable Group would admit, prepared as routing prepares
   * it: a router candidate's under its own fidelity policy. `undefined` when
   * the Group refuses it outright, with that refusal, or cannot prepare it
   * for another reason, which is the walk's to report, not the pin's.
   */
  #pinGroupRequest(member: PinMember, request: CanonicalResponseRequest): PinGroupRequest {
    const owner = this.#owners.ofGroup(member.group);
    try {
      const { policy, request: admitted } = member.candidate ? candidateAdmission(member.group, request) : { policy: request.fidelity, request };
      if (member.candidate && policy === undefined) {
        return { refusal: unsupportedRequestError(`Group ${member.group.group.groupId} rejects fidelity policy ${request.fidelity ?? 'best_effort'}`) };
      }
      return { prepared: owner.preparedRequest(member.group, admitted, member.context) };
    } catch (error) {
      return admissionRefusal(error) ? { refusal: error } : {};
    }
  }

  /**
   * Of the members this call could dispatch to without its pin, those that
   * admit the request, and, when none does, the first one's refusal: what the
   * caller must change for any provider configured here to serve it. Only a
   * root Group's members count: the walk reaches a same-model fallback only
   * through a root member it could dispatch to, which a pin to the fallback's
   * provider alone leaves none of. Members are judged for `purpose`, as the
   * walk judges them: a count admits what only execution needs.
   */
  #pinAlternatives(members: readonly PinMember[], request: CanonicalResponseRequest, purpose: 'execute' | 'count'): { readonly serving: readonly PinMember[]; readonly refusal?: unknown } {
    const ready = members.filter((member) => member.root);
    const prepared = new Map<string, PinGroupRequest>();
    const admitting = new Map<string, ReadonlySet<string>>();
    const groupRequest = (member: PinMember) => {
      const key = `${member.candidate}:${member.group.group.groupId}`;
      let entry = prepared.get(key);
      if (entry === undefined) prepared.set(key, entry = this.#pinGroupRequest(member, request));
      return { key, entry };
    };
    const serving = ready.filter((member) => {
      const { key, entry } = groupRequest(member);
      if (entry.prepared === undefined) return false;
      let ids = admitting.get(key);
      if (ids === undefined) admitting.set(key, ids = new Set(this.#owners.ofGroup(member.group).capableMembers(member.group, entry.prepared, undefined, undefined, purpose).filter((capable) => takesToolChoice(capable.binding.deployment, entry.prepared!)).map((capable) => capable.deploymentId)));
      return ids.has(member.deployment.deploymentId);
    });
    if (serving.length > 0) return { serving };
    for (const member of ready) {
      const { entry } = groupRequest(member);
      const refusal = entry.prepared === undefined ? entry.refusal : this.#owners.ofGroup(member.group).readyMemberRefusal(member.group, entry.prepared, member.context, purpose);
      if (refusal !== undefined) return { serving, refusal };
    }
    return { serving };
  }

  /**
   * Refuse, before routing, a request whose own provider pin leaves nothing
   * that can serve it, naming the providers that could for this caller. An
   * unknown provider id is a malformed pin. A pin to providers that serve the
   * target but every one of which the caller's authority blocks is left to
   * the walk, which refuses it as that authority's limit; a follow-up whose
   * stored state belongs to a provider the pin leaves out names that provider.
   */
  assertPinServable(target: CompiledPublicTarget, context: CredentialContext & { readonly requiredServingReceipt?: CompiledServingReceipt }, request?: CanonicalResponseRequest, purpose: 'execute' | 'count' = 'execute'): void {
    // A caller's order is only a preference, so the one thing it can be refused
    // for is naming an id that is no provider here; it is checked before the pin.
    if (context.providerOrder !== undefined) refuseUnknownProviders(context.providerOrder, this.#knownProviders(), PROVIDER_ORDER_HEADER);
    const pin = requestProviderPin(context.providerConfinement);
    if (pin === undefined) return;
    refuseUnknownProviders(pin, this.#knownProviders(), PROVIDER_PIN_HEADER);
    const members = this.#pinMembers(target, withoutRequestPin(context));
    const receipt = context.requiredServingReceipt;
    if (receipt !== undefined) {
      const { deploymentId } = receiptMember(receipt);
      const served = members.find((member) => member.deployment.deploymentId === deploymentId);
      if (served !== undefined && !pin.includes(served.deployment.providerId)) {
        throw new CompiledProviderNotServedError(pin, [served.deployment.providerId], 'continuation');
      }
    }
    const ready = members.filter((member) => this.#keys.dispatchable(member.context, member.tenantId, member.deployment));
    if (ready.some((member) => pin.includes(member.deployment.providerId))) return;
    const pinned = members.filter((member) => pin.includes(member.deployment.providerId));
    const blocked = pinned.length > 0 && pinned.every((member) => (
      excludesProvider(member.context, member.deployment) || !providerAllowed(member.context.providerConfinement, member.deployment.providerId)
    ));
    if (blocked) return;
    // Recommend only a provider that would serve the request as sent; with
    // none, say what the providers that have keys here refuse instead.
    const { serving, refusal } = request === undefined ? { serving: ready } : this.#pinAlternatives(ready, request, purpose);
    throw new CompiledProviderNotServedError(pin, serving.map((member) => member.deployment.providerId), pinned.length === 0 ? 'not-serving' : 'not-ready', refusal);
  }
}
