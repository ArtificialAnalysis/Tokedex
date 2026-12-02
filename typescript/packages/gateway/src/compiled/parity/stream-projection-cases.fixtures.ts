// Parity cases: the gateway reference driver
// evaluates these against the installed catalogue and writes each entry to
// conformance/parity/cases as language-neutral JSON.
/* eslint-disable @typescript-eslint/no-explicit-any -- cases are built and edited as plain JSON */
import { nativeFixture, nativeResources } from './upstream.fixtures.js';
import type { NativeData } from './authority.fixtures.js';

const chat = 'openai.chat-completions';
const responses = 'openai.responses';
const messages = 'anthropic.messages';

function nextChatDelta(frames: any, delta: any, reason: any = 'stop') {
  frames[1].choices[0].finish_reason = reason;
  frames.splice(1, 0, { ...frames[0], choices: [{ index: 0, delta, finish_reason: null }] });
}

function tokenAlternatives(frames: any) {
  const token = { token: 'yes', bytes: [121, 101, 115], logprob: -0.1 };
  const logprobs = [{ ...token, top_logprobs: [token] }];
  for (const frame of frames) {
    if ('logprobs' in frame) frame.logprobs = logprobs;
    if (frame.type === 'response.content_part.done') frame.part.logprobs = logprobs;
    if (frame.type === 'response.output_item.done') frame.item.content[0].logprobs = logprobs;
    if (frame.type === 'response.completed') frame.response.output[0].content[0].logprobs = logprobs;
  }
}

/** Project the same provider events through each affected public streaming resource. */
export function nativeStreamProjectionCases({ cells }: NativeData): any[] {
  const samples: any[] = [
    ...['content_filter', 'length'].map((reason: any) => [`Chat ${reason}`, chat, [responses], (frames: any) => {
      frames[1].choices[0].finish_reason = reason;
    }]),
    ['Chat text followed by a refusal', chat, [responses], (frames: any) => nextChatDelta(frames, { refusal: 'Declined.' })],
    ['Chat text, refusal and sampling evidence in one chunk', chat, [chat, responses], (frames: any) => {
      const choice = frames[0].choices[0];
      choice.delta.refusal = 'Declined.';
      choice.logprobs = { content: [{ token: choice.delta.content, logprob: -0.2, top_logprobs: [] }] };
    }],
    ['Chat text followed by a tool', chat, [responses, messages], (frames: any) => nextChatDelta(frames, {
      tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }],
    }, 'tool_calls')],
    ['Responses content filter', responses, [messages], (frames: any) => {
      const terminal = frames.at(-1);
      terminal.type = 'response.incomplete';
      terminal.response.status = 'incomplete';
      terminal.response.incomplete_details = { reason: 'content_filter' };
    }],
    ['Responses token alternatives', responses, [responses, chat, messages], tokenAlternatives],
    ['Anthropic refusal', messages, [responses], (frames: any) => {
      frames.find((frame: any) => frame.type === 'message_delta').delta.stop_reason = 'refusal';
    }],
    ['Gemini safety block', 'google.generate-content', [responses], (frames: any) => {
      frames[0].candidates = [{ index: 0, finishReason: 'SAFETY',
        safetyRatings: [{ category: 'HARM_CATEGORY_HARASSMENT', probability: 'HIGH', blocked: true }] }];
    }],
  ];
  return samples.flatMap(([name, provider, clients, prepare]: any) => clients.map((client: any) => {
    const cell = cells.find((entry: any) => entry.dialect === provider && entry.clientDialect === client);
    const input = client === responses ? { model: cell.model, input: 'Reply yes.' }
      : { model: cell.model, messages: [{ role: 'user', content: 'Reply yes.' }], ...(client === messages ? { max_tokens: 64 } : {}) };
    const file = nativeFixture(cell, true, 'yes');
    const frames = file.text.split('\n').filter((line: any) => line.startsWith('data: {')).map((line: any) => JSON.parse(line.slice(6)));
    prepare(frames);
    const text = frames.map((frame: any) => `${frame.type ? `event: ${frame.type}\n` : ''}data: ${JSON.stringify(frame)}\n\n`).join('')
      + (provider === chat ? 'data: [DONE]\n\n' : '');
    const rejected = prepare === tokenAlternatives && client === chat;
    return { name: `${name} streamed on ${client}`, cell, operation: `native.${nativeResources[client]}.stream`,
      input, accepted: !rejected, ...(rejected ? { streamErrorCode: 'unsupported', streamIssuePath: '$.stream.logprobs' } : {}), calls: 1, fixtures: [{ text }] };
  }));
}
