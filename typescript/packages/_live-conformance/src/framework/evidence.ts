import { link, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  assertSecretFreeArtifact,
  canonicalJson,
  contentDigest,
  deterministicJson,
  ProviderIdSchema,
  type JsonValue,
} from '@tokedex/provider-configuration';
import * as z from 'zod';
import { deriveCallId } from './call-budget.js';
import { isControllerIssuedEvidenceReport } from './controller.js';
import { deepFreeze } from './deep-freeze.js';
import {
  ContentDigestSchema,
  FrameworkIdSchema,
  ScenarioCaseAuthoritySchema,
  SourceRevisionSchema,
} from './types.js';

export const EvidenceReasonCodeSchema = z.enum([
  'all-cases-passed',
  'case-passed',
  'assertion-failed',
  'case-not-implemented',
  'precondition-failed',
  'scenario-in-progress',
  'executor-invalid-observation',
  'executor-rejected',
  'executor-missing',
  'global-call-cap-exhausted',
  'provider-call-cap-exhausted',
  'max-calls-without-pass',
  'passed-before-min-calls',
  'cancelled-before-reservation',
  'cancelled-before-invocation',
  'cancelled-during-invocation',
  'not-run-stop-first',
]);

const EvidenceStatusSchema = z.enum(['passed', 'failed', 'blocked', 'cancelled']);

const CallEvidenceSchema = z.strictObject({
  callNumber: z.number().int().positive().max(16),
  callId: FrameworkIdSchema,
  globalCallNumber: z.number().int().positive().max(1_000_000),
  providerCallNumber: z.number().int().positive().max(1_000_000),
  status: z.enum(['passed', 'continued', 'failed', 'cancelled']),
  reasonCode: EvidenceReasonCodeSchema,
});

const CaseEvidenceSchema = z.strictObject({
  authority: ScenarioCaseAuthoritySchema,
  status: EvidenceStatusSchema,
  reasonCode: EvidenceReasonCodeSchema,
  calls: z.array(CallEvidenceSchema),
});

const EvidencePreflightInputSchema = z.strictObject({
  schemaVersion: z.literal('live-conformance-evidence.v1'),
  evidenceId: FrameworkIdSchema,
  evidenceDestinationId: FrameworkIdSchema,
  runId: FrameworkIdSchema,
  authorizationId: FrameworkIdSchema,
  authorizationDigest: ContentDigestSchema,
  planDigest: ContentDigestSchema,
  manifestDigest: ContentDigestSchema,
  scenarioContractRegistryDigest: ContentDigestSchema,
  source: z.strictObject({
    reviewedSourceDigest: ContentDigestSchema,
    compiledConfigurationRevision: ContentDigestSchema,
    compiledConfigurationDigest: ContentDigestSchema,
  }),
  sourceRevision: SourceRevisionSchema,
  budgetId: FrameworkIdSchema,
  globalCallCap: z.number().int().positive().max(1_000_000),
  providerCaps: z.array(z.strictObject({
    providerId: ProviderIdSchema,
    callCap: z.number().int().positive().max(1_000_000),
  })).min(1),
  orderedCases: z.array(ScenarioCaseAuthoritySchema).min(1),
  recordedAt: z.string().datetime({ offset: true }),
});

export type EvidencePreflightInput = z.infer<typeof EvidencePreflightInputSchema>;

const EvidenceReportBodyBaseSchema = z.strictObject({
  schemaVersion: z.literal('live-conformance-evidence.v1'),
  evidenceId: FrameworkIdSchema,
  evidenceDestinationId: FrameworkIdSchema,
  runId: FrameworkIdSchema,
  authorizationId: FrameworkIdSchema,
  authorizationDigest: ContentDigestSchema,
  planDigest: ContentDigestSchema,
  manifestDigest: ContentDigestSchema,
  scenarioContractRegistryDigest: ContentDigestSchema,
  source: z.strictObject({
    reviewedSourceDigest: ContentDigestSchema,
    compiledConfigurationRevision: ContentDigestSchema,
    compiledConfigurationDigest: ContentDigestSchema,
  }),
  sourceRevision: SourceRevisionSchema,
  budgetId: FrameworkIdSchema,
  globalCallCap: z.number().int().positive().max(1_000_000),
  reservedCalls: z.number().int().nonnegative().max(1_000_000),
  providerCalls: z.array(z.strictObject({
    providerId: ProviderIdSchema,
    callCap: z.number().int().positive().max(1_000_000),
    reservedCalls: z.number().int().nonnegative().max(1_000_000),
  })).min(1),
  status: EvidenceStatusSchema,
  reasonCode: EvidenceReasonCodeSchema,
  recordedAt: z.string().datetime({ offset: true }),
  cases: z.array(CaseEvidenceSchema).min(1),
});

