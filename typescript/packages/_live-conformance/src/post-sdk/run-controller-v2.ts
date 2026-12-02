import { adaptiveCoverageCaseV2, validateAdaptiveCoverageObservationV2, type AdaptiveCoverageObservationV2 } from "./adaptive-conformance-v2.js";
import { accountNativeCallV3, totalCallAccountingV3, type CallAccountingV3 } from './call-accounting-v3.js';
import { startNativeUsageObservationV2, unavailableNativeUsageV2 } from './native-usage-observation-v2.js';
import { finalizeConstructedCallBudget } from "../framework/call-budget.js";
import type { CallReservation } from "../framework/call-budget.js";
import { contentDigest } from "@tokedex/provider-configuration";
import {
  validatePostSdkRunBindingV2,
  type PostSdkCaseBindingV2,
  type PostSdkRunBindingV2,
} from "./binding-v2.js";
import {
  consumePrerequisitePermitV2,
  ResponseMalformedV2,
  validateNativeTransportPortV2,
  validatePreparedExecutorPortV2,
  validatePrerequisitePortV2,
  type NativeTransportPortV2,
  type PreparedExecutorPortV2,
  type PrerequisitePermitV2,
  type PrerequisitePortV2,
} from "./ports-v2.js";
import {
  createFinalEvidenceV2Serialized,
  parseFinalEvidenceV2,
  type FinalEvidenceV2Expectation,
  type FinalEvidenceV2Serialized,
  type LifecycleLedgerRowV2,
} from "./evidence-schema-v2.js";
import {
  validateAdaptiveDiagnosticObservationV2,
  type AdaptiveDiagnosticObservationV2,
} from "./adaptive-diagnostic-v2.js";
import { HistoryDiagnosticErrorV2, isCombinedAnthropicHistoryFailureAuthorityV2, isHistoryDiagnosticFailureKindV2, type HistoryDiagnosticFailureKindV2 } from "./history-diagnostic-v2.js";

export type ClosedReasonV2 =
  | "case-passed"
  | "continued"
  | "request-invalid"
  | "provider-call-cap-exhausted"
  | "global-call-cap-exhausted"
  | "max-calls-without-pass"
  | "missing-credential"
  | "http-non2xx"
  | "network"
  | "cancelled"
  | "timeout"
  | "response-malformed"
  | "executor-rejected"
  | "executor-rejected-before-transport"
  | "passed-before-min-calls"
  | "not-run-stop-first"
  | "diagnostic-observed"
  | HistoryDiagnosticFailureKindV2;
export interface RunInputV2 {
  readonly caseId: string;
  readonly callNumber: number;
  readonly validateRequest: () => void;
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
}
export interface RunControllerV2 {
  run(input: RunInputV2): Promise<"continue" | "passed">;
  /** Controller-owned idle cancellation; it never creates a provider reservation. */
  stop(): void;
  finalize(): readonly LifecycleLedgerRowV2[];
  diagnosticObservation(): AdaptiveDiagnosticObservationV2 | undefined;
}
export type FinalEvidenceV2 = FinalEvidenceV2Serialized;
interface State {
  finalized: boolean;
  stopped: boolean;
  evidenceIssued: boolean;
  activeCall: boolean;
  nextCaseIndex: number;
  nextCallNumber: number;
  readonly binding: PostSdkRunBindingV2;
  readonly v2AuthorityDigest: string;
  readonly rows: LifecycleLedgerRowV2[];
  readonly accounting: CallAccountingV3[];
  readonly terminalCases: Set<string>;
  readonly activeCases: Set<string>;
  readonly adaptiveCoverage: Readonly<{ readonly caseId: string; readonly callId: string; readonly observation: AdaptiveCoverageObservationV2 }>[];
  diagnosticReceipt?: Readonly<{ readonly caseId: string; readonly callId: string; readonly observation: AdaptiveDiagnosticObservationV2 }>;
}
const states = new WeakMap<object, State>();
const controllers = new WeakSet<object>();
const issuedEvidence = new WeakSet<object>();
const controlledBudgets = new WeakSet<object>();
class MissingPrerequisite extends Error {}
function isSuccessfulAdaptiveDiagnosticObservationV2(
  observation: AdaptiveDiagnosticObservationV2,
): boolean {
  if (observation.engineReturned !== true || observation.positiveUsage !== true || typeof observation.reasoningPresent !== 'boolean') return false;
  if (typeof observation.nativeReasoningPresent === 'boolean' && observation.nativeReasoningPresent !== observation.reasoningPresent) return false;
  if (observation.toolPresent === true) return observation.reasoningPresent
    ? observation.reachedStage === 'reasoning-content' && typeof observation.associatedSignedReasoningPresent === 'boolean' && observation.reasoningPartsValid === true && observation.visibleNoToolMessagePresent === 'not-observed'
    : observation.reachedStage === 'tool-selection' && observation.associatedSignedReasoningPresent === 'not-observed' && observation.reasoningPartsValid === 'not-observed' && observation.visibleNoToolMessagePresent === 'not-observed';
  return observation.toolPresent === false && observation.reachedStage === 'no-tool-visible' && observation.associatedSignedReasoningPresent === 'not-observed' && observation.reasoningPartsValid === 'not-observed' && observation.visibleNoToolMessagePresent === true;
}
function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value !== null && typeof value === "object" && !seen.has(value)) {
    seen.add(value);
    for (const child of Object.values(value)) deepFreeze(child, seen);
    Object.freeze(value);
  }
  return value;
}
function isDeeplyFrozen(value: unknown, seen = new WeakSet<object>()): boolean {
  if (value === null || typeof value !== "object") return true;
  if (seen.has(value)) return true;
  seen.add(value);
  return (
    Object.isFrozen(value) &&
    Object.values(value).every((child) => isDeeplyFrozen(child, seen))
  );
}

