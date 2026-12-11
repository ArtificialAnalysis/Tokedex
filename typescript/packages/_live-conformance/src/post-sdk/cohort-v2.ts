/**
 * Reviewed offline cohort selection. These are compiled Group identifiers, not
 * hand-authored provider destinations: each executor still derives wire facts
 * from the admitted deployment and operation.
 */
export const POST_SDK_GATEWAY_CELLS_V2 = Object.freeze([
  { id: 'openai-chat-buffered', groupId: 'openai-gpt-5-6-luna-chat', deploymentId: 'openai-responses--gpt-5.6-luna--default', model: 'gpt-5.6-luna', publicModelId: 'openai/gpt-5.6-luna', clientDialectId: 'openai.chat-completions', providerDialectId: 'openai.responses', stream: false },
  { id: 'openai-chat-streamed', groupId: 'openai-gpt-5-6-luna-chat', deploymentId: 'openai-responses--gpt-5.6-luna--default', model: 'gpt-5.6-luna', publicModelId: 'openai/gpt-5.6-luna', clientDialectId: 'openai.chat-completions', providerDialectId: 'openai.responses', stream: true },
  { id: 'openai-responses-buffered', groupId: 'openai-gpt-5-6-luna-responses', deploymentId: 'openai-responses--gpt-5.6-luna--default', model: 'gpt-5.6-luna', publicModelId: 'openai/gpt-5.6-luna', providerDialectId: 'openai.responses', stream: false },
  { id: 'openai-responses-streamed', groupId: 'openai-gpt-5-6-luna-responses', deploymentId: 'openai-responses--gpt-5.6-luna--default', model: 'gpt-5.6-luna', publicModelId: 'openai/gpt-5.6-luna', providerDialectId: 'openai.responses', stream: true },
  { id: 'anthropic-messages-buffered', groupId: 'anthropic-claude-sonnet-5-messages', deploymentId: 'anthropic-messages--claude-sonnet-5--default', model: 'claude-sonnet-5', publicModelId: 'anthropic/claude-sonnet-5', providerDialectId: 'anthropic.messages', stream: false },
  { id: 'anthropic-messages-streamed', groupId: 'anthropic-claude-sonnet-5-messages', deploymentId: 'anthropic-messages--claude-sonnet-5--default', model: 'claude-sonnet-5', publicModelId: 'anthropic/claude-sonnet-5', providerDialectId: 'anthropic.messages', stream: true },
  { id: 'google-generate-content-buffered', groupId: 'google-gemini-3-5-flash-lite-generate-content', deploymentId: 'google-generate-content--gemini-3.5-flash-lite--default', model: 'gemini-3.5-flash-lite', publicModelId: 'google/gemini-3.5-flash-lite', providerDialectId: 'google.generate-content', stream: false },
  { id: 'google-generate-content-streamed', groupId: 'google-gemini-3-5-flash-lite-generate-content', deploymentId: 'google-generate-content--gemini-3.5-flash-lite--default', model: 'gemini-3.5-flash-lite', publicModelId: 'google/gemini-3.5-flash-lite', providerDialectId: 'google.generate-content', stream: true },
] as const);

export type PostSdkGatewayCellV2 = typeof POST_SDK_GATEWAY_CELLS_V2[number];

/**
 * Offline gateway-artifact coverage may grow without changing the sealed paid
 * measurement cohort or its call budget. These are still compiled Group and
 * deployment identities, not provider-selected test routes.
 */
export const POST_SDK_OFFLINE_GATEWAY_EXTENSION_CELLS_V2 = Object.freeze([
  { id: 'anthropic-messages-to-openai-responses-buffered', groupId: 'anthropic-chat-latest-messages', deploymentId: 'openai-responses--chat-latest--default', model: 'chat-latest', publicModelId: 'openai/gpt-chat-latest', clientDialectId: 'anthropic.messages', providerDialectId: 'openai.responses', stream: false },
  { id: 'anthropic-messages-to-openai-responses-streamed', groupId: 'anthropic-chat-latest-messages', deploymentId: 'openai-responses--chat-latest--default', model: 'chat-latest', publicModelId: 'openai/gpt-chat-latest', clientDialectId: 'anthropic.messages', providerDialectId: 'openai.responses', stream: true },
  { id: 'openai-chat-to-anthropic-messages-buffered', groupId: 'openai-chat-claude-sonnet-5', deploymentId: 'anthropic-messages--claude-sonnet-5--default', model: 'claude-sonnet-5', publicModelId: 'anthropic/claude-sonnet-5', clientDialectId: 'openai.chat-completions', providerDialectId: 'anthropic.messages', stream: false },
  { id: 'openai-chat-to-anthropic-messages-streamed', groupId: 'openai-chat-claude-sonnet-5', deploymentId: 'anthropic-messages--claude-sonnet-5--default', model: 'claude-sonnet-5', publicModelId: 'anthropic/claude-sonnet-5', clientDialectId: 'openai.chat-completions', providerDialectId: 'anthropic.messages', stream: true },
] as const);

