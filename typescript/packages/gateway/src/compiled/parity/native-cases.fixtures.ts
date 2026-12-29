// Converted from scripts/sdk-runtime/native-cases.mjs: the gateway reference driver
// evaluates these against the installed catalogue and writes each entry to
// conformance/parity/cases as language-neutral JSON.
import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';

import type { ReferenceRun } from './gateway.fixtures.js';
import { nativeFixture, nativeRequest as request, nativeResources, nativeToolFixture } from './upstream.fixtures.js';
import type { NativeData } from './authority.fixtures.js';

const frame = (event: any, named = false): string => `${named ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`;

/** Exercise accounting and probability fields that plain text fixtures leave absent. */
export function nativeUsageCases({ cells }: NativeData): any[] {
  const chat = 'openai.chat-completions';
  const responses = 'openai.responses';
  const cellFor = (source: any, clientDialect: any) => cells.find((cell: any) => cell.name === source && cell.clientDialect === clientDialect);
  const chatCell = cellFor('chat', chat);
  const usage = { prompt_tokens: 13, completion_tokens: 12, total_tokens: 25,
    prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 8 } };
  const entry = (name: any, cell: any, fixture: any, streaming: any = false, accepted: any = true) => ({
    name, cell, accepted, ...(accepted ? {} : { errorStatus: 422 }), calls: 1, fixtures: [fixture], input: request(cell, streaming),
    operation: `native.${nativeResources[cell.clientDialect]}.${streaming ? 'stream' : 'create'}`,
  });
  const buffered = nativeFixture(chatCell, false).json;
  const chunk = { id: buffered.id, object: 'chat.completion.chunk', model: buffered.model, created: buffered.created };
  const logprobs = { content: [{ token: 'abc', bytes: [97, 98, 99], logprob: -0.2, top_logprobs: [] }] };
  const stream = frame({ ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: 'abc' }, finish_reason: null, logprobs }] })
    + frame({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
    + frame({ ...chunk, choices: [], usage }) + 'data: [DONE]\n\n';
  // A host cut off at the cap that counts more reasoning than it generated: clamped, not refused.
  const overcounted = { prompt_tokens: 15, completion_tokens: 16, total_tokens: 31, completion_tokens_details: { reasoning_tokens: 18 } };
  const overcountedStream = frame({ ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })
    + frame({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'length' }] })
    + frame({ ...chunk, choices: [], usage: overcounted }) + 'data: [DONE]\n\n';
  // No OpenAI Chat deployment is installed, so the Chat template is an OpenAI-compatible host, whose
  // lane refuses a reasoning_content that disagrees with reasoning. Native Chat's preference is a codec test.
  const aliased = { ...buffered, choices: [{ ...buffered.choices[0], message: { ...buffered.choices[0].message, reasoning: 'Think first.', reasoning_content: 'Think twice.' } }] };
  const aliasedStream = frame({ ...chunk, choices: [{ index: 0, delta: { role: 'assistant', reasoning: 'Think first.', reasoning_content: 'Think twice.' }, finish_reason: null }] })
    + frame({ ...chunk, choices: [{ index: 0, delta: { content: 'ready' }, finish_reason: 'stop' }] })
    + frame({ ...chunk, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }) + 'data: [DONE]\n\n';
  const direct = cellFor('responses', responses);
  const partial = nativeFixture(direct, false).json;
  partial.usage.input_tokens_details = { cached_tokens: 1 };
  const anthropic = cellFor('messages', chat);
  const message = nativeFixture(anthropic, false).json;
  message.usage.cache_creation_input_tokens = 4;
  return [
    entry('Chat reports cache reads and writes with reasoning usage', chatCell, { json: { ...buffered, usage } }),
    entry('Chat stream preserves token probabilities and detailed usage', chatCell, { text: stream }, true),
    entry('Chat clamps a reasoning count above its completion tokens', chatCell,
      { json: { ...buffered, choices: [{ ...buffered.choices[0], finish_reason: 'length' }], usage: overcounted } }),
    entry('Chat stream clamps a reasoning count above its completion tokens', chatCell, { text: overcountedStream }, true),
    { ...entry('Chat on a compatible host refuses a reasoning_content that disagrees with reasoning', chatCell, { json: aliased }, false, false), errorStatus: 502 },
    { ...entry('Chat stream on a compatible host refuses a reasoning_content that disagrees with reasoning', chatCell, { text: aliasedStream }, true, false), errorStatus: 502 },
    entry('Chat reports Anthropic cache writes', anthropic, { json: message }),
    entry('Responses fills missing counters beside known cache reads', direct, { json: partial }),
    entry('Responses refuses Chat prediction usage without a wire field', cellFor('chat', responses),
      { json: { ...buffered, usage: { ...usage, completion_tokens_details: { accepted_prediction_tokens: 1 } } } }, false, false),
  ];
}

