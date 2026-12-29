import { respond } from '@tokedex/core';
import { schemaFailureAsLength, schemaFailureError } from '@tokedex/codecs/anthropic';
import { answerReport, type AnswerReport } from '@tokedex/codecs/internal/answer-report';
import type { NamedFallbackObservationSession } from '../groups/named-fallback-observation.js';
import { fidelityReportHeader } from '../admission/fidelity.js';
import { CoolingRefusals, isKeyCoolingRefusal } from '../credentials/health/key-cooling-refusal.js';
import { ResponseContinuationInputTooLargeError } from '../continuation/response-store-limits.js';
import { projectPublicToolResult } from '../continuation/public-tool-stream.js';
import type { CompiledToolCustodyTransaction } from '../affinity/compiled-tool-custody.js';
import {
  assertCanonicalRequestBounds,
  isCandidateLocalRefusal,
  type CanonicalResponseRequest,
  type FidelityDecision,
  type FidelityDegradation,
  type ModelInvocationResult,
} from '@tokedex/core/ir';
import { mergeResponseProjectionReport, projectResponseOutput, responseProjectionPolicy } from '../admission/response-projection.js';
import { callerRuns, failedItsSchema } from '../continuation/schema-failure.js';
import { CompiledGroupError } from '../groups/compiled-group-errors.js';
import type { CompiledEnginePorts } from '../host/engine-ports.js';
import type { CompiledProjectedResponse, CompiledExecutionContext } from '../host/execution-context.js';
import type { CompiledFailureClass } from '../contracts/failure-classes.js';
import type { PinServability } from '../routing/pin-servability.js';
import { snapshotExecutionContext } from '../credentials/call-context.js';
import type { CompiledServingReceipt } from '../contracts/receipts.js';
import { type CompiledPublicGroup, CompiledPublicModelGroup, type CompiledPublicTarget, memberDeployment } from '../groups/approved-groups.js';
import { servingResponseCarrier } from '../admission/replay-state.js';
import { projectPublicTermination, withoutNativeReason } from '../admission/fidelity-decisions.js';
import { compiledFailure, declaredModelFailure } from '../credentials/provider-failures.js';
import { assertPreservedFor, storedTurnTooLarge, type MemberEligibility } from '../admission/member-eligibility.js';
import { budgetExhausted, type RequestAttemptBudget } from '../contracts/attempt-budget.js';
import { Owners, type ForeignSide } from '../groups/owners.js';
import type { GroupDirectory } from '../loading/group-directory.js';
import type { TransportSelection } from '../routing/transport-selection.js';
import type { NativeFallback } from '../fallback/native-fallback.js';
import type { MemberRouter } from './member-router.js';
import type { CallOptions } from './call-options.js';
import type { ModelGroupScope } from '../groups/model-group-scope.js';
import { notifyUnleasedToolCallsServed, type CallAdmission } from './call-admission.js';
import type { ModelGroupWalk } from './model-group-walk.js';
import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { observingAttempt } from './call-options.js';

interface BufferedResponseParts {
  readonly directory: GroupDirectory;
  readonly eligibility: MemberEligibility;
  readonly transports: TransportSelection;
  readonly pins: PinServability;
  readonly fallback: NativeFallback;
  readonly members: MemberRouter;
  readonly calls: CallOptions;
  readonly admission: CallAdmission;
  readonly walk: ModelGroupWalk;
  readonly ports: Pick<CompiledEnginePorts, 'now'>;
}

/** Serves a request whose answer comes back whole. */
export class BufferedResponse {
  readonly #directory: GroupDirectory;
  readonly #eligibility: MemberEligibility;
  readonly #transports: TransportSelection;
  readonly #pins: PinServability;
  readonly #fallback: NativeFallback;
  readonly #members: MemberRouter;
  readonly #calls: CallOptions;
  readonly #admission: CallAdmission;
  readonly #walk: ModelGroupWalk;
  readonly #owners: Owners<BufferedResponse>;
  readonly #ports: Pick<CompiledEnginePorts, 'now'>;
  readonly #unleasedResults = new WeakSet<ModelInvocationResult>();
  readonly #namedResults = new WeakMap<ModelInvocationResult, NamedFallbackObservationSession>();
  readonly #answerReports = new WeakMap<ModelInvocationResult, AnswerReport>();

