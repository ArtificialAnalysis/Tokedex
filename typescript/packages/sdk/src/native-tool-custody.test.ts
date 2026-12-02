import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createInMemoryResponseContinuationStore } from '@tokedex/engine';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { nativeAuthority } from '../../../../scripts/sdk-runtime/native-authority.mjs';
import { Router, type ChatCompletionRequest, type MessageRequest } from './index.js';

const { authority, cells } = await nativeAuthority();
const entry = cells.find((cell) => cell.name === 'google')!;
assert.ok(entry);
const schema = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } as const;

for (const dialect of ['chat', 'messages'] as const) for (const stream of [false, true]) {
  test(`native ${dialect} tool custody restores signed Google state across Router instances, stream=${stream}`, async () => {
    const sent: Record<string, unknown>[] = [];
    const toolStore = createInMemoryResponseContinuationStore();
    const continuation = { toolStore, store: createInMemoryResponseContinuationStore(), leaseStore: createInMemoryContinuationLeaseStore() };
    assert.throws(() => new Router({ continuation: { ownerKey: 'fixture-owner', toolStore } }), /toolStore requires shared store and leaseStore/);
    const options = { authority, credentials: () => 'fixture-key', fetch: (async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const first = sent.length === 1;
      const body = { responseId: first ? 'fixture-tool-response' : 'fixture-final-response', modelVersion: entry.upstreamModelId,
        candidates: [{ index: 0, content: { role: 'model', parts: first
          ? [{ functionCall: { name: 'weather', args: { city: 'London' } }, thoughtSignature: 'U0lHTkVE' }]
          : [{ text: 'sunny' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } };
      return stream ? new Response(`data: ${JSON.stringify(body)}\n\n`, { headers: { 'content-type': 'text/event-stream' } }) : Response.json(body);
    }) satisfies typeof fetch };
    const router = new Router({ ...options, continuation: { ...continuation, ownerKey: 'fixture-owner' } });
    const foreign = new Router({ ...options, continuation: { ...continuation, ownerKey: 'another-owner' } });
    const resumed = new Router({ ...options, continuation: { ...continuation, ownerKey: 'fixture-owner' } });
    let callId = '';
    let argumentsJson = '';
    if (dialect === 'chat') {
      const base = { model: entry.model, messages: [{ role: 'user', content: 'weather' }], tools: [{ type: 'function', function: { name: 'weather', parameters: schema } }] } as const;
      if (stream) for await (const event of router.chat.completions.stream(base)) {
        for (const call of event.choices[0]?.delta.tool_calls ?? []) {
          callId = call.id ?? callId;
          argumentsJson += call.function?.arguments ?? '';
        }
      } else {
        const result = await router.chat.completions.create(base);
        const call = result.choices[0]!.message.tool_calls![0]!;
        assert.equal(call.type, 'function');
        callId = call.id;
        argumentsJson = call.function.arguments;
      }
      const followup: ChatCompletionRequest = { ...base, messages: [...base.messages,
        { role: 'assistant', content: null, tool_calls: [{ id: callId, type: 'function', function: { name: 'weather', arguments: argumentsJson } }] },
        { role: 'tool', tool_call_id: callId, content: 'sunny' },
      ] };
      await assert.rejects(foreign.chat.completions.create(followup), /custody|expired|retained|restore/i);
      assert.equal(sent.length, 1, 'another owner cannot dispatch a retained tool handle');
      if (stream) { for await (const _event of resumed.chat.completions.stream(followup)) { /* drain */ } }
      else await resumed.chat.completions.create(followup);
    } else {
      const base = { model: entry.model, max_tokens: 128, messages: [{ role: 'user', content: 'weather' }], tools: [{ name: 'weather', input_schema: schema }] } as const;
      if (stream) for await (const event of router.messages.stream(base)) {
        if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') callId = event.content_block.id;
        if (event.type === 'content_block_delta' && event.delta.type === 'input_json_delta') argumentsJson += event.delta.partial_json;
      } else {
        const result = await router.messages.create(base);
        const call = result.content.find((block) => block.type === 'tool_use')!;
        assert.equal(call.type, 'tool_use');
        callId = call.id;
        argumentsJson = JSON.stringify(call.input);
      }
      const followup: MessageRequest = { ...base, messages: [...base.messages,
        { role: 'assistant', content: [{ type: 'tool_use', id: callId, name: 'weather', input: JSON.parse(argumentsJson) }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: 'sunny' }] },
      ] };
      await assert.rejects(foreign.messages.create(followup), /custody|expired|retained|restore/i);
      assert.equal(sent.length, 1, 'another owner cannot dispatch a retained tool handle');
      if (stream) { for await (const _event of resumed.messages.stream(followup)) { /* drain */ } }
      else await resumed.messages.create(followup);
    }
    assert.deepEqual(JSON.parse(argumentsJson), { city: 'London' });
    assert.ok(callId.length > 0);
    assert.equal(sent.length, 2);
    const history = sent[1]!['contents'] as { role: string; parts: Record<string, unknown>[] }[];
    const signed = history.flatMap((message) => message.parts).find((part) => part['functionCall'] !== undefined)!;
    assert.equal(signed['thoughtSignature'], 'U0lHTkVE');
    assert.deepEqual(signed['functionCall'], { name: 'weather', args: { city: 'London' } });
    assert.equal(JSON.stringify(sent[1]).includes(callId), false, 'public custody handle never reaches the provider');
  });
}
