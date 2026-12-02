import { contentDigest, type JsonValue } from '@tokedex/provider-configuration';
import { implementationClosureDigest } from '../framework/implementation-closure.js';
import {
  createScenarioContractDefinition,
  createScenarioContractRegistrySnapshot,
} from '../framework/scenario-contract-registry.js';
import type {
  EvidencePredicateDefinition,
  ExecutionContractDefinition,
  ScenarioContractRegistrySnapshot,
  ScenarioParameterValue,
} from '../framework/types.js';
import {
  PROVIDER_BASELINE_CASE_DESCRIPTORS,
  PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS,
  type ProviderBaselineCaseDescriptor,
  type ProviderBaselineExecutorContractId,
  type ProviderBaselineProviderApiId,
} from './execution-support.js';

export const PROVIDER_BASELINE_COHORT_ID = 'openai-anthropic-google.presdk.v1';

// Historical closure paths resolve at a preserved source commit, not against
// current source bytes.
export const PROVIDER_BASELINE_IMPLEMENTATION_PATHS = Object.freeze([
  'typescript/packages/_live-conformance/src/provider-baseline/execution-support.ts',
  'typescript/packages/_live-conformance/src/provider-baseline/executors.ts',
] as const);

export interface ProviderBaselineImplementationSourceRecord {
  readonly repoRelativePath: string;
  readonly sourceText: string;
}

export type ProviderBaselineImplementationSourceReader = (
  repoRelativePath: typeof PROVIDER_BASELINE_IMPLEMENTATION_PATHS[number],
) => string | Promise<string>;

function implementationEntry(record: ProviderBaselineImplementationSourceRecord) {
  return {
    repoRelativePath: record.repoRelativePath,
    contentDigest: contentDigest('live-conformance-implementation-source.v1', {
      repoRelativePath: record.repoRelativePath,
      sourceText: record.sourceText,
    }),
  };
}

export function providerBaselineImplementationClosureDigestFromRecords(
  recordsInput: readonly ProviderBaselineImplementationSourceRecord[],
): string {
  const byPath = new Map(recordsInput.map((record) => [record.repoRelativePath, record]));
  if (byPath.size !== recordsInput.length) throw new Error('Duplicate provider-baseline implementation source path');
  if (
    recordsInput.length !== PROVIDER_BASELINE_IMPLEMENTATION_PATHS.length ||
    PROVIDER_BASELINE_IMPLEMENTATION_PATHS.some((path) => !byPath.has(path))
  ) {
    throw new Error('Provider baseline implementation closure must exactly match the reviewed path set');
  }
  return implementationClosureDigest(
    PROVIDER_BASELINE_IMPLEMENTATION_PATHS.map((path) => implementationEntry(byPath.get(path)!)),
  );
}

export async function providerBaselineImplementationClosureDigestFromReader(
  reader: ProviderBaselineImplementationSourceReader,
): Promise<string> {
  return providerBaselineImplementationClosureDigestFromRecords(await Promise.all(
    PROVIDER_BASELINE_IMPLEMENTATION_PATHS.map(async (repoRelativePath) => ({
      repoRelativePath,
      sourceText: await reader(repoRelativePath),
    })),
  ));
}

interface ScenarioSemantics {
  readonly behaviorContractIds: readonly string[];
  readonly parameterValues: readonly ScenarioParameterValue[];
}