function row(
  binding: PostSdkCaseBindingV2,
  phase: LifecycleLedgerRowV2["phase"],
  extra: Omit<
    LifecycleLedgerRowV2,
    "caseId" | "providerId" | "deploymentId" | "groupId" | "phase"
  > = {},
): LifecycleLedgerRowV2 {
  return Object.freeze({
    caseId: binding.authority.scenario.caseId,
    providerId: binding.authority.scenario.route.providerId,
    deploymentId: binding.deploymentId,
    groupId: binding.groupId,
    phase,
    ...extra,
  });
}
function terminal(
  state: State,
  binding: PostSdkCaseBindingV2,
  reservation: CallReservation | undefined,
  reason: ClosedReasonV2,
  transport?: LifecycleLedgerRowV2["transport"],
  statusClass?: LifecycleLedgerRowV2["statusClass"],
  executor: LifecycleLedgerRowV2["executor"] = "not-run",
): void {
  state.rows.push(
    row(binding, "terminal", {
      ...(reservation === undefined
        ? {}
        : {
            callId: reservation.callId,
            globalCallNumber: reservation.globalCallNumber,
            providerCallNumber: reservation.providerCallNumber,
            callNumber: reservation.callNumber,
          }),
      reason,
      ...(transport === undefined ? {} : { transport }),
      ...(statusClass === undefined ? {} : { statusClass }),
      executor,
    }),
  );
  if (reason !== "continued")
    state.terminalCases.add(binding.authority.scenario.caseId);
  if (reason !== "case-passed" && reason !== "continued") state.stopped = true;
}
function statusClass(
  response: Response,
): NonNullable<LifecycleLedgerRowV2["statusClass"]> {
  const code = response.status;
  return code >= 200 && code < 300
    ? "2xx"
    : code >= 300 && code < 400
      ? "3xx"
      : code >= 400 && code < 500
        ? "4xx"
        : code >= 500 && code < 600
          ? "5xx"
          : "other";
}
function portMatches(
  port: {
    readonly binding: {
      readonly caseId?: string;
      readonly implementationId: string;
      readonly revision: string;
      readonly compiledConfigurationDigest: string;
      readonly compiledConfigurationRevision: string;
      readonly implementationClosureDigest: string;
      readonly groupId: string;
      readonly groupAuthorityDigest: string;
    };
  },
  binding: PostSdkRunBindingV2,
  caseBinding: PostSdkCaseBindingV2,
): boolean {
  return (
    (port.binding.caseId === undefined ||
      port.binding.caseId === caseBinding.authority.scenario.caseId) &&
    port.binding.implementationId ===
      caseBinding.authority.scenario.route.trustedImplementationId &&
    port.binding.revision === caseBinding.authority.executorContractRevision &&
    port.binding.compiledConfigurationDigest ===
      binding.plan.source.compiledConfigurationDigest &&
    port.binding.compiledConfigurationRevision ===
      binding.plan.source.compiledConfigurationRevision &&
    port.binding.implementationClosureDigest ===
      caseBinding.authority.implementationClosureDigest &&
    port.binding.groupId === caseBinding.groupId &&
    port.binding.groupAuthorityDigest === caseBinding.groupAuthorityDigest
  );
}
function exactPortRegistry<
  T extends { readonly binding: { readonly caseId?: string } },
