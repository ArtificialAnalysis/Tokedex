// Provider kinds exposed by the direct SDK factories and credential metadata.
export const PROVIDER_KINDS = ['openai', 'anthropic', 'google', 'openai-compatible'] as const;

export type GatewayProviderKind = (typeof PROVIDER_KINDS)[number];
