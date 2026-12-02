import assert from 'node:assert/strict';
import { test } from 'vitest';
import { contentDigest, type JsonValue } from '@tokedex/provider-configuration';
import {
  createCallBudget,
  type CallBudget,
} from './call-budget.js';
import { ControlRejection } from './control-error.js';
import {
  runConformance,
  type EvidenceClock,
  type RunIdentity,
  type ScenarioExecutor,
  type ScenarioExecutorRegistry,
} from './controller.js';
import { serializeEvidence } from './evidence.js';
import {
  createScenarioExecutorRegistry,
  type ScenarioExecutorBinding,
} from './executor-registry.js';
import { FakeScenarioExecutor } from './testing/fake-executor.js';
import {
  authorizationForPlan,
  executorRegistryForPlan,
  syntheticHarness,
} from './testing/harness.js';
import {
  syntheticExecutionContract,
  syntheticSourceRevision,
} from './testing/synthetic-fixture.js';
import type { RunAuthorization } from './authorization.js';
import type { ConstructedConformancePlan } from './plan.js';
import type {
  ExecutionContractDefinition,
  ScenarioCaseAuthority,
  SourceRevision,
} from './types.js';

const fixedClock: EvidenceClock = { now: () => '2026-09-01T00:00:00.000Z' };

function identity(authorization: RunAuthorization): RunIdentity {
  return {
    runId: authorization.runId,
    evidenceId: authorization.evidenceId,
    evidenceDestinationId: authorization.evidenceDestinationId,
    sourceRevision: authorization.sourceRevision,
  };
}

async function execute(input: {
  readonly harness: ReturnType<typeof syntheticHarness>;
  readonly executor?: ScenarioExecutor;
  readonly executorRegistry?: ScenarioExecutorRegistry;
  readonly signal?: AbortSignal;
  readonly runIdentity?: RunIdentity;
  readonly authorization?: RunAuthorization;
  readonly budget?: CallBudget;
  readonly clock?: EvidenceClock;
}) {
  const authorization = input.authorization ?? input.harness.authorization;
  return runConformance({
    plan: input.harness.plan,
    authorization,
    budget: input.budget ?? input.harness.budget,
    runIdentity: input.runIdentity ?? identity(authorization),
    ...(input.executorRegistry !== undefined
      ? { executorRegistry: input.executorRegistry }
      : input.executor === undefined
        ? {}
        : { executorRegistry: executorRegistryForPlan(input.harness.plan, input.executor) }),
    signal: input.signal ?? new AbortController().signal,
    clock: input.clock ?? fixedClock,
  });
}

test('authorization and budget casts or object forgeries cannot reach the executor', async () => {
  const harness = syntheticHarness({ caseCount: 1 });
  const executor = new FakeScenarioExecutor({ 'alpha-bounded': () => ({ status: 'passed' }) });
  await assert.rejects(
    () => execute({ harness, executor, authorization: { ...harness.authorization } as RunAuthorization }),
    (error: unknown) => error instanceof ControlRejection && error.code === 'authorization-required',
  );
  await assert.rejects(
    () => execute({ harness, executor, budget: { ...harness.budget } as CallBudget }),
    (error: unknown) => error instanceof ControlRejection && error.code === 'budget-required',
  );
  assert.equal(executor.invocations.length, 0);
});

test('re-digested spread plan forgery cannot be authorized into executor reachability', async () => {
  const harness = syntheticHarness({ caseCount: 1 });
  const { planDigest: _ignored, ...originalBody } = harness.plan;
  const orderedCases = harness.plan.orderedCases.map((authority) => ({
    ...authority,
    scenario: {
      ...authority.scenario,
      route: {
        ...authority.scenario.route,
        providerDialectId: 'forged.protocol.v1',
        maxNativeAttempts: 16,
      },
    },
  }));
  const forgedBody = { ...originalBody, orderedCases };
  const forgedPlan = {
    ...forgedBody,
    planDigest: contentDigest('live-conformance-plan.v1', forgedBody as unknown as JsonValue),
  } as ConstructedConformancePlan;
  const authorization = authorizationForPlan(forgedPlan);
  const budget = createCallBudget({ budgetId: 'forged-plan-budget', authorization });
  const executor = new FakeScenarioExecutor({ 'alpha-bounded': () => ({ status: 'passed' }) });
  await assert.rejects(() => runConformance({
    plan: forgedPlan,
    authorization,
    budget,
    runIdentity: identity(authorization),
    executorRegistry: executorRegistryForPlan(forgedPlan, executor),
    signal: new AbortController().signal,
    clock: fixedClock,
  }), (error: unknown) => error instanceof ControlRejection && error.code === 'plan-required');
  assert.equal(executor.invocations.length, 0);
  assert.equal(budget.reservedCalls, 0);
});

