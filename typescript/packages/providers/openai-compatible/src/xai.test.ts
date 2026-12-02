import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'vitest';

import { ConfigurationError, type ChatRequest } from '@tokedex/core';
import { xai } from './index.js';

const originalApiKey = process.env.XAI_API_KEY;
const request: ChatRequest = { model: 'grok-4.5', messages: [{ role: 'user', content: 'Hi' }] };
const context = { signal: new AbortController().signal };
const responseBody = {
  id: 'chatcmpl-xai',
  object: 'chat.completion',
  model: 'grok-4.5',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

afterEach(() => restoreEnvironmentVariable('XAI_API_KEY', originalApiKey));

describe('xai()', () => {
  it('uses the fixed endpoint and XAI_API_KEY when apiKey is omitted', async () => {
    process.env.XAI_API_KEY = 'xai-env';
    let url: string | undefined;
    let authorization: string | undefined;
    const provider = xai({
      fetch: async (input, init) => {
        url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        authorization = (init?.headers as Record<string, string> | undefined)?.Authorization;
        return new Response(JSON.stringify(responseBody), { status: 200 });
      },
    });

    const response = await provider.chat(request, context);
    assert.equal(provider.name, 'xai');
    assert.equal(response.provider, 'xai');
    assert.equal(url, 'https://api.x.ai/v1/chat/completions');
    assert.equal(authorization, 'Bearer xai-env');
  });


  it('rejects explicit empty credentials without falling back', () => {
    process.env.XAI_API_KEY = 'xai-env';
    assert.throws(() => xai({ apiKey: '' }), ConfigurationError);
    assert.throws(() => xai({ apiKey: null } as never), ConfigurationError);
  });


  it('throws ConfigurationError when no credential is available', async () => {
    delete process.env.XAI_API_KEY;
    const provider = xai();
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