/** Orthogonal positive and refusal cases spanning each installed client/upstream pairing. */
export function nativeCases({ cells }: NativeData): any[] {
  const cases: any[] = [];
  for (const cell of cells.filter((cell: any) => cell.name !== 'fallback')) for (const streaming of [false, true]) {
    const operation = `native.${nativeResources[cell.clientDialect]}.${streaming ? 'stream' : 'create'}`;
    for (const tools of [false, true]) cases.push({
      name: `${cell.clientDialect} over ${cell.dialect} ${streaming ? 'stream' : 'create'} ${tools ? 'tools' : 'text'}`,
      operation, input: request(cell, streaming, tools), cell, accepted: true,
      fixtures: [tools ? nativeToolFixture(cell, streaming) : nativeFixture(cell, streaming)],
    });
  }
  // A Chat Group may target its model's Responses deployment, so Chat JSON output travels as text.format.
  const chatOverResponses = cells.find((cell: any) => cell.name === 'responses' && cell.clientDialect === 'openai.chat-completions');
  const schema = { type: 'object', properties: { nonce: { type: 'integer' } }, required: ['nonce'], additionalProperties: false };
  for (const [label, response_format] of <any[]>[['object', { type: 'json_object' }], ['schema', { type: 'json_schema', json_schema: { name: 'reply', strict: true, schema } }]]) {
    for (const streaming of [false, true]) cases.push({
      name: `Chat JSON ${label} over Responses ${streaming ? 'stream' : 'create'}`,
      operation: `native.${nativeResources[chatOverResponses.clientDialect]}.${streaming ? 'stream' : 'create'}`,
      input: { ...request(chatOverResponses, streaming), messages: [{ role: 'user', content: 'Reply with a JSON nonce.' }], response_format },
      cell: chatOverResponses, accepted: true, fixtures: [nativeFixture(chatOverResponses, streaming, '{"nonce":0}')],
    });
  }
  const responses = cells.find((cell: any) => cell.name === 'responses' && cell.clientDialect === 'openai.responses');
  for (const streaming of [false, true]) {
    const operation = `native.responses.${streaming ? 'stream' : 'create'}`;
    cases.push({ name: `Responses top_logprobs ${streaming}`, operation,
      input: { ...request(responses, streaming), top_logprobs: 1 }, cell: responses,
      fixtures: [nativeFixture(responses, streaming)], accepted: true });
    for (const [label, stream_options] of <any[]>[['unknown', { fixture_unknown: true }], ['string', 'bad'], ['number', 4]]) {
      cases.push({ name: `Responses invalid stream_options ${label} ${streaming}`, operation,
        input: { ...request(responses, streaming), stream_options }, cell: responses,
        fixtures: [], accepted: false });
    }
  }
  const messages = cells.find((cell: any) => cell.name === 'messages' && cell.clientDialect === 'anthropic.messages');
  for (const source of [{ type: 'text', media_type: 'text/plain', data: 'A fixture document.' }, { type: 'content', content: [{ type: 'text', text: 'A fixture document.' }] }]) {
    cases.push({ name: `Messages document ${source.type}`, operation: 'native.messages.create', cell: messages,
      input: { ...request(messages, false), messages: [{ role: 'user', content: [{ type: 'document', source, title: 'Fixture', citations: { enabled: true } }] }] },
      fixtures: [nativeFixture(messages, false)], accepted: true });
  }
  for (const streaming of [false, true]) {
    const citation = { type: 'char_location', cited_text: 'fixture', document_index: 0, document_title: 'Fixture', start_char_index: 0, end_char_index: 7 };
    const fixture = nativeFixture(messages, streaming);
    if (streaming) {
      fixture.text = fixture.text.replace('event: content_block_stop', frame({ type: 'content_block_delta', index: 0, delta: { type: 'citations_delta', citation } }, true) + 'event: content_block_stop');
    } else fixture.json.content[0].citations = [citation];
    cases.push({ name: `Messages citations ${streaming}`, operation: `native.messages.${streaming ? 'stream' : 'create'}`,
      input: request(messages, streaming), cell: messages, fixtures: [fixture], accepted: true });
  }
  // Some Messages hosts return thinking unsigned: with no signature key, or with an empty one. Both are reasoning with no replay state.
  for (const cell of cells.filter((cell: any) => cell.name === 'messages')) for (const streaming of [false, true]) {
    for (const [label, signature] of <const>[['no signature', undefined], ['empty signature', '']]) {
      const thinking = { type: 'thinking', thinking: 'Planning the reply.', ...(signature === undefined ? {} : { signature }) };
      const fixture = nativeFixture(cell, streaming);
      if (streaming) {
        const blocks = [
          frame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', ...(signature === undefined ? {} : { signature: '' }) } }, true),
          frame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: thinking.thinking } }, true),
          ...(signature === undefined ? [] : [frame({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature } }, true)]),
          frame({ type: 'content_block_stop', index: 0 }, true),
        ].join('');
        const text = fixture.text.replaceAll('"index":0', '"index":1');
        fixture.text = text.replace('event: content_block_start', `${blocks}event: content_block_start`);
      } else fixture.json.content.unshift(thinking);
      cases.push({ name: `${cell.clientDialect} over Messages thinking with ${label} ${streaming ? 'stream' : 'create'}`,
        operation: `native.${nativeResources[cell.clientDialect]}.${streaming ? 'stream' : 'create'}`,
        input: request(cell, streaming), cell, fixtures: [fixture], accepted: true });
    }
  }
  // A Messages host stream whose message_delta leaves out the null stop_sequence (a message_start without it
  // is the host fact streamsMessageStartWithoutStopFields, covered by the catalogue cases), starts thinking with an empty signature
  // and sends no signature_delta, reports usage in full in message_delta, and ends with a data: [DONE] trailer.
  for (const cell of cells.filter((cell: any) => cell.name === 'messages')) {
    const fixture = nativeFixture(cell, true);
    const thinking = [
      frame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }, true),
      frame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Planning the reply.' } }, true),
      frame({ type: 'content_block_stop', index: 0 }, true),
    ].join('');
    fixture.text = `${fixture.text.replaceAll('"index":0', '"index":1').replace('event: content_block_start', `${thinking}event: content_block_start`)
      .replace('"stop_reason":"end_turn","stop_sequence":null}', '"stop_reason":"end_turn"}')
      .replace('"usage":{"output_tokens":2}', '"usage":{"input_tokens":3,"output_tokens":2,"output_tokens_details":{"thinking_tokens":1}}')}data: [DONE]\n\n`;
    cases.push({ name: `${cell.clientDialect} over Messages stream without null stop sequences`,
      operation: `native.${nativeResources[cell.clientDialect]}.stream`,
      input: request(cell, true), cell, fixtures: [fixture], accepted: true });
  }
  for (const cell of cells.filter((cell: any) => cell.name !== 'fallback' && cell.clientDialect === 'openai.responses')) {
    for (const streaming of [false, true]) {
      const operation = `native.responses.${streaming ? 'stream' : 'create'}`;
      cases.push({ name: `Responses local continuation over ${cell.dialect} ${streaming}`, operation, cell, accepted: true, calls: 2,
        steps: [
          { operation, input: { ...request(cell, streaming), store: true } },
          { operation, input: { ...request(cell, streaming), previous_response_id: '$previous', input: 'What did you say?' } },
        ],
        fixtures: [nativeFixture(cell, streaming), nativeFixture(cell, streaming, 'ready again')],
      });
    }
  }
  for (const cell of cells.filter((cell: any) => cell.name === 'google' && cell.clientDialect !== 'openai.responses')) {
    for (const streaming of [false, true]) for (const tampered of [false, true]) {
      const operation = `native.${nativeResources[cell.clientDialect]}.${streaming ? 'stream' : 'create'}`;
      const base = request(cell, streaming, true);
      const args = { key: tampered ? 'changed' : 'value' };
      const history = cell.clientDialect === 'anthropic.messages'
        ? [{ role: 'assistant', content: [{ type: 'tool_use', id: '$nativeCallId', name: 'lookup', input: args }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: '$nativeCallId', content: 'fixture answer' }] }]
        : [{ role: 'assistant', content: null, tool_calls: [{ id: '$nativeCallId', type: 'function', function: { name: 'lookup', arguments: JSON.stringify(args) } }] },
          { role: 'tool', tool_call_id: '$nativeCallId', content: 'fixture answer' }];
      cases.push({ name: `${cell.clientDialect} signed tool ${tampered ? 'tampered replay refuses' : 'roundtrip'} ${streaming}`,
        operation, cell, accepted: !tampered, calls: tampered ? 1 : 2,
        steps: [{ operation, input: base }, { operation, input: { ...base, messages: [...base.messages, ...history] } }],
        fixtures: [nativeToolFixture(cell, streaming), nativeFixture(cell, streaming, 'lookup complete')],
      });
    }
  }
  return cases;
}

