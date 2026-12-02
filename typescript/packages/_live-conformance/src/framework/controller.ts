import {
  assertSecretFreeArtifact,
  canonicalJson,
  type JsonValue,
} from '@tokedex/provider-configuration';
import * as z from 'zod';
import { validateConstructedRunAuthorization, type RunAuthorization } from './authorization.js';
import {
  budgetMatchesAuthorization,
  finalizeConstructedCallBudget,
  validateConstructedCallBudget,
  type CallBudget,
  type CallBudgetSnapshot,
} from './call-budget.js';
import { ControlRejection } from './control-error.js';
import {
  executeRegisteredScenario,
  validateConstructedScenarioExecutorRegistry,
  type ScenarioExecutorRegistry,
} from './executor-registry.js';
import {
  createEvidenceReport,
  validateEvidencePreflightInput,
  type CallEvidence,
  type CaseEvidence,
  type EvidenceReasonCode,
  type EvidenceReport,
  type EvidenceStatus,
} from './evidence.js';
import {
  validateConstructedConformancePlan,
  type ConstructedConformancePlan,
} from './plan.js';
import {
  FrameworkIdSchema,
  SourceRevisionSchema,
  type ScenarioCaseAuthority,
  type SourceRevision,
} from './types.js';

export type {
  ScenarioExecutionRequest,
  ScenarioExecutor,
  ScenarioExecutorRegistry,
} from './executor-registry.js';

const ExecutorObservationSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('passed') }),
  z.strictObject({
    status: z.literal('continue'),
    reasonCode: z.literal('scenario-in-progress'),
  }),
  z.strictObject({
    status: z.literal('failed'),
    reasonCode: z.enum(['assertion-failed', 'case-not-implemented', 'precondition-failed']),
  }),
]);

export type ExecutorObservation = z.infer<typeof ExecutorObservationSchema>;

export interface EvidenceClock {
  now(): string;
}

export interface RunIdentity {
  readonly runId: string;
  readonly evidenceId: string;
  readonly evidenceDestinationId: string;
  readonly sourceRevision: SourceRevision;
}

const controllerIssuedEvidenceReports = new WeakSet<object>();

export function isControllerIssuedEvidenceReport(input: unknown): input is EvidenceReport {
  return input !== null && typeof input === 'object' && controllerIssuedEvidenceReports.has(input);
}

function same(left: unknown, right: unknown): boolean {
  return canonicalJson(left as JsonValue) === canonicalJson(right as JsonValue);
}

