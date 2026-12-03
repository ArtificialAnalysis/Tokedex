// Parity cases: the gateway reference driver
// evaluates these against the installed catalogue and writes each entry to
// conformance/parity/cases as language-neutral JSON.
/* eslint-disable @typescript-eslint/no-explicit-any -- cases are built and edited as plain JSON */
import assert from 'node:assert/strict';
import { nativeFixture } from './upstream.fixtures.js';
import type { NativeData } from './authority.fixtures.js';

const frames = (fixture: any) => fixture.text.split('\n\n').filter(Boolean).map((frame: any) => JSON.parse(frame.split('\n').find((line: any) => line.startsWith('data: ')).slice(6)));
const streamed = (events: any) => ({ text: events.map((event: any) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('') });

function delegatedFixture(cell: any, stream: any, target: any, from: any) {
  const fixture = nativeFixture({ ...cell, upstreamModelId: target }, stream);
  const fallback = { type: 'fallback', from: { model: from }, to: { model: target }, trigger: { type: 'refusal', category: 'general_harms' } };
  if (!stream) return { json: { ...fixture.json, content: [fallback, ...fixture.json.content] } };
  const events = frames(fixture);
  for (const event of events) if (typeof event.index === 'number') event.index++;
  events.splice(1, 0, { type: 'content_block_start', index: 0, content_block: fallback }, { type: 'content_block_stop', index: 0 });
  return streamed(events);
}

/** Native policy vectors are admitted by the HTTP reference before native SDK comparison. */
export function nativePolicyCases(data: NativeData): any[] {
  const cell = data.cells.find((entry: any) => entry.name === 'messages' && entry.clientDialect === 'anthropic.messages');
  assert.ok(cell, 'policy vectors need a reviewed Messages primary');
  const output: any[] = [];
  for (const stream of [false, true]) {
    const operation = stream ? 'native.messages.stream' : 'native.messages.create';
    const input = { model: cell.model, max_tokens: 128, messages: [{ role: 'user', content: 'hello' }] };
    const fixture = nativeFixture(cell, stream);
    const add = (name: any, fields: any, accepted: any, extra: any = {}) => output.push({ name: `${name}-${stream ? 'stream' : 'buffered'}`, operation,
      input: { ...input, ...fields }, fixtures: [fixture], accepted, calls: accepted ? 1 : 0, ...extra });
    const beta = { 'anthropic-beta': 'server-side-fallback-2026-07-01' };
    add('named-fallback-primary', { fallbacks: [{ model: data.target, max_tokens: 128 }] }, true, { nativeHeaders: beta });
    add('named-fallback-delegated', { fallbacks: [{ model: data.target }] }, true, {
      nativeHeaders: beta, fixtures: [delegatedFixture(cell, stream, data.target, data.primary)],
    });
    add('default-fallback-delegated', { fallbacks: 'default' }, true, {
      nativeHeaders: beta, fixtures: [delegatedFixture(cell, stream, data.target, data.primary)],
    });
    const creditFixture = stream ? streamed(frames(fixture).map((event: any) => event.type === 'message_delta'
      ? { ...event, usage: { ...event.usage, iterations: null, fallback_credit: { status: { type: 'redeemed' } } } } : event))
      : { json: { ...fixture.json, usage: { ...fixture.json.usage, iterations: null, fallback_credit: { status: { type: 'redeemed' } } } } };
    add('fallback-credit', { fallback_credit_token: { token: 'obvious-fixture-credit', mode: 'strict' } }, true, {
      nativeHeaders: { 'anthropic-beta': 'fallback-credit-2026-07-01' }, fixtures: [creditFixture],
    });
    add('per-message-effort', { messages: [{ role: 'system', content: [], output_config: { effort: 'xhigh' } }, ...input.messages] }, true);
    const updates = { thinking: { type: 'adaptive', display: 'updates' } };
    add('thinking-display-updates-beta', updates, true, {
      nativeHeaders: { 'anthropic-beta': 'thinking-display-updates-2026-08-18' }, upstreamBody: updates,
    });
    add('thinking-display-updates-without-beta', updates, false, { errorStatus: 400 });
    add('native-sampling-and-tool-streaming', { top_k: 8, tools: [{ name: 'echo', input_schema: { type: 'object' }, eager_input_streaming: true }] }, true);
    add('unknown-named-target', { fallbacks: [{ model: 'fixture-unreviewed-target' }] }, false, { nativeHeaders: beta });
    add('duplicate-named-target', { fallbacks: [{ model: data.target }, { model: data.target }] }, false, { nativeHeaders: beta });
    add('unsupported-target-thinking', { fallbacks: [{ model: data.target, thinking: { type: 'between_tools' } }] }, false, { nativeHeaders: beta });
    add('credit-and-fallback-conflict', { fallbacks: 'default', fallback_credit_token: 'obvious-fixture-credit' }, false, { nativeHeaders: beta });
    add('foreign-credit-tool-continuation', { fallback_credit_token: 'obvious-fixture-credit', tools: [{ name: 'echo', input_schema: { type: 'object' } }], messages: [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'unowned-fixture-call', name: 'echo', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'unowned-fixture-call', content: 'result' }] },
    ] }, false);
    add('forged-fallback-origin', { fallbacks: [{ model: data.target }] }, false, {
      calls: 1, nativeHeaders: beta, fixtures: [delegatedFixture(cell, stream, data.target, 'fixture-unowned-origin')],
    });
    if (stream) add('missing-fallback-terminal', { fallbacks: [{ model: data.target }] }, false, {
      calls: 1, nativeHeaders: beta, fixtures: [streamed(frames(delegatedFixture(cell, true, data.target, data.primary)).slice(0, -1))],
    });
  }
  return output;
}
