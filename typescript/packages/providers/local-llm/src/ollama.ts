import type { ProviderClient } from '@tokedex/core';
import { openAiCompatible, type LocalLlmDeclarativeCapability, type ApiKeyResolver } from '@tokedex/openai-compatible';

// Ollama's OpenAI-compatible API lives at `${baseUrl}/v1/chat/completions`.
// The native Ollama API (`/api/chat`, `/api/generate`) has a different
// shape and is intentionally out of scope for v0.1 — the compat endpoint
// covers the common cases via the OpenAI Chat encoder.
const OLLAMA_DEFAULT_BASE_URL = 'http://localhost:11434';

export interface OllamaOptions {
  /**
   * Base URL of the Ollama HTTP server. Defaults to Ollama's standard
   * local address, `http://localhost:11434`. Set this when Ollama is
   * bound to a non-default port or a remote machine.
   */
  readonly baseUrl?: string;

  /**
   * Optional API key. Ollama does not require authentication for the
   * local server; the parameter exists for parity with other factories
   * and for users who put Ollama behind an auth proxy.
   */
  readonly apiKey?: string | ApiKeyResolver;

  /**
   * Additional declarative capabilities to advertise. `streaming` is
   * always declared. Ollama's capability story is **model-dependent**.
   * Recent Ollama builds support `tools` for tool-capable models
   * (llama3.1+, mistral-nemo, qwen2.5+), but many community models do
   * not. Declare what your loaded model actually supports.
   */
  readonly capabilities?: ReadonlyArray<LocalLlmDeclarativeCapability>;

  readonly defaultArgs?: Readonly<Record<string, unknown>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
  readonly keepRaw?: boolean;
}

/**
 * Build a provider client for an Ollama local server using Ollama's
 * OpenAI-compatible Chat Completions endpoint (`/v1/chat/completions`).
 * The native Ollama API (`/api/chat`) is intentionally not supported in
 * v0.1; the compat endpoint covers the common cases via the OpenAI Chat
 * encoder.
 *
 * @example
 * ```ts
 * import { createRouter, chat } from '@tokedex/core';
 * import { ollama } from '@tokedex/local-llm';
 *
 * const router = createRouter({
 *   routes: [{
 *     provider: ollama(),
 *     model: 'llama3.2',
 *   }],
 * });
 *
 * const response = await chat(router, 'Hello!');
 * ```
 */
export function ollama(opts: OllamaOptions = {}): ProviderClient {
  return openAiCompatible({
    name: 'ollama',
    baseUrl: opts.baseUrl ?? OLLAMA_DEFAULT_BASE_URL,
    ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
    ...(opts.capabilities !== undefined ? { capabilities: opts.capabilities } : {}),
    ...(opts.defaultArgs !== undefined ? { defaultArgs: opts.defaultArgs } : {}),
    ...(opts.headers !== undefined ? { headers: opts.headers } : {}),
    ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}),
    ...(opts.keepRaw !== undefined ? { keepRaw: opts.keepRaw } : {}),
  });
}
