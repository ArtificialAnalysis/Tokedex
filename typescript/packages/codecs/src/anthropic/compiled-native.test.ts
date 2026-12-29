import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  FidelityError,
  fidelityDecision,
  providerEgressContext,
  type CanonicalResponseRequest,
  type FidelityPolicy,
  type ModelInvocationResult,
  type OutputItem,
  type ProviderEgressContext,
  type ProviderProfile,
} from '@tokedex/core/ir';
import { analyzeGeminiRequest } from '../google/provider/analyze-request.js';
import { encodeGeminiRequest } from '../google/provider/encode-request.js';
import { GEMINI_PROFILE } from '../google/provider/profile.js';
import { analyzeAnthropicRequest as analyzeWithRecord } from './provider/analyze-request.js';
import { ANTHROPIC_MESSAGES_PROFILE } from './provider/profile.js';
import { encodeAnthropicRequest as encodeWithRecord } from './provider/encode-request.js';
import { decodeRequest } from './decode-request.js';
import { canonicalizeCompiledAnthropicRequest } from './native/cross-dialect.js';
import {
  compiledAnthropicRequestHeaders,
  hasCompiledAnthropicMessageEffort,
  assertCompiledAnthropicCountControls,
  type NativeRequestAssociation,
} from './native/request-state.js';
import { compiledAnthropicFallbackIntent, analyzeCompiledAnthropicFallbackRequest } from './native/fallback-request.js';
import { decodeCompiledAnthropicRequest } from './native/decode-request.js';
import { encodeCompiledAnthropicResponse } from './native/encode-response.js';
import { rehydrateCompiledAnthropicRequest as rehydrateWithRecord } from './native/rehydrate-request.js';
import { withCompiledAnthropicDefaultEffort } from './native/reasoning.js';
import type { AnthropicMessagesWire } from './messages-wire.js';
import { messagesWireForModel, reviewedMessagesWire } from './messages-wire.fixtures.js';

// A cross-dialect Group that cannot drop breakpoints names each one it refuses.
function refusesBreakpoints(paths: readonly string[]): (error: unknown) => true {
  return (error) => {
    assert.ok(error instanceof FidelityError, String(error));
    assert.deepEqual(error.issues, paths.map((path) => ({ path, feature: 'Anthropic prompt-cache breakpoint on a cross-dialect Group', fidelity: 'unsupported' })));
    return true;
  };
}

// A request is analysed, encoded and replayed as a compiled deployment of its
// model would: with that model's reviewed wire record, or none for an unserved id.
function analyzeAnthropicRequest(request: CanonicalResponseRequest, profile: ProviderProfile = ANTHROPIC_MESSAGES_PROFILE, policy: FidelityPolicy = 'strict') {
  return analyzeWithRecord(request, profile, policy, messagesWireForModel(request.model));
}
function encodeAnthropicRequest(request: CanonicalResponseRequest, context: ProviderEgressContext) {
  return encodeWithRecord(request, context, messagesWireForModel(request.model));
}
function rehydrateCompiledAnthropicRequest(
  request: CanonicalResponseRequest,
  association: NativeRequestAssociation,
  upstreamModel: string,
  ceiling?: number,
  wire: AnthropicMessagesWire | undefined = messagesWireForModel(upstreamModel),
) {
  return rehydrateWithRecord(request, association, upstreamModel, ceiling, wire);
}

const NATIVE_HISTORY = {
  model: 'claude-sonnet-fixture',
  max_tokens: 512,
  thinking: { type: 'enabled', budget_tokens: 256 },
  tools: [{ name: 'weather', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }, strict: true }],
  messages: [
    { role: 'user', content: 'Weather in Tokyo?' },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Find the city.', signature: 'signed-thought' },
        { type: 'redacted_thinking', data: 'opaque-redacted-state' },
        { type: 'tool_use', id: 'tool_weather_1', name: 'weather', input: { city: 'Tokyo' } },
      ],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool_weather_1', content: '22C' }] },
  ],
} as const;

