import { adaptiveCoverageCaseV2, AdaptiveCoverageObservationV2Schema, validateAdaptiveCoverageObservationV2 } from './adaptive-conformance-v2.js';
import { AccountingV3Schema, accountNativeCallV3, totalCallAccountingV3 } from './call-accounting-v3.js';
import { HISTORY_DIAGNOSTIC_FAILURE_KINDS_V2, isCombinedAnthropicHistoryFailureAuthorityV2, isHistoryDiagnosticFailureKindV2 } from './history-diagnostic-v2.js';
import { assertSecretFreeArtifact, contentDigest, type JsonValue } from '@tokedex/provider-configuration';
import * as z from 'zod';
import { ContentDigestSchema, FrameworkIdSchema, ScenarioCaseAuthoritySchema, SourceRevisionSchema } from '../framework/types.js';
import { deriveCallId } from '../framework/call-budget.js';
import { AdaptiveDiagnosticObservationV2Schema, validateAdaptiveDiagnosticObservationV2 } from './adaptive-diagnostic-v2.js';

const NonNegative = z.number().int().nonnegative().max(1_000_000);
const Positive = z.number().int().positive().max(1_000_000);
const ClosedReason = z.enum(['case-passed', 'continued', 'request-invalid', 'provider-call-cap-exhausted', 'global-call-cap-exhausted', 'max-calls-without-pass', 'missing-credential', 'http-non2xx', 'network', 'cancelled', 'timeout', 'response-malformed', 'executor-rejected', 'executor-rejected-before-transport', 'passed-before-min-calls', 'not-run-stop-first', 'diagnostic-observed', ...HISTORY_DIAGNOSTIC_FAILURE_KINDS_V2]);
const HttpStatusClass = z.enum(['2xx', '3xx', '4xx', '5xx', 'other']);

export const LifecycleLedgerRowV2Schema = z.strictObject({
  caseId: FrameworkIdSchema,
  providerId: z.string().min(1),
  deploymentId: z.string().min(1),
  groupId: z.string().min(1),
  callId: FrameworkIdSchema.optional(),
  globalCallNumber: Positive.optional(),
  providerCallNumber: Positive.optional(),
  callNumber: z.number().int().positive().max(16).optional(),
  phase: z.enum(['reserved', 'attempted', 'settled', 'terminal']),
  reason: ClosedReason.optional(),
  transport: z.enum(['http-2xx', 'http-non2xx', 'network', 'cancelled', 'timeout']).optional(),
  statusClass: HttpStatusClass.optional(),
  executor: z.enum(['completed', 'rejected', 'not-run']).optional(),
});
export type LifecycleLedgerRowV2 = z.infer<typeof LifecycleLedgerRowV2Schema>;

const CaseAggregate = z.strictObject({ caseId: FrameworkIdSchema, reservedCalls: NonNegative, attemptedCalls: NonNegative, settledCalls: NonNegative });
const ProviderAggregate = z.strictObject({ providerId: z.string().min(1), callCap: Positive, reservedCalls: NonNegative, attemptedCalls: NonNegative, settledCalls: NonNegative });
const Body = z.strictObject({
  schemaVersion: z.literal('live-conformance-evidence.v3'),
  identity: z.strictObject({
    authorizationId: FrameworkIdSchema,
    planDigest: ContentDigestSchema,
    manifestDigest: ContentDigestSchema,
    registryDigest: ContentDigestSchema,
    authorizationDigest: ContentDigestSchema,
    v2AuthorityDigest: ContentDigestSchema,
    reviewedSourceDigest: ContentDigestSchema,
    compiledConfigurationRevision: ContentDigestSchema,
    compiledConfigurationDigest: ContentDigestSchema,
    runId: FrameworkIdSchema,
    evidenceId: FrameworkIdSchema,
    evidenceDestinationId: FrameworkIdSchema,
    budgetId: FrameworkIdSchema,
  }),
  sourceRevision: SourceRevisionSchema,
  globalCallCap: Positive,
  providerCalls: z.array(ProviderAggregate).min(1),
  orderedCases: z.array(ScenarioCaseAuthoritySchema).min(1),
  rows: z.array(LifecycleLedgerRowV2Schema).readonly(),
  accounting: AccountingV3Schema,
  reservedCalls: NonNegative,
  attemptedCalls: NonNegative,
  settledCalls: NonNegative,
  reservedByCase: z.array(CaseAggregate).min(1),
  adaptiveCoverage: z.array(z.strictObject({ caseId: FrameworkIdSchema, callId: FrameworkIdSchema, observation: AdaptiveCoverageObservationV2Schema })).min(1).optional(),
  diagnostic: z.strictObject({ caseId: FrameworkIdSchema, callId: FrameworkIdSchema, observation: AdaptiveDiagnosticObservationV2Schema }).optional(),
  status: z.enum(['passed', 'failed', 'blocked', 'cancelled', 'diagnostic-completed']),
  reason: ClosedReason,
});
export const FinalEvidenceV2Schema = Body.extend({ contentDigest: ContentDigestSchema });
export type FinalEvidenceV2Serialized = z.infer<typeof FinalEvidenceV2Schema>;

