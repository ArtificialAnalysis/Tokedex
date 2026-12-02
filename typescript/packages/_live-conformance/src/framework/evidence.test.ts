import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { contentDigest, type JsonValue } from '@tokedex/provider-configuration';
import { runConformance } from './controller.js';
import {
  createEvidenceReport,
  evidenceFilename,
  evidenceReportsComparable,
  parseEvidenceReport,
  persistEvidenceCreateOnly,
  type EvidenceReport,
} from './evidence.js';
import { FakeScenarioExecutor } from './testing/fake-executor.js';
import { authorizationForPlan, syntheticHarness } from './testing/harness.js';

function fakeRegistry(
  handlers: ConstructorParameters<typeof FakeScenarioExecutor>[0],
) {
  return new FakeScenarioExecutor(handlers).registry;
}

function resealReport(report: EvidenceReport, overrides: Readonly<Record<string, unknown>>): unknown {
  const { contentDigest: _ignored, ...body } = report;
  const changed = { ...body, ...overrides };
  return {
    ...changed,
    contentDigest: contentDigest('live-conformance-evidence.v1', changed as unknown as JsonValue),
  };
}

async function passedReport(): Promise<EvidenceReport> {
  const harness = syntheticHarness({ caseCount: 1 });
  return runConformance({
    plan: harness.plan,
    authorization: harness.authorization,
    budget: harness.budget,
    runIdentity: {
      runId: harness.authorization.runId,
      evidenceId: harness.authorization.evidenceId,
      evidenceDestinationId: harness.authorization.evidenceDestinationId,
      sourceRevision: harness.authorization.sourceRevision,
    },
    executorRegistry: fakeRegistry({ 'alpha-bounded': () => ({ status: 'passed' }) }),
    signal: new AbortController().signal,
    clock: { now: () => '2026-09-01T00:00:00.000Z' },
  });
}

test('evidence schema rejects unknown/raw payload, URL, error, and credential material', async () => {
  const report = await passedReport();
  for (const [field, value] of [
    ['rawBody', { unsafe: true }],
    ['rawText', 'unsafe'],
    ['headers', { authorization: 'unsafe' }],
    ['url', 'https://destination.invalid'],
    ['error', { message: 'unsafe' }],
    ['credentialIdentifier', 'SYNTHETIC_API_KEY'],
  ] as const) {
    assert.throws(() => parseEvidenceReport({ ...report, [field]: value }), field);
  }
  assert.throws(() => parseEvidenceReport({ ...report, authorizationId: 'https://destination.invalid' }));
  assert.throws(() => parseEvidenceReport({ ...report, evidenceId: 'SYNTHETIC_API_KEY' }));
  assert.throws(() => parseEvidenceReport({
    ...report,
    cases: [{ ...report.cases[0]!, rawText: 'unsafe' }],
  }));
  assert.throws(() => parseEvidenceReport({ ...report, reservedCalls: report.reservedCalls + 1 }));
  assert.throws(() => parseEvidenceReport({
    ...report,
    providerCalls: report.providerCalls.map((entry) => ({ ...entry, reservedCalls: entry.callCap + 1 })),
  }));
});

