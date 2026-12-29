import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { validateAnthropicMessageResponse } from './response-validation.js';
import { validateAnthropicStreamEvent } from './stream-validation.js';

const valid = {
  id: 'msg_valid',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-5',
  content: [{ type: 'text', text: 'hello' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: {
    input_tokens: 1,
    output_tokens: 1,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
  },
};

describe('Anthropic buffered response validation', () => {



  it('accepts an empty response for every terminal outcome that can carry no output', () => {
    assert.doesNotThrow(() => validateAnthropicMessageResponse({
      ...valid,
      content: [],
      stop_reason: 'refusal',
    }));
    assert.doesNotThrow(() => validateAnthropicMessageResponse({
      ...valid,
      content: [],
      stop_reason: 'stop_sequence',
      stop_sequence: 'BANANA',
    }));
    assert.doesNotThrow(() => validateAnthropicMessageResponse({ ...valid, content: [] }));
  });

  it('accepts a stop reason nobody has named and an answer without usage', () => {
    for (const change of [{ stop_reason: 'fixture_reason' }, { usage: undefined }, { usage: null }]) {
      assert.doesNotThrow(() => validateAnthropicMessageResponse({ ...valid, ...change }), JSON.stringify(change));
    }
  });

  it('accepts nullable refusal detail fields and rejects malformed or non-refusal details', () => {
    assert.doesNotThrow(() => validateAnthropicMessageResponse({
      ...valid,
      content: [],
      stop_reason: 'refusal',
      stop_details: { type: 'refusal', category: null, explanation: null },
    }));
    for (const stop_details of [
      { type: 'other' },
      { type: 'refusal', category: 42 },
      { type: 'refusal', explanation: {} },
      { type: 'refusal', recommended_model: 'must-not-route' },
    ]) {
      assert.throws(() => validateAnthropicMessageResponse({ ...valid, stop_details }), TypeError);
    }
  });


  for (const [name, mutate] of [
    ['wrong message type', (value: Record<string, unknown>) => { value['type'] = 'completion'; }],
    ['numeric stop reason', (value: Record<string, unknown>) => { value['stop_reason'] = 7; }],
    ['negative usage', (value: Record<string, unknown>) => {
      value['usage'] = { input_tokens: -1, output_tokens: 1 };
    }],
    ['fractional usage', (value: Record<string, unknown>) => {
      value['usage'] = { input_tokens: 0.5, output_tokens: 1 };
    }],
    ['missing usage count', (value: Record<string, unknown>) => {
      value['usage'] = { input_tokens: 1 };
    }],
    ['unknown content block', (value: Record<string, unknown>) => {
      value['content'] = [{ type: 'future_marker', text: 'unsafe' }];
    }],
    ['missing matched stop sequence', (value: Record<string, unknown>) => {
      value['stop_reason'] = 'stop_sequence';
      value['stop_sequence'] = null;
    }],
    ['unexpected stop sequence', (value: Record<string, unknown>) => {
      value['stop_sequence'] = 'unexpected';
    }],
    ['tool stop without tool block', (value: Record<string, unknown>) => {
      value['stop_reason'] = 'tool_use';
    }],
    ['non-string thinking signature', (value: Record<string, unknown>) => {
      value['content'] = [{ type: 'thinking', thinking: 'thought', signature: 42 }];
    }],
    ['non-object citation', (value: Record<string, unknown>) => {
      value['content'] = [{ type: 'text', text: 'hello', citations: ['unsafe'] }];
    }],
    ['reasoning usage exceeding output', (value: Record<string, unknown>) => {
      value['usage'] = { input_tokens: 1, output_tokens: 1, output_tokens_details: { thinking_tokens: 2 } };
    }],
    ['mixed block payload', (value: Record<string, unknown>) => {
      value['content'] = [{ type: 'text', text: 'hello', id: 'toolu_unsafe', name: 'lookup', input: {} }];
    }],
    ['non-object tool input', (value: Record<string, unknown>) => {
      value['content'] = [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: null }];
      value['stop_reason'] = 'tool_use';
    }],
  ] as const) {
    it(`rejects ${name}`, () => {
      const candidate = structuredClone(valid) as Record<string, unknown>;
      mutate(candidate);
      assert.throws(() => validateAnthropicMessageResponse(candidate), TypeError);
    });
  }
});

// Response schemas, not the looser assistant-replay parameter schema:
// https://github.com/anthropics/anthropic-sdk-typescript/blob/d49bdab458000bcdffe77bd84b03293f31824fb3/src/resources/beta/messages/messages.ts
const fallback = {
  type: 'fallback',
  from: { model: 'claude-fable-5-1' },
  to: { model: 'claude-opus-5' },
  trigger: { type: 'refusal', category: 'general_harms' },
};
const iteration = {
  type: 'fallback_message',
  model: 'claude-opus-5',
  input_tokens: 10,
  output_tokens: 2,
  cache_creation_input_tokens: 3,
  cache_read_input_tokens: 4,
  cache_creation: { ephemeral_1h_input_tokens: 1, ephemeral_5m_input_tokens: 2 },
};
const refusal = {
  type: 'refusal',
  category: 'cyber',
  explanation: 'Provider refusal explanation',
  fallback_credit_token: 'opaque-test-credit',
  fallback_has_prefill_claim: true,
  recommended_model: 'claude-opus-5',
};

describe('Anthropic fallback upstream wire validation', () => {
  for (const [name, validate] of [
    ['buffered', (content: unknown[]) => validateAnthropicMessageResponse({ ...valid, content })],
    ['streamed', (content: unknown[]) => content.forEach((content_block, index) => {
      validateAnthropicStreamEvent('content_block_start', { type: 'content_block_start', index, content_block });
    })],
  ] as const) {

    it(`${name} rejects malformed handoff identities and response triggers`, () => {
      for (const block of [
        { type: 'fallback' },
        { ...fallback, from: null },
        { ...fallback, from: { model: 1 } },
        { ...fallback, to: { model: '' } },
        { ...fallback, to: [] },
        { ...fallback, from: { ...fallback.from, unknown: true } },
        { ...fallback, trigger: undefined },
        { ...fallback, trigger: null },
        { ...fallback, trigger: { type: 'unknown', category: null } },
        { ...fallback, trigger: { type: 'refusal' } },
        { ...fallback, trigger: { type: 'refusal', category: 'unknown' } },
        { ...fallback, trigger: { type: 'refusal', category: 1 } },
        { ...fallback, trigger: { ...fallback.trigger, unknown: true } },
        { ...fallback, text: 'mixed text payload' },
      ]) assert.throws(() => validate([block]), TypeError, JSON.stringify(block));
    });
    it(`${name} identifies the malformed handoff field without echoing provider data`, () => {
      assert.throws(() => validate([{ ...fallback, trigger: { type: 'private-provider-value', category: null } }]), (error: unknown) => {
        assert.ok(error instanceof TypeError);
        assert.match(error.message, /fallback\.trigger\.type/);
        assert.doesNotMatch(error.message, /private-provider-value/);
        return true;
      });
    });
  }

  for (const [name, validate] of [
    ['buffered', (stop_details: unknown) => validateAnthropicMessageResponse({ ...valid, stop_reason: 'refusal', stop_details })],
    ['streamed', (stop_details: unknown) => validateAnthropicStreamEvent('message_delta', {
      type: 'message_delta', delta: { stop_reason: 'refusal', stop_sequence: null, stop_details }, usage: { output_tokens: 0 },
    })],
  ] as const) {
    it(`${name} accepts typed refusal credit, recommendation and prefill fields`, () => {
      validate(refusal);
      for (const category of ['cryptanalysis', 'bio', 'frontier_llm', 'reasoning_extraction', 'general_harms']) {
        validate({ ...refusal, category });
      }
      validate({ ...refusal, fallback_has_prefill_claim: false });
      const { fallback_has_prefill_claim: _claim, ...withoutClaim } = refusal;
      validate(withoutClaim);
      validate({ ...refusal, fallback_credit_token: null, fallback_has_prefill_claim: null, recommended_model: null });
    });
    it(`${name} rejects malformed refusal credit fields and unknown details`, () => {
      for (const details of [
        { ...refusal, fallback_credit_token: 1 },
        { ...refusal, fallback_has_prefill_claim: 'true' },
        { ...refusal, recommended_model: {} },
        { ...refusal, fallback_credit_token: null },
        { ...refusal, fallback_credit_token: undefined, fallback_has_prefill_claim: false },
        { ...refusal, category: 'unknown' },
        { ...refusal, unknown: 'not an upstream field' },
      ]) assert.throws(() => validate(details), TypeError, JSON.stringify(details));
    });
    it(`${name} identifies invalid prefill claims without echoing the credit token`, () => {
      assert.throws(() => validate({ ...refusal, fallback_has_prefill_claim: 'private-token-marker' }), (error: unknown) => {
        assert.ok(error instanceof TypeError);
        assert.match(error.message, /stop_details\.fallback_has_prefill_claim/);
        assert.doesNotMatch(error.message, /opaque-test-credit|private-token-marker/);
        return true;
      });
    });
  }

  for (const [name, validate] of [
    ['buffered', (extension: Record<string, unknown>) => validateAnthropicMessageResponse({ ...valid, usage: { ...valid.usage, ...extension } })],
    ['stream start', (extension: Record<string, unknown>) => validateAnthropicStreamEvent('message_start', {
      type: 'message_start', message: { ...valid, content: [], stop_reason: null, usage: { ...valid.usage, ...extension } },
    })],
    ['stream terminal', (extension: Record<string, unknown>) => validateAnthropicStreamEvent('message_delta', {
      type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1, ...extension },
    })],
  ] as const) {


    it(`${name} rejects malformed iteration types, models and nested counts`, () => {
      for (const iterations of [
        {}, [null],
        [{ ...iteration, type: 'unknown' }],
        [{ ...iteration, model: null }],
        [{ ...iteration, type: 'advisor_message', model: undefined }],
        [{ ...iteration, type: 'message', model: undefined }],
        [{ ...iteration, input_tokens: -1 }],
        [{ ...iteration, output_tokens: 0.5 }],
        [{ ...iteration, cache_read_input_tokens: null }],
        [{ ...iteration, cache_creation_input_tokens: undefined }],
        [{ ...iteration, cache_creation: { ephemeral_1h_input_tokens: -1, ephemeral_5m_input_tokens: 0 } }],
        [{ ...iteration, cache_creation: { ephemeral_1h_input_tokens: 1 } }],
        [{ ...iteration, unknown: true }],
        [{ ...iteration, type: 'compaction' }],
      ]) assert.throws(() => validate({ iterations }), TypeError, JSON.stringify(iterations));
    });

    it(`${name} accepts redeemed credit and every documented non-redemption reason`, () => {
      validate({ fallback_credit: { status: { type: 'redeemed' } } });
      for (const reason of [
        'body_mismatch', 'continuation_excluded', 'continuation_only', 'expired',
        'invalid_target_model', 'not_enabled', 'reprice_unavailable', 'temporarily_unavailable',
        'wrong_organization', 'wrong_platform', 'wrong_workspace',
      ]) validate({ fallback_credit: { status: { type: 'not_applied', reason } } });
      validate({ fallback_credit: { status: { type: 'not_applied', reason: 'variant_fields_present', remove_to_redeem: ['temperature'] } } });
    });

    it(`${name} rejects malformed credit status and removal advice`, () => {
      for (const fallback_credit of [
        {}, { status: null }, { status: { type: 'unknown' } },
        { status: { type: 'not_applied' } },
        { status: { type: 'not_applied', reason: 'unknown' } },
        { status: { type: 'not_applied', reason: 'variant_fields_present' } },
        { status: { type: 'not_applied', reason: 'variant_fields_present', remove_to_redeem: [] } },
        { status: { type: 'not_applied', reason: 'variant_fields_present', remove_to_redeem: null } },
        { status: { type: 'not_applied', reason: 'variant_fields_present', remove_to_redeem: [1] } },
        { status: { type: 'not_applied', reason: 'expired', remove_to_redeem: ['temperature'] } },
        { status: { type: 'redeemed', reason: 'expired' } },
        { status: { type: 'redeemed' }, unknown: true },
      ]) assert.throws(() => validate({ fallback_credit }), TypeError, JSON.stringify(fallback_credit));
    });
    it(`${name} identifies malformed nested usage fields without echoing provider data`, () => {
      for (const [extension, path] of [
        [{ iterations: [{ ...iteration, model: 'private-provider-model', output_tokens: -1 }] }, /usage\.iterations\[0\]\.output_tokens/],
        [{ fallback_credit: { status: { type: 'not_applied', reason: 'private-provider-reason' } } }, /usage\.fallback_credit\.status\.reason/],
      ] as const) {
        assert.throws(() => validate(extension), (error: unknown) => {
          assert.ok(error instanceof TypeError);
          assert.match(error.message, path);
          assert.doesNotMatch(error.message, /private-provider-/);
          return true;
        });
      }
    });
  }
});
