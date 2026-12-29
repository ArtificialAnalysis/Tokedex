import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { CompiledGroupError, admissionRefusal } from '../groups/compiled-group-errors.js';
import type { CompiledPublicAddress, CompiledDiscoveryContext } from '../host/execution-context.js';
import type { CredentialContext } from '../credentials/call-context.js';
import { CompiledPublicGroup, rankedCandidates } from '../groups/approved-groups.js';
import { PROJECTION_DEGRADATIONS } from '../admission/request-admission-marks.js';
import { type RequestRanking, requestRanking, withRankedEffort, scopedRanking } from '../admission/client-profiles.js';
import { candidateAdmission, type MemberEligibility } from '../admission/member-eligibility.js';
import type { GroupDirectory } from '../loading/group-directory.js';
import type { TransportSelection } from '../routing/transport-selection.js';
import { modelGroupProviderContext } from '../groups/model-group-scope.js';
import type { ModelGroupPlanner } from '../routing/model-group-plan.js';

/** Answers how a request would be served without serving it: which deployments admit it, and whether its tools are translated. */
export class RequestInspection {
  readonly #directory: GroupDirectory;
  readonly #eligibility: MemberEligibility;
  readonly #transports: TransportSelection;
  readonly #plans: ModelGroupPlanner;

  constructor(directory: GroupDirectory, eligibility: MemberEligibility, transports: TransportSelection, plans: ModelGroupPlanner) {
    this.#directory = directory;
    this.#eligibility = eligibility;
    this.#transports = transports;
    this.#plans = plans;
  }

  /**
   * The members of the DeploymentGroup serving a request (a capability route
   * may change it) whose own bindings admit it, by the predicate routing uses,
   * before health checks. Passing a scope also checks credential readiness
   * and provider access. It dispatches nothing. A request
   * the Group itself refuses admits none.
   */
  admittingDeploymentIds(address: CompiledPublicAddress, request: CanonicalResponseRequest, scope?: CompiledDiscoveryContext): readonly string[] {
    const target = this.#transports.resolve(address, request, scope);
    if (!(target instanceof CompiledPublicGroup)) throw new CompiledGroupError('member admission reads a DeploymentGroup, not a ModelGroup');
    let prepared: CanonicalResponseRequest;
    try {
      prepared = this.#eligibility.preparedRequest(target, request);
    } catch (error) {
      if (!admissionRefusal(error)) throw error;
      return Object.freeze([]);
    }
    return Object.freeze(this.#eligibility.capableMembers(target, prepared)
      .filter((member) => scope === undefined || this.#eligibility.discoverable(scope, target.tenantId, member.binding.deployment))
      .map((member) => member.deploymentId));
  }

  /** Inspect a fresh tool request without acquiring a credential or advancing
   * a routing cursor. A translation on any eligible fallback needs disclosure. */
  inspectToolRequest(address: CompiledPublicAddress, request: CanonicalResponseRequest, scope: CompiledDiscoveryContext): 'native' | 'translated' | undefined {
    const target = this.#transports.resolve(address, request, scope);
    const inspect = (group: CompiledPublicGroup, context: CredentialContext, ranking?: RequestRanking) => {
      try {
        const admission = ranking ? candidateAdmission(group, request) : { request, policy: request.fidelity };
        if (ranking && !admission.policy) return undefined;
        const prepared = this.#eligibility.preparedRequest(group, admission.request);
        const effective = ranking ? withRankedEffort(prepared, ranking, group.group.canonicalModelId) : prepared;
        if (!this.#eligibility.capableMembers(group, effective).some(({ binding }) =>
          this.#eligibility.discoverable(context, group.tenantId, binding.deployment))) return undefined;
        return PROJECTION_DEGRADATIONS.get(prepared)?.some((loss) =>
          loss.code === 'provider.degradation.responses.cached_search_as_live_search'
          || loss.code === 'provider.degradation.hosted_web_search_translated') ? 'translated' as const : 'native' as const;
      } catch (error) {
        if (!admissionRefusal(error)) throw error;
        return undefined;
      }
    };
    if (target instanceof CompiledPublicGroup) return inspect(target, scope);
    const configured = this.#directory.admittedModelGroup(target, scope);
    const contextFor = (group: CompiledPublicGroup) => modelGroupProviderContext(configured.modelGroup, group, scope);
    const approved = scopedRanking(configured, (group) => this.#eligibility.eligibleMembers(group, contextFor(group)));
    try {
      const ranking = requestRanking(target, approved, request, undefined, this.#plans.budgetDroppingCandidates(approved, request),
        this.#plans.effortDroppingCandidates(approved, request));
      let result: 'native' | undefined;
      for (const group of rankedCandidates({ ...approved, selection: ranking.selection })) {
        const mode = inspect(group, contextFor(group), ranking);
        if (mode === 'translated') return mode;
        if (mode) result = mode;
      }
      return result;
    } catch (error) {
      if (!admissionRefusal(error)) throw error;
      return undefined;
    }
  }
}
