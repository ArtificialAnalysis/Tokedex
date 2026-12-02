import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import * as z from 'zod';
import { ZodError } from 'zod';

import {
  ConfigurationError,
  createRouter,
  structured,
  type ChatRequest,
  type ChatResponse,
  type ProviderClient,
} from './index.js';

// In-process fake provider that lets us drive the canonical response.
// Captures the request the runner passed (so tests can assert on the
// responseFormat shape that structured() built).
function captureProvider(responseText: string): {
  provider: ProviderClient;
  lastRequest: { value: ChatRequest | undefined };
} {
  const lastRequest = { value: undefined as ChatRequest | undefined };
  const provider: ProviderClient = {
    name: 'fake',
    capabilities: new Set(),
    async chat(req): Promise<ChatResponse> {
      lastRequest.value = req;
      return {
        id: 'fake-1',
        provider: 'fake',
        model: req.model,
        text: responseText,
        assistant: { role: 'assistant', content: responseText, toolCalls: [] },
        toolCalls: [],
        finishReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    },
  };
  return { provider, lastRequest };
}

describe('structured()', () => {
  it('returns a typed `parsed` value when the model emits conforming JSON', async () => {
    const schema = z.object({ city: z.string(), temp: z.number() });
    const { provider } = captureProvider(JSON.stringify({ city: 'Tokyo', temp: 22 }));
    const router = createRouter({ routes: [{ provider, model: 'm1' }] });
    const { parsed, raw } = await structured(router, {
      schema,
      messages: [{ role: 'user', content: 'weather in Tokyo?' }],
    });
    assert.equal(parsed.city, 'Tokyo');
    assert.equal(parsed.temp, 22);
    assert.equal(raw.text, JSON.stringify({ city: 'Tokyo', temp: 22 }));
  });

  it('throws ZodError on non-conforming JSON (no SDK-wrapping)', async () => {
    const schema = z.object({ city: z.string(), temp: z.number() });
    const { provider } = captureProvider(JSON.stringify({ city: 'Tokyo', temp: 'not a number' }));
    const router = createRouter({ routes: [{ provider, model: 'm1' }] });
    await assert.rejects(
      structured(router, {
        schema,
        messages: [{ role: 'user', content: 'weather?' }],
      }),
      (err: unknown) => {
        assert.ok(err instanceof ZodError, 'expected ZodError, got ' + (err as object).constructor.name);
        return true;
      }
    );
  });


  it('sends strict: false in responseFormat for an open schema', async () => {
    const schema = z.record(z.string(), z.string());
    const { provider, lastRequest } = captureProvider(JSON.stringify({ anyKey: 'anyValue' }));
    const router = createRouter({ routes: [{ provider, model: 'm1' }] });
    await structured(router, {
      schema,
      messages: [{ role: 'user', content: 'go' }],
    });
    const responseFormat = lastRequest.value?.responseFormat;
    assert.ok(typeof responseFormat === 'object' && responseFormat !== null);
    if (typeof responseFormat !== 'object' || responseFormat === null) return;
    assert.equal(responseFormat.strict, false);
  });


  it('throws ConfigurationError InvalidConfig when given a non-object schema', async () => {
    const { provider } = captureProvider('"hello"');
    const router = createRouter({ routes: [{ provider, model: 'm1' }] });
    await assert.rejects(
      structured(router, {
        schema: z.string(),
        messages: [{ role: 'user', content: 'go' }],
      }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigurationError);
        assert.equal(err.data.subkind, 'InvalidConfig');
        assert.match(err.message, /requires an object schema/);
        return true;
      }
    );
  });
});

describe('structured() — prompt-string shortcut', () => {
  it('accepts a prompt string and constructs a single-user-message request', async () => {
    const schema = z.object({ city: z.string() });
    const { provider, lastRequest } = captureProvider(JSON.stringify({ city: 'Paris' }));
    const router = createRouter({ routes: [{ provider, model: 'm1' }] });
    const { parsed } = await structured(router, 'What is the capital of France?', { schema });
    assert.equal(parsed.city, 'Paris');
    const req = lastRequest.value;
    assert.ok(req);
    assert.equal(req.messages.length, 1);
    const first = req.messages[0];
    assert.ok(first);
    assert.equal(first.role, 'user');
    assert.equal(first.content, 'What is the capital of France?');
  });

  it('still accepts the messages-only form (existing behavior preserved)', async () => {
    const schema = z.object({ ok: z.boolean() });
    const { provider } = captureProvider(JSON.stringify({ ok: true }));
    const router = createRouter({ routes: [{ provider, model: 'm1' }] });
    const { parsed } = await structured(router, {
      schema,
      messages: [{ role: 'user', content: 'go' }],
    });
    assert.equal(parsed.ok, true);
  });


  it('dynamic-args smoke: JS caller bypassing the overload still hits the runtime guard', async () => {
    // Most invalid call shapes (prompt-string-form missing options,
    // options-with-schema in callOptions slot) are caught statically by
    // TS overloads + excess-property checking. The runtime guards exist
    // for callers WITHOUT static typing — compiled JS, dynamic dispatch,
    // typed-as-`unknown` arg forwarding. Smoke-test that path here.
    const { provider } = captureProvider('{}');
    const router = createRouter({ routes: [{ provider, model: 'm1' }] });
    const dynamicStructured = structured as (...args: ReadonlyArray<unknown>) => Promise<unknown>;
    await assert.rejects(dynamicStructured(router, 'prompt'), (err: unknown) => {
      assert.ok(err instanceof ConfigurationError);
      assert.equal(err.data.subkind, 'InvalidConfig');
      assert.match(err.message, /requires options-with-schema/);
      return true;
    });
  });

});
