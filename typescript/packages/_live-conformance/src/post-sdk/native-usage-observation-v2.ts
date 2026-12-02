import { parseSse } from '@tokedex/codecs/anthropic';
import * as z from 'zod';
import { NativeBillingQuantitiesV2Schema, type NativeBillingQuantitiesV2 } from './cost-estimate-v2.js';

export const NativeUsageObservationV2Schema = z.strictObject({
  status: z.enum(['complete', 'partial', 'unavailable']),
  reason: z.enum(['complete', 'missing-usage', 'invalid-usage', 'incomplete-response', 'observation-aborted', 'observation-limit', 'malformed-response', 'http-error', 'network', 'unsupported-protocol']),
  quantities: NativeBillingQuantitiesV2Schema.partial(),
  billingTier: z.enum(['standard', 'not-observed', 'unsupported']),
});
export type NativeUsageObservationV2 = z.infer<typeof NativeUsageObservationV2Schema>;
const protocols = new Set(['openai.chat-completions', 'openai.responses', 'anthropic.messages', 'google.generate-content']);
const record = (v: unknown): Record<string, unknown> | undefined => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

export function unavailableNativeUsageV2(reason: NativeUsageObservationV2['reason']): NativeUsageObservationV2 {
  return Object.freeze({ status: 'unavailable', reason, quantities: Object.freeze({}), billingTier: 'not-observed' });
}

/** Numeric-only observation on a bounded clone. The original Response is untouched.
 * Reading starts concurrently with the SDK. Settlement freezes it once; failure
 * cancels observation immediately without awaiting a provider-owned tee cancel.
 */