const semanticsByCaseId: Readonly<Record<ProviderBaselineCaseDescriptor['caseId'], ScenarioSemantics>> = {
  'openai.chat-completions.buffered-history.v1': {
    behaviorContractIds: ['behavior.chat.history.v1'],
    parameterValues: [],
  },
  'openai.chat-completions.streaming-text.v1': {
    behaviorContractIds: ['behavior.openai.chat-completions.streaming.v1'],
    parameterValues: [],
  },
  'openai.chat-completions.function-continuation.v1': {
    behaviorContractIds: [
      'behavior.chat.history.v1',
      'behavior.openai.chat-completions.function-roundtrip.v1',
    ],
    parameterValues: [],
  },
  'openai.responses.buffered-reasoning.v1': {
    behaviorContractIds: [
      'behavior.responses.history.v1',
      'behavior.openai.responses.reasoning.v1',
    ],
    parameterValues: [{
      behaviorContractId: 'behavior.openai.responses.reasoning.v1',
      parameterId: 'reasoning.effort',
      value: 'low',
    }],
  },
  'openai.responses.streaming-reasoning-terminal.v1': {
    behaviorContractIds: [
      'behavior.openai.responses.streaming.v1',
      'behavior.openai.responses.reasoning.v1',
    ],
    parameterValues: [{
      behaviorContractId: 'behavior.openai.responses.reasoning.v1',
      parameterId: 'reasoning.effort',
      value: 'low',
    }],
  },
  'openai.responses.function-provider-state-continuation.v1': {
    behaviorContractIds: [
      'behavior.responses.history.v1',
      'behavior.openai.responses.function-roundtrip.v1',
      'behavior.openai.responses.reasoning.v1',
      'behavior.openai.responses.provider-state-continuation.v1',
    ],
    parameterValues: [
      {
        behaviorContractId: 'behavior.openai.responses.reasoning.v1',
        parameterId: 'reasoning.effort',
        value: 'low',
      },
      {
        behaviorContractId: 'behavior.openai.responses.provider-state-continuation.v1',
        parameterId: 'continuation.provider-state-kind',
        value: 'encrypted-reasoning',
      },
    ],
  },
  'anthropic.messages.buffered-history.v1': {
    behaviorContractIds: ['behavior.chat.history.v1'],
    parameterValues: [],
  },
  'anthropic.messages.streaming-text.v1': {
    behaviorContractIds: ['behavior.anthropic.messages.streaming.v1'],
    parameterValues: [],
  },
  'anthropic.messages.buffered-reasoning-state.v1': {
    behaviorContractIds: [
      'behavior.anthropic.messages.reasoning.v1',
      'behavior.anthropic.messages.signed-reasoning-state.v1',
    ],
    parameterValues: [
      {
        behaviorContractId: 'behavior.anthropic.messages.reasoning.v1',
        parameterId: 'reasoning.thinking-budget-tokens',
        value: 1024,
      },
      {
        behaviorContractId: 'behavior.anthropic.messages.signed-reasoning-state.v1',
        parameterId: 'continuation.signed-state-kind',
        value: 'thinking-signature',
      },
    ],
  },
  'anthropic.messages.reasoning-tool-signed-continuation.v1': {
    behaviorContractIds: [
      'behavior.chat.history.v1',
      'behavior.anthropic.messages.function-roundtrip.v1',
      'behavior.anthropic.messages.reasoning.v1',
      'behavior.anthropic.messages.signed-reasoning-state.v1',
      'behavior.anthropic.messages.signed-tool-continuation.v1',
    ],
    parameterValues: [
      {
        behaviorContractId: 'behavior.anthropic.messages.reasoning.v1',
        parameterId: 'reasoning.thinking-budget-tokens',
        value: 1024,
      },
      {
        behaviorContractId: 'behavior.anthropic.messages.signed-reasoning-state.v1',
        parameterId: 'continuation.signed-state-kind',
        value: 'thinking-signature',
      },
    ],
  },
  'google.generate-content.buffered-history.v1': {
    behaviorContractIds: ['behavior.chat.history.v1'],
    parameterValues: [],
  },
  'google.generate-content.streaming-text-terminal.v1': {
    behaviorContractIds: ['behavior.google.generate-content.streaming.v1'],
    parameterValues: [],
  },
  'google.generate-content.buffered-reasoning-visible.v1': {
    behaviorContractIds: [
      'behavior.google.generate-content.reasoning.v1',
      'behavior.google.generate-content.include-thoughts.v1',
    ],
    parameterValues: [
      {
        behaviorContractId: 'behavior.google.generate-content.reasoning.v1',
        parameterId: 'reasoning.thinking-budget-tokens',
        value: 256,
      },
      {
        behaviorContractId: 'behavior.google.generate-content.include-thoughts.v1',
        parameterId: 'reasoning.include-thoughts',
        value: true,
      },
    ],
  },
  'google.generate-content.signed-function-continuation.v1': {
    behaviorContractIds: [
      'behavior.chat.history.v1',
      'behavior.google.generate-content.function-roundtrip.v1',
      'behavior.google.generate-content.reasoning.v1',
      'behavior.google.generate-content.include-thoughts.v1',
      'behavior.google.generate-content.signed-tool-continuation.v1',
    ],
    parameterValues: [
      {
        behaviorContractId: 'behavior.google.generate-content.reasoning.v1',
        parameterId: 'reasoning.thinking-budget-tokens',
        value: 256,
      },
      {
        behaviorContractId: 'behavior.google.generate-content.include-thoughts.v1',
        parameterId: 'reasoning.include-thoughts',
        value: true,
      },
      {
        behaviorContractId: 'behavior.google.generate-content.signed-tool-continuation.v1',
        parameterId: 'continuation.signed-state-kind',
        value: 'thought-signature',
      },
    ],
  },
};

export interface ProviderBaselineScenarioSpec extends ProviderBaselineCaseDescriptor, ScenarioSemantics {
  readonly scenarioContractId: ProviderBaselineCaseDescriptor['caseId'];
}

