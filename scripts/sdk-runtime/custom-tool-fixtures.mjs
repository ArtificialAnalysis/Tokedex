// Recorded provider answers that call a custom tool: as a function with one
// string input on a wire without custom tools, or natively on OpenAI's.
import { awsEventStream, converseEventStream, nativeFixture } from './fixtures.mjs';

const frame = (data, event) => `${event === undefined ? '' : `event: ${event}\n`}data: ${JSON.stringify(data)}\n\n`;
const eventStream = (bytes) => ({ headers: { 'content-type': 'application/vnd.amazon.eventstream' }, base64: bytes.toString('base64') });

/** The provider's answer that calls function `name` with `{ input: text }`. `id` is absent where the provider sends none. */
export function functionCallFixture(cell, streamed, { id, name, text }) {
  const { json } = nativeFixture(cell, false);
  const args = JSON.stringify({ input: text });
  // A delta that ends inside an escape sequence.
  const split = Math.max(1, args.indexOf('\\n') + 1);
  const deltas = [args.slice(0, split), args.slice(split)];
  switch (cell.dialect) {
    case 'openai.chat-completions': {
      const call = { id, type: 'function', function: { name, arguments: args } };
      json.choices = [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }];
      if (!streamed) return { json };
      const base = { id: json.id, object: 'chat.completion.chunk', created: json.created, model: json.model };
      const chunk = (delta, finish_reason = null) => frame({ ...base, choices: [{ index: 0, delta, finish_reason }] });
      return { text: chunk({ role: 'assistant', tool_calls: [{ index: 0, ...call, function: { name, arguments: deltas[0] } }] })
        + chunk({ tool_calls: [{ index: 0, function: { arguments: deltas[1] } }] })
        + chunk({}, 'tool_calls') + frame({ ...base, choices: [], usage: json.usage }) + 'data: [DONE]\n\n' };
    }
    case 'openai.responses': {
      const item = { type: 'function_call', id: 'fc_fixture', call_id: id, name, arguments: args, status: 'completed' };
      return responsesFixture(json, item, 'arguments', streamed, [
        ...deltas.map((delta) => ({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta })),
        { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, name, arguments: args },
      ]);
    }
    case 'google.generate-content': {
      json.responseId = 'fixture-call';
      json.candidates[0].content.parts = [{ functionCall: { ...(id === undefined ? {} : { id }), name, args: { input: text } }, thoughtSignature: 'c2ln' }];
      return streamed ? { text: frame(json) } : { json };
    }
    case 'anthropic.messages': {
      json.content = [{ type: 'tool_use', id, name, input: { input: text } }];
      json.stop_reason = 'tool_use';
      if (!streamed) return { json };
      const events = [
        { type: 'message_start', message: { ...json, content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } },
        ...deltas.map((partial_json) => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } })),
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
      ];
      return cell.nativeTransport?.messagesEnvelope?.streamFraming === 'aws-event-stream' ? eventStream(awsEventStream(events))
        : { text: events.map((event) => frame(event, event.type)).join('') };
    }
    case 'cohere.chat': {
      json.finish_reason = 'TOOL_CALL';
      json.message = { role: 'assistant', tool_calls: [{ id, type: 'function', function: { name, arguments: args } }] };
      return streamed ? { text: [
        { type: 'message-start', id: json.id, delta: { message: { role: 'assistant' } } },
        { type: 'tool-call-start', index: 0, delta: { message: { tool_calls: { id, type: 'function', function: { name, arguments: '' } } } } },
        ...deltas.map((delta) => ({ type: 'tool-call-delta', index: 0, delta: { message: { tool_calls: { function: { arguments: delta } } } } })),
        { type: 'tool-call-end', index: 0 },
        { type: 'message-end', delta: { finish_reason: 'TOOL_CALL', usage: json.usage } },
      ].map((event) => frame(event, event.type)).join('') } : { json };
    }
    case 'bedrock.converse': {
      json.output.message.content = [{ toolUse: { toolUseId: id, name, input: { input: text } } }];
      json.stopReason = 'tool_use';
      return streamed ? eventStream(converseEventStream([
        ['messageStart', { role: 'assistant' }],
        ['contentBlockStart', { contentBlockIndex: 0, start: { toolUse: { toolUseId: id, name } } }],
        ...deltas.map((input) => ['contentBlockDelta', { contentBlockIndex: 0, delta: { toolUse: { input } } }]),
        ['contentBlockStop', { contentBlockIndex: 0 }],
        ['messageStop', { stopReason: 'tool_use' }],
        ['metadata', { usage: json.usage, metrics: json.metrics }],
      ])) : { json };
    }
    default: throw new Error(`no function call fixture for ${cell.dialect}`);
  }
}

/** OpenAI's answer that calls custom tool `name` itself. */
export function nativeCustomCallFixture(cell, streamed, { id, name, text }) {
  const item = { type: 'custom_tool_call', id: 'ctc_fixture', call_id: id, name, input: text, status: 'completed' };
  return responsesFixture(nativeFixture(cell, false).json, item, 'input', streamed, [
    { type: 'response.custom_tool_call_input.delta', output_index: 0, item_id: item.id, delta: text },
    { type: 'response.custom_tool_call_input.done', output_index: 0, item_id: item.id, input: text },
  ]);
}

function responsesFixture(json, item, payload, streamed, deltas) {
  json.id = 'resp_call';
  json.output = [item];
  if (!streamed) return { json };
  return { text: [
    { type: 'response.created', response: { ...json, status: 'in_progress', output: [], usage: null } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, [payload]: '', status: 'in_progress' } },
    ...deltas,
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: json },
  ].map((event, sequence_number) => frame({ ...event, sequence_number }, event.type)).join('') };
}