/** Gemini models live in the URL. Both delivery modes project the same native response type. */
export function nativeGeminiCases({ geminiCell: cell, cells }: NativeData): any[] {
  const input = { model: cell.model, contents: [{ role: 'user', parts: [{ text: 'Reply ready.' }] }] };
  const cases: any[] = [false, true].flatMap((stream: any) => {
    const operation = `native.generate_content.${stream ? 'stream' : 'create'}`;
    const upstream = nativeFixture(cell, false).json;
    const { candidates: [candidate], ...metadata } = upstream;
    const native = (body: any) => stream ? { text: frame(body) } : { json: body };
    return [
      { name: `Gemini multiple candidates ${stream}`, cell, operation, accepted: true,
        input: { ...input, generationConfig: { candidateCount: 2 } },
        fixtures: [native({ ...metadata, candidates: [candidate, { ...candidate, index: 4, content: { role: 'model', parts: [{ text: 'alternative' }] } }] })] },
      { name: `Gemini prompt-level block ${stream}`, cell, operation, accepted: true, input,
        fixtures: [native({ ...metadata, promptFeedback: { blockReason: 'SAFETY' } })] },
      { name: `Gemini text ${stream}`, cell, operation, input: { ...input, task_type: 'general' }, accepted: true, fixtures: [nativeFixture(cell, stream)] },
      { name: `Gemini rejects unsupported router task ${stream}`, cell, operation, accepted: false,
        input: { ...input, task_type: 'unsupported-fixture' }, fixtures: [] },
      { name: `Gemini tool declarations ${stream}`, cell, operation, accepted: true,
        input: { ...input, tools: [{ functionDeclarations: [{ name: 'lookup', parameters: { type: 'object' } }, { name: 'ping' }] }] },
        fixtures: [nativeToolFixture(cell, stream)] },
      { name: `Gemini rejects an unknown control ${stream}`, cell, operation, accepted: false,
        input: { ...input, generationConfig: { fixtureUnknown: true } }, fixtures: [] },
    ];
  });
  const body = nativeFixture(cell, false).json;
  const [candidate] = body.candidates;
  const withParts = (parts: any, metadata: any = {}) => ({ ...body, candidates: [{ ...candidate, ...metadata, content: { role: 'model', parts } }] });
  const samples: any[] = [
    ['adjacent text parts', withParts([{ text: 'one' }, { text: ' two' }]), true],
    ['signed text followed by unsigned text', withParts([{ text: 'one', thoughtSignature: 'c2ln' }, { text: ' two' }]), true],
    ['signed tool closing part', withParts([{ functionCall: { name: 'lookup', args: {} }, thoughtSignature: 'c2ln' }, { text: '', thoughtSignature: 'c2ln' }]), true],
    ['unknown populated part', withParts([{ text: 'one' }, { unknownPart: 'two' }]), false],
    ['empty provider call id', withParts([{ functionCall: { name: 'lookup', args: {}, id: '' } }]), false],
    ['malformed usage details', { ...body, usageMetadata: { ...body.usageMetadata, promptTokensDetails: 'TEXT' } }, false],
    ['unrecognized usage counter', { ...body, usageMetadata: { ...body.usageMetadata, unrecognizedCount: 1 } }, true],
  ];
  for (const [name, json, accepted] of samples) {
    cases.push({ name: `Gemini provider ${name}`, cell, operation: 'native.generate_content.create', input, fixtures: [{ json }], accepted, calls: 1 });
  }
  cases.push({ name: 'Gemini signed text and thought deltas', cell, operation: 'native.generate_content.stream', input, accepted: true,
    fixtures: [{ text: frame(withParts([
      { text: 'thinking', thought: true, thoughtSignature: 'c2ln' }, { text: 'one', thoughtSignature: 'c2ln' },
      { text: ' two' }, { text: '', thoughtSignature: 'c2ln' },
    ], { finishMessage: 'Completed.', groundingMetadata: { groundingChunks: [] } })) }] });
  cases.push({ name: 'Gemini streams a signed function call before following text', cell,
    operation: 'native.generate_content.stream', input, accepted: true, fixtures: [{ text: frame(withParts([
      { functionCall: { name: 'lookup', args: {} }, thoughtSignature: 'c2ln' }, { text: 'answer' },
    ])) }] });
  // The gateway has already opened its SSE response when the provider ends mid-candidate.
  const unfinished = { index: 1, content: { role: 'model', parts: [{ text: 'partial' }] } };
  cases.push({ name: 'Gemini upstream ends with an unfinished candidate', cell, operation: 'native.generate_content.stream',
    input: { ...input, generationConfig: { candidateCount: 2 } }, accepted: false, calls: 1,
    fixtures: [{ text: frame({ ...body, candidates: [candidate, unfinished] }) }] });
  for (const address of cells.filter((entry: any) => entry.name === 'google')) {
    const packet = nativeFixture(address, false).json;
    packet.candidates[0].content.parts = [{ text: 'answer' }, { text: '', thoughtSignature: 'c2ln' }];
    for (const stream of [false, true]) cases.push({
      name: `Gemini signature-only closing part on ${address.clientDialect} ${stream ? 'stream' : 'create'}`,
      cell: address, operation: `native.${nativeResources[address.clientDialect]}.${stream ? 'stream' : 'create'}`,
      input: request(address, stream), fixtures: [stream ? { text: frame(packet) } : { json: packet }], accepted: true,
    });
  }
  // A client that writes the call back from its own tool schema fills in the schema's default. The signed call goes back as Gemini made it.
  const parameters = { type: 'object', properties: { key: { type: 'string' }, all: { type: 'boolean', default: false } }, required: ['key'] };
  for (const address of [cell, ...cells.filter((entry: any) => entry.name === 'google' && entry.clientDialect === 'openai.responses')]) {
    const gemini = address === cell;
    const asked = { role: 'user', content: 'Look it up.' };
    const turns = (args: object): readonly [object, object] => gemini
      ? [{ contents: [{ role: 'user', parts: [{ text: 'Look it up.' }] }] }, { contents: [{ role: 'user', parts: [{ text: 'Look it up.' }] },
        { role: 'model', parts: [{ functionCall: { id: 'call_fixture', name: 'lookup', args }, thoughtSignature: 'U0lHTkVE' }] },
        { role: 'user', parts: [{ functionResponse: { id: 'call_fixture', name: 'lookup', response: { output: 'found' } } }] }] }]
      : [{ input: [asked] }, { input: [asked, { type: 'function_call', call_id: '$nativeCallId', name: 'lookup', arguments: JSON.stringify(args) },
        { type: 'function_call_output', call_id: '$nativeCallId', output: 'found' }] }];
    const tools = gemini ? [{ functionDeclarations: [{ name: 'lookup', parametersJsonSchema: parameters }] }] : [{ type: 'function', name: 'lookup', parameters }];
    for (const stream of [false, true]) for (const [kind, all] of [['default', false], ['other value than the default', true]] as const) {
      const operation = `native.${gemini ? 'generate_content' : nativeResources[address.clientDialect]}.${stream ? 'stream' : 'create'}`;
      cases.push({
        name: `${address.clientDialect} signed tool call back with the ${kind} filled in ${stream ? 'stream' : 'create'}`, cell: address, operation, accepted: !all, calls: all ? 1 : 2,
        steps: turns({ all, key: 'value' }).map((turn) => ({ operation, input: { model: address.model, tools, ...turn } })),
        fixtures: [nativeToolFixture(address, stream), nativeFixture(address, stream, 'lookup complete')],
        ...(all ? {} : { checkGateway: ({ upstream }: ReferenceRun) => {
          const part = (upstream[1]!.body as any).contents.flatMap((turn: any) => turn.parts).find((entry: any) => entry.functionCall !== undefined);
          assert.deepEqual([part.functionCall.args, part.thoughtSignature], [{ key: 'value' }, 'U0lHTkVE']);
        } }),
      });
    }
  }
  return cases;
}