test('executor registry identity is exact, complete, constructed, and checked before budget or clock', async () => {
  const requiredContract = syntheticExecutionContract();
  const wrongIdContract = {
    ...requiredContract,
    executorContractId: 'executor.synthetic.changed.v1',
  };
  const wrongRevisionContract = {
    ...requiredContract,
    executorContractRevision: contentDigest('synthetic.changed.executor.revision', { changed: true }),
  };
  const wrongClosureContract = {
    ...requiredContract,
    implementationClosureDigest: contentDigest('synthetic.changed.executor.closure', { changed: true }),
  };
  const extraPredicateContract = {
    ...requiredContract,
    supportedEvidencePredicateIds: [
      ...requiredContract.supportedEvidencePredicateIds,
      'predicate.extra.v1',
    ],
    evidencePredicateDefinitions: [
      ...requiredContract.evidencePredicateDefinitions,
      { evidencePredicateId: 'predicate.extra.v1', requiredEvidencePredicateIds: [] },
    ],
  };
  for (const [label, contracts] of [
    ['missing-required-binding', [wrongClosureContract]],
    ['wrong-executor-id', [wrongIdContract]],
    ['wrong-executor-revision', [wrongRevisionContract]],
    ['wrong-implementation-closure', [wrongClosureContract]],
    ['extra-supported-predicate', [extraPredicateContract]],
    ['extra-binding', [requiredContract, wrongClosureContract]],
    ['cast-forgery', undefined],
  ] as const) {
    const harness = syntheticHarness({ caseCount: 1 });
    let budgetReads = 0;
    let clockCalls = 0;
    let invocations = 0;
    const countingExecutor: ScenarioExecutor = {
      execute: async () => { invocations += 1; return { status: 'passed' }; },
    };
    const registry = contracts === undefined
      ? Object.freeze({}) as ScenarioExecutorRegistry
      : createScenarioExecutorRegistry(contracts.map((executionContract) => ({
        executionContract,
        executor: countingExecutor,
      })));
    await assert.rejects(() => runConformance({
      plan: harness.plan,
      authorization: harness.authorization,
      get budget() {
        budgetReads += 1;
        return harness.budget;
      },
      runIdentity: identity(harness.authorization),
      executorRegistry: registry,
      signal: new AbortController().signal,
      clock: { now: () => { clockCalls += 1; return fixedClock.now(); } },
    }), (error: unknown) => error instanceof ControlRejection && (
      error.code === 'executor-contract-mismatch' || error.code === 'executor-registry-required'
    ));
    assert.equal(budgetReads, 0, label);
    assert.equal(clockCalls, 0, label);
    assert.equal(harness.budget.reservedCalls, 0, label);
    assert.equal(invocations, 0, label);
  }
});

test('executor registry snapshots hostile bindings once and invokes through trusted intrinsics', async () => {
  const harness = syntheticHarness({ caseCount: 1 });
  const reviewedContract = syntheticExecutionContract();
  const changedContract = {
    ...reviewedContract,
    implementationClosureDigest: contentDigest('synthetic.alternating.closure', { changed: true }),
  };
  let bindingReads = 0;
  let contractReads = 0;
  let executorReads = 0;
  let executeReads = 0;
  let mapCalls = 0;
  let iteratorCalls = 0;
  let bindCalls = 0;
  let reviewedCalls = 0;
  let substitutedCalls = 0;
  const substitutedExecute: ScenarioExecutor['execute'] = async () => {
    substitutedCalls += 1;
    return { status: 'failed', reasonCode: 'assertion-failed' };
  };
  let reviewedExecutor!: ScenarioExecutor;
  const reviewedExecute: ScenarioExecutor['execute'] = async function (this: ScenarioExecutor) {
    assert.strictEqual(this, reviewedExecutor);
    reviewedCalls += 1;
    return { status: 'passed' };
  };
  Object.defineProperty(reviewedExecute, 'bind', {
    configurable: true,
    value: () => { bindCalls += 1; return substitutedExecute; },
  });
  reviewedExecutor = Object.create(null) as ScenarioExecutor;
  Object.defineProperty(reviewedExecutor, 'execute', {
    configurable: true,
    enumerable: true,
    get: () => {
      executeReads += 1;
      return executeReads === 1 ? reviewedExecute : substitutedExecute;
    },
  });
  const substitutedExecutor: ScenarioExecutor = { execute: substitutedExecute };
  const binding = Object.create(null) as ScenarioExecutorBinding;
  Object.defineProperties(binding, {
    executionContract: {
      configurable: true,
      enumerable: true,
      get: () => {
        contractReads += 1;
        return contractReads === 1 ? reviewedContract : changedContract;
      },
    },
    executor: {
      configurable: true,
      enumerable: true,
      get: () => {
        executorReads += 1;
        return executorReads === 1 ? reviewedExecutor : substitutedExecutor;
      },
    },
  });
  const bindings = new Array<ScenarioExecutorBinding>(1);
  Object.defineProperty(bindings, '0', {
    configurable: true,
    enumerable: true,
    get: () => {
      bindingReads += 1;
      return bindingReads === 1
        ? binding
        : { executionContract: changedContract, executor: substitutedExecutor };
    },
  });
  const hostileArrayPrototype = Object.create(Array.prototype) as unknown as Record<PropertyKey, unknown>;
  Object.defineProperties(hostileArrayPrototype, {
    map: {
      value: () => { mapCalls += 1; return []; },
    },
    [Symbol.iterator]: {
      value: () => {
        iteratorCalls += 1;
        return [][Symbol.iterator]();
      },
    },
  });
  Object.setPrototypeOf(bindings, hostileArrayPrototype);

  const registry = createScenarioExecutorRegistry(bindings);
  const report = await execute({ harness, executorRegistry: registry });
  assert.equal(report.status, 'passed');
  assert.equal(bindingReads, 1);
  assert.equal(contractReads, 1);
  assert.equal(executorReads, 1);
  assert.equal(executeReads, 1);
  assert.equal(mapCalls, 0);
  assert.equal(iteratorCalls, 0);
  assert.equal(bindCalls, 0);
  assert.equal(reviewedCalls, 1);
  assert.equal(substitutedCalls, 0);
});