  constructor(parts: BufferedResponseParts, foreign: ForeignSide<BufferedResponse> | undefined) {
    this.#directory = parts.directory;
    this.#eligibility = parts.eligibility;
    this.#transports = parts.transports;
    this.#pins = parts.pins;
    this.#fallback = parts.fallback;
    this.#members = parts.members;
    this.#calls = parts.calls;
    this.#admission = parts.admission;
    this.#walk = parts.walk;
    this.#ports = parts.ports;
    this.#owners = new Owners(this, foreign);
  }

  async respondProjected(target: CompiledPublicTarget, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<CompiledProjectedResponse> {
    assertCanonicalRequestBounds(request);
    context = snapshotExecutionContext(context);
    if (target instanceof CompiledPublicModelGroup) {
      this.#pins.assertPinServable(target, context, request);
      return this.#walk.walkModelGroup(target, request, context, true, (candidate, candidateRequest, scope, candidateContext) => (
        this.#owners.ofGroup(candidate).#respondProjectedGroup(candidate, candidateRequest, candidateContext, scope)
      ));
    }
    target = await this.#transports.servingTransport(target, request, context);
    this.#pins.assertPinServable(target, context, request);
    if (storedTurnTooLarge(target, context)) throw new ResponseContinuationInputTooLargeError();
    return this.#respondProjectedGroup(target, request, context);
  }

  async #respondProjectedGroup(
    group: CompiledPublicGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    scope?: ModelGroupScope,
  ): Promise<CompiledProjectedResponse> {
    const root = this.#directory.admitted(group);
    const custody = await this.#admission.beginToolCustody(root, request, context, scope);
    let receipt: CompiledServingReceipt | undefined;
    let admittedDecision: FidelityDecision | undefined;
    try {
      const nativeResult = await this.#respond(root, custody?.request ?? request, {
        ...this.#admission.toolCustodyContext(root, context, custody),
        onServingReceipt: (value) => { receipt = value; context.onServingReceipt?.(value); },
        onFidelityDecision: (value) => { admittedDecision = value; context.onFidelityDecision?.(value); },
        onResponseProjectionReport: (value) => { admittedDecision = value; context.onResponseProjectionReport?.(value); },
      }, custody, scope, true);
      const failed = root.group.clientDialectId !== 'anthropic.messages' && nativeResult.responses.some(failedItsSchema);
      const disclose = (result: ModelInvocationResult, losses: readonly FidelityDegradation[]): ModelInvocationResult => {
        const unusual = this.#answerReports.get(nativeResult);
        if (losses.length === 0 && !failed && unusual === undefined) return result;
        if (admittedDecision === undefined) throw new CompiledGroupError('response projection has no admitted request decision');
        const report = mergeResponseProjectionReport(admittedDecision, [...losses, ...(failed ? [schemaFailureAsLength] : []), ...unusual?.losses ?? []], unusual?.notes);
        fidelityReportHeader(report);
        context.onResponseProjectionReport?.(report);
        if (!failed && unusual === undefined) return result;
        return { ...result, fidelity: report, ...(failed ? { responses: result.responses.map(withoutNativeReason) } : {}) };
      };
      const named = this.#namedResults.get(nativeResult);
      const serving = receipt === undefined || receipt.kind === 'provider-managed' ? undefined : this.#directory.group(receipt.serving.groupId);
      const policy = serving === undefined || receipt === undefined || receipt.kind === 'provider-managed' ? []
        : responseProjectionPolicy(root.group, memberSlice(serving.group, memberDeployment(serving, receipt.serving.deploymentId)).providerDialectId);
      const carrier = serving === undefined || receipt === undefined || receipt.kind === 'provider-managed' ? undefined : servingResponseCarrier(serving, receipt.serving.deploymentId);
      const project = (result: ModelInvocationResult): ModelInvocationResult => {
        const { publicResult: projected, degradations } = projectResponseOutput(result, policy, carrier, admittedDecision?.policy);
        return disclose(projected, degradations);
      };
      if (custody === undefined) {
        // Native generation is complete: projection/report errors cannot restart a ModelGroup walk.
        if (policy.length > 0 && scope !== undefined) scope.committed = true;
        const publicResult = project(nativeResult);
        if (named === undefined) this.#publishUnleasedToolCalls(nativeResult, context);
        const finalizeNativeResponseObject = named === undefined ? undefined : async (finalView: ModelInvocationResult) => {
          const body = await named.finalizeNativeResponseObject(finalView);
          this.#publishUnleasedToolCalls(nativeResult, context);
          return body;
        };
        return { nativeResult, publicResult, ...(finalizeNativeResponseObject === undefined ? {} : {
          finalizeNativeResponseObject,
          finalizeNativeResponse: async (finalView: ModelInvocationResult) => JSON.stringify(await finalizeNativeResponseObject(finalView)),
        }) };
      }
      context.signal?.throwIfAborted();
      if (receipt === undefined) throw new CompiledGroupError('tool custody response has no serving receipt');
      const finalized = await custody.finalize({ result: nativeResult, servingReceipt: receipt });
      context.signal?.throwIfAborted();
      const publicResult = project(projectPublicToolResult(finalized));
      this.#publishUnleasedToolCalls(nativeResult, context);
      return { nativeResult, publicResult };
    } finally { await custody?.release(); }
  }

  async respond(target: CompiledPublicTarget, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<ModelInvocationResult> {
    assertCanonicalRequestBounds(request);
    context = snapshotExecutionContext(context);
    if (target instanceof CompiledPublicModelGroup) {
      this.#pins.assertPinServable(target, context, request);
      return this.#walk.walkModelGroup(target, request, context, false, (candidate, candidateRequest, scope, candidateContext) => (
        this.#owners.ofGroup(candidate).#respond(candidate, candidateRequest, candidateContext, undefined, scope)
      ));
    }
    target = await this.#transports.servingTransport(target, request, context);
    this.#pins.assertPinServable(target, context, request);
    if (storedTurnTooLarge(target, context)) throw new ResponseContinuationInputTooLargeError();
    return this.#respond(target, request, context);
  }

  async #respond(
    group: CompiledPublicGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    custody?: CompiledToolCustodyTransaction,
    scope?: ModelGroupScope,
    deferNamedCommit = false,
  ): Promise<ModelInvocationResult> {
    const root = this.#directory.admitted(group);
    // Complete pure request/projection admission before a route factory can
    // receive even a lazy credential closure.
    const preparedRequest = custody !== undefined
      ? this.#admission.preparedCustodyRequest(root, custody, context)
      : scope?.preparedRequest ?? this.#eligibility.preparedRequest(root, request, context);
    const { unleasedToolCalls, partialToolCallHit, assertUnleasedRequest, pinnedServing, budget, namedFallbackPlan, nativeWitness, followUp } = await this.#admission.admitExecution(root, preparedRequest, context, scope, request, custody);
    let actuallyUnleased = false;
    const visiting = new Set<string>();
    const cooling = new CoolingRefusals(this.#ports.now ?? Date.now);
    const run = async (current: CompiledPublicGroup): Promise<ModelInvocationResult> => {
      if (visiting.has(current.group.groupId)) throw new CompiledGroupError('fallback cycle reached at execution');
      visiting.add(current.group.groupId);
      try {
        assertPreservedFor(preparedRequest, current);
        let lastError: unknown;
        let lastFailure: CompiledFailureClass | undefined;
        if (budgetExhausted(budget)) throw new CompiledGroupError(`Group ${current.group.groupId} exceeded its request attempt ceiling`);
        const groupBudget: RequestAttemptBudget = { maximum: current.group.totalNativeAttemptCeiling, used: 0 };
        const namedSession = this.#fallback.nativeFallbackSession(root, current, context, scope, namedFallbackPlan, nativeWitness);
        let namedFinalizationStarted = false;
        try {
          let attemptDialectId: string | undefined;
          const nativeResult = await respond(
            this.#members.router(current, preparedRequest, context, budget, groupBudget, 'execute', scope, namedFallbackPlan, namedSession, undefined, followUp),
            preparedRequest,
            observingAttempt(current, this.#calls.callOptions(root, current, budget, groupBudget, context, preparedRequest, scope, namedSession, unleasedToolCalls, () => { actuallyUnleased = true; }, custody, assertUnleasedRequest, partialToolCallHit, followUp ? 'create' : undefined),
              (providerDialectId) => { attemptDialectId = providerDialectId; }),
          );
          // The check after the walk needs this reason, which the public view drops.
          const result = nativeResult.responses.some(failedItsSchema) ? nativeResult : projectPublicTermination(root, attemptDialectId, nativeResult);
          // Claude's own fallback checks its answer whole, so nothing in it is unknown.
          if (namedSession === undefined) {
            const report = answerReport({
              clientDialectId: root.group.clientDialectId, providerDialectId: attemptDialectId,
              responses: nativeResult.responses,
              usageReported: nativeResult.invocation?.usage != null || nativeResult.responses.some((response) => response.usage != null),
            });
            if (report.losses.length + report.notes.length > 0) this.#answerReports.set(result, report);
          }
          if (namedSession !== undefined) {
            namedSession.bindExecutionResult(result);
            if (deferNamedCommit) this.#namedResults.set(result, namedSession);
            else {
              // Local projection, audit vetoes and custody commits are terminal
              // work, even when a callback throws a provider-shaped error.
              namedFinalizationStarted = true;
              if (scope !== undefined) scope.committed = true;
              await namedSession.finalizeNativeResponse(result);
            }
          }
          if (actuallyUnleased) {
            this.#unleasedResults.add(result);
            if (!deferNamedCommit) this.#publishUnleasedToolCalls(result, context);
          }
          return result;
        } catch (error) {
          namedSession?.discard();
          if (namedFinalizationStarted || nativeWitness?.commitStarted === true) throw error;
          lastError = error;
          lastFailure = compiledFailure(error, preparedRequest, scope?.lastDeployment);
          cooling.note(error);
        }
        if (lastError === undefined) throw new CompiledGroupError(`Group ${current.group.groupId} exceeded its request attempt ceiling`);
        // The walk passes over a fallback Group this call can dispatch none of,
        // and one whose every key it has tried; the second hands on to its own
        // fallback. Where no Group is left to enter, the failure that started
        // the walk surfaces.
        for (const fallback of this.#members.fallbackWalk(current, lastFailure, pinnedServing !== undefined, budget, preparedRequest, context, visiting)) {
          try {
            return await run(fallback);
          } catch (error) {
            // Once the request has sent an attempt, a fallback Group refused because the request's keys are
            // cooling is passed: its refusal never stands in for a failure a provider gave. Its own fallback
            // was walked inside it.
            if (isCandidateLocalRefusal(error) || (budget.used > 0 && isKeyCoolingRefusal(error))) continue;
            lastError = error;
            // Downstream failures are reclassified. A refusal, invalid
            // provider response, fidelity rejection, or cancellation is
            // terminal and cannot be hidden by a sibling fallback.
            if (compiledFailure(error, preparedRequest, scope?.lastDeployment) !== lastFailure) throw error;
          }
        }
        throw lastError;
      } finally {
        // The compiler forbids cycles, but an acyclic fallback DAG may converge
        // after an earlier branch fails. Guard only the active path, not every
        // previously attempted Group.
        visiting.delete(current.group.groupId);
      }
    };
    try {
      const result = await run(pinnedServing ?? root);
      if (root.group.clientDialectId !== 'anthropic.messages' && result.responses.some(failedItsSchema)) {
        // The turn was billed and can fail the same way again, so no other model may be tried.
        if (scope !== undefined) scope.committed = true;
        if (result.responses.some((response) => response.output.some(callerRuns))) throw schemaFailureError();
      }
      return result;
    } catch (error) {
      // A request that sent nothing and found each Group it could try cooling is refused once, for all of them.
      throw budget.used > 0 ? declaredModelFailure(error, request, budget.lastDeclaredApi) : cooling.surfaced(error, root.group.publicModelId, `Group ${root.group.groupId}`);
    }
  }

  #publishUnleasedToolCalls(result: ModelInvocationResult, context: CompiledExecutionContext): void {
    if (!this.#unleasedResults.delete(result)) return;
    context.signal?.throwIfAborted();
    notifyUnleasedToolCallsServed(context);
  }
}
