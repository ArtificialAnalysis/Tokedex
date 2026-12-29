import { isKeyCoolingRefusal } from '../credentials/health/key-cooling-refusal.js';
import { PublicToolTurnTooLargeError } from '../continuation/response-store-limits.js';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { preDispatchRefusal } from '../groups/compiled-group-errors.js';
import type { CompiledExecutionContext } from '../host/execution-context.js';
import type { CredentialContext } from '../credentials/call-context.js';
import { WalkFailures } from '../admission/candidate-refusals.js';
import type { CompiledServingReceipt } from '../contracts/receipts.js';
import type { CompiledPublicGroup, CompiledPublicModelGroup } from '../groups/approved-groups.js';
import { declaredModelFailure, modelGroupFailure } from '../credentials/provider-failures.js';
import { budgetExhausted } from '../contracts/attempt-budget.js';
import { routerLeaseHome, type LeaseHome } from '../admission/router-continuation.js';
import type { GroupDirectory } from '../loading/group-directory.js';
import type { ServingReceipts } from '../affinity/serving-receipts.js';
import type { ContinuationAffinity } from '../affinity/continuation-affinity.js';
import type { FileAffinity } from '../affinity/file-affinity.js';
import type { ModelGroupOrigin, ModelGroupScope, ModelGroupPlan } from '../groups/model-group-scope.js';
import type { ModelGroupPlanner } from '../routing/model-group-plan.js';

/** Tries a router's admitted candidates in order until one serves the request. */
export class ModelGroupWalk {
  readonly #directory: GroupDirectory;
  readonly #receipts: ServingReceipts;
  readonly #affinity: ContinuationAffinity;
  readonly #files: FileAffinity;
  readonly #plans: ModelGroupPlanner;
  readonly #ports: Omit<LeaseHome, 'namespace'>;

  constructor(
    directory: GroupDirectory,
    receipts: ServingReceipts,
    affinity: ContinuationAffinity,
    files: FileAffinity,
    plans: ModelGroupPlanner,
    ports: Omit<LeaseHome, 'namespace'>,
  ) {
    this.#directory = directory;
    this.#receipts = receipts;
    this.#affinity = affinity;
    this.#files = files;
    this.#plans = plans;
    this.#ports = ports;
  }

  async walkModelGroup<Result>(
    handle: CompiledPublicModelGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    custody: boolean,
    execute: (candidate: CompiledPublicGroup, request: CanonicalResponseRequest, scope: ModelGroupScope, context: CompiledExecutionContext) => Promise<Result>,
  ): Promise<Result> {
    const plan = await this.#plans.modelGroupPlan(handle, request, context, custody);
    const failures = new WalkFailures(handle, plan.approved.candidates, this.#ports.now ?? Date.now);
    for (const entry of plan.admitted) {
      const scope = this.modelGroupScope(handle, plan, entry, context);
      try {
        return await execute(entry.candidate, entry.request, scope, entry.context);
      } catch (error) {
        this.modelGroupMemberFailed(plan, scope, entry.candidate, failures, error);
      }
    }
    throw failures.surfaced();
  }

  modelGroupScope(
    handle: CompiledPublicModelGroup,
    plan: ModelGroupPlan,
    entry: ModelGroupPlan['admitted'][number],
    context: CompiledExecutionContext,
  ): ModelGroupScope {
    return { handle, origin: this.modelGroupOrigin(handle, context), selection: { state: plan.selection, candidate: entry.candidate }, budget: plan.budget, preparedRequest: entry.prepared,
      ...(entry.namedFallbackPlan === undefined ? {} : { namedFallbackPlan: entry.namedFallbackPlan }), committed: false };
  }

  modelGroupOrigin(handle: CompiledPublicModelGroup, context: CredentialContext): ModelGroupOrigin {
    return Object.freeze({
      leases: routerLeaseHome(this.#ports, handle),
      receiptTarget: (receipt: CompiledServingReceipt) => this.#receipts.validateModelGroupReceipt(handle, receipt),
      bindFileReferences: (request: CanonicalResponseRequest, pin: { readonly deploymentId?: string }) => this.#files.bindFileReferences(this.#directory.admittedModelGroup(handle), request, context, pin),
      reachableCredentials: () => this.#affinity.reachableCredentials(this.#directory.admittedModelGroup(handle), context),
    });
  }

  /** A member's failure ends the walk, reporting the earlier ones, or is recorded so the walk moves on. */
  modelGroupMemberFailed(plan: ModelGroupPlan, scope: ModelGroupScope, candidate: CompiledPublicGroup, failures: WalkFailures, error: unknown): void {
    // Classify the original provider failure before presenting an API override hint.
    const surfaced = declaredModelFailure(error, scope.preparedRequest, scope.lastDeclaredApi);
    if (!this.#movesOn(plan, scope, error)) throw failures.ending(surfaced);
    const failure = modelGroupFailure(error, scope.preparedRequest, scope.lastDeployment);
    if (scope.lastDeployment !== undefined && failure !== undefined) plan.selection.attempts.push({ model: candidate.group.canonicalModelId, result: `failed:${failure}` });
    failures.record(scope, candidate, surfaced);
  }

  /** Whether a candidate's failure lets the walk move to the next model. */
  #movesOn(plan: ModelGroupPlan, scope: ModelGroupScope, error: unknown): boolean {
    if (plan.pinned || scope.committed || budgetExhausted(plan.budget)) return false;
    // Once the request has sent an attempt, a candidate refused because the request's keys are cooling is passed,
    // whatever classes lead on: its refusal never stands in for a failure a provider gave.
    if (plan.budget.used > 0 && isKeyCoolingRefusal(error)) return true;
    // A candidate refused before its first native attempt could not serve the
    // request exactly, as if admission had refused it; it cost nothing. So
    // could a custody candidate whose record cannot hold the tool turn.
    if (scope.lastDeployment === undefined && (preDispatchRefusal(error) || error instanceof PublicToolTurnTooLargeError)) return true;
    const failure = modelGroupFailure(error, scope.preparedRequest, scope.lastDeployment);
    return failure !== undefined && plan.approved.modelGroup.fallbackEligibleFailureClasses.includes(failure);
  }
}