function isSuccessfulAdaptiveDiagnosticObservationV2(
  observation: ReturnType<typeof validateAdaptiveDiagnosticObservationV2>,
): boolean {
  if (observation.engineReturned !== true || observation.positiveUsage !== true || typeof observation.reasoningPresent !== 'boolean') return false;
  if (typeof observation.nativeReasoningPresent === 'boolean' && observation.nativeReasoningPresent !== observation.reasoningPresent) return false;
  if (observation.toolPresent === true) return observation.reasoningPresent
    ? observation.reachedStage === 'reasoning-content' && typeof observation.associatedSignedReasoningPresent === 'boolean' && observation.reasoningPartsValid === true && observation.visibleNoToolMessagePresent === 'not-observed'
    : observation.reachedStage === 'tool-selection' && observation.associatedSignedReasoningPresent === 'not-observed' && observation.reasoningPartsValid === 'not-observed' && observation.visibleNoToolMessagePresent === 'not-observed';
  return observation.toolPresent === false && observation.reachedStage === 'no-tool-visible' && observation.associatedSignedReasoningPresent === 'not-observed' && observation.reasoningPartsValid === 'not-observed' && observation.visibleNoToolMessagePresent === true;
}

function assertRows(evidence: FinalEvidenceV2Serialized, expected?: FinalEvidenceV2Expectation): void {
  const expectedGroups = expected === undefined ? undefined : new Map(expected.caseGroups.map((item) => [item.caseId, item.groupId]));
  const expectedCases = new Map(evidence.orderedCases.map((authority) => [authority.scenario.caseId, authority]));
  const reservations = new Map<string, { readonly index: number; readonly row: z.infer<typeof LifecycleLedgerRowV2Schema> }>();
  const attempted = new Map<string, number>();
  const settled = new Map<string, number>();
  const settledRows = new Map<string, LifecycleLedgerRowV2>();
  const terminal = new Map<string, number>();
  let openCallId: string | undefined;
  let expectedGlobalCallNumber = 1;
  const expectedProviderCallNumber = new Map<string, number>();
  let expectedCaseIndex = 0;
  let expectedCallNumber = 1;
  let stopped = false;
  for (const [index, row] of evidence.rows.entries()) {
    const caseAuthority = expectedCases.get(row.caseId);
    if (caseAuthority === undefined || caseAuthority.scenario.route.providerId !== row.providerId || caseAuthority.scenario.route.deploymentId !== row.deploymentId || (expectedGroups !== undefined && expectedGroups.get(row.caseId) !== row.groupId)) throw new Error('lifecycle row does not match authorized case ownership');
    if (row.phase === 'reserved') {
      const providerCallNumber = (expectedProviderCallNumber.get(row.providerId) ?? 0) + 1;
      if (openCallId !== undefined || stopped || evidence.orderedCases[expectedCaseIndex]?.scenario.caseId !== row.caseId || row.callId === undefined || row.globalCallNumber !== expectedGlobalCallNumber || row.providerCallNumber !== providerCallNumber || row.callNumber !== expectedCallNumber || reservations.has(row.callId) || row.reason !== undefined || row.transport !== undefined || row.statusClass !== undefined || row.executor !== undefined) throw new Error('invalid, unordered, or duplicate reservation row');
      reservations.set(row.callId, { index, row });
      openCallId = row.callId; expectedGlobalCallNumber += 1; expectedProviderCallNumber.set(row.providerId, providerCallNumber);
      continue;
    }
    if (row.phase === 'terminal' && row.callId === undefined) {
      if (openCallId !== undefined || evidence.orderedCases[expectedCaseIndex]?.scenario.caseId !== row.caseId || row.reason === undefined || row.executor !== 'not-run' || row.transport !== undefined || row.statusClass !== undefined || row.globalCallNumber !== undefined || row.providerCallNumber !== undefined || row.callNumber !== undefined) throw new Error('unreserved terminal is not a valid pre-transport outcome');
      if (row.reason === 'not-run-stop-first') {
        if (!stopped) throw new Error('stop-first terminal requires a preceding stopping terminal');
        expectedCaseIndex += 1;
      } else if (!stopped && row.reason === 'request-invalid') {
        expectedCaseIndex += 1; expectedCallNumber = 1; stopped = true;
      } else if (!stopped && row.reason === 'provider-call-cap-exhausted') {
        const cap = evidence.providerCalls.find((entry) => entry.providerId === row.providerId);
        if (cap === undefined || (expectedProviderCallNumber.get(row.providerId) ?? 0) < cap.callCap) throw new Error('provider cap terminal is not factually exhausted');
        expectedCaseIndex += 1; expectedCallNumber = 1; stopped = true;
      } else if (!stopped && row.reason === 'global-call-cap-exhausted') {
        const providerCap = evidence.providerCalls.find((entry) => entry.providerId === row.providerId);
        if (providerCap === undefined || (expectedProviderCallNumber.get(row.providerId) ?? 0) >= providerCap.callCap || expectedGlobalCallNumber - 1 < evidence.globalCallCap) throw new Error('global cap terminal is not factually exhausted with provider-first priority');
        expectedCaseIndex += 1; expectedCallNumber = 1; stopped = true;
      } else if (!stopped && row.reason === 'cancelled') {
        expectedCaseIndex += 1; expectedCallNumber = 1; stopped = true;
      } else throw new Error('unreserved terminal is not a valid pre-transport outcome');
      continue;
    }
    if (row.callId === undefined) throw new Error('nonterminal lifecycle row requires reservation identity');
    const reservation = reservations.get(row.callId);
    if (reservation === undefined || reservation.row.caseId !== row.caseId || reservation.row.providerId !== row.providerId || reservation.row.deploymentId !== row.deploymentId || reservation.row.groupId !== row.groupId || reservation.row.globalCallNumber !== row.globalCallNumber || reservation.row.providerCallNumber !== row.providerCallNumber || reservation.row.callNumber !== row.callNumber) throw new Error('lifecycle row does not own its reservation');
    if (row.callNumber! > caseAuthority.scenario.maxCalls) throw new Error('lifecycle row exceeds authorized case call bound');
    if (row.phase === 'attempted') {
      if (openCallId !== row.callId || attempted.has(row.callId) || terminal.has(row.callId) || index <= reservation.index || row.reason !== undefined || row.transport !== undefined || row.statusClass !== undefined || row.executor !== undefined) throw new Error('invalid attempt row order');
      attempted.set(row.callId, index);
    } else if (row.phase === 'settled') {
      if (openCallId !== row.callId || settled.has(row.callId) || attempted.get(row.callId) === undefined || index <= attempted.get(row.callId)! || row.reason !== undefined || row.transport === undefined || row.executor === undefined) throw new Error('invalid settled row order');
      if ((row.transport === 'http-2xx' && row.statusClass !== '2xx') || (row.transport === 'http-non2xx' && (row.statusClass === undefined || row.statusClass === '2xx')) || ((row.transport === 'network' || row.transport === 'cancelled' || row.transport === 'timeout') && row.statusClass !== undefined)) throw new Error('settled transport and HTTP status class are incoherent');
      settled.set(row.callId, index); settledRows.set(row.callId, row);
    } else {
      if (openCallId !== row.callId || terminal.has(row.callId) || row.reason === undefined || row.executor === undefined || index <= reservation.index || (attempted.has(row.callId) && settled.get(row.callId) === undefined) || (settled.has(row.callId) && index <= settled.get(row.callId)!)) throw new Error('invalid terminal row order');
      const settledRow = settledRows.get(row.callId);
      const hasAttempt = attempted.has(row.callId);
      if (hasAttempt !== (settledRow !== undefined)) throw new Error('attempted native invocation requires a settlement before terminal evidence');
      if (settledRow === undefined) {
        if (row.transport !== undefined || row.statusClass !== undefined) throw new Error('pre-transport terminal must not claim a transport result');
        if (!['missing-credential', 'cancelled', 'timeout', 'executor-rejected-before-transport'].includes(row.reason)) throw new Error('terminal reason requires a settled native attempt');
        if (row.reason === 'executor-rejected-before-transport' && row.executor !== 'rejected') throw new Error('pre-transport executor rejection requires executor participation');
      } else {
        if (row.transport !== settledRow.transport || row.statusClass !== settledRow.statusClass || row.executor !== settledRow.executor) throw new Error('terminal outcome does not match its settled native attempt');
        if (row.reason === 'case-passed' || row.reason === 'continued' || row.reason === 'diagnostic-observed') {
          if (row.transport !== 'http-2xx' || row.statusClass !== '2xx' || row.executor !== 'completed') throw new Error('successful terminal requires a settled successful native attempt');
        } else if (row.reason === 'passed-before-min-calls') {
          if (row.transport !== 'http-2xx' || row.statusClass !== '2xx' || row.executor !== 'completed' || row.callNumber! >= caseAuthority.scenario.minCalls) throw new Error('early-pass terminal requires a settled successful native attempt below the authorized minimum');
        } else if (row.reason === 'max-calls-without-pass') {
          if (row.transport !== 'http-2xx' || row.statusClass !== '2xx' || row.executor !== 'completed' || row.callNumber !== caseAuthority.scenario.maxCalls) throw new Error('maximum-call terminal requires the final settled successful native attempt');
        } else if (row.reason === 'network') {
          if (row.transport !== 'network') throw new Error('network terminal requires a network settlement');
        } else if (row.reason === 'http-non2xx') {
          if (row.transport !== 'http-non2xx') throw new Error('HTTP terminal requires a non-2xx settlement');
        } else if (row.reason === 'response-malformed' || row.reason === 'executor-rejected' || isHistoryDiagnosticFailureKindV2(row.reason)) {
          if (row.transport !== 'http-2xx' || row.statusClass !== '2xx' || row.executor !== 'rejected') throw new Error('executor terminal requires a rejected 2xx settlement');
        } else if (row.reason === 'cancelled' || row.reason === 'timeout') {
          // The abort may race either a response or its executor; the sealed settlement is authoritative.
        } else throw new Error('terminal reason is not valid after a settled reservation');
      }
      if (row.reason === 'case-passed' && row.callNumber! < caseAuthority.scenario.minCalls) throw new Error('successful terminal precedes the authorized minimum call count');
      terminal.set(row.callId, index); openCallId = undefined;
      if (row.reason === 'continued') expectedCallNumber += 1;
      else if (row.reason === 'case-passed' || row.reason === 'diagnostic-observed') { expectedCaseIndex += 1; expectedCallNumber = 1; }
      else { expectedCaseIndex += 1; expectedCallNumber = 1; stopped = true; }
    }
  }
  for (const callId of reservations.keys()) if (!terminal.has(callId) || (attempted.has(callId) && !settled.has(callId))) throw new Error('reservation lacks a coherent terminal lifecycle');
  if (expectedCaseIndex !== evidence.orderedCases.length) throw new Error('evidence does not close every authorized case');
  const providerNumbers = new Map<string, number>();
  for (const reservation of reservations.values()) {
    const row = reservation.row; const providerNumber = (providerNumbers.get(row.providerId) ?? 0) + 1;
    if (row.providerCallNumber !== providerNumber || row.callId !== deriveCallId({ budgetId: evidence.identity.budgetId, caseId: row.caseId, providerId: row.providerId, callNumber: row.callNumber!, globalCallNumber: row.globalCallNumber!, providerCallNumber: row.providerCallNumber! })) throw new Error('reservation numbering or identity is not deterministic');
    providerNumbers.set(row.providerId, providerNumber);
  }
}