describe('compiled Anthropic native codec', () => {
  describe('preserved fallback request grammar', () => {
    const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
    const plain = { model: 'claude-public', max_tokens: 32, messages: [{ role: 'user', content: 'hello' }] };
    const model = 'private-model-sentinel';
    const token = 'private-token-sentinel';
    const entry = (overrides: Record<string, unknown>) => ({ fallbacks: [{ model, ...overrides }] });
    const malformed: readonly { name: string; fields: Record<string, unknown>; path: string; beta?: string }[] = [
      { name: 'fallback union', fields: { fallbacks: false }, path: '$.fallbacks' },
      { name: 'fallback string', fields: { fallbacks: 'automatic' }, path: '$.fallbacks' },
      { name: 'fallback array limit', fields: { fallbacks: Array.from({ length: 4 }, (_, i) => ({ model: `model-${i}` })) }, path: '$.fallbacks' },
      { name: 'fallback entry shape', fields: { fallbacks: [model] }, path: '$.fallbacks[0]' },
      { name: 'missing fallback model', fields: { fallbacks: [{}] }, path: '$.fallbacks[0].model' },
      { name: 'empty fallback model', fields: { fallbacks: [{ model: '' }] }, path: '$.fallbacks[0].model' },
      { name: 'duplicate exact fallback models', fields: { fallbacks: [{ model }, { model }] }, path: '$.fallbacks[1].model' },
      { name: 'unknown entry key', fields: entry({ [token]: true }), path: '$.fallbacks[0]' },
      { name: 'fallback maximum type', fields: entry({ max_tokens: '32' }), path: '$.fallbacks[0].max_tokens' },
      { name: 'negative fallback maximum', fields: entry({ max_tokens: -1 }), path: '$.fallbacks[0].max_tokens' },
      { name: 'nonfinite fallback maximum', fields: entry({ max_tokens: Infinity }), path: '$.fallbacks[0].max_tokens' },
      { name: 'fallback speed', fields: entry({ speed: 'slow' }), path: '$.fallbacks[0].speed' },
      { name: 'thinking shape', fields: entry({ thinking: [] }), path: '$.fallbacks[0].thinking' },
      { name: 'thinking discriminator', fields: entry({ thinking: { type: 'automatic' } }), path: '$.fallbacks[0].thinking.type' },
      { name: 'enabled thinking missing budget', fields: entry({ thinking: { type: 'enabled' } }), path: '$.fallbacks[0].thinking.budget_tokens' },
      { name: 'enabled thinking minimum', fields: entry({ thinking: { type: 'enabled', budget_tokens: 1023 } }), path: '$.fallbacks[0].thinking.budget_tokens' },
      { name: 'enabled thinking budget type', fields: entry({ thinking: { type: 'enabled', budget_tokens: token } }), path: '$.fallbacks[0].thinking.budget_tokens' },
      { name: 'adaptive thinking extra budget', fields: entry({ thinking: { type: 'adaptive', budget_tokens: 1024 } }), path: '$.fallbacks[0].thinking' },
      { name: 'disabled thinking extra display', fields: entry({ thinking: { type: 'disabled', display: 'omitted' } }), path: '$.fallbacks[0].thinking' },
      { name: 'between-tools extra binding', fields: entry({ thinking: { type: 'between_tools', block_binding: {} } }), path: '$.fallbacks[0].thinking' },
      { name: 'thinking display', fields: entry({ thinking: { type: 'adaptive', display: token } }), path: '$.fallbacks[0].thinking.display' },
      { name: 'thinking binding shape', fields: entry({ thinking: { type: 'adaptive', block_binding: false } }), path: '$.fallbacks[0].thinking.block_binding' },
      { name: 'thinking binding enum', fields: entry({ thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: token } } }), path: '$.fallbacks[0].thinking.block_binding.prefix_mismatch_behavior' },
      { name: 'unknown thinking binding key', fields: entry({ thinking: { type: 'enabled', budget_tokens: 1024, block_binding: { [token]: true } } }), path: '$.fallbacks[0].thinking.block_binding' },
      { name: 'output shape', fields: entry({ output_config: token }), path: '$.fallbacks[0].output_config' },
      { name: 'unknown output key', fields: entry({ output_config: { [token]: true } }), path: '$.fallbacks[0].output_config' },
      { name: 'output effort', fields: entry({ output_config: { effort: token } }), path: '$.fallbacks[0].output_config.effort' },
      { name: 'output format shape', fields: entry({ output_config: { format: [] } }), path: '$.fallbacks[0].output_config.format' },
      { name: 'output format discriminator', fields: entry({ output_config: { format: { type: token, schema: {} } } }), path: '$.fallbacks[0].output_config.format.type' },
      { name: 'output format schema', fields: entry({ output_config: { format: { type: 'json_schema', schema: [] } } }), path: '$.fallbacks[0].output_config.format.schema' },
      { name: 'unknown format key', fields: entry({ output_config: { format: { type: 'json_schema', schema: {}, [token]: true } } }), path: '$.fallbacks[0].output_config.format' },
      { name: 'task budget shape', fields: entry({ output_config: { task_budget: [] } }), path: '$.fallbacks[0].output_config.task_budget' },
      { name: 'task budget discriminator', fields: entry({ output_config: { task_budget: { type: token, total: 1024 } } }), path: '$.fallbacks[0].output_config.task_budget.type' },
      { name: 'task budget minimum', fields: entry({ output_config: { task_budget: { type: 'tokens', total: 1023 } } }), path: '$.fallbacks[0].output_config.task_budget.total' },
      { name: 'task budget remaining minimum', fields: entry({ output_config: { task_budget: { type: 'tokens', total: 1024, remaining: -1 } } }), path: '$.fallbacks[0].output_config.task_budget.remaining' },
      { name: 'unknown task budget key', fields: entry({ output_config: { task_budget: { type: 'tokens', total: 1024, [token]: true } } }), path: '$.fallbacks[0].output_config.task_budget' },
      { name: 'credit union', fields: { fallback_credit_token: 7 }, path: '$.fallback_credit_token' },
      { name: 'credit object token missing', fields: { fallback_credit_token: {} }, path: '$.fallback_credit_token.token' },
      { name: 'credit object empty token', fields: { fallback_credit_token: { token: '' } }, path: '$.fallback_credit_token.token' },
      { name: 'credit object oversized token', fields: { fallback_credit_token: { token: 'x'.repeat(2049) } }, path: '$.fallback_credit_token.token' },
      { name: 'credit object token type', fields: { fallback_credit_token: { token: 7 } }, path: '$.fallback_credit_token.token' },
      { name: 'credit object mode', fields: { fallback_credit_token: { token, mode: null } }, path: '$.fallback_credit_token.mode' },
      { name: 'unknown credit object key', fields: { fallback_credit_token: { token, [token]: true } }, path: '$.fallback_credit_token' },
      { name: 'active credit and empty fallback list', fields: { fallback_credit_token: token, fallbacks: [] }, path: '$.fallback_credit_token' },
      { name: 'active credit and default fallback', fields: { fallback_credit_token: { token }, fallbacks: 'default' }, path: '$.fallback_credit_token' },
      { name: 'unknown supplied fallback date', fields: { fallbacks: [] }, beta: 'server-side-fallback-2026-05-01', path: '$.headers.anthropic-beta' },
      { name: 'June-only default fallback', fields: { fallbacks: 'default' }, beta: 'server-side-fallback-2026-06-01', path: '$.headers.anthropic-beta' },
      { name: 'object credit supplied June-only date', fields: { fallback_credit_token: { token } }, beta: 'fallback-credit-2026-06-01', path: '$.headers.anthropic-beta' },
    ];
    for (const current of malformed) {
      it(`rejects malformed ${current.name} before preserving a native request`, () => {
        assert.throws(() => decodeCompiledAnthropicRequest({ ...plain, ...current.fields }, association,
          current.beta === undefined ? undefined : new Headers({ 'anthropic-beta': current.beta })), (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.ok(error.message.includes(current.path), error.message);
          assert.ok(!error.message.includes(model), 'model identifiers stay out of diagnostics');
          assert.ok(!error.message.includes(token), 'opaque tokens and unexpected keys stay out of diagnostics');
          return true;
        });
      });
    }

    it('preserves valid fallback overrides and inactive forms without target interpretation', () => {
      const variants: readonly Record<string, unknown>[] = [
        {}, { fallbacks: null, fallback_credit_token: null }, { fallbacks: [] }, { fallbacks: 'default' },
        entry({ max_tokens: null, thinking: null, output_config: null, speed: null }),
        { fallbacks: [{ model, max_tokens: 0, thinking: { type: 'disabled' }, speed: 'standard' }, { model: 'different-model', thinking: { type: 'between_tools' }, speed: 'fast' }, { model: 'third-model', thinking: { type: 'adaptive', display: 'updates', block_binding: { prefix_mismatch_behavior: 'drop_block' } } }] },
        entry({ max_tokens: 0.5, thinking: { type: 'enabled', budget_tokens: 1024.5, display: null, block_binding: null }, output_config: { effort: null, format: null, task_budget: null } }),
        entry({ thinking: { type: 'enabled', budget_tokens: 1024, display: 'summarized', block_binding: { prefix_mismatch_behavior: 'error' } }, output_config: { effort: 'xhigh', format: { type: 'json_schema', schema: { type: 'object', properties: { nativeName: { type: 'string' } } } }, task_budget: { type: 'tokens', total: 1024, remaining: 0 } } }),
        entry({ thinking: { type: 'adaptive', display: 'omitted', block_binding: { prefix_mismatch_behavior: null } }, output_config: { effort: 'max', task_budget: { type: 'tokens', total: 1024.5, remaining: null } } }),
        entry({ thinking: { type: 'adaptive', block_binding: {} }, output_config: { effort: 'low', task_budget: { type: 'tokens', total: 1024 } } }),
        ...['medium', 'high'].map((effort) => entry({ output_config: { effort } })),
        { fallback_credit_token: '', fallbacks: null }, { fallback_credit_token: 'x'.repeat(2049) },
        { fallback_credit_token: { token: 'x' } }, { fallback_credit_token: { token: 'x'.repeat(2048), mode: 'strict' } }, { fallback_credit_token: { token, mode: 'best_effort' } },
      ];
      for (const fields of variants) {
        const body = { ...plain, opaqueExtra: { nativeName: true }, ...fields };
        const decoded = decodeCompiledAnthropicRequest(body, association);
        assert.deepEqual(rehydrateCompiledAnthropicRequest({ ...decoded, model: 'claude-upstream' }, association, 'claude-upstream'), { ...body, model: 'claude-upstream' });
        assert.deepEqual(compiledAnthropicRequestHeaders(decoded), (Array.isArray(fields['fallbacks']) || fields['fallbacks'] === 'default')
          ? { betas: ['server-side-fallback-2026-07-01'] }
          : fields['fallback_credit_token'] !== undefined && fields['fallback_credit_token'] !== null ? { betas: ['fallback-credit-2026-07-01'] } : {});
        assert.throws(() => rehydrateCompiledAnthropicRequest({ ...decoded, temperature: 0.2 }, association, 'claude-public'), /integrity/);
      }
    });

    it('retains missing, unrelated and mixed recognized beta facts for valid preserved forms', () => {
      const variants = [
        { fields: { fallbacks: [] }, beta: 'server-side-fallback-2026-06-01' },
        { fields: { fallbacks: 'default' }, beta: 'server-side-fallback-2026-07-01' },
        { fields: { fallbacks: 'default' }, beta: 'server-side-fallback-2026-06-01,server-side-fallback-2026-07-01' },
        { fields: { fallback_credit_token: { token } }, beta: 'unrelated-beta' },
        { fields: { fallback_credit_token: { token } }, beta: 'fallback-credit-2026-06-01,fallback-credit-2026-07-01' },
        { fields: { fallback_credit_token: { token } }, beta: 'fallback-credit-2026-08-01,fallback-credit-2026-07-01' },
        { fields: { fallback_credit_token: token }, beta: 'fallback-credit-2026-06-01' },
        { fields: { fallbacks: null, fallback_credit_token: null }, beta: 'server-side-fallback-2026-05-01,fallback-credit-2026-06-01' },
      ];
      for (const { fields, beta } of variants) {
        const body = { ...plain, ...fields };
        const request = decodeCompiledAnthropicRequest(body, association, new Headers({ 'anthropic-beta': beta, 'anthropic-version': '2023-06-01' }));
        assert.deepEqual(compiledAnthropicRequestHeaders(request), { version: '2023-06-01', betas: beta === 'unrelated-beta' ? ['unrelated-beta', 'fallback-credit-2026-07-01'] : beta.split(',') });
        assert.deepEqual(rehydrateCompiledAnthropicRequest({ ...request, model: 'claude-upstream' }, association, 'claude-upstream'), { ...body, model: 'claude-upstream' });
      }
    });
  });

  it('derives only required missing fallback and credit beta families while retaining caller headers and inactive forms', () => {
    const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
    const base = { model: 'claude-fable-5-1', max_tokens: 32, messages: [{ role: 'user', content: 'hello' }] };
    for (const [controls, supplied, expected] of [
      [{ fallbacks: [{ model: 'claude-opus-5' }] }, undefined, ['server-side-fallback-2026-07-01']],
      [{ fallback_credit_token: 'fixture-credit' }, 'unrelated-beta', ['unrelated-beta', 'fallback-credit-2026-07-01']],
      [{ fallback_credit_token: { token: 'fixture-credit', mode: 'strict' } }, 'server-side-fallback-2026-07-01', ['server-side-fallback-2026-07-01', 'fallback-credit-2026-07-01']],
      [{ fallbacks: [{ model: 'claude-opus-5' }] }, 'server-side-fallback-2026-06-01,server-side-fallback-2026-07-01', ['server-side-fallback-2026-06-01', 'server-side-fallback-2026-07-01']],
      [{ fallback_credit_token: 'fixture-credit' }, 'fallback-credit-2026-06-01', ['fallback-credit-2026-06-01']],
      [{ fallbacks: null, fallback_credit_token: null }, 'unrelated-beta', ['unrelated-beta']],
    ] as const) {
      const body = { ...base, ...controls };
      const request = decodeCompiledAnthropicRequest(body, association, supplied === undefined ? undefined : new Headers({ 'anthropic-beta': supplied }));
      assert.deepEqual(compiledAnthropicRequestHeaders(request), { betas: expected });
      assert.deepEqual(rehydrateCompiledAnthropicRequest(request, association, base.model), body);
    }
    const full = new Headers({ 'anthropic-beta': Array.from({ length: 16 }, (_, index) => `unrelated-${index}`).join(',') });
    assert.throws(() => compiledAnthropicRequestHeaders(decodeCompiledAnthropicRequest({ ...base, fallbacks: [] }, association, full)), (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === '$.headers.anthropic-beta');
  });

  describe('active fallback credit rewrite fidelity', () => {
    const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
    const model = 'claude-haiku-4-5-20251001';
    const token = 'private-credit-sentinel';
    const prompt = 'private-prompt-sentinel';
    const base = { model, max_tokens: 32_000, messages: [{ role: 'user', content: prompt }] };
    const cases = [
      { name: 'adaptive thinking with bare credit', body: { ...base, thinking: { type: 'adaptive' }, fallback_credit_token: token }, paths: ['$.thinking'] },
      { name: 'removed output effort with mode-less object credit', body: { ...base, output_config: { effort: 'high' }, fallback_credit_token: { token } }, paths: ['$.thinking', '$.output_config'] },
      { name: 'changed output effort with strict credit', body: { ...base, output_config: { effort: 'low', format: { type: 'json_schema', schema: { type: 'object' } } }, fallback_credit_token: { token, mode: 'strict' } }, paths: ['$.thinking', '$.output_config'] },
      { name: 'mid-conversation instruction with best-effort credit', body: { ...base, messages: [...base.messages, { role: 'system', content: prompt }], fallback_credit_token: { token, mode: 'best_effort' } }, paths: ['$.messages'] },
      { name: 'leading instruction with bare credit', body: { ...base, messages: [{ role: 'system', content: prompt }, ...base.messages], fallback_credit_token: token }, paths: ['$.system', '$.messages'] },
      { name: 'trailing instruction after assistant with strict credit', body: { ...base, system: null, messages: [...base.messages, { role: 'assistant', content: 'prefill' }, { role: 'system', content: prompt }], fallback_credit_token: { token, mode: 'strict' } }, paths: ['$.system', '$.messages'] },
    ];
    for (const current of cases) {
      it(`refuses a native rewrite of ${current.name}`, () => {
        const request = decodeCompiledAnthropicRequest(current.body, association);
        assert.throws(() => rehydrateCompiledAnthropicRequest(request, association, model), (error: unknown) => {
          assert.ok(error instanceof FidelityError);
          assert.equal(error.phase, 'request');
          assert.deepEqual(error.issues.map((issue) => issue.path), current.paths);
          assert.ok(error.issues.every((issue) => issue.fidelity === 'unsupported'));
          for (const sentinel of [model, token, prompt]) assert.ok(!JSON.stringify(error.issues).includes(sentinel) && !error.message.includes(sentinel));
          return true;
        });
      });
    }


    it('preserves exact credited fields and extras while substituting model and filling the maximum', () => {
      for (const credit of [token, { token }, { token, mode: 'strict' }, { token, mode: 'best_effort' }]) {
        const body = {
          model: 'claude-public', system: prompt, messages: [{ role: 'user', content: prompt }],
          thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
          fallback_credit_token: credit, opaqueNativeExtra: { nativeName: true },
        };
        const request = decodeCompiledAnthropicRequest(body, association);
        assert.deepEqual(rehydrateCompiledAnthropicRequest({ ...request, model: 'claude-sonnet-5' }, association, 'claude-sonnet-5'), { ...body, model: 'claude-sonnet-5', max_tokens: 128_000 });
        const explicit = { ...body, max_tokens: 0 };
        const decoded = decodeCompiledAnthropicRequest(explicit, association);
        assert.deepEqual(rehydrateCompiledAnthropicRequest({ ...decoded, model: 'claude-sonnet-5' }, association, 'claude-sonnet-5'), { ...explicit, model: 'claude-sonnet-5' });
      }
    });
  });

  it('preserves unknown native JSON only behind the explicit v2 association', () => {
    const body = {
      model: 'claude-public', max_tokens: 32, metadata: { user_id: 'private-sentinel' },
      context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] },
      unknownCamelCase: { nestedCache: { cache_control: { type: 'ephemeral' } } },
      system: [{ type: 'text', text: 'system', cache_control: { type: 'ephemeral' } }],
      tools: [{ name: 'weather', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }] }],
    };
    assert.throws(() => decodeCompiledAnthropicRequest(body), /provider parameters are not installed/);
    const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
    const request = decodeCompiledAnthropicRequest(body, association);
    const wire = rehydrateCompiledAnthropicRequest({ ...request, model: 'claude-upstream' }, association, 'claude-upstream');
    assert.deepEqual(wire, { ...body, model: 'claude-upstream' });
    assert.throws(() => rehydrateCompiledAnthropicRequest(structuredClone(request), association, 'claude-public'), /capability/);
    assert.throws(() => rehydrateCompiledAnthropicRequest(request, { ...association, requestContractId: 'forged' }, 'claude-public'), /integrity/);
    assert.throws(() => rehydrateCompiledAnthropicRequest({ ...request, metadata: { user_id: 'mutated' } }, association, 'claude-public'), /integrity/);
    assert.throws(() => rehydrateCompiledAnthropicRequest({ ...request, model: 'claude-upstream', temperature: 0.2 }, association, 'claude-upstream'), /integrity/);
  });
  it('checks preservation integrity before filling an omitted max_tokens, and the fill leaves the preserved body untouched', () => {
    const body = { model: 'claude-public', messages: [{ role: 'user', content: 'hello' }] };
    const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
    const request = decodeCompiledAnthropicRequest(body, association);
    assert.throws(
      () => rehydrateCompiledAnthropicRequest({ ...request, model: 'claude-unreviewed', temperature: 0.2 }, association, 'claude-unreviewed'),
      /native request preservation integrity/,
    );
    assert.throws(
      () => rehydrateCompiledAnthropicRequest({ ...request, model: 'claude-unreviewed', maxOutputTokens: 64_000 }, association, 'claude-unreviewed'),
      /native request preservation integrity/,
    );
    assert.throws(
      () => rehydrateCompiledAnthropicRequest({ ...request, model: 'claude-unreviewed' }, association, 'claude-unreviewed'),
      /"claude-unreviewed" has no reviewed or configured ceiling/,
    );
    const upstream = { ...request, model: 'claude-sonnet-5' };
    assert.deepEqual(rehydrateCompiledAnthropicRequest(upstream, association, 'claude-sonnet-5'), { ...body, model: 'claude-sonnet-5', max_tokens: 128_000 });
    assert.deepEqual(rehydrateCompiledAnthropicRequest(upstream, association, 'claude-sonnet-5', 8_000), { ...body, model: 'claude-sonnet-5', max_tokens: 8_000 });
    assert.equal(upstream.maxOutputTokens, undefined);
  });

  it('preserves a strictly valid tool-result cache control only for native rehydration', () => {
    const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
    const body = { model: 'claude-public', max_tokens: 32, tools: [{ name: 'weather', input_schema: { type: 'object' } }], messages: [
      { role: 'user', content: 'Use the tool.' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tool_cache', name: 'weather', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool_cache', content: '22C', cache_control: { type: 'ephemeral', ttl: '5m' } }] },
    ] };
    const request = decodeCompiledAnthropicRequest(body, association);
    assert.deepEqual(rehydrateCompiledAnthropicRequest({ ...request, model: 'claude-upstream' }, association, 'claude-upstream'), { ...body, model: 'claude-upstream' });
    assert.throws(() => canonicalizeCompiledAnthropicRequest(request), refusesBreakpoints(['$.messages[2].content[0].cache_control']));
    const malformed = (cache_control: unknown) => ({ ...body, messages: [...body.messages.slice(0, 2), { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool_cache', content: '22C', cache_control }] }] });
    assert.throws(() => decodeCompiledAnthropicRequest(malformed('ephemeral'), association), /cache_control: expected an object/);
    assert.throws(() => decodeCompiledAnthropicRequest(malformed({ type: 'permanent' }), association), /cache_control\.type: expected "ephemeral"/);
    assert.throws(() => decodeCompiledAnthropicRequest(malformed({ type: 'ephemeral', ttl: 300 }), association), /cache_control\.ttl: expected a string/);
    assert.throws(() => decodeCompiledAnthropicRequest(malformed({ type: 'ephemeral', unreviewed_extension: true }), association), /cache_control\.unreviewed_extension: parameter is not installed/);
  });

  // Claude Code marks the tail of the conversation, which in a compaction
  // request is an assistant text block.

  it('forwards eager_input_streaming unchanged to Anthropic and refuses it on a cross-dialect Group', () => {
    const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
    const body = {
      model: 'claude-public', max_tokens: 32,
      tools: [
        { name: 'Read', input_schema: { type: 'object' } },
        { name: 'Write', input_schema: { type: 'object' }, eager_input_streaming: true },
      ],
      messages: [{ role: 'user', content: 'hello' }],
    };
    const request = decodeCompiledAnthropicRequest(body, association);
    assert.deepEqual(rehydrateCompiledAnthropicRequest({ ...request, model: 'claude-upstream' }, association, 'claude-upstream'), { ...body, model: 'claude-upstream' });

    const cacheDecision = { when: { canonicalPath: '$.promptCacheBreakpoint' }, action: 'omit' as const, resultContract: { reportCode: 'provider.degradation.google.cache_control_omitted' } };
    for (const admission of [undefined, { policy: 'best_effort' as const, degradationDecisions: [cacheDecision] }]) {
      assert.throws(
        () => canonicalizeCompiledAnthropicRequest(decodeCompiledAnthropicRequest(body, association), admission),
        (error: unknown) => error instanceof FidelityError && error.issues.map((issue) => issue.path).join() === '$.tools[1].eager_input_streaming',
      );
    }
    assert.throws(() => decodeCompiledAnthropicRequest(body), /\$\.tools\[1\]\.eager_input_streaming: parameter is not installed/);
    const malformed = { ...body, tools: [{ name: 'Write', input_schema: { type: 'object' }, eager_input_streaming: 'yes' }] };
    assert.throws(() => decodeCompiledAnthropicRequest(malformed, association), /\$\.tools\[0\]\.eager_input_streaming: expected a boolean/);
  });

  it('forwards defer_loading unchanged to Anthropic, and drops it on a cross-dialect Group at best effort with its report', () => {
    const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
    const body = {
      model: 'claude-public', max_tokens: 32,
      tools: [
        { name: 'Read', input_schema: { type: 'object' }, defer_loading: false },
        { name: 'Placeholder', input_schema: { type: 'object' }, defer_loading: true },
      ],
      messages: [{ role: 'user', content: 'hello' }],
    };
    const request = decodeCompiledAnthropicRequest(body, association);
    assert.deepEqual(rehydrateCompiledAnthropicRequest({ ...request, model: 'claude-upstream' }, association, 'claude-upstream'), { ...body, model: 'claude-upstream' });

    const deferral = { when: { canonicalPath: '$.publicDialect.anthropicToolDeferral' }, action: 'omit' as const, resultContract: { reportCode: 'provider.degradation.openai.tool_deferral_omitted' } };
    const dropped = canonicalizeCompiledAnthropicRequest(decodeCompiledAnthropicRequest(body, association), { policy: 'best_effort', degradationDecisions: [deferral] });
    assert.deepEqual(dropped.request.tools?.map((tool) => tool.type === 'function' ? tool.name : tool.type), ['Read', 'Placeholder'], 'every tool loads with the request');
    assert.deepEqual(dropped.degradations.map((degradation) => [degradation.code, degradation.path, degradation.relatedPaths]), [
      ['provider.degradation.openai.tool_deferral_omitted', '$.publicDialect.anthropicToolDeferral', ['$.tools[1].defer_loading']],
    ]);
    for (const admission of [undefined, { policy: 'strict' as const, degradationDecisions: [deferral] }, { policy: 'best_effort' as const, degradationDecisions: [] }]) {
      assert.throws(
        () => canonicalizeCompiledAnthropicRequest(decodeCompiledAnthropicRequest(body, association), admission),
        (error: unknown) => error instanceof FidelityError && error.issues.map((issue) => issue.path).join() === '$.tools[1].defer_loading',
      );
    }
    assert.throws(() => decodeCompiledAnthropicRequest(body), /\$\.tools\[0\]\.defer_loading: parameter is not installed/);
    const malformed = { ...body, tools: [{ name: 'Read', input_schema: { type: 'object' }, defer_loading: 'yes' }] };
    assert.throws(() => decodeCompiledAnthropicRequest(malformed, association), /\$\.tools\[0\]\.defer_loading: expected a boolean/);
  });

  it('keeps a native signed/redacted/tool assistant turn ordered and grouped for exact replay', () => {
    const request = decodeCompiledAnthropicRequest(NATIVE_HISTORY);
    if (!Array.isArray(request.input)) throw new Error('expected native item history');
    const input = request.input;
    assert.deepEqual(input.map((item) => item.type), [
      'message', 'reasoning', 'reasoning', 'function_call', 'function_call_output',
    ]);
    const [, signed, redacted, call, result] = input;
    if (signed?.type !== 'reasoning' || redacted?.type !== 'reasoning' || call?.type !== 'function_call' || result?.type !== 'function_call_output') throw new Error('unexpected native canonical shape');
    assert.equal(signed.assistantMessageId, redacted.assistantMessageId);
    assert.equal(redacted.assistantMessageId, call.assistantMessageId);
    assert.deepEqual(signed.providerState, [{ type: 'anthropic.thinking', signature: 'signed-thought' }]);
    assert.deepEqual(redacted.providerState, [{ type: 'anthropic.redacted_thinking', data: 'opaque-redacted-state' }]);
    assert.equal(call.callId, 'tool_weather_1');
    assert.equal(result.callId, 'tool_weather_1');
    assert.equal(result.output, '22C');
    assert.equal(request.tools?.[0]?.type === 'function' ? request.tools[0].strict : undefined, true);

    const output = input.filter((item): item is Extract<OutputItem, { assistantMessageId: string }> =>
      item.type === 'reasoning' || item.type === 'function_call' || (item.type === 'message' && item.role === 'assistant'),
    );
    const resultModel: ModelInvocationResult = {
      responses: [{
        id: 'response_1', object: 'response', provider: 'anthropic', model: 'native-private-model', createdAt: 0,
        status: 'completed', output, usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7, outputTokensDetails: { reasoningTokens: 2 } }, termination: { reason: 'tool_calls' },
      }],
      coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    };
    const wire = encodeCompiledAnthropicResponse(resultModel, { id: 'msg_public_1', model: 'claude-public' });
    assert.deepEqual(wire, {
      id: 'msg_public_1', type: 'message', role: 'assistant', model: 'claude-public',
      content: [
        { type: 'thinking', thinking: 'Find the city.', signature: 'signed-thought' },
        { type: 'redacted_thinking', data: 'opaque-redacted-state' },
        { type: 'tool_use', id: 'tool_weather_1', name: 'weather', input: { city: 'Tokyo' } },
      ],
      stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 4, output_tokens_details: { thinking_tokens: 2 } },
    });
  });


  it('round-trips a buffered signed tool call through Messages into ordered Google native tool replay', () => {
    const firstTurn: ModelInvocationResult = {
      responses: [{
        id: 'response_google_tool', object: 'response', provider: 'google', model: 'gemini-private', createdAt: 0,
        status: 'completed',
        output: [{
          type: 'function_call', id: 'item_google_tool', assistantMessageId: 'assistant_google_tool', status: 'completed',
          callId: 'call_google_tool', callIdSource: 'provider', name: 'weather', arguments: '{"city":"Tokyo"}',
          providerState: [{ type: 'google.thought_signature', signature: 'opaque-google-signature', encoding: 'base64' }],
        }],
        usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 }, termination: { reason: 'tool_calls' },
      }],
      coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    };
    const firstPublic = encodeCompiledAnthropicResponse(firstTurn, { id: 'msg_google_tool', model: 'claude-public' });
    assert.deepEqual(firstPublic.content, [{
      type: 'tool_use', id: 'call_google_tool', name: 'weather', input: { city: 'Tokyo' }, signature: 'opaque-google-signature',
    }]);
    const serializedFirstPublic = JSON.parse(JSON.stringify(firstPublic)) as typeof firstPublic;

    const secondPublic = {
      model: 'claude-public', max_tokens: 32,
      messages: [
        { role: 'user', content: 'Weather in Tokyo?' },
        { role: 'assistant', content: serializedFirstPublic.content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_google_tool', content: '22C' }] },
      ],
    };
    const replay = decodeCompiledAnthropicRequest(JSON.parse(JSON.stringify(secondPublic)) as typeof secondPublic);
    assert.ok(Array.isArray(replay.input));
    const [, restoredCall, restoredResult] = replay.input;
    if (restoredCall?.type !== 'function_call') throw new Error('expected restored function call');
    // Canonical item/message IDs are newly generated at public ingress; the
    // native call identity and opaque replay state must survive serialization.
    assert.match(restoredCall.id, /^item_/u);
    assert.match(restoredCall.assistantMessageId, /^msg_/u);
    assert.deepEqual({ ...restoredCall, id: undefined, assistantMessageId: undefined }, {
      type: 'function_call', id: undefined, idSource: 'router', assistantMessageId: undefined, callId: 'call_google_tool', callIdSource: 'provider', name: 'weather', arguments: '{"city":"Tokyo"}',
      providerState: [{ type: 'google.thought_signature', signature: 'opaque-google-signature', encoding: 'base64' }],
    });
    assert.deepEqual(restoredResult, {
      type: 'function_call_output', callId: 'call_google_tool', output: '22C',
    });
    const report = analyzeGeminiRequest(replay, GEMINI_PROFILE);
    const google = encodeGeminiRequest(replay, providerEgressContext(GEMINI_PROFILE, 'https://example.invalid', undefined, fidelityDecision(GEMINI_PROFILE, report)));
    assert.deepEqual(google.contents, [
      { role: 'user', parts: [{ text: 'Weather in Tokyo?' }] },
      { role: 'model', parts: [{ functionCall: { id: 'call_google_tool', name: 'weather', args: { city: 'Tokyo' } }, thoughtSignature: 'opaque-google-signature' }] },
      // Anthropic tool_result has no Google response-id-presence bit, so the
      // response carries the id Gemini gave the call it answers.
      { role: 'user', parts: [{ functionResponse: { id: 'call_google_tool', name: 'weather', response: { result: '22C' } } }] },
    ]);
  });


  it('replays a preserved adaptive body on a manual-only model as a manual budget, and claims the rewrite', () => {
    const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
    const base = { model: 'claude-haiku-4-5-20251001', messages: [{ role: 'user', content: 'Hi' }] };
    const body = { ...base, max_tokens: 32_000, thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'low' } };
    const preserved = decodeCompiledAnthropicRequest(body, association);
    const report = analyzeAnthropicRequest(preserved, ANTHROPIC_MESSAGES_PROFILE, 'best_effort');
    assert.deepEqual(report.degradations.map((entry) => entry.code), ['provider.degradation.anthropic.adaptive_thinking_manual_budget']);
    assert.equal(report.features.has('reasoning.adaptive'), false);
    assert.deepEqual(
      analyzeAnthropicRequest(preserved, ANTHROPIC_MESSAGES_PROFILE).issues.map((issue) => issue.code),
      ['provider.degradation.anthropic.adaptive_thinking_manual_budget'],
    );
    // The effort sizes the budget and, with no output effort on this model,
    // leaves the wire; every other preserved field stays as sent.
    assert.deepEqual(rehydrateCompiledAnthropicRequest(preserved, association, base.model), {
      ...base, max_tokens: 32_000, thinking: { type: 'enabled', budget_tokens: 1024, display: 'summarized' },
    });
    // Unnamed effort takes Anthropic's default `high` tier, capped under the stated maximum.
    const unnamed = decodeCompiledAnthropicRequest({ ...base, max_tokens: 8_000, thinking: { type: 'adaptive' } }, association);
    assert.deepEqual(rehydrateCompiledAnthropicRequest(unnamed, association, base.model), {
      ...base, max_tokens: 8_000, thinking: { type: 'enabled', budget_tokens: 4096 },
    });
    // A model with adaptive thinking replays the body as sent.
    const sonnet = { ...body, model: 'claude-sonnet-5' };
    const native = decodeCompiledAnthropicRequest(sonnet, association);
    assert.deepEqual(analyzeAnthropicRequest(native, ANTHROPIC_MESSAGES_PROFILE, 'best_effort').degradations, []);
    assert.deepEqual(rehydrateCompiledAnthropicRequest(native, association, sonnet.model), sonnet);
  });

  it('hoists a preserved mid-conversation system turn on a model without one, as the canonical encoder does, and claims it', () => {
    const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
    const hi = { role: 'user', content: [{ type: 'text', text: 'Hi' }] };
    const mid = { type: 'text', text: 'Mid.' };
    const cases = [
      [
        [hi, { role: 'system', content: [{ type: 'text', text: 'Reminder.', cache_control: { type: 'ephemeral' } }] }],
        { messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }, { type: 'text', text: 'Reminder.', cache_control: { type: 'ephemeral' } }] }] },
      ],
      [
        [hi, { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] }, { role: 'system', content: 'Mid.' }, { role: 'user', content: 'Again' }],
        { messages: [hi, { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] }, { role: 'user', content: [mid, { type: 'text', text: 'Again' }] }] },
      ],
      [
        [hi, { role: 'system', content: [mid] }, { role: 'assistant', content: [{ type: 'text', text: 'Pre' }] }],
        { messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }, mid] }, { role: 'assistant', content: [{ type: 'text', text: 'Pre' }] }] },
      ],
      [
        [
          hi,
          { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} }] },
          { role: 'system', content: [mid, { type: 'text', text: '  ' }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }, { type: 'text', text: 'Go on' }] },
        ],
        {
          messages: [
            hi,
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }, mid, { type: 'text', text: 'Go on' }] },
          ],
        },
      ],
      [
        [hi, { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] }, { role: 'system', content: [mid] }],
        { system: [mid], messages: [hi, { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] }] },
      ],
    ] as const;
    for (const [messages, expected] of cases) {
      const body = { model: 'claude-haiku-4-5-20251001', max_tokens: 32_000, messages };
      const preserved = decodeCompiledAnthropicRequest(body, association);
      assert.deepEqual(
        analyzeAnthropicRequest(preserved, ANTHROPIC_MESSAGES_PROFILE, 'best_effort').degradations.map((entry) => entry.code),
        ['provider.degradation.anthropic.non_leading_instruction_hoisted'],
        JSON.stringify(messages),
      );
      assert.deepEqual(rehydrateCompiledAnthropicRequest(preserved, association, body.model), { ...body, ...expected }, JSON.stringify(messages));
      // The same history through the canonical encoder, which legacy uses. This
      // decoder refuses cache breakpoints, so both sides drop them here.
      const withoutBreakpoints = <T>(value: T): T => JSON.parse(JSON.stringify(value, (key, entry: unknown) => key === 'cache_control' ? undefined : entry)) as T;
      const canonical = decodeCompiledAnthropicRequest(withoutBreakpoints(body));
      const encoded = encodeAnthropicRequest(canonical, providerEgressContext(ANTHROPIC_MESSAGES_PROFILE, 'https://example.invalid', undefined, fidelityDecision(ANTHROPIC_MESSAGES_PROFILE, analyzeAnthropicRequest(canonical, ANTHROPIC_MESSAGES_PROFILE, 'best_effort')))) as { messages: unknown };
      assert.deepEqual(withoutBreakpoints(expected.messages), encoded.messages, JSON.stringify(messages));
    }
    // A leading system turn joins `system`, which is exact.
    const leading = { model: 'claude-haiku-4-5-20251001', max_tokens: 32_000, system: 'Top.', messages: [{ role: 'system', content: [{ type: 'text', text: 'Lead.' }] }, hi] };
    const leadingPreserved = decodeCompiledAnthropicRequest(leading, association);
    assert.deepEqual(analyzeAnthropicRequest(leadingPreserved, ANTHROPIC_MESSAGES_PROFILE, 'best_effort').degradations, []);
    assert.deepEqual(rehydrateCompiledAnthropicRequest(leadingPreserved, association, leading.model), {
      ...leading, system: [{ type: 'text', text: 'Top.' }, { type: 'text', text: 'Lead.' }], messages: [hi],
    });
    // A model that takes mid-conversation system turns replays them as sent.
    const sonnet = { model: 'claude-sonnet-5', max_tokens: 32_000, messages: cases[0][0] };
    const native = decodeCompiledAnthropicRequest(sonnet, association);
    assert.deepEqual(analyzeAnthropicRequest(native, ANTHROPIC_MESSAGES_PROFILE, 'best_effort').degradations, []);
    assert.deepEqual(rehydrateCompiledAnthropicRequest(native, association, sonnet.model), sonnet);
  });

  it('replays a preserved output effort on a model without one as the manual budget the canonical encoder sends', () => {
    const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
    const base = { model: 'claude-haiku-4-5-20251001', messages: [{ role: 'user', content: 'Hi' }] };
    const format = { type: 'json_schema', schema: { type: 'object', properties: {}, additionalProperties: false } };
    const preserved = decodeCompiledAnthropicRequest({ ...base, max_tokens: 32_000, output_config: { effort: 'medium', format } }, association);
    assert.deepEqual(analyzeAnthropicRequest(preserved, ANTHROPIC_MESSAGES_PROFILE, 'best_effort').degradations, []);
    assert.deepEqual(rehydrateCompiledAnthropicRequest(preserved, association, base.model), {
      ...base, max_tokens: 32_000, thinking: { type: 'enabled', budget_tokens: 4096 }, output_config: { format },
    });
    // With no stated maximum, the resolved one still leaves room above the budget.
    const unstated = decodeCompiledAnthropicRequest({ ...base, output_config: { effort: 'high' } }, association);
    const wire = rehydrateCompiledAnthropicRequest(unstated, association, base.model);
    assert.deepEqual(wire.thinking, { type: 'enabled', budget_tokens: 16_384 });
    assert.equal(wire.output_config, undefined);
    assert.ok(typeof wire.max_tokens === 'number' && wire.max_tokens > 16_384, String(wire.max_tokens));
  });






  it('leaves the legacy Chat-shaped decoder fail-closed for redacted thinking', () => {
    assert.throws(() => decodeRequest(NATIVE_HISTORY), /unsupported assistant content block type "redacted_thinking"/);
  });

  it('keeps application schema JSON distinct from protocol controls and requires MCP secret custody', () => {
    assert.doesNotThrow(() => decodeCompiledAnthropicRequest({
      ...NATIVE_HISTORY,
      tools: [{
        name: 'weather',
        input_schema: { type: 'object', properties: { cache_control: { type: 'string' } } },
      }],
    }));
    const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
    assert.throws(() => decodeCompiledAnthropicRequest({
      ...NATIVE_HISTORY,
      mcp_servers: [{ type: 'url', name: 'fixture', url: 'https://example.invalid', authorization_token: 'fixture-token' }],
    }, association), /requires an invocation scope/);
  });

  it('carries an output effort beside a manual thinking budget as an Anthropic option', () => {
    // Claude Code's request to a model with no adaptive thinking, as recorded.
    const decoded = decodeCompiledAnthropicRequest({
      ...NATIVE_HISTORY, max_tokens: 64000, thinking: { budget_tokens: 63999, type: 'enabled' }, output_config: { effort: 'medium' },
    });
    assert.deepEqual(decoded.reasoning, { mode: 'manual', budgetTokens: 63999 });
    assert.deepEqual(decoded.providerOptions?.anthropic?.outputConfig, { effort: 'medium' });
  });

  it('rejects malformed or non-native state before it becomes a canonical replay carrier', () => {
    const v2 = {
      clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2',
    } as const;
    assert.throws(() => decodeCompiledAnthropicRequest({
      ...NATIVE_HISTORY,
      messages: [{ role: 'assistant', content: [{ type: 'redacted_thinking', data: 7 }] }],
    }), /data: expected a string/);
    const signedTool = decodeCompiledAnthropicRequest({
      ...NATIVE_HISTORY,
      messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'f', input: {}, signature: 'unrepresentable' }] }],
    });
    assert.ok(Array.isArray(signedTool.input));
    assert.deepEqual(signedTool.input[0].providerState, [{ type: 'google.thought_signature', signature: 'unrepresentable', encoding: 'base64' }]);
    assert.throws(() => decodeCompiledAnthropicRequest({ ...NATIVE_HISTORY, temperature: 'not-a-number' }), /temperature: expected a finite number/);
    assert.throws(() => decodeCompiledAnthropicRequest({ ...NATIVE_HISTORY, stream: 'not-a-boolean' }), /stream: expected a boolean/);
    assert.throws(() => decodeCompiledAnthropicRequest({
      ...NATIVE_HISTORY, thinking: { type: 'enabled', budget_tokens: 256, unreviewed_extension: true },
    }), /thinking\.unreviewed_extension: parameter is not installed/);
    assert.throws(() => decodeCompiledAnthropicRequest({
      ...NATIVE_HISTORY, tools: [{ name: 'weather', input_schema: { type: 'object' }, strict: 'not-a-boolean' }],
    }), /tools\[0\]\.strict: expected a boolean/);
    assert.throws(() => decodeCompiledAnthropicRequest({
      ...NATIVE_HISTORY, tools: [{ name: 'weather', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }],
    }), /provider parameters are not installed/);
    assert.throws(() => decodeCompiledAnthropicRequest({
      ...NATIVE_HISTORY, system: [{ type: 'text', text: 'System', cache_control: { type: 'ephemeral' } }],
    }), /provider parameters are not installed/);
    assert.throws(() => decodeCompiledAnthropicRequest({
      ...NATIVE_HISTORY,
      messages: [{ role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'tool_1', content: [
          { type: 'text', text: 'result', cache_control: { type: 'ephemeral' } },
          { type: 'image', source: { type: 'url', url: 'https://example.invalid/image' } },
        ] },
      ] }],
    }), /provider parameters are not installed/);
    assert.throws(() => decodeCompiledAnthropicRequest({
      ...NATIVE_HISTORY, tool_choice: { type: 'auto', name: 'weather' },
    }), /tool_choice\.name: parameter is not installed/);
    // Association admits opaque, reviewed native extras; it must not turn
    // malformed supported controls into an opaque replay payload.
    assert.throws(() => decodeCompiledAnthropicRequest({
      ...NATIVE_HISTORY, metadata: { user_id: 7 },
    }, v2), /metadata\.user_id: expected a string/);
    assert.throws(() => decodeCompiledAnthropicRequest({
      ...NATIVE_HISTORY, context_management: { edits: 'not-an-array' },
    }, v2), /context_management\.edits: expected an array/);
    assert.throws(() => decodeCompiledAnthropicRequest({
      ...NATIVE_HISTORY,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello', cache_control: { type: 'permanent' } }] }],
    }, v2), /cache_control\.type: expected "ephemeral"/);
  });

  it('gives a summary-only reasoning item to a Messages client as unsigned thinking, and nothing else with a summary', () => {
    const encode = (item: Record<string, unknown>) => encodeCompiledAnthropicResponse({
      responses: [{
        id: 'response_summary', object: 'response', provider: 'xai', model: 'private', createdAt: 0, status: 'completed',
        output: [
          { type: 'reasoning', id: 'rs_1', assistantMessageId: 'am_1', status: 'completed', content: [], summary: [{ type: 'summary_text', text: 'list ' }, { type: 'summary_text', text: 'first' }], ...item } as never,
          { type: 'message', id: 'msg_1', role: 'assistant', assistantMessageId: 'am_1', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] },
        ],
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, termination: { reason: 'stop' },
      }],
      coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    }, { id: 'msg_summary', model: 'claude-public' });
    assert.deepEqual(encode({}).content, [{ type: 'thinking', thinking: 'list first' }, { type: 'text', text: 'done' }]);
    for (const refused of [
      { content: [{ type: 'reasoning_text', text: 'raw' }] },
      { providerState: [{ type: 'xai.reasoning', encryptedContent: 'blob' }] },
      { providerState: [{ type: 'anthropic.thinking', signature: 'SIG' }] },
    ]) assert.throws(() => encode(refused), FidelityError, JSON.stringify(refused));
  });

  it('preserves native pause and stop-sequence terminal identities instead of relabeling them', () => {
    const response = (termination: NonNullable<ModelInvocationResult['responses'][number]['termination']>, extensions?: ModelInvocationResult['responses'][number]['extensions']): ModelInvocationResult => ({
      responses: [{
        id: 'response_terminal', object: 'response', provider: 'anthropic', model: 'private', createdAt: 0,
        status: 'completed', output: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, termination, ...(extensions === undefined ? {} : { extensions }),
      }],
      coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    });
    assert.deepEqual(encodeCompiledAnthropicResponse(response({ reason: 'pause', nativeReason: 'pause_turn' }), { id: 'msg_pause', model: 'claude-public' }), {
      id: 'msg_pause', type: 'message', role: 'assistant', model: 'claude-public', content: [],
      stop_reason: 'pause_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    });
    assert.deepEqual(encodeCompiledAnthropicResponse(response({ reason: 'length', nativeReason: 'model_context_window_exceeded' }), { id: 'msg_context', model: 'claude-public' }), {
      id: 'msg_context', type: 'message', role: 'assistant', model: 'claude-public', content: [],
      stop_reason: 'model_context_window_exceeded', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    });
    assert.deepEqual(encodeCompiledAnthropicResponse(response({ reason: 'stop' }, { 'anthropic.messages': { stopSequence: 'END' } }), { id: 'msg_sequence', model: 'claude-public' }), {
      id: 'msg_sequence', type: 'message', role: 'assistant', model: 'claude-public', content: [],
      stop_reason: 'stop_sequence', stop_sequence: 'END', usage: { input_tokens: 1, output_tokens: 1 },
    });
    assert.throws(
      () => encodeCompiledAnthropicResponse(response({ reason: 'length', nativeReason: 'unrepresentable_reason' }), { id: 'msg_bad', model: 'claude-public' }),
      /unrepresentable_reason/,
    );
    assert.throws(
      () => encodeCompiledAnthropicResponse(response({ reason: 'length', nativeReason: 'max_tokens' }, { 'anthropic.messages': { stopSequence: 'END' } }), { id: 'msg_incoherent', model: 'claude-public' }),
      /incoherent Anthropic stop sequence/,
    );
  });

  it('treats empty reasoning replay metadata as omitted while allowing only one valid Google function-call signature', () => {
    const base = (output: ModelInvocationResult['responses'][number]['output']): ModelInvocationResult => ({
      responses: [{ id: 'response_state', object: 'response', provider: 'anthropic', model: 'private', createdAt: 0, status: 'completed', output, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, termination: { reason: 'stop', nativeReason: 'end_turn' } }],
      coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    });
    const emptyReasoning = {
      type: 'reasoning', id: 'reasoning', assistantMessageId: 'assistant', status: 'completed', content: [{ type: 'reasoning_text', text: 'think' }], summary: [], providerState: [] as never,
    } as const;
    assert.deepEqual(encodeCompiledAnthropicResponse(base([emptyReasoning]), { id: 'msg_state', model: 'claude-public' }).content, [{ type: 'thinking', thinking: 'think' }]);
    const signedCall = { type: 'function_call', id: 'call', assistantMessageId: 'assistant', status: 'completed', callId: 'tool', callIdSource: 'provider', name: 'weather', arguments: '{}', providerState: [{ type: 'google.thought_signature', signature: 'opaque', encoding: 'base64' }] } as const;
    assert.deepEqual(encodeCompiledAnthropicResponse(base([signedCall]), { id: 'msg_call', model: 'claude-public' }).content, [{ type: 'tool_use', id: 'tool', name: 'weather', input: {}, signature: 'opaque' }]);
    const empty = { ...signedCall, providerState: [] as never } as const;
    assert.throws(() => encodeCompiledAnthropicResponse(base([empty]), { id: 'msg_empty', model: 'claude-public' }), /function-call replay state/);
    const unknown = { ...signedCall, providerState: [{ type: 'anthropic.thinking', signature: 'opaque' }] as never } as const;
    assert.throws(() => encodeCompiledAnthropicResponse(base([unknown]), { id: 'msg_unknown', model: 'claude-public' }), /non-Google function-call replay state/);
    const duplicate = { ...signedCall, providerState: [
      { type: 'google.thought_signature', signature: 'first', encoding: 'base64' },
      { type: 'google.thought_signature', signature: 'second', encoding: 'base64' },
    ] as never } as const;
    assert.throws(() => encodeCompiledAnthropicResponse(base([duplicate]), { id: 'msg_duplicate', model: 'claude-public' }), /function-call replay state/);
  });

  it('treats a placeholder empty thinking signature as absent and publishes no content-free thinking block', () => {
    const decoded = decodeCompiledAnthropicRequest({
      model: 'claude-sonnet-5', max_tokens: 32,
      messages: [
        { role: 'user', content: 'Think.' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'a thought', signature: '' }] },
        { role: 'user', content: 'Continue.' },
      ],
    });
    if (!Array.isArray(decoded.input) || decoded.input[1]?.type !== 'reasoning') throw new Error('expected canonical reasoning history');
    assert.equal(decoded.input[1].providerState, undefined);
    assert.deepEqual(decoded.input[1].content, [{ type: 'reasoning_text', text: 'a thought' }]);
    const signed = decodeCompiledAnthropicRequest({
      model: 'claude-sonnet-5', max_tokens: 32,
      messages: [
        { role: 'user', content: 'Think.' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'a thought', signature: 'sig_real' }] },
        { role: 'user', content: 'Continue.' },
      ],
    });
    if (!Array.isArray(signed.input) || signed.input[1]?.type !== 'reasoning') throw new Error('expected canonical reasoning history');
    assert.deepEqual(signed.input[1].providerState, [{ type: 'anthropic.thinking', signature: 'sig_real' }]);
    const base = (output: ModelInvocationResult['responses'][number]['output']): ModelInvocationResult => ({
      responses: [{ id: 'response_thinking', object: 'response', provider: 'openai', model: 'private', createdAt: 0, status: 'completed', output, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, termination: { reason: 'stop', nativeReason: 'end_turn' } }],
      coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    });
    const contentFree = { type: 'reasoning', id: 'reasoning', assistantMessageId: 'assistant', status: 'completed', content: [], summary: [] } as const;
    const text = { type: 'message', id: 'message', assistantMessageId: 'assistant', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'Rome.', annotations: [] }] } as const;
    assert.deepEqual(encodeCompiledAnthropicResponse(base([contentFree, text]), { id: 'msg_contentfree', model: 'claude-public' }).content, [{ type: 'text', text: 'Rome.' }]);
    const signedEmpty = { ...contentFree, providerState: [{ type: 'anthropic.thinking', signature: 'sig_only' }] } as const;
    assert.deepEqual(encodeCompiledAnthropicResponse(base([signedEmpty]), { id: 'msg_signedempty', model: 'claude-public' }).content, [{ type: 'thinking', thinking: '', signature: 'sig_only' }]);
  });

  it('omits a Gemini text-part thought signature instead of rejecting the whole response', () => {
    const base = (output: ModelInvocationResult['responses'][number]['output']): ModelInvocationResult => ({
      responses: [{ id: 'response_text', object: 'response', provider: 'google', model: 'private', createdAt: 0, status: 'completed', output, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, termination: { reason: 'stop', nativeReason: 'end_turn' } }],
      coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    });
    const signedText = {
      type: 'message', id: 'message', assistantMessageId: 'assistant', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: 'Rome.', annotations: [], providerState: [{ type: 'google.thought_signature', signature: 'text-state', encoding: 'base64' }] }],
    } as const;
    assert.deepEqual(encodeCompiledAnthropicResponse(base([signedText]), { id: 'msg_text', model: 'claude-public' }).content, [{ type: 'text', text: 'Rome.' }]);
    const signedThought = {
      type: 'reasoning', id: 'reasoning', assistantMessageId: 'assistant', status: 'completed', summary: [],
      content: [{ type: 'reasoning_text', text: 'think', providerState: [{ type: 'google.thought_signature', signature: 'thought-state', encoding: 'base64' }] }],
    } as const;
    assert.deepEqual(encodeCompiledAnthropicResponse(base([signedThought]), { id: 'msg_thought', model: 'claude-public' }).content, [{ type: 'thinking', thinking: 'think' }]);
    const annotated = {
      ...signedText,
      content: [{ ...signedText.content[0], annotations: [{ type: 'url_citation', url: 'https://example.test' }] }],
    } as const;
    assert.throws(() => encodeCompiledAnthropicResponse(base([annotated as never]), { id: 'msg_annotated', model: 'claude-public' }), /non-native Anthropic assistant content/);
  });

  it('answers text without the token logprobs a Messages request cannot ask for', () => {
    const scored = {
      type: 'message', id: 'message', assistantMessageId: 'assistant', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: 'Rome.', annotations: [], logprobs: [{ token: 'Rome', logprob: -0.1, bytes: [82, 111, 109, 101], topLogprobs: [] }] }],
    } as const;
    const result: ModelInvocationResult = {
      responses: [{ id: 'response_scored', object: 'response', provider: 'openai', model: 'private', createdAt: 0, status: 'completed', output: [scored], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, termination: { reason: 'stop' } }],
      coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    };
    assert.deepEqual(encodeCompiledAnthropicResponse(result, { id: 'msg_scored', model: 'claude-public' }).content, [{ type: 'text', text: 'Rome.' }]);
  });

});

