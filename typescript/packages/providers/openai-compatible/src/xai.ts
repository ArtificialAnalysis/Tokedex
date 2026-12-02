import { ConfigurationError, type ProviderClient } from '@tokedex/core';
import type { RequestAuthorizer } from '@tokedex/core/provider-utils';
import type { InputModality } from '@tokedex/codecs/internal/input-admission';

import {
  openAiCompatible,
  type ApiKeyResolver,
  type OpenAiCompatibleOptions,
} from './openai-compatible.js';
import { createXaiResponsesClient } from './xai-responses.js';

export interface XaiChatCompletionsOptions
  extends Omit<OpenAiCompatibleOptions, 'apiKey' | 'baseUrl' | 'name' | 'pathPrefix' | 'reviewedHost'> {
  /** Explicit credentials take precedence over the `XAI_API_KEY` environment variable. */
  readonly apiKey?: string | ApiKeyResolver;
  /** xAI's Chat Completions API, the default. It reads text and images, not files. */
  readonly api?: 'chat_completions';
}

export interface XaiResponsesOptions {
  /**
   * xAI's Responses API, for every request: the canonical methods and the
   * Chat lane (`chat()` / `stream()`) alike. It reads files such as PDFs,
   * which Chat Completions refuses. A request it cannot carry, such as one
   * with stop sequences, is refused before dispatch.
   */
  readonly api: 'responses';
  /** Explicit credentials take precedence over the `XAI_API_KEY` environment variable. */
  readonly apiKey?: string | ApiKeyResolver;
  readonly authorize?: RequestAuthorizer;
  readonly headers?: Readonly<Record<string, string>>;
  // For tests: inject a custom fetch (msw, undici MockAgent, etc.).
  readonly fetch?: typeof fetch;
  readonly keepRaw?: boolean;
  /**
   * The input kinds a model the catalogue does not review accepts. A model it
   * reviews on xAI's Responses API takes exactly the kinds it admits there.
   * Absent, a request carrying image, document, audio or video input to an
   * unreviewed model is refused before dispatch.
   */
  readonly inputModalities?: readonly InputModality[];
}

export type XaiOptions = XaiChatCompletionsOptions | XaiResponsesOptions;

const XAI_BASE_URL = 'https://api.x.ai';

const RESPONSES_OPTIONS = new Set(['api', 'apiKey', 'authorize', 'headers', 'fetch', 'keepRaw', 'inputModalities']);

/**
 * Build an xAI provider. It calls xAI's OpenAI-compatible Chat Completions
 * API, which the router reviewed, unless `api` is `responses`.
 */
export function xai(opts: XaiOptions = {}): ProviderClient {
  const apiKey = normalizeXaiApiKey(opts.apiKey);
  if (opts.api === 'responses') {
    const unsupported = Object.entries(opts).filter(([key, value]) => value !== undefined && !RESPONSES_OPTIONS.has(key)).map(([key]) => key);
    if (unsupported.length > 0) throw invalidXaiConfig(`xai(): ${unsupported.join(', ')} cannot be set with api: 'responses'`);
    return createXaiResponsesClient({ ...opts, apiKey });
  }
  if (opts.api !== undefined && opts.api !== 'chat_completions') throw invalidXaiConfig("xai(): api must be 'chat_completions' or 'responses'");
  const { api: _api, ...chatOptions } = opts;
  return openAiCompatible({
    ...chatOptions,
    apiKey,
    baseUrl: XAI_BASE_URL,
    pathPrefix: '/v1',
    name: 'xai',
    reviewedHost: 'xai',
  });
}

function normalizeXaiApiKey(value: unknown): string | ApiKeyResolver {
  if (value === undefined) return requireXaiApiKey;
  if (typeof value === 'string') {
    if (value !== '') return value;
    throw invalidXaiConfig('xai(): apiKey is required');
  }
  if (typeof value === 'function') {
    return async (): Promise<string> => {
      const resolved: unknown = await (value as ApiKeyResolver)();
      if (typeof resolved !== 'string' || resolved === '') {
        throw invalidXaiConfig('xai(): apiKey resolver must return a non-empty string');
      }
      return resolved;
    };
  }
  throw invalidXaiConfig('xai(): apiKey must be a string or resolver');
}

function invalidXaiConfig(message: string): ConfigurationError {
  return new ConfigurationError({
    kind: 'Configuration',
    subkind: 'InvalidConfig',
    message,
  });
}

function requireXaiApiKey(): string {
  const runtime = globalThis as typeof globalThis & {
    readonly process?: { readonly env?: Readonly<Record<string, string | undefined>> };
  };
  const value = runtime.process?.env?.['XAI_API_KEY'];
  if (value !== undefined && value !== '') return value;
  throw new ConfigurationError({
    kind: 'Configuration',
    subkind: 'InvalidConfig',
    message: 'xai(): apiKey is required; pass apiKey or set XAI_API_KEY',
  });
}