type EvidenceReportBodyBase = z.infer<typeof EvidenceReportBodyBaseSchema>;

function validateEvidenceSemantics(report: EvidenceReportBodyBase, issue: (message: string) => void): void {
  const providerIds = report.providerCalls.map((entry) => entry.providerId);
  if (new Set(providerIds).size !== providerIds.length) {
    issue('Duplicate provider call evidence');
  }
  if (report.reservedCalls > report.globalCallCap) {
    issue('Global reserved calls exceed cap');
  }
  if (report.providerCalls.some((entry) => entry.reservedCalls > entry.callCap)) {
    issue('Provider reserved calls exceed cap');
  }
  if (report.providerCalls.reduce((sum, entry) => sum + entry.reservedCalls, 0) !== report.reservedCalls) {
    issue('Provider and global reserved calls disagree');
  }
  if (report.cases.reduce((sum, entry) => sum + entry.calls.length, 0) !== report.reservedCalls) {
    issue('Case and global reserved calls disagree');
  }
  const caseIds = report.cases.map((entry) => entry.authority.scenario.caseId);
  if (new Set(caseIds).size !== caseIds.length) issue('Duplicate case evidence');
  const caseProviderOrder = [...new Set(
    report.cases.map((entry) => entry.authority.scenario.route.providerId),
  )];
  if (
    providerIds.length !== caseProviderOrder.length ||
    providerIds.some((providerId, index) => providerId !== caseProviderOrder[index])
  ) {
    issue('Provider evidence does not exactly match ordered-case providers');
  }
  const allCallIds = report.cases.flatMap((entry) => entry.calls.map((call) => call.callId));
  if (new Set(allCallIds).size !== allCallIds.length) issue('Duplicate call evidence ID');

  let expectedGlobalCallNumber = 1;
  const expectedProviderCallNumbers = new Map<string, number>();
  for (const scenario of report.cases) {
    const authority = scenario.authority;
    const caseDefinition = authority.scenario;
    const providerId = caseDefinition.route.providerId;
    if (!providerIds.includes(providerId)) {
      issue('Case provider lacks cap evidence');
    }
    if (
      caseDefinition.minCalls > caseDefinition.maxCalls ||
      scenario.calls.length > caseDefinition.maxCalls
    ) {
      issue('Case call evidence violates declared bounds');
    }
    if (scenario.status === 'passed' && scenario.calls.length < caseDefinition.minCalls) {
      issue('Passing case lacks its minimum calls');
    }
    if (scenario.calls.some((call, index) => call.callNumber !== index + 1)) {
      issue('Case call evidence is not contiguous');
    }
    for (const call of scenario.calls) {
      const expectedProviderCallNumber = (expectedProviderCallNumbers.get(providerId) ?? 0) + 1;
      if (call.globalCallNumber !== expectedGlobalCallNumber) issue('Global call evidence is not contiguous');
      if (call.providerCallNumber !== expectedProviderCallNumber) issue('Provider call evidence is not contiguous');
      if (call.callId !== deriveCallId({
        budgetId: report.budgetId,
        caseId: caseDefinition.caseId,
        providerId,
        callNumber: call.callNumber,
        globalCallNumber: call.globalCallNumber,
        providerCallNumber: call.providerCallNumber,
      })) {
        issue('Call evidence identity does not match its case and provider ownership');
      }
      expectedGlobalCallNumber += 1;
      expectedProviderCallNumbers.set(providerId, expectedProviderCallNumber);
    }
    const precedingCalls = scenario.calls.slice(0, -1);
    if (precedingCalls.some((call) => call.status !== 'continued' || call.reasonCode !== 'scenario-in-progress')) {
      issue('Non-terminal case calls are not closed continuations');
    }
    const lastCall = scenario.calls.at(-1);
    if (scenario.status === 'passed') {
      if (
        scenario.reasonCode !== 'case-passed' ||
        lastCall?.status !== 'passed' ||
        lastCall.reasonCode !== 'case-passed'
      ) issue('Passing case lifecycle is incoherent');
    } else if (scenario.status === 'failed') {
      if (scenario.reasonCode === 'executor-missing') {
        if (scenario.calls.length !== 0) issue('Missing executor case has call evidence');
      } else if (scenario.reasonCode === 'passed-before-min-calls') {
        if (
          scenario.calls.length >= caseDefinition.minCalls ||
          lastCall?.status !== 'passed' ||
          lastCall.reasonCode !== 'case-passed'
        ) issue('Early-pass case lifecycle is incoherent');
      } else if (scenario.reasonCode === 'max-calls-without-pass') {
        if (
          scenario.calls.length !== caseDefinition.maxCalls ||
          scenario.calls.some((call) => call.status !== 'continued' || call.reasonCode !== 'scenario-in-progress')
        ) issue('Maximum-call case lifecycle is incoherent');
      } else if (
        !['assertion-failed', 'case-not-implemented', 'precondition-failed',
          'executor-invalid-observation', 'executor-rejected'].includes(scenario.reasonCode) ||
        lastCall?.status !== 'failed' ||
        lastCall.reasonCode !== scenario.reasonCode
      ) {
        issue('Failed case lifecycle is incoherent');
      }
    } else if (scenario.status === 'blocked') {
      if (scenario.reasonCode === 'not-run-stop-first') {
        if (scenario.calls.length !== 0) issue('Stop-first case contains calls');
      } else if (
        !['global-call-cap-exhausted', 'provider-call-cap-exhausted'].includes(scenario.reasonCode) ||
        scenario.calls.some((call) => call.status !== 'continued' || call.reasonCode !== 'scenario-in-progress')
      ) {
        issue('Blocked case lifecycle is incoherent');
      }
      if (
        scenario.reasonCode !== 'not-run-stop-first' &&
        scenario.calls.length >= caseDefinition.maxCalls
      ) {
        issue('Cap exhaustion cannot occur after all case calls are consumed');
      }
      if (
        scenario.reasonCode === 'global-call-cap-exhausted' &&
        report.reservedCalls !== report.globalCallCap
      ) {
        issue('Global call cap exhaustion is not factually supported');
      }
      if (scenario.reasonCode === 'global-call-cap-exhausted') {
        const provider = report.providerCalls.find((entry) => entry.providerId === providerId);
        if (provider === undefined || provider.reservedCalls >= provider.callCap) {
          issue('Global call cap exhaustion violates provider-first precedence');
        }
      }
      if (scenario.reasonCode === 'provider-call-cap-exhausted') {
        const provider = report.providerCalls.find((entry) => entry.providerId === providerId);
        if (provider === undefined || provider.reservedCalls !== provider.callCap) {
          issue('Provider call cap exhaustion is not factually supported');
        }
      }
    } else if (scenario.status === 'cancelled') {
      if (scenario.reasonCode === 'cancelled-before-reservation') {
        if (scenario.calls.some((call) => call.status !== 'continued' || call.reasonCode !== 'scenario-in-progress')) {
          issue('Pre-reservation cancellation lifecycle is incoherent');
        }
      } else if (
        !['cancelled-before-invocation', 'cancelled-during-invocation'].includes(scenario.reasonCode) ||
        lastCall?.status !== 'cancelled' ||
        lastCall.reasonCode !== scenario.reasonCode
      ) {
        issue('Cancelled case lifecycle is incoherent');
      }
    }
  }

  for (const provider of report.providerCalls) {
    const providerCases = report.cases.filter(
      (scenario) => scenario.authority.scenario.route.providerId === provider.providerId,
    );
    const caseCallCount = providerCases
      .reduce((sum, scenario) => sum + scenario.calls.length, 0);
    if (provider.reservedCalls !== caseCallCount) issue('Provider and case reserved calls disagree');
    const minimum = providerCases.reduce((sum, scenario) => sum + scenario.authority.scenario.minCalls, 0);
    const maximum = providerCases.reduce((sum, scenario) => sum + scenario.authority.scenario.maxCalls, 0);
    if (provider.callCap < minimum || provider.callCap > maximum) {
      issue('Provider call cap is outside its ordered-case bounds');
    }
  }
  const minimumCalls = report.cases.reduce(
    (sum, scenario) => sum + scenario.authority.scenario.minCalls,
    0,
  );
  const maximumCalls = report.cases.reduce(
    (sum, scenario) => sum + scenario.authority.scenario.maxCalls,
    0,
  );
  const providerCapTotal = report.providerCalls.reduce((sum, provider) => sum + provider.callCap, 0);
  if (
    report.globalCallCap < minimumCalls ||
    report.globalCallCap > maximumCalls ||
    report.globalCallCap > providerCapTotal
  ) {
    issue('Global call cap is outside its ordered-case or provider-cap bounds');
  }

  const firstNonPassIndex = report.cases.findIndex((scenario) => scenario.status !== 'passed');
  if (firstNonPassIndex === -1) {
    if (report.status !== 'passed' || report.reasonCode !== 'all-cases-passed') {
      issue('All-pass report status is incoherent');
    }
  } else {
    const firstNonPass = report.cases[firstNonPassIndex]!;
    if (firstNonPass.reasonCode === 'not-run-stop-first') {
      issue('Stop-first suffix lacks an originating non-pass case');
    }
    if (report.status !== firstNonPass.status || report.reasonCode !== firstNonPass.reasonCode) {
      issue('Report status does not match its first non-pass case');
    }
    for (const stopped of report.cases.slice(firstNonPassIndex + 1)) {
      if (stopped.status !== 'blocked' || stopped.reasonCode !== 'not-run-stop-first' || stopped.calls.length !== 0) {
        issue('Cases after the first non-pass do not form a stop-first suffix');
      }
    }
  }

  const expectedAuthorizationDigest = contentDigest('live-conformance-run-authorization.v1', {
    schemaVersion: 'live-conformance-run-authorization.v1',
    authorizationId: report.authorizationId,
    planDigest: report.planDigest,
    manifestDigest: report.manifestDigest,
    scenarioContractRegistryDigest: report.scenarioContractRegistryDigest,
    source: report.source,
    sourceRevision: report.sourceRevision,
    orderedCases: report.cases.map((scenario) => scenario.authority),
    providerCaps: report.providerCalls.map((provider) => ({
      providerId: provider.providerId,
      callCap: provider.callCap,
    })),
    globalCallCap: report.globalCallCap,
    runId: report.runId,
    evidenceId: report.evidenceId,
    evidenceDestinationId: report.evidenceDestinationId,
  });
  if (report.authorizationDigest !== expectedAuthorizationDigest) {
    issue('Evidence fields do not match the authorization digest');
  }
}