function preflight(input: {
  readonly plan: ConstructedConformancePlan;
  readonly authorization: RunAuthorization;
  readonly budget: CallBudget;
  readonly runIdentity: RunIdentity;
  readonly executorRegistry?: ScenarioExecutorRegistry;
  readonly clock: EvidenceClock;
}): {
  readonly plan: ConstructedConformancePlan;
  readonly authorization: RunAuthorization;
  readonly budget: CallBudget;
  readonly executorRegistry?: ScenarioExecutorRegistry;
  readonly recordedAt: string;
} {
  const plan = validateConstructedConformancePlan(input.plan);
  const authorization = validateConstructedRunAuthorization(input.authorization);
  const runIdentity = z.strictObject({
    runId: FrameworkIdSchema,
    evidenceId: FrameworkIdSchema,
    evidenceDestinationId: FrameworkIdSchema,
    sourceRevision: SourceRevisionSchema,
  }).parse(input.runIdentity);
  try {
    assertSecretFreeArtifact(runIdentity as unknown as JsonValue);
  } catch {
    throw new ControlRejection('evidence-input-invalid');
  }
  if (
    authorization.planDigest !== plan.planDigest ||
    authorization.manifestDigest !== plan.manifestDigest
  ) {
    throw new ControlRejection('plan-identity-mismatch');
  }
  if (authorization.scenarioContractRegistryDigest !== plan.scenarioContractRegistryDigest) {
    throw new ControlRejection('scenario-contract-registry-mismatch');
  }
  if (!same(authorization.source, plan.source)) throw new ControlRejection('source-identity-mismatch');
  if (!same(authorization.orderedCases, plan.orderedCases)) throw new ControlRejection('ordered-cases-mismatch');
  if (authorization.runId !== runIdentity.runId) throw new ControlRejection('run-identity-mismatch');
  if (authorization.evidenceId !== runIdentity.evidenceId) throw new ControlRejection('evidence-identity-mismatch');
  if (authorization.evidenceDestinationId !== runIdentity.evidenceDestinationId) {
    throw new ControlRejection('evidence-destination-mismatch');
  }
  if (!same(authorization.sourceRevision, runIdentity.sourceRevision)) {
    throw new ControlRejection('source-revision-mismatch');
  }
  const executorRegistry = input.executorRegistry === undefined
    ? undefined
    : validateConstructedScenarioExecutorRegistry(
      input.executorRegistry,
      plan.scenarioContractRegistry.executionContracts,
    );
  const budget = validateConstructedCallBudget(input.budget);
  if (!same(budget.identity.providerCaps, authorization.providerCaps)) {
    throw new ControlRejection('provider-caps-mismatch');
  }
  if (budget.identity.globalCallCap !== authorization.globalCallCap) {
    throw new ControlRejection('global-call-cap-mismatch');
  }
  if (budget.identity.runId !== authorization.runId) throw new ControlRejection('run-identity-mismatch');
  if (budget.identity.evidenceId !== authorization.evidenceId) throw new ControlRejection('evidence-identity-mismatch');
  if (budget.identity.evidenceDestinationId !== authorization.evidenceDestinationId) {
    throw new ControlRejection('evidence-destination-mismatch');
  }
  if (budget.finalized) throw new ControlRejection('budget-finalized');
  if (
    !budgetMatchesAuthorization(budget, authorization) ||
    budget.reservedCalls !== 0 ||
    budget.reservedByProvider.some((entry) => entry.reservedCalls !== 0)
  ) {
    throw new ControlRejection('budget-identity-mismatch');
  }
  let recordedAt: string;
  try {
    recordedAt = input.clock.now();
    validateEvidencePreflightInput({
      schemaVersion: 'live-conformance-evidence.v1',
      evidenceId: authorization.evidenceId,
      evidenceDestinationId: authorization.evidenceDestinationId,
      runId: authorization.runId,
      authorizationId: authorization.authorizationId,
      authorizationDigest: authorization.contentDigest,
      planDigest: plan.planDigest,
      manifestDigest: plan.manifestDigest,
      scenarioContractRegistryDigest: plan.scenarioContractRegistryDigest,
      source: plan.source,
      sourceRevision: authorization.sourceRevision,
      budgetId: budget.identity.budgetId,
      globalCallCap: authorization.globalCallCap,
      providerCaps: authorization.providerCaps,
      orderedCases: authorization.orderedCases,
      recordedAt,
    });
  } catch {
    throw new ControlRejection('evidence-input-invalid');
  }
  return {
    plan,
    authorization,
    budget,
    ...(executorRegistry === undefined ? {} : { executorRegistry }),
    recordedAt,
  };
}

function stoppedCases(plan: ConstructedConformancePlan, start: number): CaseEvidence[] {
  return plan.orderedCases.slice(start).map((authority) => ({
    authority,
    status: 'blocked',
    reasonCode: 'not-run-stop-first',
    calls: [],
  }));
}