>(ports: readonly T[], binding: PostSdkRunBindingV2): boolean {
  if (ports.some((port) => port.binding.caseId !== undefined))
    return (
      ports.length === binding.cases.length &&
      binding.cases.every(
        (caseBinding) =>
          ports.filter(
            (port) =>
              port.binding.caseId === caseBinding.authority.scenario.caseId &&
              portMatches(port as never, binding, caseBinding),
          ).length === 1,
      )
    );
  const expected = binding.cases
    .map(
      (caseBinding) =>
        `${caseBinding.authority.scenario.route.trustedImplementationId}\u0000${caseBinding.authority.executorContractRevision}\u0000${caseBinding.authority.implementationClosureDigest}\u0000${caseBinding.groupId}\u0000${caseBinding.groupAuthorityDigest}`,
    )
    .filter((value, index, values) => values.indexOf(value) === index);
  if (ports.length !== expected.length) return false;
  return expected.every(
    (key) =>
      ports.filter((port) =>
        binding.cases.some(
          (caseBinding) =>
            `${caseBinding.authority.scenario.route.trustedImplementationId}\u0000${caseBinding.authority.executorContractRevision}\u0000${caseBinding.authority.implementationClosureDigest}\u0000${caseBinding.groupId}\u0000${caseBinding.groupAuthorityDigest}` ===
              key && portMatches(port as never, binding, caseBinding),
        ),
      ).length === 1,
  );
}