export function startNativeUsageObservationV2(response: Response, protocol: string, signal: AbortSignal): {
  readonly finish: (cancel?: boolean) => Promise<NativeUsageObservationV2>;
} {
  if (!protocols.has(protocol) || !response.ok || signal.aborted) {
    const value = unavailableNativeUsageV2(!protocols.has(protocol) ? 'unsupported-protocol' : !response.ok ? 'http-error' : 'observation-aborted');
    return { finish: async () => value };
  }
  const abort = new AbortController();
  const relay = () => abort.abort();
  signal.addEventListener('abort', relay, { once: true });
  let done = false;
  let finishPromise: Promise<NativeUsageObservationV2> | undefined;
  const quantities: Partial<NativeBillingQuantitiesV2> = {};
  let invalid = false;
  let terminal = false;
  let finalUsage = false;
  let billingTier: NativeUsageObservationV2['billingTier'] = 'not-observed';
  let failure: NativeUsageObservationV2['reason'] | undefined;
  let sourceReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const assign = (key: keyof NativeBillingQuantitiesV2, value: unknown) => {
    if (value === undefined) return;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1_000_000_000) { invalid = true; return; }
    quantities[key] = value;
  };
  const consume = (value: unknown, streaming: boolean) => {
    const r = record(value);
    if (r === undefined) { invalid = true; return; }
    // Nonterminal Responses metadata is provisional; read its tier with terminal usage.
    if (protocol === 'openai.responses' && streaming && !['response.completed', 'response.incomplete', 'response.failed'].includes(String(r.type))) return;
    const tiers = [r.service_tier, record(r.response)?.service_tier, record(r.message)?.service_tier, record(r.usage)?.service_tier, record(record(r.message)?.usage)?.service_tier, record(record(r.response)?.usage)?.service_tier];
    for (const tier of tiers) if (tier !== undefined && tier !== null && billingTier !== 'unsupported') billingTier = tier === 'default' || tier === 'standard' ? 'standard' : 'unsupported';
    let raw: unknown;
    if (protocol === 'openai.responses') {
      if (streaming) {
        terminal = true;
        raw = record(r.response)?.usage;
      } else raw = r.usage;
    } else if (protocol === 'anthropic.messages') {
      if (streaming) {
        if (r.type === 'message_stop') terminal = true;
        if (r.type === 'message_start') raw = record(r.message)?.usage;
        else if (r.type === 'message_delta') raw = r.usage;
        else return;
      } else raw = r.usage;
    } else if (protocol === 'google.generate-content') {
      raw = r.usageMetadata;
      if (Array.isArray(r.candidates) && r.candidates.some(v => typeof record(v)?.finishReason === 'string')) terminal = true;
    } else {
      if (streaming && (!Array.isArray(r.choices) || r.choices.length !== 0)) return;
      raw = r.usage;
    }
    if (raw === undefined || raw === null) return;
    const u = record(raw);
    if (u === undefined) { invalid = true; return; }
    if (!streaming) finalUsage = true;
    else if (protocol === 'anthropic.messages') { if (r.type === 'message_delta' && u.output_tokens !== undefined) finalUsage = true; }
    else if (protocol === 'google.generate-content') finalUsage = terminal && u.promptTokenCount !== undefined && u.candidatesTokenCount !== undefined;
    else finalUsage = true;
    if (protocol === 'google.generate-content') {
      assign('inputTokens', u.promptTokenCount); assign('outputTokens', u.candidatesTokenCount);
      assign('reasoningTokens', u.thoughtsTokenCount); assign('cachedReadTokens', u.cachedContentTokenCount); assign('totalTokens', u.totalTokenCount);
      // A profile for separate tool-input billing has not been reviewed.
      if (u.toolUsePromptTokenCount !== undefined && u.toolUsePromptTokenCount !== 0) invalid = true;
    } else if (protocol === 'anthropic.messages') {
      assign('inputTokens', u.input_tokens); assign('outputTokens', u.output_tokens);
      assign('cachedReadTokens', u.cache_read_input_tokens); assign('cacheCreationInputTokens', u.cache_creation_input_tokens);
      assign('cacheWrite5mTokens', record(u.cache_creation)?.ephemeral_5m_input_tokens);
      assign('cacheWrite1hTokens', record(u.cache_creation)?.ephemeral_1h_input_tokens);
      assign('reasoningTokens', record(u.output_tokens_details)?.thinking_tokens);
      // Explicit aggregate zero proves both nonnegative write-duration counts zero.
      if (u.cache_creation_input_tokens === 0 && u.cache_creation === undefined) {
        assign('cacheWrite5mTokens', 0); assign('cacheWrite1hTokens', 0);
      }
    } else {
      const chat = protocol === 'openai.chat-completions';
      assign('inputTokens', u[chat ? 'prompt_tokens' : 'input_tokens']);
      assign('outputTokens', u[chat ? 'completion_tokens' : 'output_tokens']);
      assign('totalTokens', u.total_tokens);
      const input = record(u[chat ? 'prompt_tokens_details' : 'input_tokens_details']);
      const output = record(u[chat ? 'completion_tokens_details' : 'output_tokens_details']);
      assign('cachedReadTokens', input?.cached_tokens); assign('cacheWriteTokens', input?.cache_write_tokens); assign('reasoningTokens', output?.reasoning_tokens);
    }
  };
  const pending = (async (): Promise<NativeUsageObservationV2> => {
    let abortRead: (() => void) | undefined;
    try {
      sourceReader = response.clone().body?.getReader();
      if (sourceReader === undefined) return unavailableNativeUsageV2('missing-usage');
      let bytes = 0;
      let reads = 0;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          abortRead = () => { failure = 'observation-aborted'; controller.error(new Error('usage observation aborted')); void sourceReader?.cancel().catch(() => undefined); };
          abort.signal.addEventListener('abort', abortRead, { once: true });
          if (abort.signal.aborted) abortRead();
        },
        async pull(controller) {
          try {
            const next = await sourceReader!.read();
            if (abort.signal.aborted) return;
            if (next.done) { controller.close(); return; }
            bytes += next.value.byteLength;
            if (++reads > 4096 || bytes > 1_048_576) { failure = 'observation-limit'; throw new Error('usage observation limit'); }
            controller.enqueue(next.value);
          } catch (error) { controller.error(error); void sourceReader?.cancel().catch(() => undefined); }
        },
        cancel() { void sourceReader?.cancel().catch(() => undefined); },
      });
      if (response.headers.get('content-type')?.includes('text/event-stream')) {
        let events = 0;
        for await (const event of parseSse(body)) {
          if (++events > 4096) { failure = 'observation-limit'; throw new Error('usage event limit'); }
          if (event.data === '[DONE]' && protocol === 'openai.chat-completions') { terminal = true; continue; }
          consume(JSON.parse(event.data), true);
        }
      } else {
        consume(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await new Response(body).arrayBuffer())), false);
        terminal = true;
      }
    } catch { failure ??= 'malformed-response'; }
    finally {
      done = true;
      signal.removeEventListener('abort', relay);
      if (abortRead !== undefined) abort.signal.removeEventListener('abort', abortRead);
      void sourceReader?.cancel().catch(() => undefined);
    }
    const hasCounters = Object.keys(quantities).length > 0;
    const complete = failure === undefined && !invalid && terminal && finalUsage && quantities.inputTokens !== undefined && quantities.outputTokens !== undefined;
    const reason = failure ?? (invalid ? 'invalid-usage' : complete ? 'complete' : hasCounters ? 'incomplete-response' : 'missing-usage');
    return Object.freeze({ status: complete ? 'complete' : hasCounters ? 'partial' : 'unavailable', reason, quantities: Object.freeze({ ...quantities }), billingTier });
  })();
  return Object.freeze({
    finish(cancel = false) {
      if (finishPromise !== undefined) return finishPromise;
      finishPromise = (async () => {
        // On rejection, allow already queued clone work to settle this turn only.
        // Never wait for a future upstream chunk to recover a missing usage tail.
        const timeout = setTimeout(() => { if (!done) abort.abort(); }, cancel ? 0 : 1000);
        try { return await pending; }
        finally { clearTimeout(timeout); }
      })();
      return finishPromise;
    },
  });
}