const EvidenceReportBodySchema = EvidenceReportBodyBaseSchema.superRefine((report, context) => {
  validateEvidenceSemantics(report, (message) => context.addIssue({ code: 'custom', message }));
});

export const EvidenceReportSchema = EvidenceReportBodyBaseSchema.extend({
  contentDigest: ContentDigestSchema,
}).superRefine((report, context) => {
  validateEvidenceSemantics(report, (message) => context.addIssue({ code: 'custom', message }));
});

export type EvidenceReasonCode = z.infer<typeof EvidenceReasonCodeSchema>;
export type EvidenceStatus = z.infer<typeof EvidenceStatusSchema>;
export type CallEvidence = z.infer<typeof CallEvidenceSchema>;
export type CaseEvidence = z.infer<typeof CaseEvidenceSchema>;
export type EvidenceReportBody = z.infer<typeof EvidenceReportBodySchema>;
export type EvidenceReport = z.infer<typeof EvidenceReportSchema>;

const forbiddenEvidenceKeys = new Set([
  'body',
  'rawbody',
  'text',
  'rawtext',
  'header',
  'headers',
  'url',
  'uri',
  'origin',
  'error',
  'errors',
  'message',
  'stack',
  'cause',
  'credential',
  'credentialid',
  'credentialidentifier',
  'credentialresolverref',
  'token',
  'request',
  'response',
]);

