import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import { tool, type ChatRequest } from '@tokedex/core';
import * as z from 'zod';

import { applyAnthropicCacheBreakpoints } from './cache-breakpoints.js';
import { toNative, type AnthropicWireMessage } from './translator.js';

// Per wire message: does any content block carry a cache_control hint?
function cacheFlags(body: { readonly messages: ReadonlyArray<AnthropicWireMessage> }): boolean[] {
  return body.messages.map(
    (m) => typeof m.content !== 'string' && m.content.some((b) => 'cache_control' in b && b.cache_control !== undefined)
  );
}

describe('applyAnthropicCacheBreakpoints', () => {

  test('attaches a cache breakpoint on the last system message via providerOptions', () => {
    const req: ChatRequest = {
      model: 'claude-3-5-haiku-latest',
      messages: [
        { role: 'system', content: 'system A' },
        { role: 'user', content: 'hi' },
      ],
    };
    const out = applyAnthropicCacheBreakpoints(req);
    const breakpoints = out.providerOptions?.['anthropic']?.['_cacheBreakpoints'];
    assert.ok(Array.isArray(breakpoints));
    if (!Array.isArray(breakpoints)) return;
    assert.equal(breakpoints.length, 1);
    assert.equal(breakpoints[0]?.kind, 'system');
  });

  test('attaches a tools breakpoint on the last tool definition', () => {
    const getWeather = tool({
      name: 'get_weather',
      description: 'get weather',
      parameters: z.object({ city: z.string() }),
    });
    const req: ChatRequest = {
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [getWeather, getWeather],
    };
    const out = applyAnthropicCacheBreakpoints(req);
    const breakpoints: unknown = out.providerOptions?.['anthropic']?.['_cacheBreakpoints'];
    assert.ok(Array.isArray(breakpoints));
    if (!Array.isArray(breakpoints)) return;
    const toolsBp = breakpoints.find((b: { kind?: unknown }) => b.kind === 'tools');
    assert.ok(toolsBp !== undefined);
    assert.equal(toolsBp.index, 1);
  });


  test('caps at 4 breakpoints total (Anthropic limit)', () => {
    const t1 = tool({ name: 'a', description: 'a', parameters: z.object({}) });
    const t2 = tool({ name: 'b', description: 'b', parameters: z.object({}) });
    const req: ChatRequest = {
      model: 'claude-3-5-haiku-latest',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1' },
        { role: 'user', content: 'u2' },
        { role: 'assistant', content: 'a2' },
        { role: 'user', content: 'u3' },
        { role: 'assistant', content: 'a3' },
        { role: 'user', content: 'u4' },
      ],
      tools: [t1, t2],
    };
    const out = applyAnthropicCacheBreakpoints(req);
    const breakpoints: unknown = out.providerOptions?.['anthropic']?.['_cacheBreakpoints'];
    assert.ok(Array.isArray(breakpoints));
    if (!Array.isArray(breakpoints)) return;
    assert.ok(breakpoints.length <= 4, `expected ≤4 breakpoints, got ${breakpoints.length}`);
  });


  test('message breakpoints survive tool-result coalescing (wire indices shift)', () => {
    // Two adjacent tool results coalesce into one wire message, shrinking
    // the wire array below the canonical length. The user2 breakpoint must
    // follow that shift — pure system-count subtraction would mis-land it
    // on the a2 turn.
    const req: ChatRequest = {
      model: 'claude-3-5-haiku-latest',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'user1' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 't1', name: 'f', arguments: {} },
            { id: 't2', name: 'g', arguments: {} },
          ],
        },
        { role: 'tool', toolCallId: 't1', content: 'r1' },
        { role: 'tool', toolCallId: 't2', content: 'r2' },
        { role: 'user', content: 'user2' },
        { role: 'assistant', content: 'a2' },
        { role: 'user', content: 'user3' },
      ],
    };
    const body = toNative(applyAnthropicCacheBreakpoints(req));
    // Wire: [user1, assistant(tool_use×2), tool_results, user2, a2, user3].
    assert.deepEqual(cacheFlags(body), [true, false, false, true, false, false]);
  });
});