function finishReport(input: {
  readonly plan: ConstructedConformancePlan;
  readonly authorization: RunAuthorization;
  readonly budget: CallBudget;
  readonly budgetSnapshot: CallBudgetSnapshot;
  readonly recordedAt: string;
  readonly cases: readonly CaseEvidence[];
}): EvidenceReport {
  const firstNonPass = input.cases.find((entry) => entry.status !== 'passed');
  const status: EvidenceStatus = firstNonPass?.status ?? 'passed';
  const reasonCode: EvidenceReasonCode = firstNonPass?.reasonCode ?? 'all-cases-passed';
  const reservedByProvider = new Map(
    input.budgetSnapshot.reservedByProvider.map((entry) => [entry.providerId, entry.reservedCalls]),
  );
  return createEvidenceReport({
    schemaVersion: 'live-conformance-evidence.v1',
    evidenceId: input.authorization.evidenceId,
    evidenceDestinationId: input.authorization.evidenceDestinationId,
    runId: input.authorization.runId,
    authorizationId: input.authorization.authorizationId,
    authorizationDigest: input.authorization.contentDigest,
    planDigest: input.plan.planDigest,
    manifestDigest: input.plan.manifestDigest,
    scenarioContractRegistryDigest: input.plan.scenarioContractRegistryDigest,
    source: input.plan.source,
    sourceRevision: input.authorization.sourceRevision,
    budgetId: input.budget.identity.budgetId,
    globalCallCap: input.authorization.globalCallCap,
    reservedCalls: input.budgetSnapshot.reservedCalls,
    providerCalls: input.authorization.providerCaps.map((entry) => ({
      providerId: entry.providerId,
      callCap: entry.callCap,
      reservedCalls: reservedByProvider.get(entry.providerId) ?? 0,
    })),
    status,
    reasonCode,
    recordedAt: input.recordedAt,
    cases: [...input.cases],
  });
}

function caseResult(
  authority: ScenarioCaseAuthority,
  status: EvidenceStatus,
  reasonCode: EvidenceReasonCode,
  calls: readonly CallEvidence[],
): CaseEvidence {
  return {
    authority,
    status,
    reasonCode,
    calls: [...calls],
  };
}