function assertSafeEvidenceValue(value: JsonValue, path = '$'): void {
  if (typeof value === 'string') {
    if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) throw new Error(`Evidence URL rejected at ${path}`);
    if (/^(?:bearer|basic)\s+/iu.test(value)) throw new Error(`Evidence authorization value rejected at ${path}`);
    if (/^[A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|CREDENTIAL)[A-Z0-9_]*$/u.test(value)) {
      throw new Error(`Evidence credential identifier rejected at ${path}`);
    }
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertSafeEvidenceValue(entry, `${path}[${String(index)}]`));
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.replaceAll(/[^a-z0-9]/giu, '').toLowerCase();
    if (forbiddenEvidenceKeys.has(normalized)) throw new Error(`Forbidden evidence field at ${path}.${key}`);
    assertSafeEvidenceValue(child, `${path}.${key}`);
  }
}

export function validateEvidencePreflightInput(input: unknown): EvidencePreflightInput {
  const parsed = EvidencePreflightInputSchema.parse(input);
  assertSafeEvidenceValue(parsed as unknown as JsonValue);
  assertSecretFreeArtifact(parsed as unknown as JsonValue);
  return deepFreeze(parsed);
}

export function parseEvidenceReport(input: unknown): EvidenceReport {
  const report = EvidenceReportSchema.parse(input);
  const { contentDigest: declaredDigest, ...body } = report;
  const expectedDigest = contentDigest('live-conformance-evidence.v1', body as unknown as JsonValue);
  if (declaredDigest !== expectedDigest) throw new Error('Evidence content digest mismatch');
  assertSafeEvidenceValue(report as unknown as JsonValue);
  assertSecretFreeArtifact(report as unknown as JsonValue);
  return deepFreeze(report);
}