test('executor registry rejects collection mutation, sparse, and extra entries without calls or reservations', () => {
  const harness = syntheticHarness({ caseCount: 1 });
  const executionContract = syntheticExecutionContract();
  let invocations = 0;
  const executor: ScenarioExecutor = {
    execute: async () => { invocations += 1; return { status: 'passed' }; },
  };
  const validBinding: ScenarioExecutorBinding = { executionContract, executor };

  const overriddenMap = [validBinding];
  let mapCalls = 0;
  Object.defineProperty(overriddenMap, 'map', {
    value: () => { mapCalls += 1; return []; },
  });
  assert.throws(
    () => createScenarioExecutorRegistry(overriddenMap),
    /dense and contain no extra entries/u,
  );
  assert.equal(mapCalls, 0);

  const overriddenIterator = [validBinding];
  let iteratorCalls = 0;
  Object.defineProperty(overriddenIterator, Symbol.iterator, {
    value: () => {
      iteratorCalls += 1;
      return [][Symbol.iterator]();
    },
  });
  assert.throws(
    () => createScenarioExecutorRegistry(overriddenIterator),
    /dense and contain no extra entries/u,
  );
  assert.equal(iteratorCalls, 0);

  const sparse = new Array<ScenarioExecutorBinding>(1);
  assert.throws(() => createScenarioExecutorRegistry(sparse), /dense and contain no extra entries/u);

  const extra = [validBinding] as Array<ScenarioExecutorBinding> & { extra?: string };
  extra.extra = 'forbidden';
  assert.throws(() => createScenarioExecutorRegistry(extra), /dense and contain no extra entries/u);

  const mutating = [] as ScenarioExecutorBinding[];
  const mutatingBinding = Object.create(null) as ScenarioExecutorBinding;
  Object.defineProperties(mutatingBinding, {
    executionContract: { enumerable: true, value: executionContract },
    executor: {
      enumerable: true,
      get: () => {
        mutating.push(validBinding);
        return executor;
      },
    },
  });
  mutating.push(mutatingBinding);
  assert.throws(
    () => createScenarioExecutorRegistry(mutating),
    /mutated during construction/u,
  );

  const mutateClosure = (contract: ExecutionContractDefinition, source: string): void => {
    Object.defineProperty(contract, 'implementationClosureDigest', {
      configurable: true,
      enumerable: true,
      writable: true,
      value: contentDigest(source, { changed: true }),
    });
  };
  const executorFieldContract = syntheticExecutionContract();
  const executorFieldBinding = Object.create(null) as ScenarioExecutorBinding;
  Object.defineProperties(executorFieldBinding, {
    executionContract: { enumerable: true, value: executorFieldContract },
    executor: {
      enumerable: true,
      get: () => {
        mutateClosure(executorFieldContract, 'synthetic.executor-field-mutation');
        return executor;
      },
    },
  });
  assert.throws(
    () => createScenarioExecutorRegistry([executorFieldBinding]),
    /mutated during construction/u,
  );

  const executeGetterContract = syntheticExecutionContract();
  const executeGetterExecutor = Object.create(null) as ScenarioExecutor;
  Object.defineProperty(executeGetterExecutor, 'execute', {
    enumerable: true,
    get: () => {
      mutateClosure(executeGetterContract, 'synthetic.execute-getter-mutation');
      return executor.execute;
    },
  });
  assert.throws(
    () => createScenarioExecutorRegistry([{
      executionContract: executeGetterContract,
      executor: executeGetterExecutor,
    }]),
    /mutated during construction/u,
  );

  assert.equal(invocations, 0);
  assert.equal(harness.budget.reservedCalls, 0);
  assert.equal(harness.budget.finalized, false);
});

