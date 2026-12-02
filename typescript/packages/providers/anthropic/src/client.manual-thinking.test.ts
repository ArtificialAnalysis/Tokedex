import assert from 'node:assert/strict';
import { test } from 'vitest';
import { z } from 'zod';
import { chat, createRouter, extractRouterErrorData, type ChatRequest } from '@tokedex/core';
import { FidelityError, type FidelityDecision } from '@tokedex/core/ir';
import { REVIEWED_ANTHROPIC_MESSAGES_WIRE } from '../../../codecs/src/anthropic/reviewed-anthropic-facts.generated.js';
import { anthropic, type AnthropicOptions } from './client.js';

function manualFixture(model: string, streamed: boolean, defaultArgs?: AnthropicOptions['defaultArgs']) {
  const bodies: Record<string, unknown>[] = [];
  const provider = anthropic({ apiKey: 'synthetic-key', ...(defaultArgs === undefined ? {} : { defaultArgs }), fetch: async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const response = { id: 'fixture', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'ready' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
    if (!streamed) return Response.json(response);
    const packets = [
      { type: 'message_start', message: { ...response, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ready' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];
    return new Response(packets.map((packet) => `event: ${packet.type}\ndata: ${JSON.stringify(packet)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  } });
  async function serve(request: ChatRequest) {
    let fidelity: FidelityDecision | undefined;
    let offered: FidelityDecision | undefined;
    let text = '';
    const context = { signal: new AbortController().signal, admitFidelity: (decision: FidelityDecision) => { offered = decision; } };
    if (streamed) for await (const delta of provider.stream!(request, context)) { fidelity ??= delta.fidelity; text += delta.text ?? ''; }
    else { const response = await provider.chat(request, context); fidelity = response.fidelity; text = response.text; }
    assert.equal(text, 'ready');
    return { fidelity, offered };
  }
  return { bodies, serve };
}

for (const [model, wire] of REVIEWED_ANTHROPIC_MESSAGES_WIRE) {
  if (wire.thinkingBlock !== 'accepted' || wire.adaptiveThinking === 'accepted' || wire.outputEffort === 'accepted') continue;
  for (const streamed of [false, true]) {
    const request: ChatRequest = { model, messages: [{ role: 'user', content: 'hello' }], reasoning: { mode: 'adaptive', effort: 'low' } };
    test(`flat Chat manual admission consumes effective native maxima (${model}, ${streamed ? 'stream' : 'buffered'})`, async () => {
      for (const [defaultArgs, providerOptions, extra, expected] of [
        [{ max_tokens: 4096 }, undefined, undefined, 4096],
        [{ max_tokens: 4096 }, { anthropic: { max_tokens: 8192 } }, undefined, 8192],
        [{ max_tokens: 4096 }, { anthropic: { max_tokens: 8192 } }, { anthropic: { max_tokens: 6144 } }, 6144],
      ] as const) {
        const fixture = manualFixture(model, streamed, defaultArgs);
        await fixture.serve({ ...request, ...(providerOptions === undefined ? {} : { providerOptions }), ...(extra === undefined ? {} : { extra }) });
        assert.equal(fixture.bodies.length, 1);
        assert.equal(fixture.bodies[0]?.['max_tokens'], expected);
        assert.deepEqual(fixture.bodies[0]?.['thinking'], { type: 'enabled', budget_tokens: 1024 });
      }
    });

    test(`flat Chat manual admission scopes foreign options and reports informational issues (${model}, ${streamed ? 'stream' : 'buffered'})`, async () => {
      const fixture = manualFixture(model, streamed);
      const { fidelity, offered } = await fixture.serve({ ...request, maxOutputTokens: 4096, providerOptions: { google: { cachedContent: 'fixture-cached-content' } }, reasoning: { ...request.reasoning, includeThoughts: true } });
      assert.equal(fixture.bodies.length, 1);
      assert.equal(fixture.bodies[0]?.['cachedContent'], undefined);
      assert.deepEqual(fixture.bodies[0]?.['thinking'], { type: 'enabled', budget_tokens: 1024 });
      for (const decision of [offered, fidelity]) {
        assert.ok(decision?.degradations.some((loss) => loss.code === 'provider.degradation.anthropic.adaptive_thinking_manual_budget'));
        for (const path of ['$.providerOptions.google', '$.reasoning.includeThoughts']) assert.ok(decision?.issues?.some((issue) => issue.path === path && issue.code === 'request.addressed_elsewhere' && issue.fidelity === 'native'), path);
      }
    });

    test(`flat Chat manual admission checks effective native tool choice precedence (${model}, ${streamed ? 'stream' : 'buffered'})`, async () => {
      const lookup = { name: 'lookup', description: 'fixture tool', parameters: z.object({}), jsonSchema: { type: 'object' as const, properties: {} }, strictCompatible: true };
      const base = { ...request, maxOutputTokens: 4096, tools: [lookup] };
      for (const [defaultArgs, providerOptions, extra, allowed] of [
        [undefined, { anthropic: { tool_choice: { type: 'auto' } } }, undefined, true],
        [{ tool_choice: { type: 'any' } }, undefined, undefined, false],
        [{ tool_choice: { type: 'auto' } }, { anthropic: { tool_choice: { type: 'any' } } }, undefined, false],
        [undefined, { anthropic: { tool_choice: { type: 'auto' } } }, { anthropic: { tool_choice: { type: 'any' } } }, false],
        [{ tool_choice: { type: 'any' } }, { anthropic: { tool_choice: { type: 'auto' } } }, undefined, true],
        [undefined, { anthropic: { tool_choice: { type: 'any' } } }, { anthropic: { tool_choice: { type: 'auto' } } }, true],
      ] as const) {
        const fixture = manualFixture(model, streamed, defaultArgs);
        const call = () => fixture.serve({ ...base, ...(providerOptions === undefined ? {} : { providerOptions }), ...(extra === undefined ? {} : { extra }) });
        if (allowed) {
          await call();
          assert.equal(fixture.bodies.length, 1);
          assert.deepEqual(fixture.bodies[0]?.['tool_choice'], { type: 'auto' });
        } else {
          await assert.rejects(call, (error: unknown) => {
            const data = extractRouterErrorData(error);
            assert.ok(data?.kind === 'Configuration' && data.subkind === 'UnsupportedRequest');
            assert.ok(data.cause instanceof FidelityError);
            assert.equal(data.cause.phase, 'request');
            assert.ok(data.cause.issues.some((issue) => issue.path === '$.toolChoice' && issue.fidelity === 'unsupported'));
            return true;
          });
          assert.equal(fixture.bodies.length, 0);
        }
      }
    });
  }
  for (const streamed of [false, true]) test(`flat Chat uses reviewed manual thinking and discloses adaptive approximation (${model}, ${streamed ? 'stream' : 'buffered'})`, async () => {
    const bodies: Record<string, unknown>[] = [];
    const provider = anthropic({ apiKey: 'synthetic-key', fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      const response = { id: 'fixture', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'ready' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
      if (!streamed) return Response.json(response);
      const packets = [
        { type: 'message_start', message: { ...response, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ready' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ];
      return new Response(packets.map((packet) => `event: ${packet.type}\ndata: ${JSON.stringify(packet)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    } });
    const request: ChatRequest = { model, messages: [{ role: 'user', content: 'hello' }], reasoning: { mode: 'adaptive', effort: 'low' }, maxOutputTokens: 4096 };
    const controller = new AbortController();
    const strict = async () => {
      if (streamed) for await (const _delta of provider.stream!(request, { signal: controller.signal, fidelity: 'strict' })) { /* drain */ }
      else await chat(createRouter({ routes: [{ provider, model }] }), request, { fidelity: 'strict' });
    };
    await assert.rejects(strict, (error: unknown) => {
      const data = extractRouterErrorData(error);
      const refusal = error instanceof FidelityError ? error : data?.kind === 'Configuration' && data.cause instanceof FidelityError ? data.cause : undefined;
      assert.ok(refusal);
      assert.equal(refusal.phase, 'request');
      assert.ok(refusal.issues.some((issue) => issue.path === '$.reasoning.mode' && issue.fidelity === 'unsupported'));
      return true;
    });
    assert.equal(bodies.length, 0);
    let fidelity;
    let text = '';
    if (streamed) for await (const delta of provider.stream!(request, { signal: controller.signal, fidelity: 'best_effort' })) { fidelity ??= delta.fidelity; text += delta.text ?? ''; }
    else { const result = await chat(createRouter({ routes: [{ provider, model }] }), request); fidelity = result.fidelity; text = result.text; }
    assert.equal(text, 'ready');
    assert.equal(bodies.length, 1);
    assert.deepEqual(bodies[0]?.['thinking'], { type: 'enabled', budget_tokens: 1024 });
    assert.equal(bodies[0]?.['max_tokens'], 4096);
    assert.equal(bodies[0]?.['output_config'], undefined);
    assert.equal(fidelity?.policy, 'best_effort');
    assert.ok(fidelity?.degradations.some((loss) => loss.code === 'provider.degradation.anthropic.adaptive_thinking_manual_budget'));
  });

  test(`flat Chat manual thinking retains complete request constraints and default controls (${model})`, async () => {
    const bodies: Record<string, unknown>[] = [];
    const provider = anthropic({ apiKey: 'synthetic-key', fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ id: 'fixture', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'ready' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
    } });
    const base: ChatRequest = { model, messages: [{ role: 'user', content: 'hello' }], maxOutputTokens: 32768 };
    const ctx = { signal: new AbortController().signal };
    for (const [reasoning, expected] of [
      [undefined, undefined],
      [{ effort: 'low' }, { type: 'enabled', budget_tokens: 1024 }],
      [{ mode: 'manual', budgetTokens: 2048 }, { type: 'enabled', budget_tokens: 2048 }],
      [{ mode: 'adaptive' }, { type: 'enabled', budget_tokens: 16384 }],
    ] as const) {
      await provider.chat({ ...base, ...(reasoning !== undefined ? { reasoning } : {}) }, ctx);
      assert.deepEqual(bodies.at(-1)?.['thinking'], expected);
    }
    const before = bodies.length;
    const lookup = { name: 'lookup', description: 'fixture tool', parameters: z.object({}), jsonSchema: { type: 'object' as const, properties: {} }, strictCompatible: true };
    for (const request of [
      { ...base, reasoning: { mode: 'adaptive' as const, effort: 'low' as const }, tools: [lookup], toolChoice: 'required' as const },
      { ...base, reasoning: { mode: 'adaptive' as const, budgetTokens: 1024 } },
      { ...base, reasoning: { mode: 'adaptive' as const, effort: 'low' as const }, maxOutputTokens: 1024 },
    ]) {
      await assert.rejects(provider.chat(request, ctx), (error: unknown) => { const data = extractRouterErrorData(error); return data?.kind === 'Configuration' && data.subkind === 'UnsupportedRequest'; });
    }
    assert.equal(bodies.length, before);
  });
}
