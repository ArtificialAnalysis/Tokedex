import type { ProviderCapability } from '@tokedex/core/provider-utils';
import type { GatewayProviderKind } from '../contracts/provider-kinds.js';

/** Provider metadata for credential setup and direct SDK documentation. */
export interface ProviderDescriptor {
  readonly displayName: string;
  readonly apiKeyUrl?: string;
  readonly defaultEnvVar: string;
  readonly defaultEnvVarAliases?: readonly string[];
  readonly apiKeyRequired: boolean;
  readonly baseUrlRequired: boolean;
  readonly defaultCapabilities: readonly ProviderCapability[];
  readonly providerSlot: 'openai' | 'anthropic' | 'google';
}

export const PROVIDER_DESCRIPTORS: Readonly<Record<GatewayProviderKind, ProviderDescriptor>> = {
  "openai": {
    "displayName": "OpenAI",
    "apiKeyUrl": "https://platform.openai.com/api-keys",
    "defaultEnvVar": "OPENAI_API_KEY",
    "apiKeyRequired": true,
    "baseUrlRequired": false,
    "defaultCapabilities": [
      "streaming",
      "toolCalling",
      "parallelToolCalls",
      "structuredOutput",
      "vision",
      "multipleSystemMessages"
    ],
    "providerSlot": "openai"
  },
  "anthropic": {
    "displayName": "Anthropic",
    "apiKeyUrl": "https://console.anthropic.com/settings/keys",
    "defaultEnvVar": "ANTHROPIC_API_KEY",
    "apiKeyRequired": true,
    "baseUrlRequired": false,
    "defaultCapabilities": [
      "streaming",
      "toolCalling",
      "parallelToolCalls",
      "structuredOutput",
      "vision",
      "reasoning",
      "cacheControlHints",
      "multipleSystemMessages"
    ],
    "providerSlot": "anthropic"
  },
  "google": {
    "displayName": "Google",
    "apiKeyUrl": "https://aistudio.google.com/app/apikey",
    "defaultEnvVar": "GEMINI_API_KEY",
    "defaultEnvVarAliases": [
      "GOOGLE_AI_API_KEY"
    ],
    "apiKeyRequired": true,
    "baseUrlRequired": false,
    "defaultCapabilities": [
      "streaming",
      "toolCalling",
      "structuredOutput",
      "vision",
      "reasoning"
    ],
    "providerSlot": "google"
  },
  "openai-compatible": {
    "displayName": "OpenAI-compatible",
    "defaultEnvVar": "OPENAI_COMPATIBLE_API_KEY",
    "apiKeyRequired": false,
    "baseUrlRequired": true,
    "defaultCapabilities": [
      "streaming"
    ],
    "providerSlot": "openai"
  }
};