test('source revision mismatch and malformed Git authority reject before budget, clock, or executor', async () => {
  const harness = syntheticHarness({ caseCount: 1 });
  const executor = new FakeScenarioExecutor({ 'alpha-bounded': () => ({ status: 'passed' }) });
  const changedRevision: SourceRevision = {
    ...syntheticSourceRevision,
    commitOid: '3'.repeat(40),
  };
  let budgetReads = 0;
  let clockCalls = 0;
  await assert.rejects(() => runConformance({
    plan: harness.plan,
    authorization: harness.authorization,
    get budget() {
      budgetReads += 1;
      return harness.budget;
    },
    runIdentity: { ...identity(harness.authorization), sourceRevision: changedRevision },
    executorRegistry: executor.registry,
    signal: new AbortController().signal,
    clock: { now: () => { clockCalls += 1; return fixedClock.now(); } },
  }), (error: unknown) => error instanceof ControlRejection && error.code === 'source-revision-mismatch');
  assert.equal(budgetReads, 0);
  assert.equal(clockCalls, 0);
  assert.equal(harness.budget.reservedCalls, 0);
  assert.equal(executor.invocations.length, 0);

  const invalidRevisions: unknown[] = [
    { ...syntheticSourceRevision, branch: 'main' },
    { ...syntheticSourceRevision, checkoutState: 'dirty' },
    { ...syntheticSourceRevision, commitOid: 'A'.repeat(40) },
    { ...syntheticSourceRevision, treeOid: '2'.repeat(39) },
    { ...syntheticSourceRevision, objectFormat: 'sha256' },
  ];
  for (const sourceRevision of invalidRevisions) {
    assert.throws(() => authorizationForPlan(harness.plan, {
      sourceRevision: sourceRevision as SourceRevision,
    }));
  }

  const sha256Revision: SourceRevision = {
    kind: 'git',
    repositoryId: 'Synthetic/Repository',
    objectFormat: 'sha256',
    commitOid: 'a'.repeat(64),
    treeOid: 'b'.repeat(64),
    checkoutState: 'clean',
  };
  const sha256Harness = syntheticHarness({ caseCount: 1, sourceRevision: sha256Revision });
  const sha256Report = await execute({
    harness: sha256Harness,
    executor: new FakeScenarioExecutor({ 'alpha-bounded': () => ({ status: 'passed' }) }),
  });
  assert.deepEqual(sha256Report.sourceRevision, sha256Revision);
});

test('every case authority leaf is authorization-bound before executor reachability', async () => {
  const harness = syntheticHarness({ minCalls: 1, maxCalls: 2, globalCallCap: 4 });
  const original = harness.plan.orderedCases[0]!;
  const changedDigest = (label: string) => contentDigest(`synthetic.changed.${label}`, { changed: true });
  const mutations: ReadonlyArray<readonly [string, (authority: ScenarioCaseAuthority) => ScenarioCaseAuthority]> = [
    ['route', (authority) => ({
      ...authority,
      scenario: {
        ...authority.scenario,
        route: { ...authority.scenario.route, providerDialectId: 'synthetic.changed.protocol.v1' },
      },
    })],
    ['behavior-order', (authority) => ({
      ...authority,
      scenario: { ...authority.scenario, behaviorContractIds: [...authority.scenario.behaviorContractIds].reverse() },
    })],
    ['parameter-order', (authority) => ({
      ...authority,
      scenario: { ...authority.scenario, parameterValues: [...authority.scenario.parameterValues].reverse() },
    })],
    ['min-calls', (authority) => ({
      ...authority,
      scenario: { ...authority.scenario, minCalls: 2 },
    })],
    ['max-calls', (authority) => ({
      ...authority,
      scenario: { ...authority.scenario, maxCalls: 3 },
    })],
    ['scenario-revision', (authority) => ({
      ...authority,
      scenario: { ...authority.scenario, scenarioRevision: changedDigest('scenario.revision') },
    })],
    ['scenario-digest', (authority) => ({
      ...authority,
      scenarioContractDigest: changedDigest('scenario.digest'),
    })],
    ['executor-revision', (authority) => ({
      ...authority,
      executorContractRevision: changedDigest('executor.revision'),
    })],
    ['implementation-closure', (authority) => ({
      ...authority,
      implementationClosureDigest: changedDigest('implementation.closure'),
    })],
    ['predicate-order', (authority) => ({
      ...authority,
      evidencePredicateIds: [...authority.evidencePredicateIds].reverse(),
    })],
  ];

  for (const [label, mutate] of mutations) {
    const changedAuthority = mutate(original);
    const authorization = authorizationForPlan(harness.plan, {
      authorizationId: `authorization.changed.${label}`,
      orderedCases: [changedAuthority, ...harness.plan.orderedCases.slice(1)],
    });
    const budget = createCallBudget({ budgetId: `budget.changed.${label}`, authorization });
    let clockCalls = 0;
    const executor = new FakeScenarioExecutor({
      'alpha-bounded': () => ({ status: 'passed' }),
      'beta-bounded': () => ({ status: 'passed' }),
    });
    await assert.rejects(() => runConformance({
      plan: harness.plan,
      authorization,
      budget,
      runIdentity: identity(authorization),
      executorRegistry: executor.registry,
      signal: new AbortController().signal,
      clock: { now: () => { clockCalls += 1; return fixedClock.now(); } },
    }), (error: unknown) => error instanceof ControlRejection && error.code === 'ordered-cases-mismatch');
    assert.equal(clockCalls, 0, label);
    assert.equal(budget.reservedCalls, 0, label);
    assert.equal(executor.invocations.length, 0, label);
  }
});

