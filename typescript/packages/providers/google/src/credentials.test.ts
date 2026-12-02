import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'vitest';

import { ConfigurationError, type ChatRequest } from '@tokedex/core';
import { google } from './index.js';

const names = ['GEMINI_API_KEY', 'GOOGLE_AI_API_KEY', 'GOOGLE_API_KEY'] as const;
const originalValues = new Map(names.map((name) => [name, process.env[name]] as const));
const request: ChatRequest = { model: 'gemini-2.0-flash', messages: [{ role: 'user', content: 'Hi' }] };
const context = { signal: new AbortController().signal };
const responseBody = {
  candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
};

afterEach(() => {
  for (const name of names) restoreEnvironmentVariable(name, originalValues.get(name));
});

describe('google() environment credentials', () => {
  it('preserves repository precedence and supports GOOGLE_API_KEY', async () => {
    process.env.GEMINI_API_KEY = 'gemini-primary';
    process.env.GOOGLE_AI_API_KEY = 'google-ai-alias';
    process.env.GOOGLE_API_KEY = 'google-official';
    let apiKey: string | undefined;
    const provider = google({
      fetch: async (_input, init) => {
        apiKey = (init?.headers as Record<string, string> | undefined)?.['x-goog-api-key'];
        return new Response(JSON.stringify(responseBody), { status: 200 });
      },
    });

    await provider.chat(request, context);
    assert.equal(apiKey, 'gemini-primary');

    delete process.env.GEMINI_API_KEY;
    await provider.chat(request, context);
    assert.equal(apiKey, 'google-ai-alias');

    delete process.env.GOOGLE_AI_API_KEY;
    await provider.chat(request, context);
    assert.equal(apiKey, 'google-official');
  });

  it('prefers an explicit apiKey over every environment variable', async () => {
    process.env.GEMINI_API_KEY = 'gemini-env';
    let apiKey: string | undefined;
    const provider = google({
      apiKey: 'google-explicit',
      fetch: async (_input, init) => {
        apiKey = (init?.headers as Record<string, string> | undefined)?.['x-goog-api-key'];
        return new Response(JSON.stringify(responseBody), { status: 200 });
      },
    });

    await provider.chat(request, context);
    assert.equal(apiKey, 'google-explicit');
  });

  it('does not fall back when an explicit key or resolver is empty', async () => {
    process.env.GEMINI_API_KEY = 'gemini-env';
    assert.throws(() => google({ apiKey: '' }), ConfigurationError);

    const provider = google({ apiKey: () => '' });
    await assert.rejects(provider.chat(request, context), ConfigurationError);
  });

  it('throws a redacted ConfigurationError when no credential is available', async () => {
    for (const name of names) delete process.env[name];
    const provider = google();
    await assert.rejects(provider.chat(request, context), (error: unknown) => {
      assert.ok(error instanceof ConfigurationError);
      assert.equal(error.message, 'Request authorization is unavailable');
      return true;
    });
  });
});

function restoreEnvironmentVariable(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
