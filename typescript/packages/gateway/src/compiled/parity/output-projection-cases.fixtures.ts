// Parity cases: the gateway reference driver
// evaluates these against the installed catalogue and writes each entry to
// conformance/parity/cases as language-neutral JSON.
/* eslint-disable @typescript-eslint/no-explicit-any -- cases are built and edited as plain JSON */
import { nativeFixture, nativeResources } from './upstream.fixtures.js';
import type { NativeData } from './authority.fixtures.js';

/** Exercise public output fields with the same upstream reply in every client. */
export function nativeOutputProjectionCases({ cells }: NativeData): any[] {
  const responses = 'openai.responses';
  const chat = 'openai.chat-completions';
  const messages = 'anthropic.messages';
  const google = 'google.generate-content';
  const token = { token: 'yes', logprob: -0.12, bytes: [121, 101, 115] };
  const probabilities = [{ ...token, top_logprobs: [token] }];
  const samples: any[] = [
    ['redacted Anthropic thinking', messages, [[chat, false]], (body: any) => {
      body.content.unshift({ type: 'redacted_thinking', data: 'opaque' });
    }],
    ['signed Anthropic thinking', messages, [[responses, true]], (body: any) => {
      body.content.unshift({ type: 'thinking', thinking: 'a thought', signature: 'signed' });
    }],
    ['Gemini tool call between text parts', google, [[chat, false]], (body: any) => {
      body.candidates[0].content.parts.push({ functionCall: { id: 'call_fixture', name: 'lookup', args: {} }, thoughtSignature: 'c2ln' }, { text: 'after' });
    }],
    ...['OTHER', 'MALFORMED_FUNCTION_CALL', 'UNEXPECTED_TOOL_CALL', 'MODEL_ARMOR'].map((reason: any) =>
      ['Gemini ' + reason, google, reason === 'MODEL_ARMOR' ? [[chat, true], [messages, true]] : [[chat, true]],
        (body: any) => { body.candidates[0].finishReason = reason; }]),
    ['legacy Chat function call', chat, [[messages, true]], (body: any) => {
      body.choices[0].message.function_call = { name: 'lookup', arguments: '{}' };
      body.choices[0].finish_reason = 'function_call';
    }],
    ['filtered Chat', chat, [[responses, true]], (body: any) => { body.choices[0].finish_reason = 'content_filter'; }],
    ['Anthropic refusal', messages, [[responses, true]], (body: any) => { body.stop_reason = 'refusal'; }],
    ['Chat refusal text', chat, [[chat, true]], (body: any) => { body.choices[0].message = { role: 'assistant', content: null, refusal: 'Declined' }; }],
    ['Responses refusal text', responses, [[chat, true]], (body: any) => { body.output[0].content = [{ type: 'refusal', refusal: 'Declined' }]; }],
    ['Responses URL citation', responses, [[responses, true], [chat, false]], (body: any) => {
      body.output[0].content[0].annotations = [{ type: 'url_citation', url: 'https://example.test', title: 'Example', start_index: 0, end_index: 3 }];
    }],
    ['Anthropic citation', messages, [[messages, true], [chat, false], [responses, false]], (body: any) => {
      body.content[0].citations = [{ type: 'char_location', cited_text: 'yes', document_index: 0, document_title: 'Example', start_char_index: 0, end_char_index: 3 }];
    }],
    ['Chat token alternatives', chat, [[chat, true], [responses, true]], (body: any) => { body.choices[0].logprobs = { content: probabilities, refusal: null }; }],
    ['Responses output-text probabilities', responses, [[responses, true], [chat, true], [messages, true]], (body: any) => { body.output[0].content[0].logprobs = probabilities; }],
  ];
  return samples.flatMap(([name, provider, clients, prepare]: any) => clients.map(([client, accepted]: any) => {
    const cell = cells.find((entry: any) => entry.dialect === provider && entry.clientDialect === client);
    const fixture = nativeFixture(cell, false, 'yes');
    prepare(fixture.json);
    const input = client === responses ? { model: cell.model, input: 'Reply yes.' }
      : { model: cell.model, messages: [{ role: 'user', content: 'Reply yes.' }], ...(client === messages ? { max_tokens: 64 } : {}) };
    return { name: `${name} on ${client}`, cell, operation: `native.${nativeResources[client]}.create`,
      accepted, ...(accepted ? {} : { errorStatus: 422 }), calls: 1, input, fixtures: [fixture] };
  }));
}