test('evidence rejects re-sealed attribution, ownership, status, source, and secret forgeries', async () => {
  const twoProviderHarness = syntheticHarness({
    callsByCase: [
      { minCalls: 2, maxCalls: 2 },
      { minCalls: 1, maxCalls: 1 },
    ],
  });
  const report = await runConformance({
    plan: twoProviderHarness.plan,
    authorization: twoProviderHarness.authorization,
    budget: twoProviderHarness.budget,
    runIdentity: {
      runId: twoProviderHarness.authorization.runId,
      evidenceId: twoProviderHarness.authorization.evidenceId,
      evidenceDestinationId: twoProviderHarness.authorization.evidenceDestinationId,
      sourceRevision: twoProviderHarness.authorization.sourceRevision,
    },
    executorRegistry: fakeRegistry({
      'alpha-bounded': (request) => request.callNumber === 1
        ? { status: 'continue', reasonCode: 'scenario-in-progress' }
        : { status: 'passed' },
      'beta-bounded': () => ({ status: 'passed' }),
    }),
    signal: new AbortController().signal,
    clock: { now: () => '2026-09-01T00:00:00.000Z' },
  });

  assert.throws(() => parseEvidenceReport(resealReport(report, {
    providerCalls: [
      { ...report.providerCalls[0]!, reservedCalls: 1 },
      { ...report.providerCalls[1]!, reservedCalls: 2 },
    ],
  })), /Provider and case reserved calls disagree/u);

  const failedFirstCase = {
    ...report.cases[0]!,
    status: 'failed' as const,
    reasonCode: 'assertion-failed' as const,
    calls: report.cases[0]!.calls.map((call, index, calls) => index === calls.length - 1
      ? { ...call, status: 'failed' as const, reasonCode: 'assertion-failed' as const }
      : call),
  };
  assert.throws(() => parseEvidenceReport(resealReport(report, {
    cases: [failedFirstCase, report.cases[1]!],
  })), /Report status does not match its first non-pass case|stop-first suffix/u);

  const forgedCall = {
    ...report.cases[0]!.calls[0]!,
    providerCallNumber: 2,
    callId: report.cases[1]!.calls[0]!.callId,
  };
  assert.throws(() => parseEvidenceReport(resealReport(report, {
    cases: [
      { ...report.cases[0]!, calls: [forgedCall, ...report.cases[0]!.calls.slice(1)] },
      report.cases[1]!,
    ],
  })), /Duplicate call evidence ID|Provider call evidence is not contiguous|ownership/u);

  assert.throws(() => parseEvidenceReport(resealReport(report, {
    source: {
      ...report.source,
      reviewedSourceDigest: contentDigest('forged-reviewed-source', { forged: true }),
    },
  })), /authorization digest/u);

  for (const [label, authority] of [
    ['predicate-order', {
      ...report.cases[0]!.authority,
      evidencePredicateIds: [...report.cases[0]!.authority.evidencePredicateIds].reverse(),
    }],
    ['scenario-revision', {
      ...report.cases[0]!.authority,
      scenario: {
        ...report.cases[0]!.authority.scenario,
        scenarioRevision: contentDigest('forged-scenario-revision', { forged: true }),
      },
    }],
    ['scenario-digest', {
      ...report.cases[0]!.authority,
      scenarioContractDigest: contentDigest('forged-scenario-digest', { forged: true }),
    }],
    ['implementation-closure', {
      ...report.cases[0]!.authority,
      implementationClosureDigest: contentDigest('forged-implementation-closure', { forged: true }),
    }],
  ] as const) {
    assert.throws(() => parseEvidenceReport(resealReport(report, {
      cases: [{ ...report.cases[0]!, authority }, ...report.cases.slice(1)],
    })), /authorization digest/u, label);
  }

  const clean = syntheticHarness({ caseCount: 1 });
  assert.throws(() => authorizationForPlan(clean.plan, {
    evidenceId: 'sk-proj-abcdefghijklmnop',
  }), /Secret-like value/u);
  assert.equal(clean.budget.reservedCalls, 0);
});

