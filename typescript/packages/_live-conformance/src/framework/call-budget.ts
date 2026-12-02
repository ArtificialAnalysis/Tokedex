import {
  assertSecretFreeArtifact,
  canonicalJson,
  contentDigest,
  ProviderIdSchema,
  type JsonValue,
} from '@tokedex/provider-configuration';
import * as z from 'zod';
import { validateConstructedRunAuthorization, type RunAuthorization } from './authorization.js';
import { ControlRejection } from './control-error.js';
import { deepFreeze } from './deep-freeze.js';
import {
  ContentDigestSchema,
  FrameworkIdSchema,
  ScenarioCaseAuthoritySchema,
} from './types.js';

const ProviderCapSchema = z.strictObject({
  providerId: ProviderIdSchema,
  callCap: z.number().int().positive().max(1_000_000),
});

const BudgetIdentitySchema = z.strictObject({
  budgetId: FrameworkIdSchema,
  authorizationDigest: ContentDigestSchema,
  planDigest: ContentDigestSchema,
  manifestDigest: ContentDigestSchema,
  scenarioContractRegistryDigest: ContentDigestSchema,
  source: z.strictObject({
    reviewedSourceDigest: ContentDigestSchema,
    compiledConfigurationRevision: ContentDigestSchema,
    compiledConfigurationDigest: ContentDigestSchema,
  }),
  orderedCases: z.array(ScenarioCaseAuthoritySchema).min(1),
  providerCaps: z.array(ProviderCapSchema).min(1),
  globalCallCap: z.number().int().positive().max(1_000_000),
  runId: FrameworkIdSchema,
  evidenceId: FrameworkIdSchema,
  evidenceDestinationId: FrameworkIdSchema,
});

const ReservationClaimSchema = z.strictObject({
  authorizationDigest: ContentDigestSchema,
  planDigest: ContentDigestSchema,
  runId: FrameworkIdSchema,
  evidenceId: FrameworkIdSchema,
  evidenceDestinationId: FrameworkIdSchema,
  caseId: FrameworkIdSchema,
  providerId: ProviderIdSchema,
  callNumber: z.number().int().positive().max(16),
});

const CallReservationSchema = z.strictObject({
  callId: FrameworkIdSchema,
  globalCallNumber: z.number().int().positive(),
  providerCallNumber: z.number().int().positive(),
  caseId: FrameworkIdSchema,
  providerId: ProviderIdSchema,
  callNumber: z.number().int().positive().max(16),
});

export type BudgetIdentity = z.infer<typeof BudgetIdentitySchema>;
export type ReservationClaim = z.infer<typeof ReservationClaimSchema>;
export type CallReservation = z.infer<typeof CallReservationSchema>;
export type ProviderReservedCalls = {
  readonly providerId: string;
  readonly reservedCalls: number;
};
export type CallBudgetSnapshot = {
  readonly reservedCalls: number;
  readonly reservedByProvider: readonly ProviderReservedCalls[];
};
export type ReservationResult =
  | { readonly status: 'reserved'; readonly reservation: CallReservation }
  | {
      readonly status: 'blocked';
      readonly reasonCode:
        | 'global-call-cap-exhausted'
        | 'provider-call-cap-exhausted'
        | 'max-calls-without-pass';
    };

declare const callBudgetBrand: unique symbol;
export interface CallBudget {
  readonly [callBudgetBrand]: true;
  readonly identity: BudgetIdentity;
  readonly finalized: boolean;
  readonly reservedCalls: number;
  readonly reservedByProvider: readonly ProviderReservedCalls[];
  reserve(claim: ReservationClaim): ReservationResult;
}

interface BudgetState {
  readonly globalCounter: Int32Array;
  readonly providerCounters: ReadonlyMap<string, Int32Array>;
  readonly caseCounters: Int32Array;
  lastCaseIndex: number;
  finalSnapshot?: CallBudgetSnapshot;
}

const budgetStates = new WeakMap<object, BudgetState>();
const budgetedAuthorizations = new WeakSet<RunAuthorization>();

function same(left: unknown, right: unknown): boolean {
  return canonicalJson(left as JsonValue) === canonicalJson(right as JsonValue);
}

