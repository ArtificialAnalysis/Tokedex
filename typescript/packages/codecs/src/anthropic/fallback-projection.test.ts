import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { FidelityError } from '@tokedex/core/ir';
import { ANTHROPIC_MESSAGES_PROFILE } from './provider/profile.js';
import { decodeAnthropicResponse } from './provider/decode-response.js';
import { CheckedAnthropicNativeProjection } from './fallback-projection.js';

const context = { profile: ANTHROPIC_MESSAGES_PROFILE, publicResponseIdFor: () => 'public' };
function message() {
  return {
    id: 'native', type: 'message', role: 'assistant', model: 'target',
    content: [{ type: 'tool_use', id: 'call', name: 'lookup', input: { query: 'x' }, caller: { type: 'direct' }, toolset_name: null }],
    stop_reason: 'tool_use', stop_sequence: null, container: null, context_management: { applied_edits: [] }, diagnostics: null,
    usage: { input_tokens: 2, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: null,
      cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 }, inference_geo: null,
      server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 }, service_tier: 'standard', speed: 'fast',
      iterations: null, fallback_credit: null, output_tokens_details: { thinking_tokens: 0 } },
  };
}
describe('checked native fallback projection', () => {
  it('preserves documented own usage fields and no-op native tool metadata exactly without borrowing mutable raw data', () => {
    const raw = message();
    const original = structuredClone(raw);
    const decoded = decodeAnthropicResponse(raw, context);
    const projection = new CheckedAnthropicNativeProjection(8192);
    projection.capture(projection.snapshot(raw, false)!, false);
    raw.content[0]!.input.query = 'changed after observation';
    raw.usage.cache_creation.ephemeral_1h_input_tokens = 99;
    const wire = JSON.parse(projection.encode(decoded, 'target'));
    assert.deepEqual(wire, { ...original, id: 'public' });
    assert.deepEqual(projection.blocks(), original.content);
    const detached = projection.blocks() as { input?: { query: string } }[];
    detached[0]!.input!.query = 'changed detached copy';
    assert.deepEqual(projection.blocks(), original.content);
  });
  it('preserves every native usage frame and omission/null distinctions without carrying primary counts into the target terminal', () => {
    const projection = new CheckedAnthropicNativeProjection(8192);
    const raw = message();
    const frames = [
      { type: 'message_start', message: { ...raw, model: 'primary', content: [], stop_reason: null, usage: { input_tokens: 7, output_tokens: 0, cache_creation: null, service_tier: null } } },
      { type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 0, iterations: null }, context_management: null },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null, container: null }, usage: { output_tokens: 1, iterations: [] } },
      { type: 'message_stop' },
    ];
    for (const frame of frames) projection.capture(projection.snapshot(frame, true)!, true);
    const published = projection.drain('public').map((frame) => JSON.parse(frame.split('\ndata: ')[1]!.trim()));
    assert.deepEqual(published, [{ ...frames[0], message: { ...frames[0]!.message, id: 'public' } }, ...frames.slice(1)]);
    assert.equal(Object.hasOwn((published[2] as { usage: object }).usage, 'input_tokens'), false);
    assert.deepEqual(projection.drain(), []);
  });
  it('distinguishes malformed native billing from valid unsupported semantic metadata and bounded projection capacity', () => {
    for (const usage of [{ service_tier: 'not-a-tier' }, { cache_creation: { ephemeral_1h_input_tokens: -1, ephemeral_5m_input_tokens: 0 } }]) {
      const projection = new CheckedAnthropicNativeProjection(8192);
      assert.throws(() => projection.snapshot({ ...message(), usage: { ...message().usage, ...usage } }, false), TypeError);
    }
    for (const raw of [{ ...message(), container: { id: 'container', expires_at: '2026-10-03T00:00:00Z', skills: null } }, { ...message(), usage: { ...message().usage, future_field: 1 } }]) {
      const projection = new CheckedAnthropicNativeProjection(8192);
      projection.capture(projection.snapshot(raw, false)!, false);
      assert.throws(() => projection.assertSupported(), (error: unknown) => error instanceof FidelityError && error.phase === 'response');
    }
    const bounded = new CheckedAnthropicNativeProjection(32);
    bounded.capture(bounded.snapshot(message(), false)!, false);
    assert.deepEqual(bounded.blocks(), []);
    assert.throws(() => bounded.assertSupported(), (error: unknown) => error instanceof FidelityError && error.phase === 'response');
  });
  it('refuses an answer without usage, buffered and streamed', () => {
    for (const usage of [undefined, null, {}]) {
      const projection = new CheckedAnthropicNativeProjection(8192);
      const refused = (raw: unknown, stream: boolean) => assert.throws(() => projection.snapshot(raw, stream), /fallback usage is missing/, JSON.stringify(raw));
      refused({ ...message(), usage }, false);
      refused({ type: 'message_start', message: { ...message(), content: [], stop_reason: null, usage } }, true);
      refused({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage }, true);
    }
  });
  it('refuses unknown semantic stream fields instead of silently dropping them', () => {
    const projection = new CheckedAnthropicNativeProjection(8192);
    const frame = { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' }, future_semantic_field: 'value' };
    projection.capture(projection.snapshot(frame, true)!, true);
    assert.throws(() => projection.drain(), (error: unknown) => error instanceof FidelityError && error.phase === 'response' && error.issues[0]?.path === '$.stream');
  });
});
