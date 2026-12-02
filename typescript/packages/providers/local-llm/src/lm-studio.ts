import type { ProviderClient } from '@tokedex/core';
import { openAiCompatible, type LocalLlmDeclarativeCapability, type ApiKeyResolver } from '@tokedex/openai-compatible';

const LM_STUDIO_DEFAULT_BASE_URL = 'http://127.0.0.1:1234';

export interface LmStudioOptions {
  /**
   * Base URL of the LM Studio HTTP server. Defaults to LM Studio's
   * standard local address, `http://127.0.0.1:1234`. Set this when LM
   * Studio is bound to a non-default port or a remote machine on the
   * LAN.
   */
  readonly baseUrl?: string;

  /**
   * Optional API key. LM Studio does not require authentication for the
   * local server; the parameter exists for parity with other factories
   * and for users who put LM Studio behind an auth proxy.
   */
  readonly apiKey?: string | ApiKeyResolver;

  /**
   * Additional declarative capabilities to advertise. `streaming` is
   * always declared. LM Studio's capability story is **model-dependent**
   * — most small Llama-class models do not reliably support tool-calling
   * or structured output, but larger Qwen / Mistral / Llama-70B class
   * models often do. Set this based on what the model you loaded
   * actually supports; declaring a capability the model can't honor
   * will produce confusing failures, not silent fallback.
   */
  readonly capabilities?: ReadonlyArray<LocalLlmDeclarativeCapability>;

  readonly defaultArgs?: Readonly<Record<string, unknown>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
  readonly keepRaw?: boolean;
}

/**
 * Build a provider client for an LM Studio local server. LM Studio
 * exposes an OpenAI-compatible Chat Completions endpoint at
 * `<baseUrl>/v1/chat/completions`; this factory wires the right defaults
 * and reuses the OpenAI Chat encoder under the hood.
 *
 * @example
 * ```ts
 * import { createRouter, chat } from '@tokedex/core';
 * import { lmStudio } from '@tokedex/local-llm';
 *
 * const router = createRouter({
 *   routes: [{
 *     provider: lmStudio(),
 *     model: 'qwen2.5-coder-7b-instruct',
 *   }],
 * });
 *
 * const response = await chat(router, 'Hello!');
 * ```
 */
export function lmStudio(opts: LmStudioOptions = {}): ProviderClient {
  return openAiCompatible({
    name: 'lm-studio',
    baseUrl: opts.baseUrl ?? LM_STUDIO_DEFAULT_BASE_URL,
    ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
    ...(opts.capabilities !== undefined ? { capabilities: opts.capabilities } : {}),
    ...(opts.defaultArgs !== undefined ? { defaultArgs: opts.defaultArgs } : {}),
    ...(opts.headers !== undefined ? { headers: opts.headers } : {}),
    ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}),
    ...(opts.keepRaw !== undefined ? { keepRaw: opts.keepRaw } : {}),
  });
}
