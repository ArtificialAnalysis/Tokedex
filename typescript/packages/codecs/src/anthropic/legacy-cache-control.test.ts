import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { fidelityDecision, providerEgressContext, type CanonicalResponseRequest, type FidelityPolicy } from '@tokedex/core/ir';
import { decodeChatSdkRequest } from '../openai-chat/sdk/decode-request.js';
import { analyzeOpenAiChatRequest } from '../openai-chat/provider/analyze-request.js';
import { encodeOpenAiChatRequest } from '../openai-chat/provider/encode-request.js';
import { OPENAI_CHAT_PROFILE } from '../openai-chat/provider/profile.js';
import { ANTHROPIC_MESSAGES_PROFILE } from './provider/profile.js';
import { analyzeAnthropicRequest } from './provider/analyze-request.js';
import { encodeAnthropicRequest } from './provider/encode-request.js';
import { decodeRequest } from './decode-request.js';
import { WireParseError } from '../shared/errors.js';

// The legacy Messages lane: a block-level `cache_control` survives the public
// decoder and the Chat bridge and reaches the Anthropic wire on the block it
// was placed on, with its TTL.

const EPHEMERAL = { type: 'ephemeral' };
const HOUR = { type: 'ephemeral', ttl: '1h' };
const IMAGE = { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' };

function upstream(body: Record<string, unknown>, policy: FidelityPolicy = 'strict'): Record<string, unknown> {
  const request: CanonicalResponseRequest = decodeChatSdkRequest(decodeRequest(body).request);
  const profile = ANTHROPIC_MESSAGES_PROFILE;
  const report = analyzeAnthropicRequest(request, profile, policy);
  assert.notEqual(report.fidelity, 'unsupported', JSON.stringify(report.issues));
  return encodeAnthropicRequest(
    request,
    providerEgressContext(profile, 'https://provider.test/v1/messages', undefined, fidelityDecision(profile, report, policy), 64_000),
  );
}

const CLAUDE_CODE_TURN = {
  model: 'aa/anthropic',
  max_tokens: 64,
  system: [
    { type: 'text', text: 'You are Claude Code.' },
    { type: 'text', text: 'Stable project instructions.', cache_control: HOUR },
  ],
  tools: [
    { name: 'Read', description: 'Read a file', input_schema: { type: 'object' } },
    { name: 'Bash', description: 'Run a command', input_schema: { type: 'object' }, cache_control: EPHEMERAL },
  ],
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'Look at this', cache_control: EPHEMERAL }, { type: 'image', source: IMAGE, cache_control: EPHEMERAL }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt', cache_control: HOUR }] },
  ],
};

describe('legacy Messages: block-level cache_control reaches Anthropic', () => {
  it('keeps each marker, with its TTL, on the block it was placed on', () => {
    const body = upstream(CLAUDE_CODE_TURN);
    assert.deepEqual(body['system'], [
      { type: 'text', text: 'You are Claude Code.' },
      { type: 'text', text: 'Stable project instructions.', cache_control: HOUR },
    ]);
    assert.deepEqual(body['tools'], [
      { name: 'Read', description: 'Read a file', input_schema: { type: 'object' }, strict: false },
      { name: 'Bash', description: 'Run a command', input_schema: { type: 'object' }, strict: false, cache_control: EPHEMERAL },
    ]);
    assert.deepEqual(body['messages'], [
      { role: 'user', content: [{ type: 'text', text: 'Look at this', cache_control: EPHEMERAL }, { type: 'image', source: IMAGE, cache_control: EPHEMERAL }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt', cache_control: HOUR }] },
    ]);
  });



  // Haiku 4.5 has no positional instructions, so the instruction becomes text
  // in the adjacent user turn under best effort; the marker moves with it.
  it('keeps the marker on a mid-conversation system message it moves into the user turn', () => {
    const body = upstream({
      model: 'aa/anthropic',
      max_tokens: 64,
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'system', content: [{ type: 'text', text: '<system-reminder>turn 2</system-reminder>', cache_control: EPHEMERAL }] },
      ],
    }, 'best_effort');
    assert.equal(body['system'], undefined);
    assert.deepEqual(body['messages'], [{
      role: 'user',
      content: [{ type: 'text', text: 'Hi' }, { type: 'text', text: '<system-reminder>turn 2</system-reminder>', cache_control: EPHEMERAL }],
    }]);
  });



  it('refuses a malformed marker instead of dropping it', () => {
    for (const cacheControl of ['ephemeral', { type: 'persistent' }, { type: 'ephemeral', ttl: 3600 }]) {
      assert.throws(
        () => decodeRequest({ model: 'aa/anthropic', system: [{ type: 'text', text: 'S', cache_control: cacheControl }], messages: [{ role: 'user', content: 'Hi' }] }),
        WireParseError,
      );
    }
  });

  it('drops a nested marker beside a block it cannot carry exactly as flattening did', () => {
    const decoded = decodeRequest({
      model: 'aa/anthropic',
      messages: [
        { role: 'user', content: 'Run it' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [
          { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'x' } },
          { type: 'text', text: 'b.txt', cache_control: EPHEMERAL },
        ] }] },
      ],
    });
    assert.deepEqual(decoded.request.messages[2], {
      role: 'tool', toolCallId: 'toolu_1', content: [{ type: 'text', text: 'b.txt', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' } }],
    });
  });
});

// The same markers bound for a Chat Completions target: dropped, reported, and
// the content keeps the string shape it has without them.
describe('legacy Messages: block-level cache_control on a Chat target', () => {
  it('sends marked instructions and tool results as strings', () => {
    const request = decodeChatSdkRequest(decodeRequest({
      model: 'aa/openai',
      max_tokens: 64,
      system: [{ type: 'text', text: 'Stable', cache_control: EPHEMERAL }],
      messages: [
        { role: 'user', content: 'Run it' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'a.txt' }, { type: 'text', text: 'b.txt', cache_control: EPHEMERAL }] }] },
      ],
    }).request);
    const profile = OPENAI_CHAT_PROFILE;
    const report = analyzeOpenAiChatRequest(request, profile, 'best_effort');
    assert.notEqual(report.fidelity, 'unsupported', JSON.stringify(report.issues));
    assert.deepEqual(report.degradations.map((entry) => entry.code), ['provider.degradation.openai.cache_control_omitted']);
    const body = encodeOpenAiChatRequest(
      request,
      providerEgressContext(profile, 'https://provider.test/v1/chat/completions', undefined, fidelityDecision(profile, report, 'best_effort'), 64_000),
    ) as { messages: { role: string; content: unknown }[] };
    assert.deepEqual(body.messages.find((message) => message.role === 'system')?.content, 'Stable');
    assert.deepEqual(body.messages.find((message) => message.role === 'tool')?.content, 'a.txtb.txt');
  });
});
