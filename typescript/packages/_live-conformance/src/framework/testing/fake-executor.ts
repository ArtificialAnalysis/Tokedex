import type {
  ExecutorObservation,
} from '../controller.js';
import {
  createScenarioExecutorRegistry,
  type ScenarioExecutionRequest,
  type ScenarioExecutor,
  type ScenarioExecutorRegistry,
} from '../executor-registry.js';
import type { ExecutionContractDefinition } from '../types.js';
import { syntheticExecutionContract } from './synthetic-fixture.js';

export type FakeScenarioHandler = (
  request: ScenarioExecutionRequest,
) => ExecutorObservation | Promise<ExecutorObservation>;

export class FakeScenarioExecutor implements ScenarioExecutor {
  readonly invocations: ScenarioExecutionRequest[] = [];
  readonly registry: ScenarioExecutorRegistry;
  readonly #handlers: ReadonlyMap<string, FakeScenarioHandler>;

  constructor(
    handlers: Readonly<Record<string, FakeScenarioHandler>>,
    executionContract: ExecutionContractDefinition = syntheticExecutionContract(),
  ) {
    this.#handlers = new Map(Object.entries(handlers));
    this.registry = createScenarioExecutorRegistry([{ executionContract, executor: this }]);
  }

  async execute(request: ScenarioExecutionRequest): Promise<ExecutorObservation> {
    this.invocations.push(request);
    const handler = this.#handlers.get(request.authority.scenario.caseId);
    if (handler === undefined) return { status: 'failed', reasonCode: 'case-not-implemented' };
    return handler(request);
  }
}
