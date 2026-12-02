import assert from 'node:assert/strict';
import { test } from 'vitest';
import { nativeRichStreamResponseV2 } from './offline-public-rich-stream-v2.js';

type Event = { event?: string; data: Record<string, unknown> | '[DONE]' };
async function events(response: Response): Promise<readonly Event[]> {
  const text = await response.text();
  return text.trim().split('\n\n').map((record) => {
    const event = record.split('\n').find((line) => line.startsWith('event: '))?.slice(7);
    const value = record.split('\n').find((line) => line.startsWith('data: '))?.slice(6);
    assert.notEqual(value, undefined, 'each SSE record has data');
    return { ...(event === undefined ? {} : { event }), data: value === '[DONE]' ? '[DONE]' : JSON.parse(value!) as Record<string, unknown> };
  });
}

test('native rich SSE preserves Chat function-call and text terminals', async () => {
  const tool = await events(nativeRichStreamResponseV2('openai.chat-completions', { id: 'chat-1', created: 1, model: 'native', opaque: { retain: true }, choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'weather-1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' }, opaque_tool: 'retain' }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  const data = tool.map((item) => item.data);
  const callHeader = (((data[1] as Record<string, unknown>).choices as Record<string, unknown>[])[0]?.delta as Record<string, unknown>).tool_calls as Record<string, unknown>[]; const callArguments = (((data[2] as Record<string, unknown>).choices as Record<string, unknown>[])[0]?.delta as Record<string, unknown>).tool_calls as Record<string, unknown>[];
  assert.equal(callHeader[0]?.id, 'weather-1'); assert.equal((callHeader[0]?.function as Record<string, unknown>).name, 'get_weather'); assert.equal(callHeader[0]?.opaque_tool, 'retain'); assert.equal((callArguments[0]?.function as Record<string, unknown>).arguments, '{"city":"Paris"}');
  assert.equal((data.at(-2) as Record<string, unknown>).choices instanceof Array, true); assert.deepEqual((data.at(-2) as Record<string, unknown>).choices, []); assert.deepEqual((data.at(-2) as Record<string, unknown>).usage, { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }); assert.equal(data.at(-1), '[DONE]');
  const text = await events(nativeRichStreamResponseV2('openai.chat-completions', { id: 'chat-2', created: 1, model: 'native', choices: [{ message: { role: 'assistant', content: 'Paris is 22C.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } }));
  assert.equal(((((text[1]?.data as Record<string, unknown>).choices as Record<string, unknown>[])[0]?.delta as Record<string, unknown>).content), 'Paris is 22C.'); assert.equal((((text[2]?.data as Record<string, unknown>).choices as Record<string, unknown>[])[0]?.finish_reason), 'stop');
});

test('native rich SSE preserves Responses function and message event ordering', async () => {
  const tool = await events(nativeRichStreamResponseV2('openai.responses', { id: 'resp-1', object: 'response', status: 'completed', output: [{ type: 'function_call', id: 'fc-1', call_id: 'weather-1', name: 'get_weather', arguments: '{"city":"Paris"}', status: 'completed', opaque: 'retain' }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }));
  assert.deepEqual(tool.map((item) => (item.data as Record<string, unknown>).type), ['response.created', 'response.output_item.added', 'response.function_call_arguments.delta', 'response.function_call_arguments.done', 'response.output_item.done', 'response.completed']);
  const delta = tool[2]?.data as Record<string, unknown>; const done = tool[3]?.data as Record<string, unknown>; const terminalItem = (tool[4]?.data as Record<string, unknown>).item as Record<string, unknown>;
  assert.equal(delta.item_id, 'fc-1'); assert.equal(done.item_id, 'fc-1'); assert.equal(terminalItem.id, 'fc-1'); assert.equal(terminalItem.call_id, 'weather-1'); assert.equal(delta.delta, '{"city":"Paris"}'); assert.equal(done.arguments, delta.delta); assert.equal(terminalItem.arguments, done.arguments); assert.equal(terminalItem.status, 'completed'); assert.equal(terminalItem.opaque, 'retain'); assert.deepEqual(((tool.at(-1)?.data as Record<string, unknown>).response as Record<string, unknown>).usage, { input_tokens: 1, output_tokens: 1, total_tokens: 2 }); assert.equal(tool.at(-1)?.event, 'response.completed');
  const text = await events(nativeRichStreamResponseV2('openai.responses', { id: 'resp-2', object: 'response', status: 'completed', output: [{ type: 'message', id: 'msg-2', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Paris is 22C.', annotations: [] }] }], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } }));
  const textDelta = text.find((item) => (item.data as Record<string, unknown>).type === 'response.output_text.delta')?.data as Record<string, unknown>; assert.equal(textDelta.item_id, 'msg-2'); assert.equal(textDelta.delta, 'Paris is 22C.'); assert.equal((text.at(-1)?.data as Record<string, unknown>).type, 'response.completed');
});

test('native rich SSE rejects incomplete terminal fixture state', () => {
  assert.throws(() => nativeRichStreamResponseV2('openai.responses', { id: 'resp', object: 'response', status: 'completed', output: [{ type: 'function_call', id: 'fc', call_id: 'call', name: 'tool', arguments: '{}'}], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), /status must be completed/);
  assert.throws(() => nativeRichStreamResponseV2('google.generate-content', { responseId: 'google', modelVersion: 'native', candidates: [{ content: { role: 'model', parts: [{ text: 'x' }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } }), /finishReason must be STOP/);
});

test('native rich SSE preserves Messages and Google opaque stream state', async () => {
  const message = await events(nativeRichStreamResponseV2('anthropic.messages', { id: 'msg-1', type: 'message', role: 'assistant', model: 'native', content: [{ type: 'tool_use', id: 'weather-1', name: 'get_weather', input: { city: 'Paris' }, opaque: 'retain' }], stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } }));
  assert.deepEqual(message.map((item) => item.event), ['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']); const block = (message[1]?.data as Record<string, unknown>).content_block as Record<string, unknown>; const inputDelta = (message[2]?.data as Record<string, unknown>).delta as Record<string, unknown>; assert.equal(block.id, 'weather-1'); assert.equal(block.opaque, 'retain'); assert.equal(inputDelta.type, 'input_json_delta'); assert.equal(inputDelta.partial_json, '{"city":"Paris"}'); assert.deepEqual((message.at(-2)?.data as Record<string, unknown>).usage, { output_tokens: 1 });
  const messageText = await events(nativeRichStreamResponseV2('anthropic.messages', { id: 'msg-2', type: 'message', role: 'assistant', model: 'native', content: [{ type: 'text', text: 'Paris is 22C.', opaque: 'retain-text' }], stop_reason: 'end_turn', usage: { input_tokens: 2, output_tokens: 1 } }));
  assert.equal(((messageText[1]?.data as Record<string, unknown>).content_block as Record<string, unknown>).opaque, 'retain-text'); assert.deepEqual((messageText[2]?.data as Record<string, unknown>).delta, { type: 'text_delta', text: 'Paris is 22C.' });
  const google = await events(nativeRichStreamResponseV2('google.generate-content', { responseId: 'google-1', modelVersion: 'native', candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'weather-1', name: 'get_weather', args: { city: 'Paris' } }, thoughtSignature: 'opaque-signature' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } }));
  assert.equal(google.length, 1); const googleBody = google[0]?.data as Record<string, unknown>; const googlePart = ((((googleBody.candidates as Record<string, unknown>[])[0]?.content as Record<string, unknown>).parts as Record<string, unknown>[])[0] as Record<string, unknown>); assert.equal(googlePart.thoughtSignature, 'opaque-signature'); assert.equal((googlePart.functionCall as Record<string, unknown>).id, 'weather-1'); assert.deepEqual((googleBody.candidates as Record<string, unknown>[])[0]?.finishReason, 'STOP'); assert.deepEqual(googleBody.usageMetadata, { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 });
});