export const PROVIDER_BASELINE_SCENARIO_SPECS: readonly ProviderBaselineScenarioSpec[] = Object.freeze(
  PROVIDER_BASELINE_CASE_DESCRIPTORS.map((descriptor) => Object.freeze({
    ...descriptor,
    scenarioContractId: descriptor.caseId,
    ...semanticsByCaseId[descriptor.caseId],
  })),
);

const routeByExecutorContractId: Readonly<Record<ProviderBaselineExecutorContractId, ProviderBaselineProviderApiId>> = {
  [PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.openaiChatCompletions]: 'openai-chat-completions',
  [PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.openaiResponses]: 'openai-responses',
  [PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.anthropicMessages]: 'anthropic-messages',
  [PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.googleGenerateContent]: 'google-generate-content',
};

function executionContract(
  executorContractId: ProviderBaselineExecutorContractId,
  implementationClosureDigestValue: string,
): ExecutionContractDefinition {
  const descriptors = PROVIDER_BASELINE_CASE_DESCRIPTORS.filter(
    (descriptor) => descriptor.executorContractId === executorContractId,
  );
  const evidencePredicateDefinitions: EvidencePredicateDefinition[] = descriptors.flatMap((descriptor) => [
    { evidencePredicateId: descriptor.evidencePredicateIds[0], requiredEvidencePredicateIds: [] },
    { evidencePredicateId: descriptor.evidencePredicateIds[1], requiredEvidencePredicateIds: [descriptor.evidencePredicateIds[0]] },
    { evidencePredicateId: descriptor.evidencePredicateIds[2], requiredEvidencePredicateIds: [descriptor.evidencePredicateIds[1]] },
  ]);
  const semanticBody = {
    executorContractId,
    providerApiId: routeByExecutorContractId[executorContractId],
    supportedEvidencePredicateIds: evidencePredicateDefinitions.map(
      (definition) => definition.evidencePredicateId,
    ),
    evidencePredicateDefinitions,
  };
  return {
    executorContractId,
    executorContractRevision: contentDigest(
      'live-conformance-executor-contract-revision.v1',
      semanticBody as unknown as JsonValue,
    ),
    implementationClosureDigest: implementationClosureDigestValue,
    supportedEvidencePredicateIds: semanticBody.supportedEvidencePredicateIds,
    evidencePredicateDefinitions,
  };
}

export function createProviderBaselineScenarioContractRegistry(
  implementationClosureDigestValue: string,
): ScenarioContractRegistrySnapshot {
  const executionContractIds = Object.values(PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS);
  const executionContracts = executionContractIds.map((executorContractId) => executionContract(
    executorContractId,
    implementationClosureDigestValue,
  ));
  const executionById = new Map(executionContracts.map((contract) => [contract.executorContractId, contract]));
  const scenarioContracts = PROVIDER_BASELINE_SCENARIO_SPECS.map((scenario) => {
    const execution = executionById.get(scenario.executorContractId);
    if (execution === undefined) throw new Error(`Missing executor contract ${scenario.executorContractId}`);
    const semanticRevision = {
      caseId: scenario.caseId,
      providerApiId: scenario.providerApiId,
      minCalls: scenario.minCalls,
      maxCalls: scenario.maxCalls,
      behaviorContractIds: scenario.behaviorContractIds,
      parameterValues: scenario.parameterValues,
      evidencePredicateIds: scenario.evidencePredicateIds,
    };
    return createScenarioContractDefinition({
      scenarioContractId: scenario.scenarioContractId,
      scenarioRevision: contentDigest(
        'live-conformance-provider-baseline-scenario-revision.v1',
        semanticRevision as unknown as JsonValue,
      ),
      executorContractId: execution.executorContractId,
      executorContractRevision: execution.executorContractRevision,
      evidencePredicateIds: [...scenario.evidencePredicateIds],
    });
  });
  return createScenarioContractRegistrySnapshot({
    schemaVersion: 'live-conformance-scenario-contract-registry.v1',
    registryRevision: contentDigest('live-conformance-provider-baseline-registry-revision.v1', {
      cohortId: PROVIDER_BASELINE_COHORT_ID,
      executionContracts: executionContracts.map((contract) => ({
        executorContractId: contract.executorContractId,
        executorContractRevision: contract.executorContractRevision,
        implementationClosureDigest: contract.implementationClosureDigest,
      })),
      scenarioContracts: scenarioContracts.map((contract) => ({
        scenarioContractId: contract.scenarioContractId,
        scenarioRevision: contract.scenarioRevision,
        contentDigest: contract.contentDigest,
      })),
    }),
    executionContracts,
    scenarioContracts,
  });
}