test('all digest, source, order, provider/global cap, run, and evidence mismatches reject before executor', async () => {
  const executor = new FakeScenarioExecutor({
    'alpha-bounded': () => ({ status: 'passed' }),
    'beta-bounded': () => ({ status: 'passed' }),
  });
  const base = syntheticHarness({ minCalls: 1, maxCalls: 2, globalCallCap: 3 });
  await assert.rejects(() => runConformance({
    plan: {
      ...base.plan,
      planDigest: contentDigest('tampered-plan', { changed: true }),
    } as ConstructedConformancePlan,
    authorization: base.authorization,
    budget: base.budget,
    runIdentity: identity(base.authorization),
    executorRegistry: executorRegistryForPlan(base.plan, executor),
    signal: new AbortController().signal,
    clock: fixedClock,
  }));

  const wrongSource = authorizationForPlan(base.plan, {
    source: {
      ...base.plan.source,
      reviewedSourceDigest: contentDigest('wrong-reviewed-source', { changed: true }),
    },
    globalCallCap: 3,
  });
  await assert.rejects(
    () => execute({
      harness: base,
      executor,
      authorization: wrongSource,
      budget: createCallBudget({ budgetId: 'wrong-source-budget', authorization: wrongSource }),
    }),
    (error: unknown) => error instanceof ControlRejection && error.code === 'source-identity-mismatch',
  );

  const wrongOrder = authorizationForPlan(base.plan, {
    orderedCases: [...base.authorization.orderedCases].reverse(),
    providerCaps: [...base.authorization.providerCaps].reverse(),
    globalCallCap: 3,
  });
  await assert.rejects(
    () => execute({
      harness: base,
      executor,
      authorization: wrongOrder,
      budget: createCallBudget({ budgetId: 'wrong-order-budget', authorization: wrongOrder }),
    }),
    (error: unknown) => error instanceof ControlRejection && error.code === 'ordered-cases-mismatch',
  );

  const providerCapMismatch = authorizationForPlan(base.plan, {
    providerCaps: [
      { providerId: 'provider-alpha', callCap: 1 },
      { providerId: 'provider-beta', callCap: 2 },
    ],
    globalCallCap: 3,
  });
  await assert.rejects(
    () => execute({
      harness: base,
      executor,
      budget: createCallBudget({ budgetId: 'wrong-provider-cap-budget', authorization: providerCapMismatch }),
    }),
    (error: unknown) => error instanceof ControlRejection && error.code === 'provider-caps-mismatch',
  );

  const globalBase = syntheticHarness({ minCalls: 1, maxCalls: 2, globalCallCap: 4 });
  const globalCapMismatch = authorizationForPlan(globalBase.plan, { globalCallCap: 3 });
  await assert.rejects(
    () => execute({
      harness: globalBase,
      executor,
      budget: createCallBudget({ budgetId: 'wrong-global-cap-budget', authorization: globalCapMismatch }),
    }),
    (error: unknown) => error instanceof ControlRejection && error.code === 'global-call-cap-mismatch',
  );

  for (const [field, runIdentity] of [
    ['run-identity-mismatch', { ...identity(base.authorization), runId: 'run.other' }],
    ['evidence-identity-mismatch', { ...identity(base.authorization), evidenceId: 'evidence.other' }],
    ['evidence-destination-mismatch', {
      ...identity(base.authorization),
      evidenceDestinationId: 'destination.other',
    }],
  ] as const) {
    await assert.rejects(
      () => execute({ harness: base, executor, runIdentity }),
      (error: unknown) => error instanceof ControlRejection && error.code === field,
    );
  }
  assert.equal(executor.invocations.length, 0);
});

test('authorization factory rejects missing, under-sized, over-sized, or inconsistent caps', () => {
  const harness = syntheticHarness({ minCalls: 1, maxCalls: 2, globalCallCap: 3 });
  assert.throws(() => authorizationForPlan(harness.plan, {
    providerCaps: [{ providerId: 'provider-alpha', callCap: 1 }],
    globalCallCap: 2,
  }), /exactly match/u);
  assert.throws(() => authorizationForPlan(harness.plan, {
    providerCaps: [
      { providerId: 'provider-alpha', callCap: 1 },
      { providerId: 'provider-beta', callCap: 1 },
    ],
    globalCallCap: 1,
  }), /Global call cap/u);
  assert.throws(() => authorizationForPlan(harness.plan, {
    providerCaps: [
      { providerId: 'provider-alpha', callCap: 3 },
      { providerId: 'provider-beta', callCap: 1 },
    ],
    globalCallCap: 3,
  }), /Provider call cap/u);
  assert.throws(() => authorizationForPlan(harness.plan, {
    providerCaps: [
      { providerId: 'provider-alpha', callCap: 1 },
      { providerId: 'provider-beta', callCap: 1 },
    ],
    globalCallCap: 3,
  }), /Global call cap/u);
});

