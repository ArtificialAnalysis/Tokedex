import { test } from 'vitest';
import assert from 'node:assert/strict';

import { FidelityError, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { reviewedMessagesWire } from '../../../codecs/src/anthropic/messages-wire.fixtures.js';
import { anthropic } from './client.js';

const HAIKU = reviewedMessagesWire('claude-haiku-4-5-20251001');

function recording() {
  const bodies: Record<string, unknown>[] = [];
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({
      id: 'msg_wire', type: 'message', role: 'assistant', model: 'private-haiku-deployment',
      content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  };
  return { fetch, bodies };
}

const context = (provider: ReturnType<typeof anthropic>) => ({
  signal: new AbortController().signal,
  fidelity: { policy: 'strict' as const, providerProfileId: provider.profile?.id ?? '', fidelity: 'native' as const, degradations: [] },
});

const effort: CanonicalResponseRequest = { model: 'private-haiku-deployment', input: 'Reason.', maxOutputTokens: 8192, reasoning: { effort: 'medium' } };

test('the client encodes from the record it was given, whatever the model is called', async () => {
  const { fetch, bodies } = recording();
  const provider = anthropic({ apiKey: 'k', fetch, messagesWire: HAIKU });
  await provider.invoke!(effort, context(provider));
  assert.deepEqual(bodies[0]?.['thinking'], { type: 'enabled', budget_tokens: 4096 });
  assert.equal(bodies[0]?.['output_config'], undefined);
  assert.equal(bodies[0]?.['model'], 'private-haiku-deployment');
});


test('without a record, a request that needs a decision is refused before dispatch and a plain one is sent', async () => {
  const { fetch, bodies } = recording();
  const provider = anthropic({ apiKey: 'k', fetch });
  const refused = (error: unknown) => error instanceof FidelityError
    && error.issues.some((issue) => issue.path === '$.reasoning' && /no reviewed Anthropic wire capability/u.test(issue.feature));
  await assert.rejects(provider.invoke!(effort, context(provider)), refused);
  await assert.rejects(async () => {
    for await (const _event of provider.streamEvents!({ ...effort, stream: true }, context(provider))) { /* drain */ }
  }, refused);
  await assert.rejects(provider.countInputTokens!(effort, context(provider)), refused);
  assert.equal(provider.analyzeRequest!(effort).fidelity, 'unsupported');
  assert.equal(bodies.length, 0);

  await provider.invoke!({ model: 'private-haiku-deployment', input: 'Hi', maxOutputTokens: 64 }, context(provider));
  assert.equal(bodies.length, 1);
});
