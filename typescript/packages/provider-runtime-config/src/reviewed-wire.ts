import type {
  DirectProviderId,
  ProviderAPIAuth,
  ProviderAPIOperation,
  ProviderAPIProtocol,
  TrustedAdapterId,
} from './types.js';

import { staticAuthProfiles as authProfiles } from '@tokedex/provider-configuration';
export { authProfiles };

export const trustedImplementations = {
  'anthropic.direct': 'anthropic',
  'google.direct': 'google',
  'openai.direct': 'openai',
} as const satisfies Readonly<Record<string, TrustedAdapterId>>;

export const directProviderContracts = {
  anthropic: {
    name: 'Anthropic',
    origin: 'https://api.anthropic.com',
    auth: authProfiles['anthropic.api-key'],
  },
  google: {
    name: 'Google',
    origin: 'https://generativelanguage.googleapis.com',
    auth: authProfiles['google.api-key'],
  },
  openai: {
    name: 'OpenAI',
    origin: 'https://api.openai.com',
    auth: authProfiles['openai.bearer'],
  },
} as const satisfies Readonly<Record<DirectProviderId, {
  readonly name: string;
  readonly origin: string;
  readonly auth: ProviderAPIAuth;
}>>;

export const reviewedRequiredHeaders = {
  'anthropic.messages': { 'anthropic-version': '2023-06-01' },
  'google.generate-content': {},
  'openai.chat-completions': {},
  'openai.responses': {},
} as const satisfies Readonly<Record<ProviderAPIProtocol, Readonly<Record<string, string>>>>;

export const reviewedOperations = {
  'anthropic.messages': [
    { id: 'create', method: 'POST', pathTemplate: '/v1/messages', responseMode: 'buffered' },
    { id: 'stream', method: 'POST', pathTemplate: '/v1/messages', responseMode: 'streaming' },
  ],
  'google.generate-content': [
    {
      id: 'generate-content',
      method: 'POST',
      pathTemplate: '/v1beta/models/{model}:generateContent',
      responseMode: 'buffered',
    },
    {
      id: 'stream-generate-content',
      method: 'POST',
      pathTemplate: '/v1beta/models/{model}:streamGenerateContent?alt=sse',
      responseMode: 'streaming',
    },
  ],
  'openai.chat-completions': [
    { id: 'create', method: 'POST', pathTemplate: '/v1/chat/completions', responseMode: 'buffered' },
    { id: 'stream', method: 'POST', pathTemplate: '/v1/chat/completions', responseMode: 'streaming' },
  ],
  'openai.responses': [
    { id: 'create', method: 'POST', pathTemplate: '/v1/responses', responseMode: 'buffered' },
    { id: 'stream', method: 'POST', pathTemplate: '/v1/responses', responseMode: 'streaming' },
  ],
} as const satisfies Readonly<Record<ProviderAPIProtocol, readonly ProviderAPIOperation[]>>;

export function isProviderAPIProtocol(value: string): value is ProviderAPIProtocol {
  return Object.hasOwn(reviewedOperations, value);
}