/** Preserve authored schema presence and the provider's integer-valued wire numbers. */
export function nativeWireValueCases({ cells, geminiCell }: NativeData): any[] {
  const same = (name: any) => cells.find((cell: any) => cell.name === name && cell.clientDialect === cell.dialect);
  const numbers = [
    [same('chat'), 'chat.completions', { prompt_tokens: '3.0', index: '0e0' }],
    [same('responses'), 'responses', { input_tokens: '3.0', created_at: '1e0', completed_at: '2.0' }],
    [same('messages'), 'messages', { input_tokens: '3.0' }],
    [geminiCell, 'generate_content', { index: '0e0' }],
  ].map(([cell, resource, spellings]: any) => {
    const { json } = nativeFixture(cell, false);
    if ('completed_at' in spellings) json.completed_at = 2;
    const text = JSON.stringify(json, (key, value) =>
      Object.hasOwn(spellings, key) ? (JSON as any).rawJSON(spellings[key]) : value);
    return { name: resource + ' integer-valued provider numbers', operation: 'native.' + resource + '.create',
      input: resource === 'generate_content' ? { model: cell.model, contents: [{ parts: [{ text: 'Ready?' }] }] } : request(cell, false),
      cell, accepted: true, fixtures: [{ text, headers: { 'content-type': 'application/json' } }] };
  });
  const chat = same('chat');
  const responses = cells.find((cell: any) => cell.clientDialect === chat.dialect && cell.dialect === 'openai.responses');
  const schemas = [
    [chat, 'omitted', {}, true], [chat, 'empty', { parameters: {} }, true],
    [chat, 'null', { parameters: null }, false], [responses, 'null', { parameters: null }, true],
  ].map(([cell, label, schema, accepted]: any) => ({
    name: `Chat function parameters ${label} on ${cell.dialect}`, cell, operation: 'native.chat.completions.create',
    input: { ...request(cell, false), tools: [
      { type: 'function', function: { name: 'other', parameters: { type: 'object' } } },
      { type: 'function', function: { name: 'lookup', ...schema } },
    ] },
    ...(!accepted ? { issuePath: '$.tools[1].parameters' } : {}),
    accepted, fixtures: accepted ? [nativeFixture(cell, false)] : [],
  }));
  return [...numbers, ...schemas];
}

