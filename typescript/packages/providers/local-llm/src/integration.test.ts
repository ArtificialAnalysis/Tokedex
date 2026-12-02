import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { chat, createRouter, stream } from '@tokedex/core';
import { lmStudio } from './index.js';

// Live integration tests against a local LM Studio server. Gated by the
// `LM_STUDIO_INTEGRATION` env var so CI / package consumers don't fail
// when no server is running. Set the var to `1` (or any non-empty
// string) to enable.
//
// Example: `LM_STUDIO_INTEGRATION=1 pnpm test:local-llm`
//
// Requires LM Studio bound to the default 127.0.0.1:1234 with any
// chat-capable model loaded.

const ENABLED = process.env.LM_STUDIO_INTEGRATION !== undefined && process.env.LM_STUDIO_INTEGRATION !== '';

// Resolve the loaded model name at module-init time so each test
// auto-targets whatever LM Studio currently has loaded. Skips gracefully
// when the env gate is off OR when LM Studio isn't reachable.
async function resolveLoadedModel(): Promise<string | undefined> {
  try {
    const res = await fetch('http://127.0.0.1:1234/v1/models');
    if (!res.ok) return undefined;
    const body: unknown = await res.json();
    if (typeof body !== 'object' || body === null || !('data' in body) || !Array.isArray(body.data)) return undefined;
    // Prefer a chat-capable model — skip embedding-only ones whose ids
    // tend to include "embed".
    for (const entry of body.data) {
      if (typeof entry !== 'object' || entry === null || !('id' in entry) || typeof entry.id !== 'string') continue;
      if (entry.id.toLowerCase().includes('embed')) continue;
      return entry.id;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

describe.skipIf(!ENABLED)('LM Studio integration (live)', () => {
  it('round-trips a simple chat() call against the loaded model', async () => {
    const model = await resolveLoadedModel();
    assert.ok(model !== undefined, 'no chat-capable model loaded in LM Studio');
    const router = createRouter({
      routes: [{ provider: lmStudio(), model }],
    });
    const response = await chat(router, {
      messages: [{ role: 'user', content: 'Reply with the single word: ping' }],
      maxOutputTokens: 16,
    });
    assert.equal(response.provider, 'lm-studio');
    assert.equal(response.model, model);
    assert.ok(response.text.length > 0, 'expected non-empty response text');
    assert.ok(response.usage.inputTokens > 0, `expected inputTokens > 0, got ${response.usage.inputTokens}`);
    assert.ok(response.usage.outputTokens > 0, `expected outputTokens > 0, got ${response.usage.outputTokens}`);
  });


  it('respects a system message and produces a coherent reply', async () => {
    const model = await resolveLoadedModel();
    assert.ok(model !== undefined);
    const router = createRouter({
      routes: [{ provider: lmStudio(), model }],
    });
    const response = await chat(router, {
      messages: [
        { role: 'system', content: 'You speak only in haiku.' },
        { role: 'user', content: 'Describe an ocean.' },
      ],
      maxOutputTokens: 64,
    });
    assert.ok(response.text.length > 0);
    assert.equal(response.finishReason !== undefined, true);
  });

  // NOTE: an "unknown model" test was tried here and removed — LM Studio
  // silently falls back to the currently-loaded model when an unknown
  // identifier is sent, rather than 404'ing. That's a server-side
  // behavior, not something this provider can or should change.

  it('honors AbortSignal mid-stream', async () => {
    const model = await resolveLoadedModel();
    assert.ok(model !== undefined);
    const router = createRouter({
      routes: [{ provider: lmStudio(), model }],
    });
    const controller = new AbortController();
    let yielded = 0;
    try {
      for await (const _d of stream(
        router,
        {
          messages: [{ role: 'user', content: 'Count from 1 to 100 slowly.' }],
          maxOutputTokens: 256,
        },
        { signal: controller.signal }
      )) {
        yielded += 1;
        if (yielded >= 2) controller.abort();
        if (yielded > 200) break; // safety
      }
    } catch {
      // AbortError expected
    }
    assert.ok(yielded < 200, `expected stream to stop after abort, got ${yielded} deltas`);
  });
});