export async function runConformance(input: {
  readonly plan: ConstructedConformancePlan;
  readonly authorization: RunAuthorization;
  readonly budget: CallBudget;
  readonly runIdentity: RunIdentity;
  readonly executorRegistry?: ScenarioExecutorRegistry;
  readonly signal: AbortSignal;
  readonly clock: EvidenceClock;
}): Promise<EvidenceReport> {
  const { plan, authorization, budget, executorRegistry, recordedAt } = preflight(input);
  const cases: CaseEvidence[] = [];
  let budgetSnapshot!: CallBudgetSnapshot;
  try {
    for (let caseIndex = 0; caseIndex < plan.orderedCases.length; caseIndex += 1) {
      const authority = plan.orderedCases[caseIndex]!;
      const scenario = authority.scenario;
      if (input.signal.aborted) {
        cases.push(caseResult(authority, 'cancelled', 'cancelled-before-reservation', []));
        cases.push(...stoppedCases(plan, caseIndex + 1));
        break;
      }
      if (executorRegistry === undefined) {
        cases.push(caseResult(authority, 'failed', 'executor-missing', []));
        cases.push(...stoppedCases(plan, caseIndex + 1));
        break;
      }
      const calls: CallEvidence[] = [];
      let completed = false;
      for (let callNumber = 1; callNumber <= scenario.maxCalls; callNumber += 1) {
        if (input.signal.aborted) {
          cases.push(caseResult(authority, 'cancelled', 'cancelled-before-reservation', calls));
          completed = true;
          break;
        }
        const reservationResult = budget.reserve({
          authorizationDigest: authorization.contentDigest,
          planDigest: plan.planDigest,
          runId: authorization.runId,
          evidenceId: authorization.evidenceId,
          evidenceDestinationId: authorization.evidenceDestinationId,
          caseId: scenario.caseId,
          providerId: scenario.route.providerId,
          callNumber,
        });
        if (reservationResult.status === 'blocked') {
          cases.push(caseResult(authority, 'blocked', reservationResult.reasonCode, calls));
          completed = true;
          break;
        }
        if (input.signal.aborted) {
          calls.push({
            callNumber,
            callId: reservationResult.reservation.callId,
            globalCallNumber: reservationResult.reservation.globalCallNumber,
            providerCallNumber: reservationResult.reservation.providerCallNumber,
            status: 'cancelled',
            reasonCode: 'cancelled-before-invocation',
          });
          cases.push(caseResult(authority, 'cancelled', 'cancelled-before-invocation', calls));
          completed = true;
          break;
        }
        let observation: ExecutorObservation | undefined;
        let boundaryReason:
          | 'cancelled-during-invocation'
          | 'executor-invalid-observation'
          | 'executor-rejected'
          | undefined;
        try {
          const rawObservation = await executeRegisteredScenario(executorRegistry, authority, Object.freeze({
            authority,
            runId: authorization.runId,
            callNumber,
            reservation: reservationResult.reservation,
            signal: input.signal,
          }));
          if (input.signal.aborted) {
            boundaryReason = 'cancelled-during-invocation';
          } else {
            const parsedObservation = ExecutorObservationSchema.safeParse(rawObservation);
            if (input.signal.aborted) {
              boundaryReason = 'cancelled-during-invocation';
            } else if (parsedObservation.success) {
              observation = parsedObservation.data;
            } else {
              boundaryReason = 'executor-invalid-observation';
            }
          }
        } catch {
          boundaryReason = input.signal.aborted ? 'cancelled-during-invocation' : 'executor-rejected';
        }
        if (boundaryReason !== undefined) {
          const cancelled = boundaryReason === 'cancelled-during-invocation';
          calls.push({
            callNumber,
            callId: reservationResult.reservation.callId,
            globalCallNumber: reservationResult.reservation.globalCallNumber,
            providerCallNumber: reservationResult.reservation.providerCallNumber,
            status: cancelled ? 'cancelled' : 'failed',
            reasonCode: boundaryReason,
          });
          cases.push(caseResult(authority, cancelled ? 'cancelled' : 'failed', boundaryReason, calls));
          completed = true;
          break;
        }
        if (observation === undefined) throw new Error('Executor boundary did not produce a closed observation');
        if (observation.status === 'passed') {
          calls.push({
            callNumber,
            callId: reservationResult.reservation.callId,
            globalCallNumber: reservationResult.reservation.globalCallNumber,
            providerCallNumber: reservationResult.reservation.providerCallNumber,
            status: 'passed',
            reasonCode: 'case-passed',
          });
          if (callNumber < scenario.minCalls) {
            cases.push(caseResult(authority, 'failed', 'passed-before-min-calls', calls));
          } else {
            cases.push(caseResult(authority, 'passed', 'case-passed', calls));
          }
          completed = true;
          break;
        }
        if (observation.status === 'failed') {
          calls.push({
            callNumber,
            callId: reservationResult.reservation.callId,
            globalCallNumber: reservationResult.reservation.globalCallNumber,
            providerCallNumber: reservationResult.reservation.providerCallNumber,
            status: 'failed',
            reasonCode: observation.reasonCode,
          });
          cases.push(caseResult(authority, 'failed', observation.reasonCode, calls));
          completed = true;
          break;
        }
        calls.push({
          callNumber,
          callId: reservationResult.reservation.callId,
          globalCallNumber: reservationResult.reservation.globalCallNumber,
          providerCallNumber: reservationResult.reservation.providerCallNumber,
          status: 'continued',
          reasonCode: observation.reasonCode,
        });
        if (callNumber === scenario.maxCalls) {
          cases.push(caseResult(authority, 'failed', 'max-calls-without-pass', calls));
          completed = true;
        }
      }
      if (!completed) throw new Error('Controller case did not complete');
      if (cases.at(-1)?.status !== 'passed') {
        cases.push(...stoppedCases(plan, caseIndex + 1));
        break;
      }
    }
  } finally {
    budgetSnapshot = finalizeConstructedCallBudget(budget);
  }
  const report = finishReport({ plan, authorization, budget, budgetSnapshot, recordedAt, cases });
  controllerIssuedEvidenceReports.add(report);
  return report;
}