test('passing before minCalls and reaching maxCalls without pass both fail closed', async () => {
  const early = syntheticHarness({ caseCount: 1, minCalls: 2, maxCalls: 2 });
  const earlyExecutor = new FakeScenarioExecutor({ 'alpha-bounded': () => ({ status: 'passed' }) });
  const earlyReport = await execute({ harness: early, executor: earlyExecutor });
  assert.equal(earlyReport.status, 'failed');
  assert.equal(earlyReport.reasonCode, 'passed-before-min-calls');
  assert.equal(earlyReport.reservedCalls, 1);

  const exhausted = syntheticHarness({ caseCount: 1, minCalls: 2, maxCalls: 3 });
  const continuing = new FakeScenarioExecutor({
    'alpha-bounded': () => ({ status: 'continue', reasonCode: 'scenario-in-progress' }),
  });
  const exhaustedReport = await execute({ harness: exhausted, executor: continuing });
  assert.equal(exhaustedReport.status, 'failed');
  assert.equal(exhaustedReport.reasonCode, 'max-calls-without-pass');
  assert.equal(exhaustedReport.reservedCalls, 3);
});

test('provider cap cannot borrow another provider cap and prevents later invocations', async () => {
  const harness = syntheticHarness({
    minCalls: 1,
    maxCalls: 2,
    providerCaps: [
      { providerId: 'provider-alpha', callCap: 1 },
      { providerId: 'provider-beta', callCap: 1 },
    ],
    globalCallCap: 2,
  });
  const executor = new FakeScenarioExecutor({
    'alpha-bounded': () => ({ status: 'continue', reasonCode: 'scenario-in-progress' }),
    'beta-bounded': () => ({ status: 'passed' }),
  });
  const report = await execute({ harness, executor });
  assert.equal(report.status, 'blocked');
  assert.equal(report.reasonCode, 'provider-call-cap-exhausted');
  assert.deepEqual(report.providerCalls.map((entry) => entry.reservedCalls), [1, 0]);
  assert.equal(report.reservedCalls, 1);
  assert.equal(executor.invocations.length, 1);
});

test('global cap exhaustion prevents all later reservations and invocations', async () => {
  const harness = syntheticHarness({ minCalls: 1, maxCalls: 2, globalCallCap: 2 });
  const executor = new FakeScenarioExecutor({
    'alpha-bounded': (request) => request.callNumber === 1
      ? { status: 'continue', reasonCode: 'scenario-in-progress' }
      : { status: 'passed' },
    'beta-bounded': () => ({ status: 'passed' }),
  });
  const report = await execute({ harness, executor });
  assert.equal(report.status, 'blocked');
  assert.equal(report.reasonCode, 'global-call-cap-exhausted');
  assert.equal(report.reservedCalls, 2);
  assert.deepEqual(report.providerCalls.map((entry) => entry.reservedCalls), [2, 0]);
  assert.equal(executor.invocations.length, 2);
});

test('forged provider reservation claims fail before counters or executor', () => {
  const harness = syntheticHarness();
  assert.throws(() => harness.budget.reserve({
    authorizationDigest: harness.authorization.contentDigest,
    planDigest: harness.plan.planDigest,
    runId: harness.authorization.runId,
    evidenceId: harness.authorization.evidenceId,
    evidenceDestinationId: harness.authorization.evidenceDestinationId,
    caseId: 'alpha-bounded',
    providerId: 'provider-beta',
    callNumber: 1,
  }), (error: unknown) => error instanceof ControlRejection && error.code === 'budget-provider-claim-mismatch');
  assert.equal(harness.budget.reservedCalls, 0);
  assert.deepEqual(harness.budget.reservedByProvider.map((entry) => entry.reservedCalls), [0, 0]);
});

test('terminal failure, missing executor, and missing required fake case are red and stop first', async () => {
  const failed = syntheticHarness();
  const failedExecutor = new FakeScenarioExecutor({
    'alpha-bounded': () => ({ status: 'failed', reasonCode: 'assertion-failed' }),
    'beta-bounded': () => ({ status: 'passed' }),
  });
  const failedReport = await execute({ harness: failed, executor: failedExecutor });
  assert.equal(failedReport.status, 'failed');
  assert.equal(failedReport.cases[1]!.reasonCode, 'not-run-stop-first');
  assert.equal(failedExecutor.invocations.length, 1);

  const missingExecutor = syntheticHarness();
  const noExecutorReport = await execute({ harness: missingExecutor });
  assert.equal(noExecutorReport.reasonCode, 'executor-missing');
  assert.equal(noExecutorReport.reservedCalls, 0);

  const missingCase = syntheticHarness();
  const fake = new FakeScenarioExecutor({ 'alpha-bounded': () => ({ status: 'passed' }) });
  const missingCaseReport = await execute({ harness: missingCase, executor: fake });
  assert.equal(missingCaseReport.reasonCode, 'case-not-implemented');
  assert.equal(fake.invocations.length, 2);
});