describe('the Anthropic wire record, not the model spelling, decides encoding', () => {
  const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
  const HAIKU = 'claude-haiku-4-5-20251001';
  const RENAMED = 'private-haiku-deployment';
  const native = {
    max_tokens: 32_000,
    system: 'Top.',
    thinking: { type: 'adaptive' },
    output_config: { effort: 'low' },
    messages: [
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello' },
      { role: 'system', content: 'Reminder.' },
      { role: 'user', content: 'Again' },
    ],
  };
  const replay = (upstreamModel: string, wire: AnthropicMessagesWire | undefined, body: Record<string, unknown> = native) => {
    const preserved = decodeCompiledAnthropicRequest({ ...body, model: 'claude-haiku-4-5' }, association);
    const request = { ...preserved, model: upstreamModel };
    return {
      report: analyzeWithRecord(request, ANTHROPIC_MESSAGES_PROFILE, 'best_effort', wire),
      body: () => rehydrateWithRecord(request, association, upstreamModel, undefined, wire),
    };
  };
  const without = (body: Record<string, unknown>, model: string) => ({ ...body, model });

  it('replays a renamed Haiku 4.5 deployment exactly as the dated spelling, hoisting and budgeting', () => {
    const haiku = replay(HAIKU, reviewedMessagesWire(HAIKU));
    const renamed = replay(RENAMED, reviewedMessagesWire(HAIKU));
    assert.deepEqual(without(renamed.body(), HAIKU), haiku.body());
    assert.deepEqual(renamed.body(), {
      model: RENAMED,
      max_tokens: 32_000,
      system: 'Top.',
      thinking: { type: 'enabled', budget_tokens: 1024 },
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello' },
        { role: 'user', content: [{ type: 'text', text: 'Reminder.' }, { type: 'text', text: 'Again' }] },
      ],
    });
    assert.deepEqual(renamed.report.degradations.map((entry) => entry.code), haiku.report.degradations.map((entry) => entry.code));
    assert.deepEqual(renamed.report.degradations.map((entry) => entry.code).sort(), [
      'provider.degradation.anthropic.adaptive_thinking_manual_budget',
      'provider.degradation.anthropic.non_leading_instruction_hoisted',
    ]);
    const { thinking: _thinking, ...effortOnly } = { ...native, messages: [{ role: 'user', content: 'Hi' }] };
    assert.deepEqual(replay(RENAMED, reviewedMessagesWire(HAIKU), effortOnly).body(), {
      model: RENAMED, max_tokens: 32_000, system: 'Top.', messages: [{ role: 'user', content: 'Hi' }], thinking: { type: 'enabled', budget_tokens: 1024 },
    });
  });



  it('replays a budget beside an effort as adaptive thinking at the effort to a host that refuses the pair, and reports the budget', () => {
    const takesPair: AnthropicMessagesWire = { ...reviewedMessagesWire(HAIKU), adaptiveThinking: 'accepted', outputEffort: 'accepted' };
    const refusesPair: AnthropicMessagesWire = { ...takesPair, budgetWithEffort: 'refused' };
    const base = { max_tokens: 32_000, messages: [{ role: 'user', content: 'Hi' }] };
    const pair = { ...base, thinking: { type: 'enabled', budget_tokens: 1024 }, output_config: { effort: 'high' } };
    const refused = replay(RENAMED, refusesPair, pair);
    assert.deepEqual(refused.body(), { ...base, model: RENAMED, thinking: { type: 'adaptive' }, output_config: { effort: 'high' } });
    assert.deepEqual(refused.report.degradations.map((entry) => [entry.code, entry.path, entry.action]), [
      ['provider.degradation.anthropic.thinking_budget_omitted', '$.reasoning.mode', 'omit'],
    ]);
    const preserved = { ...decodeCompiledAnthropicRequest({ ...pair, model: 'claude-haiku-4-5' }, association), model: RENAMED };
    assert.equal(analyzeWithRecord(preserved, ANTHROPIC_MESSAGES_PROFILE, 'strict', refusesPair).fidelity, 'unsupported');
    // A host that takes the pair gets it as sent.
    const taken = replay(RENAMED, takesPair, pair);
    assert.deepEqual(taken.body(), without(pair, RENAMED));
    assert.deepEqual(taken.report.degradations, []);
    // A budget alone, an effort alone and adaptive thinking at an effort go out as sent, unreported.
    for (const body of [
      { ...base, thinking: { type: 'enabled', budget_tokens: 1024 } },
      { ...base, output_config: { effort: 'high' } },
      { ...base, thinking: { type: 'adaptive' }, output_config: { effort: 'high' } },
    ]) {
      const alone = replay(RENAMED, refusesPair, body);
      assert.deepEqual(alone.body(), without(body, RENAMED), JSON.stringify(body));
      assert.deepEqual(alone.report.degradations, [], JSON.stringify(body));
    }
  });

  it('refuses before dispatch a request that needs a decision no record was supplied for', () => {
    const refused = (body: Record<string, unknown>, path: string) => {
      const unknown = replay(HAIKU, undefined, body);
      assert.equal(unknown.report.fidelity, 'unsupported', JSON.stringify(body));
      assert.ok(unknown.report.issues.some((issue) => issue.path === path && /no reviewed Anthropic wire capability/u.test(issue.feature)), JSON.stringify(unknown.report.issues));
      assert.throws(unknown.body, (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.path === path));
    };
    const plain = { max_tokens: 32, messages: [{ role: 'user', content: 'Hi' }] };
    refused({ ...plain, messages: native.messages }, '$.input');
    refused({ ...plain, thinking: { type: 'adaptive' } }, '$.reasoning');
    refused({ ...plain, output_config: { effort: 'low' } }, '$.reasoning');
    const disabled = replay(HAIKU, undefined, { ...plain, thinking: { type: 'disabled' } });
    assert.equal(disabled.report.fidelity, 'unsupported');
    assert.ok(disabled.report.issues.some((issue) => issue.path === '$.reasoning'));

    const canonical = analyzeWithRecord({ model: HAIKU, input: 'Reason.', reasoning: { effort: 'low' } }, ANTHROPIC_MESSAGES_PROFILE, 'best_effort', undefined);
    assert.equal(canonical.fidelity, 'unsupported');

    const served = replay(HAIKU, undefined, plain);
    assert.notEqual(served.report.fidelity, 'unsupported');
    assert.deepEqual(served.body(), { ...plain, model: HAIKU });
  });

});