export const POST_SDK_OFFLINE_GATEWAY_CELLS_V2 = Object.freeze([
  ...POST_SDK_GATEWAY_CELLS_V2,
  ...POST_SDK_OFFLINE_GATEWAY_EXTENSION_CELLS_V2,
] as const);

export type PostSdkOfflineGatewayCellV2 = typeof POST_SDK_OFFLINE_GATEWAY_CELLS_V2[number];

/**
 * Fourteen explicit consumed-SDK scenario semantics. The adaptive Sonnet
 * continuation permits at most two unforced initial tool-selection calls,
 * followed by exactly one signed tool-result replay. The full cohort therefore
 * reserves 19--20 calls, including the three-call Responses roundtrip.
 * Sonnet 5 uses its compiled adaptive contracts, never a historical
 * manual-thinking substitute.
 */
export const POST_SDK_RICH_SCENARIOS_V2 = Object.freeze([
  { id: 'openai-chat-buffered-history', cellId: 'openai-chat-buffered', minCalls: 1, maxCalls: 1, kind: 'history', behaviorContractIds: ['behavior.responses.history.v1'], parameterValues: [] },
  { id: 'openai-chat-streaming-text', cellId: 'openai-chat-streamed', minCalls: 1, maxCalls: 1, kind: 'stream-text-terminal', behaviorContractIds: ['behavior.openai.responses.streaming.v1'], parameterValues: [] },
  { id: 'openai-chat-function-continuation-reasoning-none', cellId: 'openai-chat-buffered', minCalls: 2, maxCalls: 2, kind: 'function-continuation', behaviorContractIds: ['behavior.responses.history.v1', 'behavior.openai.responses.function-roundtrip.v1', 'behavior.openai.responses.reasoning.v1'], parameterValues: [{ behaviorContractId: 'behavior.openai.responses.reasoning.v1', parameterId: 'reasoning.effort', value: 'none' }] },
  { id: 'openai-responses-buffered-reasoning-low', cellId: 'openai-responses-buffered', minCalls: 1, maxCalls: 1, kind: 'reasoning-low', behaviorContractIds: ['behavior.responses.history.v1', 'behavior.openai.responses.reasoning.v1'], parameterValues: [{ behaviorContractId: 'behavior.openai.responses.reasoning.v1', parameterId: 'reasoning.effort', value: 'low' }] },
  { id: 'openai-responses-streaming-reasoning-terminal-low', cellId: 'openai-responses-streamed', minCalls: 1, maxCalls: 1, kind: 'stream-reasoning-terminal-low', behaviorContractIds: ['behavior.openai.responses.streaming.v1', 'behavior.openai.responses.reasoning.v1'], parameterValues: [{ behaviorContractId: 'behavior.openai.responses.reasoning.v1', parameterId: 'reasoning.effort', value: 'low' }] },
  { id: 'openai-responses-function-encrypted-state-three-turn-tool-roundtrip-low', cellId: 'openai-responses-streamed', minCalls: 3, maxCalls: 3, kind: 'function-encrypted-state-three-turn-tool-roundtrip-low', behaviorContractIds: ['behavior.responses.history.v1', 'behavior.openai.responses.function-roundtrip.v1', 'behavior.openai.responses.reasoning.v1', 'behavior.openai.responses.provider-state-continuation.v1'], parameterValues: [{ behaviorContractId: 'behavior.openai.responses.reasoning.v1', parameterId: 'reasoning.effort', value: 'low' }, { behaviorContractId: 'behavior.openai.responses.provider-state-continuation.v1', parameterId: 'continuation.provider-state-kind', value: 'encrypted-reasoning' }] },
  { id: 'anthropic-buffered-history', cellId: 'anthropic-messages-buffered', minCalls: 1, maxCalls: 1, kind: 'history', behaviorContractIds: ['behavior.chat.history.v1'], parameterValues: [] },
  { id: 'anthropic-streaming-text', cellId: 'anthropic-messages-streamed', minCalls: 1, maxCalls: 1, kind: 'stream-text-terminal', behaviorContractIds: ['behavior.anthropic.messages.streaming.v1'], parameterValues: [] },
  { id: 'anthropic-buffered-adaptive-signed-state-xhigh-math', cellId: 'anthropic-messages-buffered', minCalls: 1, maxCalls: 1, kind: 'adaptive-reasoning-state', behaviorContractIds: ['behavior.anthropic.messages.adaptive-reasoning.v1', 'behavior.anthropic.messages.adaptive-signed-reasoning-state.v1'], parameterValues: [{ behaviorContractId: 'behavior.anthropic.messages.adaptive-reasoning.v1', parameterId: 'reasoning.mode', value: 'adaptive' }, { behaviorContractId: 'behavior.anthropic.messages.adaptive-reasoning.v1', parameterId: 'reasoning.effort', value: 'xhigh' }, { behaviorContractId: 'behavior.anthropic.messages.adaptive-signed-reasoning-state.v1', parameterId: 'continuation.signed-state-kind', value: 'thinking-signature' }] },
  { id: 'anthropic-adaptive-reasoning-signed-tool-continuation', cellId: 'anthropic-messages-streamed', minCalls: 2, maxCalls: 3, kind: 'adaptive-signed-tool-continuation', behaviorContractIds: ['behavior.chat.history.v1', 'behavior.anthropic.messages.function-roundtrip.v1', 'behavior.anthropic.messages.adaptive-reasoning.v1', 'behavior.anthropic.messages.adaptive-signed-reasoning-state.v1', 'behavior.anthropic.messages.adaptive-signed-tool-continuation.v1'], parameterValues: [{ behaviorContractId: 'behavior.anthropic.messages.adaptive-reasoning.v1', parameterId: 'reasoning.mode', value: 'adaptive' }, { behaviorContractId: 'behavior.anthropic.messages.adaptive-reasoning.v1', parameterId: 'reasoning.effort', value: 'high' }, { behaviorContractId: 'behavior.anthropic.messages.adaptive-signed-reasoning-state.v1', parameterId: 'continuation.signed-state-kind', value: 'thinking-signature' }] },
  { id: 'google-buffered-history', cellId: 'google-generate-content-buffered', minCalls: 1, maxCalls: 1, kind: 'history', behaviorContractIds: ['behavior.chat.history.v1'], parameterValues: [] },
  { id: 'google-streaming-text-terminal', cellId: 'google-generate-content-streamed', minCalls: 1, maxCalls: 1, kind: 'stream-text-terminal', behaviorContractIds: ['behavior.google.generate-content.streaming.v1'], parameterValues: [] },
  { id: 'google-buffered-visible-reasoning-budget-256', cellId: 'google-generate-content-buffered', minCalls: 1, maxCalls: 1, kind: 'visible-reasoning-budget-256', behaviorContractIds: ['behavior.google.generate-content.reasoning.v2', 'behavior.google.generate-content.include-thoughts.v2'], parameterValues: [{ behaviorContractId: 'behavior.google.generate-content.reasoning.v2', parameterId: 'reasoning.thinking-budget-tokens', value: 256 }, { behaviorContractId: 'behavior.google.generate-content.include-thoughts.v2', parameterId: 'reasoning.include-thoughts', value: true }] },
  { id: 'google-signed-function-continuation-reasoning', cellId: 'google-generate-content-streamed', minCalls: 2, maxCalls: 2, kind: 'signed-function-continuation-reasoning', behaviorContractIds: ['behavior.chat.history.v1', 'behavior.google.generate-content.function-roundtrip.v1', 'behavior.google.generate-content.reasoning.v2', 'behavior.google.generate-content.include-thoughts.v2', 'behavior.google.generate-content.signed-tool-continuation.v1'], parameterValues: [{ behaviorContractId: 'behavior.google.generate-content.reasoning.v2', parameterId: 'reasoning.thinking-budget-tokens', value: 256 }, { behaviorContractId: 'behavior.google.generate-content.include-thoughts.v2', parameterId: 'reasoning.include-thoughts', value: true }, { behaviorContractId: 'behavior.google.generate-content.signed-tool-continuation.v1', parameterId: 'continuation.signed-state-kind', value: 'thought-signature' }] },
] as const);

export function assertPostSdkCohortBoundsV2(): void {
  if (POST_SDK_GATEWAY_CELLS_V2.length !== 8) throw new Error('post-SDK gateway cohort must retain the sealed eight-cell measurement set');
  if (POST_SDK_RICH_SCENARIOS_V2.length !== 14) throw new Error('post-SDK rich cohort must contain fourteen explicit scenarios');
  const minCalls = POST_SDK_RICH_SCENARIOS_V2.reduce((total, scenario) => total + scenario.minCalls, 0);
  const maxCalls = POST_SDK_RICH_SCENARIOS_V2.reduce((total, scenario) => total + scenario.maxCalls, 0);
  if (minCalls !== 19 || maxCalls !== 20) throw new Error('post-SDK rich cohort must reserve exactly nineteen to twenty SDK calls');
}
