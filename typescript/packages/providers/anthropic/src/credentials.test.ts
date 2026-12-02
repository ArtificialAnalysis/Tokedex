import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'vitest';

import { ConfigurationError, type ChatRequest } from '@tokedex/core';
import { anthropic } from './index.js';

const originalApiKey = process.env.ANTHROPIC_API_KEY;
const request: ChatRequest = { model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'Hi' }] };
const context = { signal: new AbortController().signal };
const responseBody = {
  id: 'msg_env',
  type: 'message',
  role: 'assistant',
  model: 'claude-haiku-4-5',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

afterEach(() => restoreEnvironmentVariable('ANTHROPIC_API_KEY', originalApiKey));

describe('anthropic() environment credentials', () => {
  it('uses ANTHROPIC_API_KEY when apiKey is omitted', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-env';
    let apiKey: string | undefined;
    const provider = anthropic({ maxOutputTokens: 4096,
      fetch: async (_input, init) => {
        apiKey = (init?.headers as Record<string, string> | undefined)?.['x-api-key'];
        return new Response(JSON.stringify(responseBody), { status: 200 });
      },
    });

    await provider.chat(request, context);
    assert.equal(apiKey, 'sk-ant-env');
  });

  it('prefers an explicit apiKey over ANTHROPIC_API_KEY', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-env';
    let apiKey: string | undefined;
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: 'sk-ant-explicit',
      fetch: async (_input, init) => {
        apiKey = (init?.headers as Record<string, string> | undefined)?.['x-api-key'];
        return new Response(JSON.stringify(responseBody), { status: 200 });
      },
    });

    await provider.chat(request, context);
    assert.equal(apiKey, 'sk-ant-explicit');
  });

  it('does not fall back when an explicit key or resolver is empty', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-env';
    assert.throws(() => anthropic({ maxOutputTokens: 4096, apiKey: '' }), ConfigurationError);
    assert.throws(() => anthropic({ maxOutputTokens: 4096, apiKey: '   ' }), ConfigurationError);

    const provider = anthropic({ maxOutputTokens: 4096, apiKey: () => '' });
    await assert.rejects(provider.chat(request, context), ConfigurationError);
    const whitespaceProvider = anthropic({ maxOutputTokens: 4096, apiKey: () => '  \t ' });
    await assert.rejects(whitespaceProvider.chat(request, context), ConfigurationError);
  });

  it('throws ConfigurationError when no credential is available', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const provider = anthropic({ maxOutputTokens: 4096 });
    await assert.rejects(provider.chat(request, context), (error: unknown) => {
      assert.ok(error instanceof ConfigurationError);
      assert.equal(error.message, 'Request authorization is unavailable');
      return true;
    });
  });

  it('rejects a whitespace-only environment credential', async () => {
    process.env.ANTHROPIC_API_KEY = '   ';
    const provider = anthropic({ maxOutputTokens: 4096 });
    await assert.rejects(provider.chat(request, context), ConfigurationError);
  });

  it('rejects invalid static protocol headers during construction', () => {
    assert.throws(() => anthropic({ maxOutputTokens: 4096, anthropicVersion: '   ' }), ConfigurationError);
    assert.throws(() => anthropic({ maxOutputTokens: 4096, anthropicBeta: ['invalid beta'] }), ConfigurationError);
    assert.throws(() => anthropic({ maxOutputTokens: 4096, headers: { 'X-Invalid': 'line\nbreak' } }), ConfigurationError);
  });
});

function restoreEnvironmentVariable(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
