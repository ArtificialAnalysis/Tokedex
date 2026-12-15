import assert from 'node:assert/strict';
import { test } from 'vitest';
import { ANSWERED_WIRES, PLAYGROUND_TURN, docsScreenshotsProvider } from './docs-screenshots-provider.mjs';

test('the screenshot provider answers a chat request routed through a native Responses deployment', async () => {
  assert.ok(ANSWERED_WIRES.includes('openai.responses'));
  for (const input of [PLAYGROUND_TURN[0], [{ role: 'user', content: [{ type: 'input_text', text: PLAYGROUND_TURN[0] }] }]]) {
    const response = await docsScreenshotsProvider('https://fixture.invalid/v1/responses', {
      body: JSON.stringify({ model: 'fixture', input, instructions: 'Use plain English.' }),
    });
    const reply = await response.json();
    assert.equal(reply.status, 'completed');
    assert.equal(reply.output[0].content[0].text, PLAYGROUND_TURN[1]);
    assert.equal(reply.usage.total_tokens, reply.usage.input_tokens + reply.usage.output_tokens);
  }
});
