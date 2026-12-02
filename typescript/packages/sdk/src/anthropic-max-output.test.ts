import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { anthropic } from '@tokedex/anthropic';
import { decodeChatSdkRequest, encodeReplayableChatSdkResponse } from '@tokedex/codecs/openai-chat';
import { chat, createRouter, respond } from '@tokedex/core';
import { REVIEWED_ANTHROPIC_MAX_OUTPUT_TOKENS } from '../../codecs/src/anthropic/reviewed-anthropic-facts.generated.js';
import { RouterError } from './index.js';

const reply = {
  id: 'msg_max', type: 'message', role: 'assistant', model: 'fixture-reply-model',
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

// Projection fidelity is checked independently by the private producer tests.
const reviewedCeilings = REVIEWED_ANTHROPIC_MAX_OUTPUT_TOKENS;

interface Case { readonly model: string; readonly declared?: number; readonly stated?: number }

const lanes: ReadonlyArray<{ readonly name: string; readonly run: (fetch: typeof globalThis.fetch, c: Case) => Promise<unknown> }> = [
  {
    name: 'chat(router, …)',
    run: (fetch, c) => chat(
      createRouter({ routes: [{ provider: anthropic({ apiKey: 'k', fetch, ...(c.declared === undefined ? {} : { maxOutputTokens: c.declared }) }), model: c.model }] }),
      { messages: [{ role: 'user', content: 'Hi' }], ...(c.stated === undefined ? {} : { maxOutputTokens: c.stated }) },
    ),
  },
  {
    // The SDK Chat projection over canonical execution, as the compiled Router serves it.
    name: 'the canonical Chat projection',
    run: async (fetch, c) => encodeReplayableChatSdkResponse(await respond(
      createRouter({ routes: [{ provider: anthropic({ apiKey: 'k', fetch, ...(c.declared === undefined ? {} : { maxOutputTokens: c.declared }) }), model: c.model }] }),
      decodeChatSdkRequest({ model: c.model, messages: [{ role: 'user', content: 'Hi' }], ...(c.stated === undefined ? {} : { maxOutputTokens: c.stated }) }),
    )),
  },
  {
    name: 'respond(router, …)',
    run: (fetch, c) => respond(
      createRouter({ routes: [{ provider: anthropic({ apiKey: 'k', fetch, ...(c.declared === undefined ? {} : { maxOutputTokens: c.declared }) }), model: c.model }] }),
      { model: c.model, input: 'Hi', ...(c.stated === undefined ? {} : { maxOutputTokens: c.stated }) },
    ),
  },
];

describe('SDK: the Anthropic output maximum on every lane', () => {
  for (const lane of lanes) {
    it(`${lane.name}: stated verbatim without metadata, else declared, else reviewed, else refused`, async () => {
      const sent = async (c: Case) => {
        const wire = transport();
        await lane.run(wire.fetch, c);
        return wire.bodies[0]?.['max_tokens'];
      };
      assert.equal(await sent({ model: 'claude-custom', stated: 32 }), 32);
      assert.ok(reviewedCeilings.size > 0, 'the public projection reviews no Anthropic Messages ceiling');
      for (const [model, ceiling] of reviewedCeilings) {
        assert.equal(await sent({ model }), ceiling, model);
        assert.equal(await sent({ model, declared: ceiling - 1 }), ceiling - 1, model);
      }
      assert.ok(!reviewedCeilings.has('claude-custom'));
      assert.equal(await sent({ model: 'claude-custom', declared: 32_000 }), 32_000);

      const wire = transport();
      await assert.rejects(lane.run(wire.fetch, { model: 'claude-custom' }), (error: unknown) => {
        assert.ok(error instanceof RouterError, String(error));
        const data = error.data.kind === 'AllRoutesFailed' ? error.data.attempts[0]?.error : error.data;
        assert.equal(data?.kind, 'Configuration');
        assert.equal(data?.kind === 'Configuration' ? data.subkind : undefined, 'UnsupportedRequest');
        assert.match(data?.message ?? '', /"claude-custom" has no reviewed or configured ceiling; state a maximum/);
        return true;
      });
      assert.equal(wire.bodies.length, 0);
    });
  }
});
