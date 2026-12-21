import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { google } from '@tokedex/google';
import { tool, type ChatRequest, type ChatResponse, type ProviderClient } from '@tokedex/core';
import { newStreamAccumulator, snapshotToChatResponse } from '@tokedex/core/provider-utils';

import * as z from 'zod';
import { assertConsumedSdkRichNativeRequestV2 } from './consumed-sdk-rich-v2.js';
import { POST_SDK_RICH_SCENARIOS_V2 } from './cohort-v2.js';
import { testArtifact } from '../../../provider-configuration/src/catalogue-file.fixtures.js';

const scenario = POST_SDK_RICH_SCENARIOS_V2.find(item => item.id === 'google-signed-function-continuation-reasoning')!;
const compiled = validateCompiledProviderConfiguration(testArtifact('compiled.v1.json'));
const googleGroup = compiled.deploymentGroups.find(group => group.clientDialectId === 'google.generate-content'
  && scenario.behaviorContractIds.filter(id => id.startsWith('behavior.google.')).every(id => singleWireOperation(group).effectiveBehaviorBindings.some(binding => binding.behaviorContractId === id)));
assert.ok(googleGroup, 'the test catalogue needs a native Google Group binding the scenario\'s Google contracts');
const deployment = compiled.deployments.find(item => item.deploymentId === googleGroup.deploymentIds[0])!;
const model = deployment.upstreamModelId;
const request: ChatRequest = {
  model, messages: [{ role: 'user', content: 'Weather in Paris?' }],
  tools: [tool({ name: 'get_weather', description: 'Get weather.', parameters: z.object({ city: z.string() }) })],
  toolChoice: 'required', reasoning: { budgetTokens: 256 }, maxOutputTokens: 4096,
};
const signedParts = (id?: unknown, name = 'get_weather') => [
  { text: 'reasoned', thought: true, thoughtSignature: 'synthetic-reasoning-signature' },
  { text: 'Checking.', thoughtSignature: 'synthetic-text-signature' },
  { functionCall: { name, args: { city: 'Paris' }, ...(id === undefined ? {} : { id }) }, thoughtSignature: 'synthetic-tool-signature' },
];
function response(parts: readonly unknown[], stream: boolean, turn: number): Response {
  const body = { responseId: `synthetic-turn-${turn}`, modelVersion: model, candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, thoughtsTokenCount: 1, totalTokenCount: 4 } };
  return stream ? new Response(`data: ${JSON.stringify(body)}\n\n`, { headers: { 'content-type': 'text/event-stream' } }) : Response.json(body);
}
async function invoke(provider: ProviderClient, input: ChatRequest, stream: boolean): Promise<ChatResponse> {
  const context = { signal: new AbortController().signal };
  if (!stream) return provider.chat(input, context);
  assert.ok(provider.stream);
  const accumulator = newStreamAccumulator();
  for await (const delta of provider.stream(input, context)) accumulator.accumulate(delta);
  return snapshotToChatResponse(accumulator.snapshot(), { id: 'synthetic-snapshot', provider: provider.name, model });
}