/** Pin scalar admission, token-limit precedence and the numeric values sent upstream. */
export function nativeScalarCases({ cells, authority }: NativeData): any[] {
  const cell = cells.find((entry: any) => entry.clientDialect === 'openai.chat-completions' && entry.dialect === entry.clientDialect);
  const cases: any[] = [
    ['integer seed', { seed: 1 }, true],
    ['finite numbers', { seed: -1.5, max_completion_tokens: 12.5, top_p: 0.25, logprobs: true, top_logprobs: 0.5 }, true],
    ['null limit uses legacy limit', { max_completion_tokens: null, max_tokens: 8.5 }, true],
    ['invalid preferred limit shadows legacy limit', { max_completion_tokens: 'invalid', max_tokens: 3 }, true],
    ['ignore mistyped controls', { top_p: false, seed: '8', logprobs: 1, top_logprobs: '1', parallel_tool_calls: null, max_tokens: '99' }, true],
    ...['frequency_penalty', 'presence_penalty'].map((key) => [`null ${key}`, { [key]: null }, true]),
    ['unsupported null unknown_fixture', { unknown_fixture: null }, false],
  ];
  const chat = cases.map(([label, fields, accepted]: any) => ({
    name: `Chat scalar ${label}`, operation: 'native.chat.completions.create', cell,
    input: { ...request(cell, false), ...fields }, accepted, fixtures: accepted ? [nativeFixture(cell, false)] : [],
  }));
  const other = [
    ['openai.responses', { max_output_tokens: 12.5, max_tool_calls: 1.5, top_logprobs: 0.5 }],
    ['anthropic.messages', { max_tokens: 12.5 }],
  ].map(([dialect, fields]: any) => {
    const cell = cells.find((entry: any) => entry.clientDialect === dialect && entry.dialect === dialect);
    return { name: `${dialect} fractional limits`, operation: `native.${nativeResources[dialect]}.create`, cell,
      input: { ...request(cell, false), ...fields }, accepted: true, fixtures: [nativeFixture(cell, false)] };
  });
  const budget = cells.find((cell: any) => cell.clientDialect === 'openai.responses' && authority.deploymentGroups.some((group: any) =>
    group.publicModelId === cell.model && group.clientDialectId === cell.clientDialect
    && singleWireOperation<any>(group).effectiveBehaviorBindings.some((binding: any) => binding.parameterBindings.some((parameter: any) => parameter.parameterId === 'reasoning.thinking-budget-tokens'))));
  if (!budget) throw new Error('native scalar fixtures require a reviewed manual thinking budget');
  return [...chat, ...other, { name: 'Responses manual thinking budget reaches its admitted provider', cell: budget,
    operation: 'native.responses.create', input: { ...request(budget, false), max_output_tokens: 4096, reasoning: { mode: 'manual', budget_tokens: 2048 } },
    fixtures: [nativeFixture(budget, false)], accepted: true }];
}