function counter(size = 1): Int32Array {
  return new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * size));
}

export function deriveCallId(input: {
  readonly budgetId: string;
  readonly caseId: string;
  readonly providerId: string;
  readonly callNumber: number;
  readonly globalCallNumber: number;
  readonly providerCallNumber: number;
}): string {
  const digest = contentDigest('live-conformance-call-reservation.v1', input as unknown as JsonValue);
  return FrameworkIdSchema.parse(`call.${digest.slice('sha256:'.length)}`);
}

function reserveFromBudget(budget: CallBudget, claimInput: ReservationClaim): ReservationResult {
  const state = budgetStates.get(budget);
  if (state === undefined) throw new ControlRejection('budget-required');
  if (state.finalSnapshot !== undefined) throw new ControlRejection('budget-finalized');
  const claim = ReservationClaimSchema.parse(claimInput);
  const identity = budget.identity;
  if (
    claim.authorizationDigest !== identity.authorizationDigest ||
    claim.planDigest !== identity.planDigest
  ) throw new ControlRejection('budget-identity-mismatch');
  if (claim.runId !== identity.runId) throw new ControlRejection('run-identity-mismatch');
  if (claim.evidenceId !== identity.evidenceId) throw new ControlRejection('evidence-identity-mismatch');
  if (claim.evidenceDestinationId !== identity.evidenceDestinationId) {
    throw new ControlRejection('evidence-destination-mismatch');
  }
  const caseIndex = identity.orderedCases.findIndex((entry) => entry.scenario.caseId === claim.caseId);
  if (caseIndex < state.lastCaseIndex || caseIndex > state.lastCaseIndex + 1) {
    throw new ControlRejection('budget-case-order-mismatch');
  }
  const caseAuthority = identity.orderedCases[caseIndex];
  if (caseAuthority === undefined) throw new ControlRejection('budget-case-order-mismatch');
  if (claim.providerId !== caseAuthority.scenario.route.providerId) {
    throw new ControlRejection('budget-provider-claim-mismatch');
  }
  const nextCall = Atomics.load(state.caseCounters, caseIndex) + 1;
  if (claim.callNumber !== nextCall) throw new ControlRejection('budget-call-order-mismatch');
  if (claim.callNumber > caseAuthority.scenario.maxCalls) {
    return { status: 'blocked', reasonCode: 'max-calls-without-pass' };
  }
  const providerCap = identity.providerCaps.find((entry) => entry.providerId === claim.providerId);
  if (providerCap === undefined) throw new ControlRejection('budget-provider-claim-mismatch');
  const providerCounter = state.providerCounters.get(claim.providerId);
  if (providerCounter === undefined) throw new ControlRejection('budget-provider-claim-mismatch');
  if (Atomics.load(providerCounter, 0) >= providerCap.callCap) {
    return { status: 'blocked', reasonCode: 'provider-call-cap-exhausted' };
  }
  if (Atomics.load(state.globalCounter, 0) >= identity.globalCallCap) {
    return { status: 'blocked', reasonCode: 'global-call-cap-exhausted' };
  }
  const providerCallNumber = Atomics.load(providerCounter, 0) + 1;
  const globalCallNumber = Atomics.load(state.globalCounter, 0) + 1;
  const reservation = deepFreeze(CallReservationSchema.parse({
    callId: deriveCallId({
      budgetId: identity.budgetId,
      caseId: claim.caseId,
      providerId: claim.providerId,
      callNumber: claim.callNumber,
      globalCallNumber,
      providerCallNumber,
    }),
    globalCallNumber,
    providerCallNumber,
    caseId: claim.caseId,
    providerId: claim.providerId,
    callNumber: claim.callNumber,
  }));
  const result = deepFreeze({ status: 'reserved' as const, reservation });
  // Every derived value is validated before this synchronous commit section.
  // Only non-throwing primitive/atomic state updates follow it.
  state.lastCaseIndex = caseIndex;
  Atomics.store(state.caseCounters, caseIndex, claim.callNumber);
  Atomics.add(providerCounter, 0, 1);
  Atomics.add(state.globalCounter, 0, 1);
  return result;
}