export function createRunControllerV2(input: {
  readonly binding: PostSdkRunBindingV2;
  readonly prerequisites: readonly PrerequisitePortV2[];
  readonly transport: readonly NativeTransportPortV2[];
  readonly executors: readonly PreparedExecutorPortV2[];
  /** A sealed diagnostic case may receive exactly one controller-bound observation. */
  readonly diagnosticContract?: Readonly<{ readonly caseId: "post-sdk.anthropic.adaptive-diagnostic.initial.v5"; readonly scenarioContractId: "scenario.post-sdk.adaptive-diagnostic.initial.v5"; readonly executorContractId: "executor.post-sdk.adaptive-diagnostic.initial.v5" }> | Readonly<{ readonly caseId: "post-sdk.anthropic.history-diagnostic.buffered.v2"; readonly scenarioContractId: "scenario.post-sdk.anthropic.history-diagnostic.buffered.v2"; readonly executorContractId: "executor.post-sdk.anthropic.history-diagnostic.buffered.v2" }>;
}): RunControllerV2 {
  const binding = validatePostSdkRunBindingV2(input.binding);
  if (controlledBudgets.has(binding.budget))
    throw new Error("a v1 budget already has a controller");
  const prerequisites = input.prerequisites.map(validatePrerequisitePortV2);
  const transport = input.transport.map(validateNativeTransportPortV2);
  const executors = input.executors.map(validatePreparedExecutorPortV2);
  const v2AuthorityDigest =
    binding.v2AuthorizationDigest ??
    contentDigest("live-conformance-v2-authority.v1", {
      prerequisites: prerequisites.map((item) => item.binding),
      transport: transport.map((item) => item.binding),
      executors: executors.map((item) => item.binding),
    } as never);
  if (
    !exactPortRegistry(prerequisites, binding) ||
    !exactPortRegistry(transport, binding) ||
    !exactPortRegistry(executors, binding)
  )
    throw new Error("private port registry is not the exact authorized set");
  const diagnostic = input.diagnosticContract;
  const knownDiagnostics = [
    { caseId: "post-sdk.anthropic.adaptive-diagnostic.initial.v5", scenarioContractId: "scenario.post-sdk.adaptive-diagnostic.initial.v5", executorContractId: "executor.post-sdk.adaptive-diagnostic.initial.v5", providerId: "anthropic" },
    { caseId: "post-sdk.anthropic.history-diagnostic.buffered.v2", scenarioContractId: "scenario.post-sdk.anthropic.history-diagnostic.buffered.v2", executorContractId: "executor.post-sdk.anthropic.history-diagnostic.buffered.v2", providerId: "anthropic" },
  ];
  const only = binding.cases[0]?.authority;
  const sealed = knownDiagnostics.find(item => only?.scenario.caseId === item.caseId && only.scenario.scenarioContractId === item.scenarioContractId && only.executorContractId === item.executorContractId);
  if (sealed !== undefined && diagnostic === undefined) throw new Error("diagnostic binding requires its sealed observation contract");
  if (diagnostic !== undefined && (sealed === undefined || diagnostic.caseId !== sealed.caseId || diagnostic.scenarioContractId !== sealed.scenarioContractId || diagnostic.executorContractId !== sealed.executorContractId || binding.budget.identity.globalCallCap !== 1 || binding.budget.identity.providerCaps.length !== 1 || binding.budget.identity.providerCaps[0]?.callCap !== 1 || binding.budget.identity.providerCaps[0]?.providerId !== sealed.providerId || binding.cases.length !== 1 || only?.scenario.minCalls !== 1 || only.scenario.maxCalls !== 1 || only.scenario.route.providerId !== sealed.providerId)) throw new Error("diagnostic observation requires its sealed one-call contract");
  let controller!: RunControllerV2;
  controller = Object.freeze({
    async run({
      caseId,
      callNumber,
      validateRequest,
      signal,
      timeoutMs,
    }: RunInputV2): Promise<"continue" | "passed"> {
      const state = states.get(controller)!;
      if (state.finalized || state.stopped || state.activeCall)
        throw new Error(
          "run is finalized, stop-first, or another call is active",
        );
      const caseBinding = binding.cases[state.nextCaseIndex];
      if (
        caseBinding === undefined ||
        caseBinding.authority.scenario.caseId !== caseId ||
        callNumber !== state.nextCallNumber ||
        state.terminalCases.has(caseId) ||
        state.activeCases.has(caseId)
      )
        throw new Error(
          "run does not match the next authorized case and call order",
        );
      const prerequisite = prerequisites.find((item) =>
        portMatches(item, binding, caseBinding),
      );
      const native = transport.find((item) =>
        portMatches(item, binding, caseBinding),
      );
      const executor = executors.find((item) =>
        portMatches(item, binding, caseBinding),
      );
      if (
        prerequisite === undefined ||
        native === undefined ||
        executor === undefined
      )
        throw new Error(
          "private ports do not bind this authorized executor closure",
        );
      state.activeCases.add(caseId);
      state.activeCall = true;
      try {
        validateRequest();
      } catch {
        terminal(state, caseBinding, undefined, "request-invalid");
        state.activeCases.delete(caseId);
        state.activeCall = false;
        throw new Error("request invalid");
      }
      const reserved = binding.budget.reserve({
        authorizationDigest: binding.authorization.contentDigest,
        planDigest: binding.plan.planDigest,
        runId: binding.authorization.runId,
        evidenceId: binding.authorization.evidenceId,
        evidenceDestinationId: binding.authorization.evidenceDestinationId,
        caseId,
        providerId: caseBinding.authority.scenario.route.providerId,
        callNumber,
      });
      if (reserved.status !== "reserved") {
        const reason: ClosedReasonV2 =
          reserved.reasonCode === "provider-call-cap-exhausted"
            ? "provider-call-cap-exhausted"
            : reserved.reasonCode === "global-call-cap-exhausted"
              ? "global-call-cap-exhausted"
              : "max-calls-without-pass";
        terminal(state, caseBinding, undefined, reason);
        state.activeCases.delete(caseId);
        state.activeCall = false;
        throw new Error(reserved.reasonCode);
      }
      const reservation = reserved.reservation;
      const reservationIdentity = {
        callId: reservation.callId,
        globalCallNumber: reservation.globalCallNumber,
        providerCallNumber: reservation.providerCallNumber,
        callNumber: reservation.callNumber,
      };
      state.rows.push(row(caseBinding, "reserved", reservationIdentity));
      if (signal.aborted) {
        terminal(state, caseBinding, reservation, "cancelled");
        state.activeCases.delete(caseId);
        state.activeCall = false;
        throw new Error("pre-transport cancellation");
      }
      const abort = new AbortController();
      const timeout = timeoutMs === undefined ? undefined : setTimeout(() => abort.abort(), timeoutMs);
      const relay = () => abort.abort();
      signal.addEventListener("abort", relay, { once: true });
      let permit: PrerequisitePermitV2 | undefined;
      let prerequisiteState: "unresolved" | "ready" | "unavailable" =
        "unresolved";
      let attempted = false;
      let nativePromise: Promise<Response> | undefined;
      let transportResolved = false;
      let response: Response | undefined;
      let usageObserver: ReturnType<typeof startNativeUsageObservationV2> | undefined;
      let transportClass: LifecycleLedgerRowV2["transport"] = "network";
      let responseStatusClass: LifecycleLedgerRowV2["statusClass"];
      let executorState: LifecycleLedgerRowV2["executor"] = "not-run";
      let reason: ClosedReasonV2 | undefined;
      const isPrerequisiteUnavailable = (): boolean =>
        prerequisiteState === "unavailable";
      const resolvePrerequisite = (): PrerequisitePermitV2 => {
        if (prerequisiteState === "ready") return permit!;
        if (prerequisiteState === "unavailable")
          throw new MissingPrerequisite();
        const next = prerequisite.acquire(caseBinding, reservation);
        if (next === undefined) {
          prerequisiteState = "unavailable";
          throw new MissingPrerequisite();
        }
        permit = next;
        prerequisiteState = "ready";
        return next;
      };
      const nativeTransport = async (): Promise<Response> => {
        if (permit === undefined || prerequisiteState !== "ready")
          throw new Error("prerequisite not resolved");
        if (attempted) throw new Error("native transport already entered");
        if (abort.signal.aborted) throw new Error("native transport aborted");
        attempted = true;
        state.rows.push(row(caseBinding, "attempted", reservationIdentity));
        nativePromise = native.dispatch({
          signal: abort.signal,
          caseBinding,
          reservation,
          permit: consumePrerequisitePermitV2(permit, {
            caseBinding,
            reservation,
          }),
        });
        response = await nativePromise;
        usageObserver = startNativeUsageObservationV2(response, caseBinding.authority.scenario.route.providerDialectId, abort.signal);
        transportResolved = true;
        transportClass = response.ok ? "http-2xx" : "http-non2xx";
        responseStatusClass = statusClass(response);
        return response;
      };
      let executorError: unknown;
      let status: "continue" | "passed" | undefined;
      let diagnosticObserverActive = true;
      let pendingAdaptiveCoverage: AdaptiveCoverageObservationV2 | undefined;
      const adaptiveKind = diagnostic === undefined ? adaptiveCoverageCaseV2(caseBinding.authority, caseBinding.groupId) : undefined;
      try {
        status = await executor.execute(
          Object.freeze({
            signal: abort.signal,
            caseBinding,
            reservation,
            resolvePrerequisite,
            nativeTransport,
            ...(adaptiveKind !== undefined ? { observeAdaptiveCoverage: (candidate: unknown) => {
              if (!diagnosticObserverActive || abort.signal.aborted || !attempted || !transportResolved || !response?.ok) throw new Error("adaptive coverage requires active successful transport");
              if (pendingAdaptiveCoverage !== undefined) throw new Error("adaptive coverage already recorded for call");
              const observation = validateAdaptiveCoverageObservationV2(candidate);
              if ((adaptiveKind === "buffered") !== (observation.phase === "buffered")) throw new Error("adaptive coverage phase does not match case");
              if (observation.phase === "replay") {
                const previous = state.adaptiveCoverage.find(receipt => receipt.caseId === caseId && receipt.observation.phase === "selection" && receipt.observation.toolSelected && state.rows.some(row => row.phase === "reserved" && row.callId === receipt.callId && row.callNumber === callNumber - 1));
                if (previous === undefined || previous.observation.reasoningPresent !== observation.reasoningPresent || previous.observation.signedState !== observation.signedState || observation.signedReplay !== previous.observation.signedState) throw new Error("adaptive replay coverage requires exact selected tool turn");
              } else if (observation.phase === "selection" && state.adaptiveCoverage.some(receipt => receipt.caseId === caseId && receipt.observation.toolSelected)) throw new Error("adaptive selection cannot replace captured tool turn");
              pendingAdaptiveCoverage = Object.freeze({ ...observation });
            } } : {}),
            ...(diagnostic?.caseId === "post-sdk.anthropic.adaptive-diagnostic.initial.v5" && diagnostic.caseId === caseId ? { observeDiagnostic: (candidate: unknown) => {
              if (!diagnosticObserverActive || abort.signal.aborted || !attempted) throw new Error("adaptive diagnostic observer is no longer active");
              if (state.diagnosticReceipt !== undefined) throw new Error("adaptive diagnostic observation already recorded");
              state.diagnosticReceipt = Object.freeze({ caseId, callId: reservation.callId, observation: Object.freeze({ ...validateAdaptiveDiagnosticObservationV2(candidate) }) });
            } } : {}),
          }),
        );
        if (adaptiveKind !== undefined) {
          if (pendingAdaptiveCoverage === undefined) throw new Error("adaptive conformance requires explicit conditional coverage");
          if ((pendingAdaptiveCoverage.phase === "selection") !== (status === "continue")) throw new Error("adaptive coverage must match executor continuation outcome");
        }
        if (status !== "continue" && status !== "passed")
          throw new Error("executor returned an invalid outcome");
        if (diagnostic?.caseId === "post-sdk.anthropic.adaptive-diagnostic.initial.v5" && diagnostic.caseId === caseId && (
          state.diagnosticReceipt === undefined ||
          !isSuccessfulAdaptiveDiagnosticObservationV2(
            state.diagnosticReceipt.observation,
          )
        )) throw new Error("adaptive diagnostic did not reach a successful observation");
        executorState = "completed";
      } catch (error) {
        executorState = "rejected";
        executorError = error;
      } finally { diagnosticObserverActive = false; }
      try {
        if (nativePromise !== undefined) await nativePromise;
        // A lazy prerequisite can reject inside an SDK fetch callback, where
        // the SDK may wrap its error. The controller still owns the known
        // unavailable-prerequisite classification.
        if (isPrerequisiteUnavailable()) reason = "missing-credential";
        else if (executorError !== undefined) throw executorError;
        else if (!attempted) {
          executorState = "rejected";
          reason = "executor-rejected-before-transport";
        } else if (abort.signal.aborted)
          reason = signal.aborted ? "cancelled" : "timeout";
        else if (response === undefined) reason = "network";
        else if (!response.ok) reason = "http-non2xx";
        else if (status === "continue")
          reason =
            callNumber < caseBinding.authority.scenario.maxCalls
              ? "continued"
              : "max-calls-without-pass";
        else
          reason =
            diagnostic?.caseId === "post-sdk.anthropic.adaptive-diagnostic.initial.v5" && diagnostic.caseId === caseId && state.diagnosticReceipt !== undefined
              ? "diagnostic-observed"
              : diagnostic?.caseId === "post-sdk.anthropic.history-diagnostic.buffered.v2"
                ? "diagnostic-observed"
              : diagnostic?.caseId === "post-sdk.anthropic.adaptive-diagnostic.initial.v5" && diagnostic.caseId === caseId
                ? "executor-rejected"
              : callNumber < caseBinding.authority.scenario.minCalls
              ? "passed-before-min-calls"
              : "case-passed";
      } catch (error) {
        if (error instanceof MissingPrerequisite) reason = "missing-credential";
        else if (error instanceof ResponseMalformedV2)
          reason = "response-malformed";
        else if (abort.signal.aborted)
          reason = signal.aborted ? "cancelled" : "timeout";
        else if (error instanceof HistoryDiagnosticErrorV2 && isHistoryDiagnosticFailureKindV2(error.kind) && transportResolved && response?.ok && (
          diagnostic?.caseId === "post-sdk.anthropic.history-diagnostic.buffered.v2" ||
          isCombinedAnthropicHistoryFailureAuthorityV2({ orderedCases: binding.authorization.orderedCases, providerCaps: binding.budget.identity.providerCaps, globalCallCap: binding.budget.identity.globalCallCap, caseId, groupId: caseBinding.groupId })
        ))
          reason = error.kind;
        else if (transportResolved)
          reason = response?.ok ? "executor-rejected" : "http-non2xx";
        else if (attempted) reason = "network";
        else reason = "executor-rejected-before-transport";
      } finally {
        // Conformance has settled. Accounting must not extend its deadline or
        // retroactively change the chosen outcome while freezing observations.
        clearTimeout(timeout);
        signal.removeEventListener("abort", relay);
        if (attempted) {
          const usage = usageObserver === undefined ? unavailableNativeUsageV2(abort.signal.aborted ? 'observation-aborted' : 'network') : await usageObserver.finish(executorState !== 'completed' || abort.signal.aborted);
          state.accounting.push(accountNativeCallV3(caseBinding.authority, binding.authorization.source.compiledConfigurationDigest, reservation.callId, usage));
        }
        prerequisite.release?.(caseBinding, reservation);
        state.activeCases.delete(caseId);
        state.activeCall = false;
        if (attempted)
          state.rows.push(
            row(caseBinding, "settled", {
              ...reservationIdentity,
              transport: transportClass,
              ...(responseStatusClass === undefined
                ? {}
                : { statusClass: responseStatusClass }),
              executor: executorState,
            }),
          );
        // Commit ordinary coverage only with the completed outcome it witnesses.
        // Rejection/cancellation after observation must still produce a failure receipt.
        if (pendingAdaptiveCoverage !== undefined && executorState === "completed" && (reason === "continued" || reason === "case-passed")) state.adaptiveCoverage.push(Object.freeze({ caseId, callId: reservation.callId, observation: pendingAdaptiveCoverage }));
        if (reason !== undefined)
          terminal(
            state,
            caseBinding,
            reservation,
            reason,
            attempted ? transportClass : undefined,
            attempted ? responseStatusClass : undefined,
            executorState,
          );
        if (reason === "continued") state.nextCallNumber += 1;
        else if (reason === "case-passed") {
          state.nextCaseIndex += 1;
          state.nextCallNumber = 1;
        }
      }
      if (
        reason !== undefined &&
        reason !== "case-passed" &&
        reason !== "continued"
      )
        throw new Error(reason, (reason === "executor-rejected" || reason === "executor-rejected-before-transport") && executorError !== undefined ? { cause: executorError } : undefined);
      return status!;
    },
    stop(): void {
      const state = states.get(controller)!;
      if (state.finalized || state.stopped || state.terminalCases.size === binding.cases.length) return;
      if (state.activeCall || state.activeCases.size > 0 || state.rows.some((entry) => entry.phase === "attempted" && !state.rows.some((other) => other.phase === "settled" && other.callId === entry.callId))) throw new Error("controller stop requires no active or unsettled invocation");
      const caseBinding = binding.cases[state.nextCaseIndex];
      if (caseBinding === undefined) return;
      terminal(state, caseBinding, undefined, "cancelled");
    },
    finalize(): readonly LifecycleLedgerRowV2[] {
      const state = states.get(controller)!;
      if (state.finalized) throw new Error("already finalized");
      if (
        state.activeCases.size > 0 ||
        state.rows.some(
          (entry) =>
            entry.phase === "attempted" &&
            !state.rows.some(
              (other) =>
                other.phase === "settled" && other.callId === entry.callId,
            ),
        )
      )
        throw new Error("attempt remains unsettled");
      if (!state.stopped && state.terminalCases.size !== binding.cases.length)
        throw new Error("run has nonterminal cases");
      if (state.stopped)
        for (const item of binding.cases)
          if (!state.terminalCases.has(item.authority.scenario.caseId))
            terminal(state, item, undefined, "not-run-stop-first");
      const snapshot = finalizeConstructedCallBudget(binding.budget);
      if (
        snapshot.reservedCalls !==
        state.rows.filter((entry) => entry.phase === "reserved").length
      )
        throw new Error("budget and ledger mismatch");
      state.finalized = true;
      return Object.freeze([...state.rows]);
    },
    diagnosticObservation(): AdaptiveDiagnosticObservationV2 | undefined {
      const state = states.get(controller)!;
      if (!state.finalized) throw new Error("diagnostic receipt is unavailable before finalization");
      return state.diagnosticReceipt?.observation;
    },
  });
  states.set(controller, {
    finalized: false,
    stopped: false,
    evidenceIssued: false,
    activeCall: false,
    nextCaseIndex: 0,
    nextCallNumber: 1,
    binding,
    v2AuthorityDigest,
    rows: [],
    accounting: [],
    adaptiveCoverage: [],
    terminalCases: new Set(),
    activeCases: new Set(),
  });
  controlledBudgets.add(binding.budget);
  controllers.add(controller);
  return controller;
}
export function createFinalEvidenceV2(input: unknown): FinalEvidenceV2 {
  if (input === null || typeof input !== "object" || !controllers.has(input))
    throw new Error("constructed run controller required");
  const state = states.get(input)!;
  if (!state.finalized || state.evidenceIssued)
    throw new Error("finalized controller with unissued evidence required");
  const rows = Object.freeze([...state.rows]);
  const snapshot = finalizeConstructedCallBudget(state.binding.budget);
  const b = state.binding;
  const count = (caseId: string, phase: "reserved" | "attempted" | "settled") =>
    rows.filter((row) => row.caseId === caseId && row.phase === phase).length;
  const origin = rows.find(
    (row) =>
      row.phase === "terminal" &&
      row.reason !== "case-passed" &&
      row.reason !== "continued" &&
      row.reason !== "not-run-stop-first",
  )?.reason;
  const allCasesPassed = b.cases.every((item) =>
    rows.some(
      (row) =>
        row.phase === "terminal" &&
        row.caseId === item.authority.scenario.caseId &&
        row.reason === "case-passed",
    ),
  );
  const reason = origin ?? "case-passed";
  const status = reason === "diagnostic-observed" ? "diagnostic-completed" : allCasesPassed
    ? "passed"
    : reason === "cancelled"
      ? "cancelled"
      : reason === "missing-credential" ||
          reason === "provider-call-cap-exhausted" ||
          reason === "global-call-cap-exhausted"
        ? "blocked"
        : "failed";
  const evidence = deepFreeze(
    createFinalEvidenceV2Serialized({
      schemaVersion: "live-conformance-evidence.v3",
      identity: {
        authorizationId: b.authorization.authorizationId,
        planDigest: b.plan.planDigest,
        manifestDigest: b.plan.manifestDigest,
        registryDigest: b.plan.scenarioContractRegistryDigest,
        authorizationDigest: b.authorization.contentDigest,
        v2AuthorityDigest: state.v2AuthorityDigest,
        reviewedSourceDigest: b.plan.source.reviewedSourceDigest,
        compiledConfigurationRevision:
          b.plan.source.compiledConfigurationRevision,
        compiledConfigurationDigest: b.plan.source.compiledConfigurationDigest,
        runId: b.authorization.runId,
        evidenceId: b.authorization.evidenceId,
        evidenceDestinationId: b.authorization.evidenceDestinationId,
        budgetId: b.budget.identity.budgetId,
      },
      sourceRevision: b.authorization.sourceRevision,
      globalCallCap: b.budget.identity.globalCallCap,
      providerCalls: b.budget.identity.providerCaps.map((cap) => ({
        ...cap,
        reservedCalls: rows.filter(
          (row) =>
            row.providerId === cap.providerId && row.phase === "reserved",
        ).length,
        attemptedCalls: rows.filter(
          (row) =>
            row.providerId === cap.providerId && row.phase === "attempted",
        ).length,
        settledCalls: rows.filter(
          (row) => row.providerId === cap.providerId && row.phase === "settled",
        ).length,
      })),
      orderedCases: b.authorization.orderedCases,
      rows,
      accounting: totalCallAccountingV3(state.accounting),
      reservedCalls: snapshot.reservedCalls,
      attemptedCalls: rows.filter((entry) => entry.phase === "attempted")
        .length,
      settledCalls: rows.filter((entry) => entry.phase === "settled").length,
      reservedByCase: b.cases.map((item) => ({
        caseId: item.authority.scenario.caseId,
        reservedCalls: count(item.authority.scenario.caseId, "reserved"),
        attemptedCalls: count(item.authority.scenario.caseId, "attempted"),
        settledCalls: count(item.authority.scenario.caseId, "settled"),
      })),
      ...(state.adaptiveCoverage.length === 0 ? {} : { adaptiveCoverage: state.adaptiveCoverage }),
      ...(state.diagnosticReceipt === undefined ? {} : { diagnostic: state.diagnosticReceipt }),
      status,
      reason,
    }),
  );
  state.evidenceIssued = true;
  issuedEvidence.add(evidence);
  return evidence;
}
export function validateFinalEvidenceV2(
  input: unknown,
  expected?: FinalEvidenceV2Expectation,
): FinalEvidenceV2 {
  return parseFinalEvidenceV2(input, expected);
}
export function isControllerIssuedFinalEvidenceV2(
  input: unknown,
): input is FinalEvidenceV2 {
  return (
    input !== null &&
    typeof input === "object" &&
    issuedEvidence.has(input) &&
    isDeeplyFrozen(input)
  );
}