/** Presence and router metadata must survive native DTOs until gateway-equivalent admission. */
export function nativeAdmissionCases({ cells }: NativeData): any[] {
  const cases: any[] = [];
  for (const cell of cells.filter((cell: any) => cell.name !== 'fallback' && cell.clientDialect === cell.dialect)) {
    for (const streaming of [false, true]) {
      const operation = `native.${nativeResources[cell.clientDialect]}.${streaming ? 'stream' : 'create'}`;
      const add = (label: any, fields: any, accepted: any) => cases.push({
        name: `${cell.clientDialect} admission ${label} ${streaming}`, operation, cell,
        input: { ...request(cell, streaming), ...fields }, accepted,
        fixtures: accepted ? [nativeFixture(cell, streaming)] : [],
      });
      if (!streaming) cases.push({ name: `${cell.clientDialect} invalid fidelity header`, cell, operation,
        input: request(cell, false), fidelity: 'strict', nativeHeaders: { 'x-tokedex-fidelity-policy': 'unknown' }, accepted: false, fixtures: [],
        // A gateway client refuses the conflicting option and header itself, before any request.
        modes: ['embedded'] });
      for (const [label, task_type, accepted] of <any[]>[
        ['general', 'general', true], ['unsupported task', 'unsupported-fixture', false],
        ['null task', null, false], ['numeric task', 1, false],
      ]) add(label, { task_type }, accepted);
      const nonnullable = cell.clientDialect === 'anthropic.messages'
        ? ['max_tokens', 'temperature', 'top_p', 'tools', 'thinking', 'tool_choice', 'output_config', 'stop_sequences']
        : cell.clientDialect === 'openai.chat-completions' ? ['tools', 'tool_choice'] : [];
      for (const field of nonnullable) add(`${field} null`, { [field]: null }, false);
      if (cell.clientDialect === 'anthropic.messages') {
        const { max_tokens: _maximum, ...input } = request(cell, streaming);
        cases.push({ name: `Messages omitted maximum ${streaming}`, operation, cell,
          input, accepted: true, fixtures: [nativeFixture(cell, streaming)] });
        add('nullable system and metadata', { system: null, metadata: null }, true);
        add('none with explicit parallel flag', { tool_choice: { type: 'none', disable_parallel_tool_use: false } }, true);
        add('null parallel flag', { tool_choice: { type: 'none', disable_parallel_tool_use: null } }, false);
        add('null output effort', { output_config: { effort: null } }, false);
        add('null output format', { output_config: { format: null } }, false);
      }
    }
    if (cell.clientDialect === 'anthropic.messages') {
      for (const task_type of ['general', 'unsupported-fixture', null]) cases.push({
        name: `Messages count admission task ${task_type}`, operation: 'native.messages.count_tokens', cell,
        input: { model: cell.model, messages: [{ role: 'user', content: 'hello' }], task_type },
        accepted: task_type === 'general', fixtures: task_type === 'general' ? [{ json: { input_tokens: 7 } }] : [],
      });
    }
  }
  return cases;
}