export interface FinalEvidenceV2Expectation { readonly identity: FinalEvidenceV2Serialized['identity']; readonly sourceRevision: FinalEvidenceV2Serialized['sourceRevision']; readonly globalCallCap: number; readonly providerCalls: readonly Pick<FinalEvidenceV2Serialized['providerCalls'][number], 'providerId' | 'callCap'>[]; readonly orderedCases: FinalEvidenceV2Serialized['orderedCases']; readonly caseGroups: readonly Readonly<{ readonly caseId: string; readonly groupId: string }>[]; }
export function parseFinalEvidenceV2(input: unknown, expected?: FinalEvidenceV2Expectation): FinalEvidenceV2Serialized {
  const evidence = FinalEvidenceV2Schema.parse(input);
  const { contentDigest: declared, ...body } = evidence;
  if (declared !== contentDigest('live-conformance-evidence.v3', body as unknown as JsonValue)) throw new Error('evidence content digest mismatch');
  assertSecretFreeArtifact(evidence as unknown as JsonValue);
  assertRows(evidence, expected);
  const rows = evidence.rows;
  const attempts = rows.filter(row => row.phase === 'attempted');
  if (evidence.accounting.calls.length !== attempts.length) throw new Error('accounting must cover every attempted call exactly once');
  const expectedAccounting = attempts.map((attempt, index) => {
    const call = evidence.accounting.calls[index]!;
    const authority = evidence.orderedCases.find(item => item.scenario.caseId === attempt.caseId)!;
    if (call.caseId !== attempt.caseId || call.callId !== attempt.callId) throw new Error('accounting call identity or order mismatch');
    const settled = rows.find(row => row.phase === 'settled' && row.callId === call.callId)!;
    if (settled.transport !== 'http-2xx' && (call.usage.status !== 'unavailable' || (settled.transport === 'http-non2xx' ? call.usage.reason !== 'http-error' : !['network', 'observation-aborted'].includes(call.usage.reason)))) throw new Error('accounting usage contradicts native transport');
    return accountNativeCallV3(authority, evidence.identity.compiledConfigurationDigest, call.callId, call.usage);
  });
  if (contentDigest('post-sdk.accounting.v3', evidence.accounting as unknown as JsonValue) !== contentDigest('post-sdk.accounting.v3', totalCallAccountingV3(expectedAccounting) as unknown as JsonValue)) throw new Error('accounting estimates or totals do not match bound quantities');
  const count = (phase: 'reserved' | 'attempted' | 'settled') => rows.filter((row) => row.phase === phase).length;
  if (evidence.reservedCalls !== count('reserved') || evidence.attemptedCalls !== count('attempted') || evidence.settledCalls !== count('settled')) throw new Error('evidence lifecycle aggregate mismatch');
  if (new Set(evidence.orderedCases.map((entry) => entry.scenario.caseId)).size !== evidence.orderedCases.length || new Set(evidence.providerCalls.map((entry) => entry.providerId)).size !== evidence.providerCalls.length) throw new Error('duplicate authorized evidence authority');
  if (evidence.reservedByCase.length !== evidence.orderedCases.length || evidence.reservedByCase.some((entry, index) => entry.caseId !== evidence.orderedCases[index]!.scenario.caseId)) throw new Error('case evidence does not match ordered authority');
  for (const entry of evidence.reservedByCase) for (const phase of ['reserved', 'attempted', 'settled'] as const) if (entry[`${phase}Calls`] !== rows.filter((row) => row.caseId === entry.caseId && row.phase === phase).length) throw new Error('case aggregate mismatch');
  for (const entry of evidence.providerCalls) for (const phase of ['reserved', 'attempted', 'settled'] as const) if (entry[`${phase}Calls`] !== rows.filter((row) => row.providerId === entry.providerId && row.phase === phase).length || entry.reservedCalls > entry.callCap) throw new Error('provider aggregate mismatch');
  if (evidence.reservedCalls > evidence.globalCallCap || evidence.providerCalls.reduce((sum, entry) => sum + entry.reservedCalls, 0) !== evidence.reservedCalls) throw new Error('global aggregate mismatch');
  const terminalRows = rows.filter((row) => row.phase === 'terminal');
  const coverage = evidence.adaptiveCoverage ?? [];
  const coveredCalls = new Set<string>();
  for (const receipt of coverage) {
    if (coveredCalls.has(receipt.callId)) throw new Error('adaptive coverage duplicates a call');
    coveredCalls.add(receipt.callId);
    const reservation = rows.find(row => row.phase === 'reserved' && row.callId === receipt.callId && row.caseId === receipt.caseId);
    const terminal = terminalRows.find(row => row.callId === receipt.callId && row.caseId === receipt.caseId);
    const authority = evidence.orderedCases.find(item => item.scenario.caseId === receipt.caseId);
    const kind = authority === undefined || reservation === undefined ? undefined : adaptiveCoverageCaseV2(authority, reservation.groupId);
    if (reservation === undefined || kind === undefined || terminal === undefined || terminal.transport !== 'http-2xx' || terminal.executor !== 'completed' || (terminal.reason !== 'continued' && terminal.reason !== 'case-passed') || !rows.some(row => row.phase === 'attempted' && row.callId === receipt.callId)) throw new Error('adaptive coverage requires its exact ordinary settled case/call');
    const value = validateAdaptiveCoverageObservationV2(receipt.observation);
    if (value.phase === 'selection' && coverage.some(item => item.caseId === receipt.caseId && item.observation.toolSelected && rows.some(row => row.phase === 'reserved' && row.callId === item.callId && row.callNumber! < reservation.callNumber!))) throw new Error('adaptive selection cannot replace captured tool turn');
    if ((kind === 'buffered') !== (value.phase === 'buffered')) throw new Error('adaptive coverage phase does not match case');
    if (value.phase === 'replay') {
      const previous = coverage.find(item => item.caseId === receipt.caseId && item.observation.phase === 'selection' && item.observation.toolSelected && rows.some(row => row.phase === 'reserved' && row.callId === item.callId && row.callNumber === reservation.callNumber! - 1));
      if (previous === undefined || previous.observation.reasoningPresent !== value.reasoningPresent || previous.observation.signedState !== value.signedState || value.signedReplay !== previous.observation.signedState || terminal.reason !== 'case-passed' || terminal.executor !== 'completed') throw new Error('adaptive replay coverage requires the exact captured tool turn and successful replay');
    } else if (value.phase === 'selection' && terminal.reason === 'case-passed') throw new Error('initial selection cannot qualify continuation replay');
  }
  for (const terminal of terminalRows) {
    const authority = evidence.orderedCases.find(item => item.scenario.caseId === terminal.caseId);
    if (authority !== undefined && adaptiveCoverageCaseV2(authority, terminal.groupId) !== undefined && (terminal.reason === 'continued' || terminal.reason === 'case-passed') && !coverage.some(receipt => receipt.callId === terminal.callId)) throw new Error('adaptive conformance pass requires explicit observed or unobserved coverage');
  }
  const [historyOnly] = evidence.orderedCases;
  const isHistoryDiagnostic = historyOnly !== undefined && evidence.orderedCases.length === 1 && evidence.globalCallCap === 1 && evidence.providerCalls.length === 1 && evidence.providerCalls[0]?.providerId === 'anthropic' && evidence.providerCalls[0]?.callCap === 1 && historyOnly.scenario.route.providerId === 'anthropic' && historyOnly.scenario.minCalls === 1 && historyOnly.scenario.maxCalls === 1 && historyOnly.scenario.caseId === 'post-sdk.anthropic.history-diagnostic.buffered.v2' && historyOnly.scenario.scenarioContractId === 'scenario.post-sdk.anthropic.history-diagnostic.buffered.v2' && historyOnly.executorContractId === 'executor.post-sdk.anthropic.history-diagnostic.buffered.v2';
  for (const row of terminalRows) if (isHistoryDiagnosticFailureKindV2(row.reason) && !isHistoryDiagnostic && !isCombinedAnthropicHistoryFailureAuthorityV2({ orderedCases: evidence.orderedCases, providerCaps: evidence.providerCalls, globalCallCap: evidence.globalCallCap, caseId: row.caseId, groupId: row.groupId })) throw new Error('history failure reason requires its exact diagnostic or combined history authority');
  if (terminalRows.some((row) => row.reason === 'diagnostic-observed') && !isHistoryDiagnostic && evidence.diagnostic === undefined) throw new Error('diagnostic terminal requires sealed diagnostic authority');
  if (isHistoryDiagnostic && terminalRows.some((row) => row.reason === 'case-passed')) throw new Error('history diagnostic must not accept ordinary case-passed terminal');
  const [onlyCase] = evidence.orderedCases;
  const isDiagnosticCase = onlyCase !== undefined && evidence.orderedCases.length === 1 && evidence.globalCallCap === 1 && evidence.providerCalls.length === 1 && evidence.providerCalls[0]?.callCap === 1 && onlyCase.scenario.caseId === 'post-sdk.anthropic.adaptive-diagnostic.initial.v5' && onlyCase.scenario.scenarioContractId === 'scenario.post-sdk.adaptive-diagnostic.initial.v5' && onlyCase.executorContractId === 'executor.post-sdk.adaptive-diagnostic.initial.v5' && onlyCase.scenario.minCalls === 1 && onlyCase.scenario.maxCalls === 1;
  if (evidence.diagnostic !== undefined) {
    const receipt = evidence.diagnostic;
    validateAdaptiveDiagnosticObservationV2(receipt.observation);
    if (!isDiagnosticCase || onlyCase.scenario.caseId !== receipt.caseId || !rows.some((row) => row.phase === 'reserved' && row.caseId === receipt.caseId && row.callId === receipt.callId) || !rows.some((row) => row.phase === 'attempted' && row.callId === receipt.callId) || !rows.some((row) => row.phase === 'settled' && row.callId === receipt.callId)) throw new Error('diagnostic receipt does not bind its sealed one-call lifecycle');
    if (evidence.reason === 'diagnostic-observed' && evidence.status !== 'diagnostic-completed') throw new Error('diagnostic receipt outcome is incoherent');
  }
  if (isDiagnosticCase) {
    const terminal = terminalRows.find((row) => row.caseId === onlyCase.scenario.caseId);
    if (terminal?.reason === 'case-passed') throw new Error('diagnostic case cannot be reported as an ordinary pass');
    if (terminal?.reason === 'diagnostic-observed' && (evidence.diagnostic === undefined || !isSuccessfulAdaptiveDiagnosticObservationV2(evidence.diagnostic.observation))) throw new Error('diagnostic completion requires a successful sealed observation');
    if (evidence.status === 'diagnostic-completed' && terminal?.reason !== 'diagnostic-observed') throw new Error('diagnostic-completed status requires the diagnostic terminal');
  }
  const allCasesPassed = evidence.orderedCases.every((authority) => terminalRows.some((row) => row.caseId === authority.scenario.caseId && row.reason === 'case-passed'));
  const origin = terminalRows.find((row) => row.reason !== 'case-passed' && row.reason !== 'continued' && row.reason !== 'not-run-stop-first')?.reason;
  if (allCasesPassed !== (origin === undefined)) throw new Error('evidence contains contradictory pass and stop origins');
  const finalReason = origin ?? 'case-passed';
  const expectedStatus = (evidence.diagnostic !== undefined || isHistoryDiagnostic) && finalReason === 'diagnostic-observed' ? 'diagnostic-completed' : allCasesPassed ? 'passed' : finalReason === 'cancelled' ? 'cancelled' : (finalReason === 'missing-credential' || finalReason === 'provider-call-cap-exhausted' || finalReason === 'global-call-cap-exhausted') ? 'blocked' : 'failed';
  if (evidence.status !== expectedStatus || evidence.reason !== finalReason) throw new Error('evidence status and lifecycle origin are incoherent');
  if (expected !== undefined && JSON.stringify({ identity: evidence.identity, sourceRevision: evidence.sourceRevision, globalCallCap: evidence.globalCallCap, providerCalls: evidence.providerCalls.map(({ providerId, callCap }) => ({ providerId, callCap })), orderedCases: evidence.orderedCases }) !== JSON.stringify({ identity: expected.identity, sourceRevision: expected.sourceRevision, globalCallCap: expected.globalCallCap, providerCalls: expected.providerCalls, orderedCases: expected.orderedCases })) throw new Error('evidence does not match independently supplied v2 authority');
  return evidence;
}

export function createFinalEvidenceV2Serialized(input: z.input<typeof Body>): FinalEvidenceV2Serialized {
  const body = Body.parse(input);
  return parseFinalEvidenceV2({ ...body, contentDigest: contentDigest('live-conformance-evidence.v3', body as unknown as JsonValue) });
}
