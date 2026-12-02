import type { AuthProfileDefinition } from './schemas.js';

/** Installed static wire profiles; existing literal artifacts carry their IDs only. */
export const staticAuthProfiles = {
  'anthropic.api-key': { type: 'api-key', header: 'x-api-key' },
  'cohere.bearer': { type: 'bearer', header: 'authorization' },
  'google.api-key': { type: 'api-key', header: 'x-goog-api-key' },
  'openai.bearer': { type: 'bearer', header: 'authorization' },
} as const satisfies Readonly<Record<string, AuthProfileDefinition>>;