/** Pin protocol-specific defaults before native DTOs can erase presence or coerce types. */
export function nativePresenceCases({ cells }: NativeData): any[] {
  const cases: any[] = [];
  for (const cell of cells.filter((cell: any) => cell.name !== 'fallback' && cell.clientDialect === cell.dialect)) {
    const responses = cell.clientDialect === 'openai.responses';
    const messages = cell.clientDialect === 'anthropic.messages';
    const field = responses ? 'input' : 'messages';
    const variants = [['omitted', undefined], ['null', null], ['number', 42], ['object', {}]];
    const add = (label: any, streaming: any, input: any, accepted: any) => cases.push({
      name: `${cell.clientDialect} presence ${label} ${streaming}`, cell,
      operation: `native.${nativeResources[cell.clientDialect]}.${streaming ? 'stream' : 'create'}`,
      input, accepted, fixtures: accepted ? [nativeFixture(cell, streaming)] : [],
    });
    for (const streaming of [false, true]) {
      const base = request(cell, streaming);
      for (const [label, value] of variants) {
        const input = { ...base };
        if (value === undefined) delete input[field];
        else input[field] = value;
        add(`${field} ${label}`, streaming, input, responses && value === undefined);
      }
      for (const [label, content] of <any[]>[...variants, ['boolean', false], ['empty array', []]]) {
        const message = { role: 'user', ...(content === undefined ? {} : { content }) };
        // Responses has an intentional empty-content default for every non-string/non-array value.
        add(`message content ${label}`, streaming, { ...base, [field]: [message] }, responses || Array.isArray(content));
      }
      add('temperature string', streaming, { ...base, temperature: '0.5' }, cell.clientDialect === 'openai.chat-completions');
      if (responses) add('nullable metadata', streaming, {
        ...base, safety_identifier: null, moderation: null, prompt_cache_key: null, prompt_cache_retention: null,
      }, true);
      if (messages) for (const [label, type] of variants.slice(0, 3)) {
        add(`tool discriminator ${label}`, streaming, { ...base, tools: [{
          name: 'lookup', input_schema: { type: 'object' }, ...(type === undefined ? {} : { type }),
        }] }, type === undefined);
      }
    }
    const nested: any[] = responses ? [
      ['message status and extension', { input: [{ type: 'message', role: 'user', content: 'hi', status: 'completed', fixture_extra: 1 }] }, true],
      ['empty reasoning and foreign text option', { reasoning: {}, text: { fixture_extra: true } }, true],
      ['null effort', { reasoning: { effort: null } }, true],
    ] : messages ? [
      ['nullable optional controls', { top_k: null, service_tier: null, cache_control: null, container: null }, true],
      ['service tier', { service_tier: 'standard_only' }, true],
    ] : [
      ['null stop', { stop: null }, true], ['null response format', { response_format: null }, false],
      ['unsupported extended effort', { reasoning_effort: 'minimal' }, false],
      ['native message extensions', { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', fixture_extra: true }], fixture_extra: true }] }, true],
      ['null function description', { tools: [{ type: 'function', function: { name: 'lookup', description: null } }] }, true],
    ];
    for (const [label, fields, accepted] of nested) add(label, false, { ...request(cell, false), ...fields }, accepted);
    // Explicit .stream() selects streaming itself. Exercise raw delivery flags through .create().
    for (const stream of [false, null, 0, 1, 'false', [], {}]) {
      add(`stream ${JSON.stringify(stream)}`, false, { ...request(cell, false), stream }, !messages || stream === false);
    }
  }
  return cases;
}

/**
 * The generateContent controls Google's own SDK sends. Each SDK maps them as
 * the gateway does, so Gemini receives the same body, or refuses them alike.
 */
export function nativeGeminiControlCases({ geminiCell: cell }: NativeData): any[] {
  const contents = [{ role: 'user', parts: [{ text: 'Hello' }] }];
  const jsonSchema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
  const openApi = { type: 'OBJECT', properties: { answer: { type: 'STRING', nullable: true } }, propertyOrdering: ['answer'] };
  const safetySettings = [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' }];
  // A model the catalogue reviews as refusing penalties or logprobs is refused them before the call.
  const refuses = (control: any) => cell.refusedControls.includes(control);
  const penalties = { presencePenalty: 0.5, frequencyPenalty: -0.25 };
  const logprobs = { responseLogprobs: true, logprobs: 3 };
  const sampling = { temperature: 0.4, topP: 0.9, topK: 32, seed: 7, maxOutputTokens: 256,
    ...(refuses('penalties') ? {} : penalties), ...(refuses('logprobs') ? {} : logprobs) };
  const tools = [{ functionDeclarations: [{ name: 'weather' }, { name: 'time' }, { name: 'news' }] }];
  const image = { inlineData: { mimeType: 'image/png', data: 'AA==' }, mediaResolution: { level: 'MEDIA_RESOLUTION_HIGH' } };
  const accepted = [
    ['sampling, logprob, JSON Schema output and safety controls', {
      generationConfig: { ...sampling, responseMimeType: 'application/json', responseJsonSchema: jsonSchema }, safetySettings }, true],
    ['OpenAPI response schema', { generationConfig: { responseMimeType: 'application/json', responseSchema: openApi } }],
    ['enum output', { generationConfig: { responseMimeType: 'text/x.enum', responseSchema: { type: 'STRING', enum: ['yes', 'no'] } } }],
    ['text-only modalities, media resolution and civic answers', { generationConfig: {
      responseMimeType: 'text/plain', responseModalities: ['TEXT'], mediaResolution: 'MEDIA_RESOLUTION_LOW', enableEnhancedCivicAnswers: true } }],
    ['forced call limited to several functions', { tools,
      toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['weather', 'time'] } } }],
    ['a Part\'s own media resolution', { contents: [{ role: 'user', parts: [{ text: 'Look' }, image] }] }],
  ].flatMap(([label, fields, streamed]: any) => [false, ...(streamed ? [true] : [])].map((stream: any) => ({
    name: `Gemini ${label} ${stream}`, cell, operation: `native.generate_content.${stream ? 'stream' : 'create'}`,
    input: { model: cell.model, contents, ...fields }, accepted: true, fixtures: [nativeFixture(cell, stream)],
    // The gateway sends each control to Gemini unchanged.
    upstreamBody: fields,
  })));
  const refused = [
    ['fractional topK', { generationConfig: { topK: 2.5 } }],
    ['fractional seed', { generationConfig: { seed: 1.5 } }],
    ['logprobs without responseLogprobs', { generationConfig: { logprobs: 3 } }],
    ['both response schemas', { generationConfig: { responseMimeType: 'application/json', responseSchema: openApi, responseJsonSchema: jsonSchema } }],
    ['a response schema without a MIME type', { generationConfig: { responseJsonSchema: jsonSchema } }],
    ['repeated text modality', { generationConfig: { responseModalities: ['TEXT', 'TEXT'] } }],
    ['functions limited outside a forced call', { tools, toolConfig: { functionCallingConfig: { mode: 'AUTO', allowedFunctionNames: ['weather', 'time'] } } }],
  ].map(([label, fields]: any) => ({
    name: `Gemini refuses ${label}`, cell, operation: 'native.generate_content.create',
    input: { model: cell.model, contents, ...fields }, accepted: false, fixtures: [],
    errorStatus: 400,
  }));
  const modelRefused = [['penalties', penalties, '$.presencePenalty'], ['logprobs', logprobs, '$.logprobs']]
    .filter(([control]: any) => refuses(control)).map(([control, generationConfig, issuePath]: any) => ({
      name: `Gemini model refuses ${control}`, cell, operation: 'native.generate_content.create',
      input: { model: cell.model, contents, generationConfig }, accepted: false, fixtures: [], errorStatus: 422, issuePath,
    }));
  return [...accepted, ...refused, ...modelRefused];
}

/** Explicitly nullable native fields and malformed upstream metadata at the transport boundary. */
export function nativeGeminiMetadataCases({ geminiCell: cell }: NativeData): any[] {
  const operation = 'native.generate_content.create';
  const input = { model: cell.model, contents: [{ parts: [{ text: 'Hello' }] }] };
  const fixture = nativeFixture(cell, false);
  const candidate = fixture.json.candidates[0];
  const cases: any[] = [
    ['null function parameters', { parameters: null }, true],
    ['explicit null JSON Schema', { parametersJsonSchema: null }, false],
  ].map(([name, fields, accepted]: any) => ({
    name, cell, operation, input: { ...input, generationConfig: { maxOutputTokens: 512 }, tools: [{ functionDeclarations: [{ name: 'lookup', ...fields }] }] },
    accepted, fixtures: accepted ? [fixture] : [], ...(accepted ? {} : { errorStatus: 400 }),
  }));
  const parts = [{ text: 'Keep the answer short.' }];
  for (const role of ['user', 'arbitrary-role', null, 1]) {
    const accepted = typeof role === 'string';
    cases.push({
      name: `Gemini system instruction role ${JSON.stringify(role)}`, cell, operation,
      input: { ...input, systemInstruction: { role, parts } }, accepted, fixtures: accepted ? [fixture] : [],
      // Gemini receives the instruction without its role.
      ...(accepted ? { upstreamBody: { systemInstruction: { parts } } } : { errorStatus: 400 }),
    });
  }
  const samples: any[] = [
    ['absent finish reason, null identities and optional metadata', {
      responseId: null, modelVersion: null, promptFeedback: null, candidates: [{
        index: 0, content: candidate.content, safetyRatings: null, citationMetadata: null, finishMessage: null,
        groundingMetadata: null, urlContextMetadata: null, avgLogprobs: null, logprobsResult: null, tokenCount: null,
      }],
    }, true],
    ...[{ finishMessage: {} }, { avgLogprobs: '-0.2' }, { citationMetadata: [] }].map((fields: any) =>
      ['invalid ' + Object.keys(fields)[0], { candidates: [{ ...candidate, ...fields }] }, false]),
    // A member nobody has named is left out.
    ['invalid modelStatus {"name":"unknown"}', { modelStatus: { name: 'unknown' } }, true],
    ...[null, { message: 12 }].map((modelStatus: any) =>
      ['invalid modelStatus ' + JSON.stringify(modelStatus), { modelStatus }, false]),
  ];
  return [...cases, ...samples.map(([name, fields, accepted]: any) => ({
    name, cell, operation, input, accepted, calls: 1, fixtures: [{ json: { ...fixture.json, ...fields } }],
    ...(accepted ? {} : { errorStatus: 502 }),
  }))];
}