describe('protected explicit native fallback analysis', () => {
  const association: NativeRequestAssociation = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' };
  it('publishes only deeply immutable selected facts and preserves null and absence without exposing credit', () => {
    const target = { model: 'claude-opus-5', thinking: null, output_config: { effort: 'high', format: null } };
    const body = { model: 'claude-fable-5-1', messages: [{ role: 'user', content: 'hello' }], fallbacks: [target] };
    const request = decodeCompiledAnthropicRequest(body, association);
    target.output_config.effort = 'low';
    const intent = compiledAnthropicFallbackIntent(request, association);
    assert.deepEqual(intent, { kind: 'named', targets: [{ model: 'claude-opus-5', thinking: null, output_config: { effort: 'high', format: null } }] });
    assert.ok(intent?.kind === 'named');
    assert.ok(Object.isFrozen(intent.targets) && Object.isFrozen(intent.targets[0]?.output_config));
    assert.equal(Object.hasOwn(intent.targets[0]!, 'max_tokens'), false);
    assert.throws(() => { (intent.targets[0]!.output_config as Record<string, unknown>)['effort'] = 'low'; }, TypeError);
    assert.throws(() => compiledAnthropicFallbackIntent({ ...request, maxOutputTokens: 99 }, association), FidelityError);
    assert.throws(() => compiledAnthropicFallbackIntent(request, { ...association, requestContractId: 'different.request' }), FidelityError);
  });
  it('analyzes supported overrides without minting a transport capability or changing the preserved envelope', () => {
    const body = { model: 'claude-fable-5-1', messages: [{ role: 'user', content: 'hello' }], max_tokens: 32, fallbacks: [{ model: 'claude-opus-5', max_tokens: 64, thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'high' }, speed: 'standard' }] };
    const request = decodeCompiledAnthropicRequest(body, association);
    const before = compiledAnthropicFallbackIntent(request, association);
    const effective = analyzeCompiledAnthropicFallbackRequest(request, association, 0);
    assert.equal(effective.model, 'claude-opus-5');
    assert.equal(effective.maxOutputTokens, 64);
    assert.deepEqual(effective.reasoning, { mode: 'adaptive', effort: 'high', display: 'summarized' });
    assert.deepEqual(compiledAnthropicFallbackIntent(request, association), before);
    assert.deepEqual(rehydrateWithRecord({ ...request, model: body.model }, association, body.model, undefined, { midConversationSystem: 'accepted', thinkingBlock: 'accepted', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'accepted' }), body);
  });
  it('keeps inactive count controls and ordinary native counting valid, refusing active empty lists and credit', () => {
    const base = { model: 'claude-fable-5-1', messages: [{ role: 'user', content: 'hello' }] };
    for (const controls of [{}, { fallbacks: null, fallback_credit_token: null }]) assert.doesNotThrow(() => assertCompiledAnthropicCountControls(decodeCompiledAnthropicRequest({ ...base, ...controls }, association), association));
    for (const [controls, path] of [[{ fallbacks: [] }, '$.fallbacks'], [{ fallback_credit_token: 'opaque-fixture-token' }, '$.fallback_credit_token']] as const) assert.throws(() => assertCompiledAnthropicCountControls(decodeCompiledAnthropicRequest({ ...base, ...controls }, association), association), (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === path);
  });
  it('refuses inherited opaque native edits and raw cache controls rather than inferring target support', () => {
    const base = { model: 'claude-fable-5-1', messages: [{ role: 'user', content: 'hello' }], fallbacks: [{ model: 'claude-opus-5' }] };
    for (const [control, path] of [[{ context_management: { edits: [{ type: 'fixture_unknown_edit' }] } }, '.context_management'], [{ tools: [{ name: 'lookup', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral', ttl: '1h' } }] }, '.cache_control'],
      [{ system: [{ type: 'text', text: 'system', cache_control: { type: 'ephemeral' } }] }, '.cache_control'],
      [{ messages: [{ role: 'user', content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }] }] }, '.cache_control'],
      [{ messages: [{ role: 'assistant', content: [{ type: 'text', text: 'answer', cache_control: { type: 'ephemeral' } }] }] }, '.cache_control'],
      [{ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'fixture_call', content: [{ type: 'text', text: 'result', cache_control: { type: 'ephemeral' } }] }] }] }, '.cache_control']] as const) {
      assert.throws(() => analyzeCompiledAnthropicFallbackRequest(decodeCompiledAnthropicRequest({ ...base, ...control }, association), association, 0), (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === `$.fallbacks[0]${path}`);
    }
  });


  it('refuses undocumented partial thinking precedence as fidelity rather than malformed grammar', () => {
    const body = { model: 'claude-fable-5-1', messages: [{ role: 'user', content: 'hello' }], thinking: { type: 'adaptive', display: 'summarized' }, fallbacks: [{ model: 'claude-opus-5', thinking: { type: 'adaptive' } }] };
    const request = decodeCompiledAnthropicRequest(body, association);
    assert.throws(() => analyzeCompiledAnthropicFallbackRequest(request, association, 0), (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === '$.fallbacks[0].thinking');
  });

});


