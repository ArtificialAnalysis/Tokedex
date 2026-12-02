import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'vitest';

import { ConfigurationError, type ChatRequest } from '@tokedex/core';
import { openai } from './index.js';

const originalApiKey = process.env.OPENAI_API_KEY;
const request: ChatRequest = { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Hi' }] };
const context = { signal: new AbortController().signal };
const responseBody = {
  id: 'chatcmpl-env',
  object: 'chat.completion',
  model: 'gpt-4o-mini',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

afterEach(() => restoreEnvironmentVariable('OPENAI_API_KEY', originalApiKey));

describe('openai() environment credentials', () => {
  it('uses OPENAI_API_KEY when apiKey is omitted', async () => {
    process.env.OPENAI_API_KEY = 'sk-env';
    let authorization: string | undefined;
    const provider = openai({
      fetch: async (_input, init) => {
        authorization = (init?.headers as Record<string, string> | undefined)?.Authorization;
        return new Response(JSON.stringify(responseBody), { status: 200 });
      },
    });

    await provider.chat(request, context);
    assert.equal(authorization, 'Bearer sk-env');
  });

  it('prefers an explicit apiKey over OPENAI_API_KEY', async () => {
    process.env.OPENAI_API_KEY = 'sk-env';
    let authorization: string | undefined;
    const provider = openai({
      apiKey: 'sk-explicit',
      fetch: async (_input, init) => {
        authorization = (init?.headers as Record<string, string> | undefined)?.Authorization;
        return new Response(JSON.stringify(responseBody), { status: 200 });
      },
    });

    await provider.chat(request, context);
    assert.equal(authorization, 'Bearer sk-explicit');
  });

  it('does not fall back when an explicit key or resolver is empty', async () => {
    process.env.OPENAI_API_KEY = 'sk-env';
    assert.throws(() => openai({ apiKey: '' }), ConfigurationError);
    assert.throws(() => openai({ apiKey: '   ' }), ConfigurationError);

    const provider = openai({ apiKey: () => '' });
    await assert.rejects(provider.chat(request, context), ConfigurationError);
    const whitespaceProvider = openai({ apiKey: () => '  \t ' });
    await assert.rejects(whitespaceProvider.chat(request, context), ConfigurationError);
  });

  it('throws ConfigurationError when no credential is available', async () => {
    delete process.env.OPENAI_API_KEY;
    const provider = openai();
    await assert.rejects(provider.chat(request, context), (error: unknown) => {
      assert.ok(error instanceof ConfigurationError);
      assert.equal(error.message, 'Request authorization is unavailable');
      return true;
    });
  });

  it('rejects a whitespace-only environment credential', async () => {
    process.env.OPENAI_API_KEY = '   ';
    const provider = openai();
    await assert.rejects(provider.chat(request, context), ConfigurationError);
  });
});

function restoreEnvironmentVariable(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