test('comparability ignores only Git object identity and outcomes while binding measurement authority', async () => {
  const firstHarness = syntheticHarness({ minCalls: 1, maxCalls: 2, globalCallCap: 4 });
  const secondHarness = syntheticHarness({
    minCalls: 1,
    maxCalls: 2,
    globalCallCap: 4,
    sourceRevision: {
      ...firstHarness.authorization.sourceRevision,
      commitOid: '3'.repeat(40),
      treeOid: '4'.repeat(40),
    },
  });
  const first = await runConformance({
    plan: firstHarness.plan,
    authorization: firstHarness.authorization,
    budget: firstHarness.budget,
    runIdentity: {
      runId: firstHarness.authorization.runId,
      evidenceId: firstHarness.authorization.evidenceId,
      evidenceDestinationId: firstHarness.authorization.evidenceDestinationId,
      sourceRevision: firstHarness.authorization.sourceRevision,
    },
    executorRegistry: fakeRegistry({
      'alpha-bounded': () => ({ status: 'passed' }),
      'beta-bounded': () => ({ status: 'passed' }),
    }),
    signal: new AbortController().signal,
    clock: { now: () => '2026-09-01T00:00:00.000Z' },
  });
  const second = await runConformance({
    plan: secondHarness.plan,
    authorization: secondHarness.authorization,
    budget: secondHarness.budget,
    runIdentity: {
      runId: secondHarness.authorization.runId,
      evidenceId: secondHarness.authorization.evidenceId,
      evidenceDestinationId: secondHarness.authorization.evidenceDestinationId,
      sourceRevision: secondHarness.authorization.sourceRevision,
    },
    executorRegistry: fakeRegistry({
      'alpha-bounded': () => ({ status: 'failed', reasonCode: 'assertion-failed' }),
      'beta-bounded': () => ({ status: 'passed' }),
    }),
    signal: new AbortController().signal,
    clock: { now: () => '2026-09-02T00:00:00.000Z' },
  });
  assert.equal(evidenceReportsComparable(first, second), true);

  const changedCapsHarness = syntheticHarness({
    minCalls: 1,
    maxCalls: 2,
    providerCaps: [
      { providerId: 'provider-alpha', callCap: 1 },
      { providerId: 'provider-beta', callCap: 2 },
    ],
    globalCallCap: 3,
  });
  const changedCaps = await runConformance({
    plan: changedCapsHarness.plan,
    authorization: changedCapsHarness.authorization,
    budget: changedCapsHarness.budget,
    runIdentity: {
      runId: changedCapsHarness.authorization.runId,
      evidenceId: changedCapsHarness.authorization.evidenceId,
      evidenceDestinationId: changedCapsHarness.authorization.evidenceDestinationId,
      sourceRevision: changedCapsHarness.authorization.sourceRevision,
    },
    executorRegistry: fakeRegistry({
      'alpha-bounded': () => ({ status: 'passed' }),
      'beta-bounded': () => ({ status: 'passed' }),
    }),
    signal: new AbortController().signal,
    clock: { now: () => '2026-09-01T00:00:00.000Z' },
  });
  assert.equal(evidenceReportsComparable(first, changedCaps), false);

  const changedRepository = parseEvidenceReport(resealReport(second, {
    sourceRevision: {
      ...second.sourceRevision,
      repositoryId: 'different/repository',
    },
    authorizationDigest: contentDigest('live-conformance-run-authorization.v1', {
      schemaVersion: 'live-conformance-run-authorization.v1',
      authorizationId: second.authorizationId,
      planDigest: second.planDigest,
      manifestDigest: second.manifestDigest,
      scenarioContractRegistryDigest: second.scenarioContractRegistryDigest,
      source: second.source,
      sourceRevision: { ...second.sourceRevision, repositoryId: 'different/repository' },
      orderedCases: second.cases.map((scenario) => scenario.authority),
      providerCaps: second.providerCalls.map(({ providerId, callCap }) => ({ providerId, callCap })),
      globalCallCap: second.globalCallCap,
      runId: second.runId,
      evidenceId: second.evidenceId,
      evidenceDestinationId: second.evidenceDestinationId,
    }),
  }));
  assert.equal(evidenceReportsComparable(first, changedRepository), false);
});