export function createCallBudget(input: {
  readonly budgetId: string;
  readonly authorization: RunAuthorization;
}): CallBudget {
  const authorization = validateConstructedRunAuthorization(input.authorization);
  const identity = deepFreeze(BudgetIdentitySchema.parse({
    budgetId: input.budgetId,
    authorizationDigest: authorization.contentDigest,
    planDigest: authorization.planDigest,
    manifestDigest: authorization.manifestDigest,
    scenarioContractRegistryDigest: authorization.scenarioContractRegistryDigest,
    source: authorization.source,
    orderedCases: authorization.orderedCases,
    providerCaps: authorization.providerCaps,
    globalCallCap: authorization.globalCallCap,
    runId: authorization.runId,
    evidenceId: authorization.evidenceId,
    evidenceDestinationId: authorization.evidenceDestinationId,
  }));
  assertSecretFreeArtifact(identity as unknown as JsonValue);
  if (budgetedAuthorizations.has(input.authorization)) throw new ControlRejection('authorization-already-budgeted');
  let budget: CallBudget;
  budget = Object.freeze({
    identity,
    get finalized(): boolean {
      const state = budgetStates.get(budget);
      if (state === undefined) throw new ControlRejection('budget-required');
      return state.finalSnapshot !== undefined;
    },
    get reservedCalls(): number {
      const state = budgetStates.get(budget);
      if (state === undefined) throw new ControlRejection('budget-required');
      return Atomics.load(state.globalCounter, 0);
    },
    get reservedByProvider(): readonly ProviderReservedCalls[] {
      const state = budgetStates.get(budget);
      if (state === undefined) throw new ControlRejection('budget-required');
      return identity.providerCaps.map((entry) => ({
        providerId: entry.providerId,
        reservedCalls: Atomics.load(state.providerCounters.get(entry.providerId)!, 0),
      }));
    },
    reserve(claim: ReservationClaim): ReservationResult {
      return reserveFromBudget(budget, claim);
    },
  }) as CallBudget;
  budgetStates.set(budget, {
    globalCounter: counter(),
    providerCounters: new Map(identity.providerCaps.map((entry) => [entry.providerId, counter()])),
    caseCounters: counter(identity.orderedCases.length),
    lastCaseIndex: -1,
  });
  budgetedAuthorizations.add(input.authorization);
  return budget;
}

export function validateConstructedCallBudget(input: unknown): CallBudget {
  if (input === null || typeof input !== 'object' || !budgetStates.has(input)) {
    throw new ControlRejection('budget-required');
  }
  const budget = input as CallBudget;
  BudgetIdentitySchema.parse(budget.identity);
  assertSecretFreeArtifact(budget.identity as unknown as JsonValue);
  return budget;
}

export function finalizeConstructedCallBudget(input: CallBudget): CallBudgetSnapshot {
  const budget = validateConstructedCallBudget(input);
  const state = budgetStates.get(budget)!;
  if (state.finalSnapshot !== undefined) return state.finalSnapshot;
  const snapshot = deepFreeze({
    reservedCalls: Atomics.load(state.globalCounter, 0),
    reservedByProvider: budget.identity.providerCaps.map((entry) => ({
      providerId: entry.providerId,
      reservedCalls: Atomics.load(state.providerCounters.get(entry.providerId)!, 0),
    })),
  });
  state.finalSnapshot = snapshot;
  return snapshot;
}

export function budgetMatchesAuthorization(budget: CallBudget, authorization: RunAuthorization): boolean {
  return same(budget.identity, {
    budgetId: budget.identity.budgetId,
    authorizationDigest: authorization.contentDigest,
    planDigest: authorization.planDigest,
    manifestDigest: authorization.manifestDigest,
    scenarioContractRegistryDigest: authorization.scenarioContractRegistryDigest,
    source: authorization.source,
    orderedCases: authorization.orderedCases,
    providerCaps: authorization.providerCaps,
    globalCallCap: authorization.globalCallCap,
    runId: authorization.runId,
    evidenceId: authorization.evidenceId,
    evidenceDestinationId: authorization.evidenceDestinationId,
  });
}
