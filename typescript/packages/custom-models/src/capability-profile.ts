import type { BehaviorContractBinding, OperatorCapabilityProfile } from '@tokedex/provider-configuration';

export const OPERATOR_PROTOCOLS = Object.freeze(['openai.chat-completions', 'openai.responses', 'anthropic.messages'] as const);
export type OperatorProtocol = typeof OPERATOR_PROTOCOLS[number];

export function isOperatorProtocol(value: unknown): value is OperatorProtocol {
  return (OPERATOR_PROTOCOLS as readonly unknown[]).includes(value);
}

/** The installed conservative Messages version; declarations cannot opt into beta wire behavior. */
export const OPERATOR_MESSAGES_API_VERSION = '2023-06-01';

function bindings(ids: readonly string[]): readonly BehaviorContractBinding[] {
  return Object.freeze(ids.map((behaviorContractId) => {
    const parameterBindings: [] = [];
    Object.freeze(parameterBindings);
    return Object.freeze({ behaviorContractId, parameterBindings });
  }));
}

/** Server routes add their protocol's reasoning controls from the installed projection. */
export const OPERATOR_CAPABILITY_PROFILE: OperatorCapabilityProfile = Object.freeze({
  providerId: 'operator',
  providerApiPrefix: 'operator-',
  adapterId: 'operator.chat-completions',
  adapterVersion: '1.0.0',
  trustedImplementationId: 'operator.openai-compatible',
  operationId: 'chat.completions',
  nativeOperationId: 'openai.chat-completions.create',
  behaviorBindings: bindings([
    'behavior.chat.history.v1',
    'behavior.openai.chat-completions.streaming.v1',
    'behavior.openai.chat-completions.function-roundtrip.v1',
  ]),
});

export const OPERATOR_RESPONSES_PROFILE: OperatorCapabilityProfile = Object.freeze({
  providerId: 'operator', providerApiPrefix: 'operator-', adapterId: 'operator.responses', adapterVersion: '1.0.0',
  trustedImplementationId: 'operator.responses', operationId: 'responses', nativeOperationId: 'openai.responses.create',
  behaviorBindings: bindings(['behavior.responses.history.v1', 'behavior.openai.responses.streaming.v1', 'behavior.openai.responses.function-roundtrip.v1']),
});

export const OPERATOR_MESSAGES_PROFILE: OperatorCapabilityProfile = Object.freeze({
  providerId: 'operator', providerApiPrefix: 'operator-', adapterId: 'operator.messages', adapterVersion: '1.0.0',
  trustedImplementationId: 'operator.messages', operationId: 'chat.completions', nativeOperationId: 'anthropic.messages.create',
  native: Object.freeze({ adapterId: 'operator.messages', messagesWire: Object.freeze({
    midConversationSystem: 'absent', thinkingBlock: 'accepted', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'accepted',
  }) }),
  behaviorBindings: bindings(['behavior.chat.history.v1', 'behavior.anthropic.messages.streaming.v1', 'behavior.anthropic.messages.function-roundtrip.v1']),
});

export const OPERATOR_CAPABILITY_PROFILES = Object.freeze([OPERATOR_CAPABILITY_PROFILE, OPERATOR_RESPONSES_PROFILE, OPERATOR_MESSAGES_PROFILE]);

export function operatorProfile(protocol: OperatorProtocol): OperatorCapabilityProfile {
  switch (protocol) {
    case 'openai.chat-completions': return OPERATOR_CAPABILITY_PROFILE;
    case 'openai.responses': return OPERATOR_RESPONSES_PROFILE;
    case 'anthropic.messages': return OPERATOR_MESSAGES_PROFILE;
  }
}
