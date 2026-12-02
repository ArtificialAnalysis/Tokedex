import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { anthropic } from '@tokedex/anthropic';
import { createRouter, respond } from '@tokedex/core';
import { FidelityError } from '@tokedex/core/ir';
import { reviewedMessagesWire } from '../../codecs/src/anthropic/messages-wire.fixtures.js';

const reply = {
  id: 'msg_wire', type: 'message', role: 'assistant', model: 'claude',
  content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

function transport() {
  const bodies: Record<string, unknown>[] = [];
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { bodies, fetch };
}


describe('SDK: the Anthropic client encodes from reviewed facts by model', () => {
  it('respond budgets an effort by the reviewed record, and refuses it for an unreviewed id without sending', async () => {
    const sent = async (model: string, options: Parameters<typeof anthropic>[0] = {}) => {
      const wire = transport();
      await respond(createRouter({ routes: [{ provider: anthropic({ apiKey: 'k', fetch: wire.fetch, ...options }), model }] }),
        { model, input: 'Reason.', maxOutputTokens: 8192, reasoning: { effort: 'medium' } });
      return wire.bodies[0];
    };
    const haiku = await sent('claude-haiku-4-5');
    assert.deepEqual(haiku?.['thinking'], { type: 'enabled', budget_tokens: 4096 });
    assert.equal(haiku?.['output_config'], undefined);
    assert.deepEqual((await sent('claude-opus-5'))?.['output_config'], { effort: 'medium' });

    const wire = transport();
    const router = createRouter({ routes: [{ provider: anthropic({ apiKey: 'k', fetch: wire.fetch }), model: 'private-haiku-deployment' }] });
    await assert.rejects(
      respond(router, { model: 'private-haiku-deployment', input: 'Reason.', maxOutputTokens: 8192, reasoning: { effort: 'medium' } }),
      (error: unknown) => error instanceof FidelityError
        && error.issues.some((issue) => issue.path === '$.reasoning' && /no reviewed Anthropic wire capability/u.test(issue.feature)),
    );
    await respond(router, { model: 'private-haiku-deployment', input: 'Hi', maxOutputTokens: 64 });
    assert.equal(wire.bodies.length, 1, 'only the request that needs no decision is sent');
  });

  it('an explicit record wins over the reviewed one', async () => {
    const wire = transport();
    await respond(createRouter({
      routes: [{ provider: anthropic({ apiKey: 'k', fetch: wire.fetch, messagesWire: reviewedMessagesWire('claude-opus-5') }), model: 'claude-haiku-4-5-20251001' }],
    }), { model: 'claude-haiku-4-5-20251001', input: 'Reason.', maxOutputTokens: 8192, reasoning: { effort: 'medium' } });
    assert.deepEqual(wire.bodies[0]?.['output_config'], { effort: 'medium' });
    assert.equal(wire.bodies[0]?.['thinking'], undefined);
  });
});