describe('compiled native per-message output effort', () => {
  const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
  const headers = new Headers({ 'anthropic-beta': 'mid-conversation-output-config-2026-07-01' });
  const body = { model: 'claude-fable-5-1', max_tokens: 64, messages: [
    { role: 'user', content: 'hello' },
    { role: 'system', content: [{ type: 'text', text: 'today', cache_control: { type: 'ephemeral' } }], output_config: { effort: 'high' } },
    { role: 'assistant', content: 'previous answer' },
    { role: 'system', content: [], output_config: { effort: 'low' } },
    { role: 'user', content: 'continue' },
  ] };
  it('preserves every effort level and empty/text instruction positions on native wire', () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
      const wire = { ...body, messages: body.messages.map((message) => message.output_config === undefined ? message : { ...message, output_config: { effort } }) };
      const request = decodeCompiledAnthropicRequest(wire, association, headers);
      assert.equal(hasCompiledAnthropicMessageEffort(request), true);
      assert.deepEqual(rehydrateCompiledAnthropicRequest(request, association, body.model)?.messages, wire.messages);
      assert.deepEqual(compiledAnthropicRequestHeaders(request)?.betas, ['mid-conversation-output-config-2026-07-01']);
    }
    assert.equal(hasCompiledAnthropicMessageEffort(decodeCompiledAnthropicRequest({ ...body, messages: [{ role: 'user', content: 'hello' }] }, association)), false);
  });
  it('requires native preservation, system role and the closed effort grammar', () => {
    assert.throws(() => decodeCompiledAnthropicRequest({ ...body, messages: [{ role: 'system', content: [], output_config: { effort: 'low' } }] }), /parameter is not installed/);
    for (const config of [null, [], {}, { effort: 'none' }, { effort: 'extreme' }, { effort: 'high', format: {} }]) {
      assert.throws(() => decodeCompiledAnthropicRequest({ ...body, messages: [{ role: 'system', content: [], output_config: config }] }, association, headers), /output_config/);
    }
    for (const role of ['user', 'assistant']) assert.throws(() => decodeCompiledAnthropicRequest({ ...body, messages: [{ role, content: 'hello', output_config: { effort: 'low' } }] }, association, headers), /only system messages/);
    const request = decodeCompiledAnthropicRequest(body, association, headers);
    assert.throws(() => hasCompiledAnthropicMessageEffort({ ...request, input: 'changed' }), /preservation integrity/);
  });
  it('refuses cross-dialect canonicalization even when beta and cache drops are approved', () => {
    const request = decodeCompiledAnthropicRequest(body, association, headers);
    for (const policy of ['strict', 'best_effort'] as const) assert.throws(() => canonicalizeCompiledAnthropicRequest(request, { policy, degradationDecisions: [
      { when: { canonicalPath: '$.publicDialect.anthropicBeta' }, action: 'omit', resultContract: { reportCode: 'provider.degradation.google.public_beta_omitted' } },
      { when: { canonicalPath: '$.promptCacheBreakpoint' }, action: 'omit', resultContract: { reportCode: 'provider.degradation.google.cache_control_omitted' } },
    ] }), /per-message effort on a cross-dialect Group/);
  });
});