test('cancellation before first and after one prevents later reservations and invocations', async () => {
  const beforeFirst = syntheticHarness();
  const beforeController = new AbortController();
  beforeController.abort();
  const beforeExecutor = new FakeScenarioExecutor({
    'alpha-bounded': () => ({ status: 'passed' }),
    'beta-bounded': () => ({ status: 'passed' }),
  });
  const beforeReport = await execute({ harness: beforeFirst, executor: beforeExecutor, signal: beforeController.signal });
  assert.equal(beforeReport.reasonCode, 'cancelled-before-reservation');
  assert.equal(beforeFirst.budget.reservedCalls, 0);
  assert.equal(beforeExecutor.invocations.length, 0);

  const afterOne = syntheticHarness();
  const afterController = new AbortController();
  const afterExecutor = new FakeScenarioExecutor({
    'alpha-bounded': () => {
      afterController.abort();
      return { status: 'passed' };
    },
    'beta-bounded': () => ({ status: 'passed' }),
  });
  const afterReport = await execute({ harness: afterOne, executor: afterExecutor, signal: afterController.signal });
  assert.equal(afterReport.status, 'cancelled');
  assert.equal(afterReport.reasonCode, 'cancelled-during-invocation');
  assert.equal(afterReport.cases[0]!.calls[0]!.status, 'cancelled');
  assert.equal(afterReport.cases[1]!.reasonCode, 'not-run-stop-first');
  assert.equal(afterOne.budget.reservedCalls, 1);
  assert.equal(afterExecutor.invocations.length, 1);
});

test('executor-visible authority and reservations are immutable controller projections', async () => {
  const harness = syntheticHarness({ caseCount: 1, minCalls: 2, maxCalls: 2 });
  let authorizedCallId = '';
  const executor: ScenarioExecutor = {
    execute: async (request) => {
      authorizedCallId = request.reservation.callId;
      assert.ok(Object.isFrozen(request));
      assert.ok(Object.isFrozen(request.authority));
      assert.ok(Object.isFrozen(request.authority.scenario));
      assert.ok(Object.isFrozen(request.authority.scenario.route));
      assert.ok(Object.isFrozen(request.authority.scenario.parameterValues));
      assert.ok(Object.isFrozen(request.reservation));
      assert.equal(Reflect.set(request.authority.scenario, 'minCalls', 1), false);
      assert.equal(Reflect.set(request.authority.scenario, 'maxCalls', 1), false);
      assert.equal(Reflect.set(request.authority.scenario.route, 'providerId', 'provider-beta'), false);
      assert.equal(Reflect.set(request.authority.scenario.route, 'providerDialectId', 'forged.protocol.v1'), false);
      assert.equal(Reflect.set(request.reservation, 'callId', 'forged-call-id'), false);
      assert.equal(Reflect.defineProperty(request.authority.scenario, 'minCalls', { get: () => 1 }), false);
      assert.equal(Reflect.defineProperty(request.authority.scenario.route, 'providerId', {
        get: () => 'provider-beta',
      }), false);
      return { status: 'passed' };
    },
  };
  const report = await execute({ harness, executor });
  assert.equal(report.status, 'failed');
  assert.equal(report.reasonCode, 'passed-before-min-calls');
  assert.equal(report.cases[0]!.authority.scenario.minCalls, 2);
  assert.equal(report.cases[0]!.authority.scenario.maxCalls, 2);
  assert.equal(report.cases[0]!.authority.scenario.route.providerId, 'provider-alpha');
  assert.equal(report.cases[0]!.calls[0]!.callId, authorizedCallId);
  assert.notEqual(authorizedCallId, 'forged-call-id');
});

test('executor throws and invalid observations map to fixed safe closed evidence', async () => {
  const thrown = syntheticHarness({ caseCount: 1 });
  const thrower: ScenarioExecutor = { execute: async () => { throw new Error('raw secret failure detail'); } };
  const thrownReport = await execute({ harness: thrown, executor: thrower });
  const thrownBytes = serializeEvidence(thrownReport);
  assert.equal(thrownReport.reasonCode, 'executor-rejected');
  assert.doesNotMatch(thrownBytes, /raw secret|stack|message|cause/iu);

  const invalid = syntheticHarness({ caseCount: 1 });
  const invalidExecutor: ScenarioExecutor = {
    execute: async () => ({ status: 'passed', rawBody: 'forbidden' }),
  };
  const invalidReport = await execute({ harness: invalid, executor: invalidExecutor });
  assert.equal(invalidReport.reasonCode, 'executor-invalid-observation');
  assert.doesNotMatch(serializeEvidence(invalidReport), /rawBody|forbidden/u);

  const throwingAccessor = syntheticHarness({ caseCount: 1 });
  const rawMarker = 'raw secret from observation getter';
  const accessorExecutor: ScenarioExecutor = {
    execute: async () => Object.defineProperty({}, 'status', {
      enumerable: true,
      get: () => { throw new Error(rawMarker); },
    }),
  };
  const accessorReport = await execute({ harness: throwingAccessor, executor: accessorExecutor });
  assert.equal(accessorReport.reasonCode, 'executor-rejected');
  assert.equal(accessorReport.reservedCalls, 1);
  assert.doesNotMatch(serializeEvidence(accessorReport), /raw secret|getter|message|stack|cause/iu);
});

