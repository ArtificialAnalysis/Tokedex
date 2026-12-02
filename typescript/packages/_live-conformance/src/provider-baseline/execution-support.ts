// Historical cohort declarations. Executable predicates are retired.
export const PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS = Object.freeze({
  openaiChatCompletions: 'executor.openai.chat-completions.presdk.v1',
  openaiResponses: 'executor.openai.responses.presdk.v1',
  anthropicMessages: 'executor.anthropic.messages.presdk.v1',
  googleGenerateContent: 'executor.google.generate-content.presdk.v1',
} as const);

export type ProviderBaselineExecutorContractId =
  (typeof PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS)[keyof typeof PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS];

export const PROVIDER_BASELINE_CASES = Object.freeze([
  ['openai.chat-completions.buffered-history.v1', 'openai-chat-completions', PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.openaiChatCompletions, 1, 1],
  ['openai.chat-completions.streaming-text.v1', 'openai-chat-completions', PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.openaiChatCompletions, 1, 1],
  ['openai.chat-completions.function-continuation.v1', 'openai-chat-completions', PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.openaiChatCompletions, 2, 2],
  ['openai.responses.buffered-reasoning.v1', 'openai-responses', PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.openaiResponses, 1, 1],
  ['openai.responses.streaming-reasoning-terminal.v1', 'openai-responses', PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.openaiResponses, 1, 1],
  ['openai.responses.function-provider-state-continuation.v1', 'openai-responses', PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.openaiResponses, 2, 2],
  ['anthropic.messages.buffered-history.v1', 'anthropic-messages', PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.anthropicMessages, 1, 1],
  ['anthropic.messages.streaming-text.v1', 'anthropic-messages', PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.anthropicMessages, 1, 1],
  ['anthropic.messages.buffered-reasoning-state.v1', 'anthropic-messages', PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.anthropicMessages, 1, 1],
  ['anthropic.messages.reasoning-tool-signed-continuation.v1', 'anthropic-messages', PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.anthropicMessages, 2, 3],
  ['google.generate-content.buffered-history.v1', 'google-generate-content', PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.googleGenerateContent, 1, 1],
  ['google.generate-content.streaming-text-terminal.v1', 'google-generate-content', PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.googleGenerateContent, 1, 1],
  ['google.generate-content.buffered-reasoning-visible.v1', 'google-generate-content', PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.googleGenerateContent, 1, 1],
  ['google.generate-content.signed-function-continuation.v1', 'google-generate-content', PROVIDER_BASELINE_EXECUTOR_CONTRACT_IDS.googleGenerateContent, 2, 2],
] as const);

export type ProviderBaselineCaseId = (typeof PROVIDER_BASELINE_CASES)[number][0];
export type ProviderBaselineProviderApiId = (typeof PROVIDER_BASELINE_CASES)[number][1];

export interface ProviderBaselineCaseDescriptor {
  readonly caseId: ProviderBaselineCaseId;
  readonly providerApiId: ProviderBaselineProviderApiId;
  readonly executorContractId: ProviderBaselineExecutorContractId;
  readonly minCalls: number;
  readonly maxCalls: number;
  readonly evidencePredicateIds: readonly [string, string, string];
}

export const PROVIDER_BASELINE_CASE_DESCRIPTORS: readonly ProviderBaselineCaseDescriptor[] = Object.freeze(
  PROVIDER_BASELINE_CASES.map(([caseId, providerApiId, executorContractId, minCalls, maxCalls]) => Object.freeze({
    caseId,
    providerApiId,
    executorContractId,
    minCalls,
    maxCalls,
    evidencePredicateIds: Object.freeze([
      `${caseId}.request-authority`,
      `${caseId}.single-native-attempt`,
      `${caseId}.behavior-evidence`,
    ]) as readonly [string, string, string],
  })),
);