for (const stream of [false, true]) {
  const mode = stream ? 'streamed' : 'buffered';
  test(`consumed Google ${mode} two-turn replay preserves native IDs, router provenance and signed order`, async () => {
    for (const id of [undefined, 'native-weather-id', 'call_0']) {
      const requests: Request[] = [];
      const provider = google({ apiKey: 'synthetic-google-key', fetch: async (input, init) => {
        requests.push(new Request(input, init));
        assert.ok(requests.length <= 2, 'two-turn regression permits exactly two synthetic transports');
        return response(requests.length === 1 ? signedParts(id) : [{ text: '22 C' }], stream, requests.length);
      } });
      const first = await invoke(provider, request, stream);
      assert.equal(first.finishReason, 'tool_calls');
      assert.ok(first.usage.totalTokens > 0);
      // A call Gemini left unnamed gets a router id; the reply then carries none.
      const callId = id ?? first.toolCalls[0]?.id;
      if (id === undefined) assert.match(callId ?? '', /^call_[0-9a-f]{32}$/u);
      assert.deepEqual(first.toolCalls, [{ id: callId, name: 'get_weather', arguments: { city: 'Paris' }, signature: 'synthetic-tool-signature' }]);
      assert.ok(first.assistant?.replay);
      const call = first.assistant.replay.items.find(item => item.type === 'function_call');
      assert.ok(call?.type === 'function_call');
      assert.equal(call.callId, callId);
      assert.equal(call.callIdSource, id === undefined ? 'router' : 'provider');
      const second = await invoke(provider, { ...request, toolChoice: 'auto', messages: [...request.messages, first.assistant, { role: 'tool', toolCallId: first.toolCalls[0]!.id, content: '{"tempC":22}' }] }, stream);
      assert.equal(second.text, '22 C'); assert.equal(second.finishReason, 'stop'); assert.equal(requests.length, 2);
      const body = await requests[1]!.clone().json() as { contents: { role: string; parts: Record<string, unknown>[] }[] };
      assert.deepEqual(body.contents.slice(1), [
        { role: 'model', parts: signedParts(id) },
        { role: 'user', parts: [{ functionResponse: { name: 'get_weather', ...(id === undefined ? {} : { id }), response: { result: '{"tempC":22}' } } }] },
      ]);
      if (stream) {
        await assertConsumedSdkRichNativeRequestV2({ scenario, deployment, state: { first }, request: requests[1]! });
        for (const nativeKey of ['functionCall', 'functionResponse']) {
          const changed = structuredClone(body);
          const part = changed.contents.flatMap(content => content.parts).find(part => nativeKey in part)!;
          const value = part[nativeKey] as Record<string, unknown>;
          if (id === undefined) value.id = callId; else delete value.id;
          await assert.rejects(assertConsumedSdkRichNativeRequestV2({ scenario, deployment, state: { first }, request: new Request(requests[1]!.url, { method: 'POST', body: JSON.stringify(changed) }) }));
        }
      }
    }
  });

  test(`consumed Google ${mode} associates parallel same-name results by native ID and rejects duplicate replay IDs`, async () => {
    const requests: Request[] = [];
    const parts = [...signedParts('native-a'), { functionCall: { name: 'get_weather', args: { city: 'Lyon' }, id: 'native-b' }, thoughtSignature: 'synthetic-second-tool-signature' }];
    const provider = google({ apiKey: 'synthetic-google-key', fetch: async (input, init) => {
      requests.push(new Request(input, init));
      assert.ok(requests.length <= 2);
      return response(requests.length === 1 ? parts : [{ text: 'done' }], stream, requests.length);
    } });
    const first = await invoke(provider, request, stream);
    assert.ok(first.assistant?.replay);
    assert.deepEqual(first.toolCalls.map(call => call.id), ['native-a', 'native-b']);
    const invalid = { ...first.assistant, replay: { ...first.assistant.replay, items: first.assistant.replay.items.map(item => item.type === 'function_call' ? { ...item, callId: 'native-a' } : item) } };
    await assert.rejects(invoke(provider, { ...request, messages: [...request.messages, invalid, { role: 'tool', toolCallId: 'native-a', content: 'invalid duplicate' }] }, stream));
    assert.equal(requests.length, 1, 'duplicate replay IDs fail before native dispatch');
    const final = await invoke(provider, { ...request, toolChoice: 'auto', messages: [...request.messages, first.assistant, { role: 'tool', toolCallId: 'native-b', content: 'Lyon result' }, { role: 'tool', toolCallId: 'native-a', content: 'Paris result' }] }, stream);
    assert.equal(final.text, 'done'); assert.equal(final.finishReason, 'stop');
    const body = await requests[1]!.json() as { contents: { role: string; parts: Record<string, unknown>[] }[] };
    assert.deepEqual(body.contents[1], { role: 'model', parts });
    assert.deepEqual(body.contents.slice(2).flatMap(content => content.parts), [
      { functionResponse: { name: 'get_weather', id: 'native-b', response: { result: 'Lyon result' } } },
      { functionResponse: { name: 'get_weather', id: 'native-a', response: { result: 'Paris result' } } },
    ]);
    assert.equal(requests.length, 2);
  });

  // A call Gemini leaves unnamed gets a random router id, so it cannot collide
  // with one Gemini named.
  test(`consumed Google ${mode} rejects malformed and duplicate IDs after one transport`, async () => {
    for (const parts of [
      signedParts(''), signedParts(42), signedParts(null),
      [...signedParts('same'), ...signedParts('same').slice(-1)],
    ]) {
      let calls = 0;
      const provider = google({ apiKey: 'synthetic-google-key', fetch: async () => { calls += 1; return response(parts, stream, 1); } });
      await assert.rejects(invoke(provider, request, stream));
      assert.equal(calls, 1);
    }
  });

  test(`consumed Google ${mode} resets native-ID lookup for a subsequent assistant tool turn`, async () => {
    const requests: Request[] = [];
    const provider = google({ apiKey: 'synthetic-google-key', fetch: async (input, init) => {
      requests.push(new Request(input, init));
      assert.ok(requests.length <= 3);
      return response(requests.length < 3 ? signedParts('reused-native-id', requests.length === 1 ? 'get_weather' : 'get_forecast') : [{ text: 'done' }], stream, requests.length);
    } });
    const first = await invoke(provider, request, stream);
    assert.ok(first.assistant?.replay);
    const afterFirst: ChatRequest = { ...request, toolChoice: 'auto', messages: [...request.messages, first.assistant, { role: 'tool', toolCallId: 'reused-native-id', content: 'first result' }] };
    const second = await invoke(provider, afterFirst, stream);
    assert.ok(second.assistant?.replay);
    assert.equal(second.toolCalls[0]?.id, 'reused-native-id');
    const final = await invoke(provider, { ...afterFirst, messages: [...afterFirst.messages, second.assistant, { role: 'tool', toolCallId: 'reused-native-id', content: 'second result' }] }, stream);
    assert.equal(final.text, 'done'); assert.equal(final.finishReason, 'stop'); assert.equal(requests.length, 3);
    const body = await requests[2]!.json() as { contents: { parts: Record<string, unknown>[] }[] };
    assert.deepEqual(body.contents.slice(1), [
      { role: 'model', parts: signedParts('reused-native-id', 'get_weather') },
      { role: 'user', parts: [{ functionResponse: { name: 'get_weather', id: 'reused-native-id', response: { result: 'first result' } } }] },
      { role: 'model', parts: signedParts('reused-native-id', 'get_forecast') },
      { role: 'user', parts: [{ functionResponse: { name: 'get_forecast', id: 'reused-native-id', response: { result: 'second result' } } }] },
    ]);
  });
}