export function createEvidenceReport(input: EvidenceReportBody): EvidenceReport {
  const body = EvidenceReportBodySchema.parse(input);
  return parseEvidenceReport({
    ...body,
    contentDigest: contentDigest('live-conformance-evidence.v1', body as unknown as JsonValue),
  });
}

export function serializeEvidence(reportInput: unknown): string {
  const report = parseEvidenceReport(reportInput);
  return deterministicJson(report as unknown as JsonValue);
}

export function evidenceReportsComparable(leftInput: unknown, rightInput: unknown): boolean {
  const comparisonIdentity = (input: unknown): JsonValue => {
    const report = parseEvidenceReport(input);
    return {
      schemaVersion: report.schemaVersion,
      manifestDigest: report.manifestDigest,
      scenarioContractRegistryDigest: report.scenarioContractRegistryDigest,
      planDigest: report.planDigest,
      source: report.source,
      sourceRepository: {
        kind: report.sourceRevision.kind,
        repositoryId: report.sourceRevision.repositoryId,
        objectFormat: report.sourceRevision.objectFormat,
        checkoutState: report.sourceRevision.checkoutState,
      },
      orderedCases: report.cases.map((scenario) => scenario.authority),
      providerCaps: report.providerCalls.map((provider) => ({
        providerId: provider.providerId,
        callCap: provider.callCap,
      })),
      globalCallCap: report.globalCallCap,
    };
  };
  return canonicalJson(comparisonIdentity(leftInput)) === canonicalJson(comparisonIdentity(rightInput));
}

export function evidenceFilename(evidenceIdInput: string): string {
  const evidenceId = FrameworkIdSchema.parse(evidenceIdInput);
  const digest = contentDigest('live-conformance-evidence-filename.v1', { evidenceId });
  return `evidence-${digest.slice('sha256:'.length)}.json`;
}

let stagingSequence = 0;

export async function persistEvidenceCreateOnly(input: {
  readonly destination: {
    readonly evidenceDestinationId: string;
    readonly directoryPath: string;
  };
  readonly evidenceId: string;
  readonly report: EvidenceReport;
}): Promise<string> {
  const reportInput = input.report;
  const evidenceIdInput = input.evidenceId;
  const destinationInput = input.destination;
  const evidenceDestinationIdInput = destinationInput.evidenceDestinationId;
  const directoryPathInput = destinationInput.directoryPath;
  if (!isControllerIssuedEvidenceReport(reportInput)) {
    throw new Error('Controller-issued evidence capability required');
  }
  const evidenceId = FrameworkIdSchema.parse(evidenceIdInput);
  const destinationId = FrameworkIdSchema.parse(evidenceDestinationIdInput);
  const directoryPath = z.string().min(1).parse(directoryPathInput);
  const report = parseEvidenceReport(reportInput);
  if (evidenceId !== report.evidenceId) throw new Error('Evidence identity mismatch');
  if (destinationId !== report.evidenceDestinationId) throw new Error('Evidence destination mismatch');
  const filePath = join(directoryPath, evidenceFilename(evidenceId));
  const serializedReport = serializeEvidence(report);
  const stagingPath = `${filePath}.${Date.now().toString(36)}-${(stagingSequence++).toString(36)}.staging`;
  const handle = await open(stagingPath, 'wx', 0o600);
  try {
    await handle.writeFile(serializedReport, { encoding: 'utf8' });
    await handle.sync();
    await handle.close();
    // link() fails with EEXIST if the final path exists, so create-only
    // semantics hold and the final path never holds a partial write.
    await link(stagingPath, filePath);
  } catch (error) {
    await handle.close();
    await unlink(stagingPath);
    throw error;
  }
  await unlink(stagingPath);
  const directoryHandle = await open(directoryPath, 'r');
  try {
    await directoryHandle.sync();
  } finally {
    await directoryHandle.close();
  }
  return filePath;
}