describe('a Group default effort on a preserved native request', () => {
  const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
  const plain = { model: 'claude-fable-5-1', max_tokens: 64, messages: [{ role: 'user', content: 'hello' }] };
  it('states the effort in the replayed body and the canonical request, as a caller naming it would', () => {
    for (const effort of ['low', 'xhigh', 'max'] as const) {
      const request = decodeCompiledAnthropicRequest(plain, association);
      const stated = withCompiledAnthropicDefaultEffort(request, effort);
      const named = decodeCompiledAnthropicRequest({ ...plain, output_config: { effort } }, association);
      assert.deepEqual(stated, named);
      assert.deepEqual(rehydrateCompiledAnthropicRequest(stated, association, plain.model), { ...plain, output_config: { effort } });
      // The request it was derived from still replays as its caller sent it.
      assert.deepEqual(rehydrateCompiledAnthropicRequest(request, association, plain.model), plain);
      assert.throws(() => rehydrateCompiledAnthropicRequest({ ...stated, reasoning: { effort: effort === 'max' ? 'low' : 'max' } }, association, plain.model), /integrity/);
    }
    // An output format is not a reasoning control: the effort joins it.
    const format = { type: 'json_schema', schema: { type: 'object', properties: { ready: { type: 'boolean' } }, required: ['ready'], additionalProperties: false } };
    const formatted = { ...plain, output_config: { format } };
    const stated = withCompiledAnthropicDefaultEffort(decodeCompiledAnthropicRequest(formatted, association), 'xhigh');
    assert.deepEqual(stated, decodeCompiledAnthropicRequest({ ...plain, output_config: { format, effort: 'xhigh' } }, association));
    assert.deepEqual(rehydrateCompiledAnthropicRequest(stated, association, plain.model), { ...plain, output_config: { format, effort: 'xhigh' } });
    // An empty output_config names no effort either.
    const empty = withCompiledAnthropicDefaultEffort(decodeCompiledAnthropicRequest({ ...plain, output_config: {} }, association), 'xhigh');
    assert.deepEqual(rehydrateCompiledAnthropicRequest(empty, association, plain.model), { ...plain, output_config: { effort: 'xhigh' } });
  });
  it('leaves a body with any thinking, output effort, fallback or credit control as its caller sent it', () => {
    const headers = new Headers({ 'anthropic-beta': 'mid-conversation-output-config-2026-07-01' });
    for (const [fields, path] of [
      [{ thinking: { type: 'adaptive' } }, '$.thinking'],
      [{ thinking: { type: 'enabled', budget_tokens: 1024 } }, '$.thinking'],
      [{ thinking: { type: 'disabled' } }, '$.thinking'],
      [{ output_config: { effort: 'low' } }, '$.output_config'],
      [{ output_config: { effort: 'low', format: { type: 'json_schema', schema: { type: 'object' } } } }, '$.output_config'],
      [{ fallbacks: [{ model: 'claude-opus-5' }] }, '$.fallbacks'],
      [{ fallbacks: 'default' }, '$.fallbacks'],
      [{ fallback_credit_token: { token: 'credit-sentinel' } }, '$.fallback_credit_token'],
      [{ messages: [...plain.messages, { role: 'system', content: [], output_config: { effort: 'low' } }] }, '$.messages'],
    ] as const) {
      const body = { ...plain, ...fields };
      const request = decodeCompiledAnthropicRequest(body, association, headers);
      assert.throws(() => withCompiledAnthropicDefaultEffort(request, 'xhigh'), (error: unknown) => error instanceof FidelityError && error.issues[0]?.path === path, path);
      assert.deepEqual(rehydrateCompiledAnthropicRequest(request, association, plain.model), body, path);
    }
  });
  it('states only an effort the native grammar carries, and only on a request this codec preserved', () => {
    const request = decodeCompiledAnthropicRequest(plain, association);
    for (const effort of ['none', 'minimal', 2] as const) assert.throws(() => withCompiledAnthropicDefaultEffort(request, effort), /reasoning or fallback controls/);
    assert.throws(() => withCompiledAnthropicDefaultEffort({ model: plain.model, input: 'hello' }, 'high'), /preservation integrity/);
  });
});