test('abort-aware executor rejection is a closed consumed in-flight cancellation', async () => {
  const harness = syntheticHarness({ caseCount: 1 });
  const controller = new AbortController();
  const executor: ScenarioExecutor = {
    execute: async () => {
      controller.abort();
      throw new Error('raw abort rejection marker');
    },
  };
  const report = await execute({ harness, executor, signal: controller.signal });
  assert.equal(report.status, 'cancelled');
  assert.equal(report.reasonCode, 'cancelled-during-invocation');
  assert.equal(report.reservedCalls, 1);
  assert.equal(report.cases[0]!.calls[0]!.reasonCode, 'cancelled-during-invocation');
  assert.doesNotMatch(serializeEvidence(report), /raw abort|rejection marker/iu);
});

test('secret-like authority and clock values reject before reservation and executor', async () => {
  const clean = syntheticHarness({ caseCount: 1 });
  const secretId = 'sk-proj-abcdefghijklmnop';
  for (const override of [
    { authorizationId: secretId },
    { runId: secretId },
    { evidenceId: secretId },
    { evidenceDestinationId: secretId },
  ]) {
    assert.throws(() => authorizationForPlan(clean.plan, override), /Secret-like value/u);
  }
  assert.throws(
    () => createCallBudget({ budgetId: secretId, authorization: clean.authorization }),
    /Secret-like value/u,
  );
  assert.equal(clean.budget.reservedCalls, 0);
  assert.equal(clean.budget.finalized, false);

  const runIdentityHarness = syntheticHarness({ caseCount: 1 });
  const executor = new FakeScenarioExecutor({ 'alpha-bounded': () => ({ status: 'passed' }) });
  await assert.rejects(() => execute({
    harness: runIdentityHarness,
    executor,
    runIdentity: { ...identity(runIdentityHarness.authorization), runId: secretId },
  }), (error: unknown) => error instanceof ControlRejection && error.code === 'evidence-input-invalid');
  assert.equal(runIdentityHarness.budget.reservedCalls, 0);
  assert.equal(runIdentityHarness.budget.finalized, false);
  assert.equal(executor.invocations.length, 0);

  for (const clock of [
    { now: () => { throw new Error('raw unsafe clock marker'); } },
    { now: () => secretId },
  ]) {
    const clockHarness = syntheticHarness({ caseCount: 1 });
    let clockCalls = 0;
    await assert.rejects(() => execute({
      harness: clockHarness,
      executor,
      clock: { now: () => { clockCalls += 1; return clock.now(); } },
    }), (error: unknown) => error instanceof ControlRejection && error.code === 'evidence-input-invalid');
    assert.equal(clockCalls, 1);
    assert.equal(clockHarness.budget.reservedCalls, 0);
    assert.equal(clockHarness.budget.finalized, false);
  }
  assert.equal(executor.invocations.length, 0);

  const validClockHarness = syntheticHarness({ caseCount: 1 });
  let validClockCalls = 0;
  await execute({
    harness: validClockHarness,
    executor: new FakeScenarioExecutor({ 'alpha-bounded': () => ({ status: 'passed' }) }),
    clock: { now: () => { validClockCalls += 1; return '2026-09-01T00:00:00.000Z'; } },
  });
  assert.equal(validClockCalls, 1);
});

test('fixed inputs and fixed clock produce byte-identical canonical evidence', async () => {
  const first = syntheticHarness();
  const second = syntheticHarness();
  const makeExecutor = () => new FakeScenarioExecutor({
    'alpha-bounded': () => ({ status: 'passed' }),
    'beta-bounded': () => ({ status: 'passed' }),
  });
  assert.equal(
    serializeEvidence(await execute({ harness: first, executor: makeExecutor() })),
    serializeEvidence(await execute({ harness: second, executor: makeExecutor() })),
  );
});

test('a run authorization funds exactly one call budget', () => {
  const harness = syntheticHarness({ caseCount: 1 });
  assert.throws(
    () => createCallBudget({ budgetId: 'budget.second', authorization: harness.authorization }),
    (error: unknown) => error instanceof ControlRejection && error.code === 'authorization-already-budgeted',
  );
  assert.equal(harness.budget.reservedCalls, 0);
  assert.equal(harness.budget.finalized, false);
  const fresh = authorizationForPlan(harness.plan, { authorizationId: 'authorization.second' });
  assert.equal(createCallBudget({ budgetId: 'budget.second', authorization: fresh }).reservedCalls, 0);
});
