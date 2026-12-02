import type { SlotReference, TenantSlot } from '@tokedex/provider-configuration/tenant-slots';
import type { AuthProfileDefinition, NativeTransport } from '@tokedex/provider-configuration';

export const DIRECT_PROVIDER_IDS = ['anthropic', 'google', 'openai'] as const;

export type DirectProviderId = (typeof DIRECT_PROVIDER_IDS)[number];
export type TrustedAdapterId = DirectProviderId;
export type ProviderAPIProtocol =
  | 'anthropic.messages'
  | 'google.generate-content'
  | 'openai.chat-completions'
  | 'openai.responses';
export type ResponseMode = 'buffered' | 'streaming';

export interface Provider {
  readonly id: DirectProviderId;
  readonly name: string;
}

export type ProviderAPIAuth = AuthProfileDefinition;

export interface ProviderAPIOperation {
  readonly id: string;
  readonly method: 'POST';
  readonly pathTemplate: string;
  readonly responseMode: ResponseMode;
}

export interface ProviderAPI {
  readonly id: string;
  readonly providerId: DirectProviderId;
  readonly origin: string;
  readonly slots?: Readonly<Record<string, TenantSlot>> | undefined;
  readonly auth: ProviderAPIAuth;
  readonly nativeTransport?: NativeTransport | undefined;
  readonly protocol: ProviderAPIProtocol;
  readonly trustedAdapter: TrustedAdapterId;
  readonly requiredHeaders: Readonly<Record<string, string>>;
  readonly operations: readonly ProviderAPIOperation[];
}

export interface Model {
  readonly id: string;
}

export interface Endpoint {
  readonly id: string;
  readonly modelId: string;
  readonly providerApiId: string;
  readonly providerModelId: string;
  readonly modelPathSegments?: readonly string[] | undefined;
}

export interface ProviderTenant {
  readonly id: string;
  readonly providerId: DirectProviderId;
  readonly slotResolverRefs?: Readonly<Record<string, SlotReference>> | undefined;
  readonly modelOverrides?: Readonly<Record<string, string>> | undefined;
  readonly credential: {
    readonly source: 'environment';
    readonly name: string;
  };
  readonly endpointIds: readonly string[];
}

export interface Deployment {
  readonly id: string;
  readonly endpointId: string;
  readonly providerTenantId: string;
  readonly publicModelId: string;
  readonly limits: {
    readonly maxNativeAttempts: 1;
    /** The model's reviewed output ceiling, carried for the wires that require one. */
    readonly maxOutputTokens?: number | undefined;
  };
}

export interface DirectProviderAPIsSource {
  readonly schemaVersion: 1;
  readonly providers: readonly Provider[];
  readonly providerApis: readonly ProviderAPI[];
  readonly models: readonly Model[];
  readonly endpoints: readonly Endpoint[];
  readonly providerTenants: readonly ProviderTenant[];
  readonly deployments: readonly Deployment[];
}

export type DirectProviderAPIsRuntimeConfig = DirectProviderAPIsSource;