test('evidence requires factual cap exhaustion and rejects reason swaps in both directions', async () => {
  const providerHarness = syntheticHarness({
    minCalls: 1,
    maxCalls: 2,
    providerCaps: [
      { providerId: 'provider-alpha', callCap: 1 },
      { providerId: 'provider-beta', callCap: 1 },
    ],
    globalCallCap: 2,
  });
  const providerReport = await runConformance({
    plan: providerHarness.plan,
    authorization: providerHarness.authorization,
    budget: providerHarness.budget,
    runIdentity: {
      runId: providerHarness.authorization.runId,
      evidenceId: providerHarness.authorization.evidenceId,
      evidenceDestinationId: providerHarness.authorization.evidenceDestinationId,
      sourceRevision: providerHarness.authorization.sourceRevision,
    },
    executorRegistry: fakeRegistry({
      'alpha-bounded': () => ({ status: 'continue', reasonCode: 'scenario-in-progress' }),
      'beta-bounded': () => ({ status: 'passed' }),
    }),
    signal: new AbortController().signal,
    clock: { now: () => '2026-09-01T00:00:00.000Z' },
  });
  assert.equal(providerReport.reasonCode, 'provider-call-cap-exhausted');
  assert.throws(() => parseEvidenceReport(resealReport(providerReport, {
    status: 'blocked',
    reasonCode: 'global-call-cap-exhausted',
    cases: [
      { ...providerReport.cases[0]!, reasonCode: 'global-call-cap-exhausted' },
      providerReport.cases[1]!,
    ],
  })), /Global call cap exhaustion is not factually supported/u);

  const globalHarness = syntheticHarness({ minCalls: 1, maxCalls: 2, globalCallCap: 2 });
  const globalReport = await runConformance({
    plan: globalHarness.plan,
    authorization: globalHarness.authorization,
    budget: globalHarness.budget,
    runIdentity: {
      runId: globalHarness.authorization.runId,
      evidenceId: globalHarness.authorization.evidenceId,
      evidenceDestinationId: globalHarness.authorization.evidenceDestinationId,
      sourceRevision: globalHarness.authorization.sourceRevision,
    },
    executorRegistry: fakeRegistry({
      'alpha-bounded': (request) => request.callNumber === 1
        ? { status: 'continue', reasonCode: 'scenario-in-progress' }
        : { status: 'passed' },
      'beta-bounded': () => ({ status: 'passed' }),
    }),
    signal: new AbortController().signal,
    clock: { now: () => '2026-09-01T00:00:00.000Z' },
  });
  assert.equal(globalReport.reasonCode, 'global-call-cap-exhausted');
  assert.throws(() => parseEvidenceReport(resealReport(globalReport, {
    status: 'blocked',
    reasonCode: 'provider-call-cap-exhausted',
    cases: [
      globalReport.cases[0]!,
      { ...globalReport.cases[1]!, reasonCode: 'provider-call-cap-exhausted' },
    ],
  })), /Provider call cap exhaustion is not factually supported/u);

  const simultaneousHarness = syntheticHarness({
    caseCount: 1,
    minCalls: 1,
    maxCalls: 2,
    providerCaps: [{ providerId: 'provider-alpha', callCap: 1 }],
    globalCallCap: 1,
  });
  const simultaneousReport = await runConformance({
    plan: simultaneousHarness.plan,
    authorization: simultaneousHarness.authorization,
    budget: simultaneousHarness.budget,
    runIdentity: {
      runId: simultaneousHarness.authorization.runId,
      evidenceId: simultaneousHarness.authorization.evidenceId,
      evidenceDestinationId: simultaneousHarness.authorization.evidenceDestinationId,
      sourceRevision: simultaneousHarness.authorization.sourceRevision,
    },
    executorRegistry: fakeRegistry({
      'alpha-bounded': () => ({ status: 'continue', reasonCode: 'scenario-in-progress' }),
    }),
    signal: new AbortController().signal,
    clock: { now: () => '2026-09-01T00:00:00.000Z' },
  });
  assert.equal(simultaneousReport.reasonCode, 'provider-call-cap-exhausted');
  assert.throws(() => parseEvidenceReport(resealReport(simultaneousReport, {
    status: 'blocked',
    reasonCode: 'global-call-cap-exhausted',
    cases: [{
      ...simultaneousReport.cases[0]!,
      reasonCode: 'global-call-cap-exhausted',
    }],
  })), /provider-first precedence/u);

  const maximumHarness = syntheticHarness({ caseCount: 1, minCalls: 2, maxCalls: 2 });
  const maximumReport = await runConformance({
    plan: maximumHarness.plan,
    authorization: maximumHarness.authorization,
    budget: maximumHarness.budget,
    runIdentity: {
      runId: maximumHarness.authorization.runId,
      evidenceId: maximumHarness.authorization.evidenceId,
      evidenceDestinationId: maximumHarness.authorization.evidenceDestinationId,
      sourceRevision: maximumHarness.authorization.sourceRevision,
    },
    executorRegistry: fakeRegistry({
      'alpha-bounded': () => ({ status: 'continue', reasonCode: 'scenario-in-progress' }),
    }),
    signal: new AbortController().signal,
    clock: { now: () => '2026-09-01T00:00:00.000Z' },
  });
  assert.equal(maximumReport.reasonCode, 'max-calls-without-pass');
  assert.throws(() => parseEvidenceReport(resealReport(maximumReport, {
    status: 'blocked',
    reasonCode: 'provider-call-cap-exhausted',
    cases: [{
      ...maximumReport.cases[0]!,
      status: 'blocked',
      reasonCode: 'provider-call-cap-exhausted',
    }],
  })), /Cap exhaustion cannot occur after all case calls are consumed/u);
});

test('persistence requires the exact deep-frozen report issued by the controller', async () => {
  const harness = syntheticHarness({ caseCount: 1 });
  const report = await runConformance({
    plan: harness.plan,
    authorization: harness.authorization,
    budget: harness.budget,
    runIdentity: {
      runId: harness.authorization.runId,
      evidenceId: harness.authorization.evidenceId,
      evidenceDestinationId: harness.authorization.evidenceDestinationId,
      sourceRevision: harness.authorization.sourceRevision,
    },
    executorRegistry: fakeRegistry({
      'alpha-bounded': () => ({ status: 'failed', reasonCode: 'assertion-failed' }),
    }),
    signal: new AbortController().signal,
    clock: { now: () => '2026-09-01T00:00:00.000Z' },
  });
  assert.equal(report.status, 'failed');
  assert.ok(Object.isFrozen(report));
  assert.ok(Object.isFrozen(report.cases));
  assert.ok(Object.isFrozen(report.cases[0]));
  assert.ok(Object.isFrozen(report.cases[0]!.calls[0]));
  assert.equal(Reflect.set(report, 'status', 'passed'), false);
  assert.equal(Reflect.set(report.cases[0]!, 'status', 'passed'), false);

  const passingCall = {
    ...report.cases[0]!.calls[0]!,
    status: 'passed' as const,
    reasonCode: 'case-passed' as const,
  };
  const forged = parseEvidenceReport(resealReport(report, {
    status: 'passed',
    reasonCode: 'all-cases-passed',
    cases: [{
      ...report.cases[0]!,
      status: 'passed',
      reasonCode: 'case-passed',
      calls: [passingCall],
    }],
  }));
  assert.equal(forged.status, 'passed');

  const parsedCopy = parseEvidenceReport(report);
  const spreadCopy = { ...report } as EvidenceReport;
  const { contentDigest: _forgedDigest, ...forgedBody } = forged;
  const genericFactoryCopy = createEvidenceReport(forgedBody);
  const directoryPath = await mkdtemp(join(tmpdir(), 'tokedex-evidence-'));
  try {
    for (const unissued of [forged, parsedCopy, spreadCopy, genericFactoryCopy]) {
      await assert.rejects(() => persistEvidenceCreateOnly({
        destination: { evidenceDestinationId: report.evidenceDestinationId, directoryPath },
        evidenceId: report.evidenceId,
        report: unissued,
      }), /Controller-issued evidence capability required/u);
    }
    assert.deepEqual(await readdir(directoryPath), []);
    const filePath = await persistEvidenceCreateOnly({
      destination: { evidenceDestinationId: report.evidenceDestinationId, directoryPath },
      evidenceId: report.evidenceId,
      report,
    });
    assert.equal(filePath, join(directoryPath, evidenceFilename(report.evidenceId)));
  } finally {
    await rm(directoryPath, { recursive: true });
  }
});

test('persistence snapshots caller-controlled inputs once before validation and create', async () => {
  const harness = syntheticHarness({ caseCount: 1 });
  const report = await runConformance({
    plan: harness.plan,
    authorization: harness.authorization,
    budget: harness.budget,
    runIdentity: {
      runId: harness.authorization.runId,
      evidenceId: harness.authorization.evidenceId,
      evidenceDestinationId: harness.authorization.evidenceDestinationId,
      sourceRevision: harness.authorization.sourceRevision,
    },
    executorRegistry: fakeRegistry({
      'alpha-bounded': () => ({ status: 'failed', reasonCode: 'assertion-failed' }),
    }),
    signal: new AbortController().signal,
    clock: { now: () => '2026-09-01T00:00:00.000Z' },
  });
  const passingCall = {
    ...report.cases[0]!.calls[0]!,
    status: 'passed' as const,
    reasonCode: 'case-passed' as const,
  };
  const forged = parseEvidenceReport(resealReport(report, {
    status: 'passed',
    reasonCode: 'all-cases-passed',
    cases: [{
      ...report.cases[0]!,
      status: 'passed',
      reasonCode: 'case-passed',
      calls: [passingCall],
    }],
  }));
  const intendedDirectoryPath = await mkdtemp(join(tmpdir(), 'tokedex-evidence-intended-'));
  const unintendedDirectoryPath = await mkdtemp(join(tmpdir(), 'tokedex-evidence-unintended-'));
  let reportReads = 0;
  let evidenceIdReads = 0;
  let destinationReads = 0;
  let destinationIdReads = 0;
  let directoryPathReads = 0;
  const intendedDestination = {
    get evidenceDestinationId(): string {
      destinationIdReads += 1;
      return destinationIdReads === 1 ? report.evidenceDestinationId : 'destination.forged';
    },
    get directoryPath(): string {
      directoryPathReads += 1;
      return directoryPathReads === 1 ? intendedDirectoryPath : unintendedDirectoryPath;
    },
  };
  try {
    const filePath = await persistEvidenceCreateOnly({
      get destination() {
        destinationReads += 1;
        return destinationReads === 1
          ? intendedDestination
          : { evidenceDestinationId: report.evidenceDestinationId, directoryPath: unintendedDirectoryPath };
      },
      get evidenceId() {
        evidenceIdReads += 1;
        return evidenceIdReads === 1 ? report.evidenceId : 'evidence.forged';
      },
      get report() {
        reportReads += 1;
        return reportReads === 1 ? report : forged;
      },
    });
    assert.equal(reportReads, 1);
    assert.equal(evidenceIdReads, 1);
    assert.equal(destinationReads, 1);
    assert.equal(destinationIdReads, 1);
    assert.equal(directoryPathReads, 1);
    assert.equal(filePath, join(intendedDirectoryPath, evidenceFilename(report.evidenceId)));
    assert.deepEqual(await readdir(unintendedDirectoryPath), []);
    const stored = JSON.parse(await readFile(filePath, 'utf8')) as { readonly status: string };
    assert.equal(stored.status, 'failed');
  } finally {
    await rm(intendedDirectoryPath, { recursive: true });
    await rm(unintendedDirectoryPath, { recursive: true });
  }
});

test('persistence rejects evidence, destination, and traversal identity mismatches before create', async () => {
  const report = await passedReport();
  const directoryPath = await mkdtemp(join(tmpdir(), 'tokedex-evidence-'));
  try {
    await assert.rejects(() => persistEvidenceCreateOnly({
      destination: { evidenceDestinationId: report.evidenceDestinationId, directoryPath },
      evidenceId: 'evidence.other',
      report,
    }), /identity mismatch/u);
    await assert.rejects(() => persistEvidenceCreateOnly({
      destination: { evidenceDestinationId: 'destination.other', directoryPath },
      evidenceId: report.evidenceId,
      report,
    }), /destination mismatch/u);
    await assert.rejects(() => persistEvidenceCreateOnly({
      destination: { evidenceDestinationId: report.evidenceDestinationId, directoryPath },
      evidenceId: '../escape',
      report,
    }));
  } finally {
    await rm(directoryPath, { recursive: true });
  }
});
