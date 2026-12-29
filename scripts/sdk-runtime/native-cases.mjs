import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { nativeFixture } from './fixtures.mjs';

export const nativeResources = {
  'openai.responses': 'responses', 'anthropic.messages': 'messages', 'openai.chat-completions': 'chat.completions',
};

function request(cell, streaming, tools = false) {
  const input = cell.clientDialect === 'openai.responses'
    ? { model: cell.model, input: 'Reply ready.', store: false, max_output_tokens: 64 }
    : { model: cell.model, messages: [{ role: 'user', content: 'Reply ready.' }],
      ...(cell.clientDialect === 'anthropic.messages' ? { max_tokens: 64 } : { max_completion_tokens: 64,
        ...(streaming ? { stream_options: { include_usage: true } } : {}) }) };
  if (tools) {
    const schema = { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false };
    input.tools = cell.clientDialect === 'openai.responses' ? [{ type: 'function', name: 'lookup', parameters: schema }]
      : cell.clientDialect === 'anthropic.messages' ? [{ name: 'lookup', input_schema: schema }]
        : [{ type: 'function', function: { name: 'lookup', parameters: schema } }];
  }
  return input;
}

const frame = (event, named = false) => `${named ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`;

/** Exercise accounting and probability fields that plain text fixtures leave absent. */
export function nativeUsageCases({ cells }) {
  const chat = 'openai.chat-completions';
  const responses = 'openai.responses';
  const cellFor = (source, clientDialect) => cells.find((cell) => cell.name === source && cell.clientDialect === clientDialect);
  const chatCell = cellFor('chat', chat);
  const usage = { prompt_tokens: 13, completion_tokens: 12, total_tokens: 25,
    prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 8 } };
  const entry = (name, cell, fixture, streaming = false, accepted = true) => ({
    name, cell, accepted, ...(accepted ? {} : { errorStatus: 422 }), calls: 1, fixtures: [fixture], input: request(cell, streaming),
    operation: `native.${nativeResources[cell.clientDialect]}.${streaming ? 'stream' : 'create'}`,
  });
  const buffered = nativeFixture(chatCell, false).json;
  const chunk = { id: buffered.id, object: 'chat.completion.chunk', model: buffered.model, created: buffered.created };
  const logprobs = { content: [{ token: 'abc', bytes: [97, 98, 99], logprob: -0.2, top_logprobs: [] }] };
  const stream = frame({ ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: 'abc' }, finish_reason: null, logprobs }] })
    + frame({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
    + frame({ ...chunk, choices: [], usage }) + 'data: [DONE]\n\n';
  const direct = cellFor('responses', responses);
  const partial = nativeFixture(direct, false).json;
  partial.usage.input_tokens_details = { cached_tokens: 1 };
  const anthropic = cellFor('messages', chat);
  const message = nativeFixture(anthropic, false).json;
  message.usage.cache_creation_input_tokens = 4;
  return [
    entry('Chat reports cache reads and writes with reasoning usage', chatCell, { json: { ...buffered, usage } }),
    entry('Chat stream preserves token probabilities and detailed usage', chatCell, { text: stream }, true),
    entry('Chat reports Anthropic cache writes', anthropic, { json: message }),
    entry('Responses fills missing counters beside known cache reads', direct, { json: partial }),
    entry('Responses refuses Chat prediction usage without a wire field', cellFor('chat', responses),
      { json: { ...buffered, usage: { ...usage, completion_tokens_details: { accepted_prediction_tokens: 1 } } } }, false, false),
  ];
}

/** Native tool responses use the same call identity and arguments on every upstream dialect. */
export function nativeToolFixture(cell, streaming) {
  const fixture = nativeFixture(cell, false);
  const body = fixture.json;
  const args = '{"key":"value"}';
  if (cell.dialect === 'openai.responses') {
    const item = { type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name: 'lookup', arguments: args, status: 'completed' };
    body.output = [item];
    if (!streaming) return fixture;
    return { text: [
      { type: 'response.created', sequence_number: 0, response: { ...body, status: 'in_progress', output: [], usage: null } },
      { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
      { type: 'response.function_call_arguments.delta', sequence_number: 2, output_index: 0, item_id: item.id, delta: args },
      { type: 'response.function_call_arguments.done', sequence_number: 3, output_index: 0, item_id: item.id, name: 'lookup', arguments: args },
      { type: 'response.output_item.done', sequence_number: 4, output_index: 0, item },
      { type: 'response.completed', sequence_number: 5, response: body },
    ].map((event) => frame(event, true)).join('') };
  }
  if (cell.dialect === 'openai.chat-completions') {
    const call = { id: 'call_fixture', type: 'function', function: { name: 'lookup', arguments: args } };
    body.choices = [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }];
    if (!streaming) return fixture;
    const base = { id: body.id, object: 'chat.completion.chunk', created: body.created, model: body.model };
    return { text: frame({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, ...call }] }, finish_reason: null }] })
      + frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
      + frame({ ...base, choices: [], usage: body.usage }) + 'data: [DONE]\n\n' };
  }
  if (cell.dialect === 'anthropic.messages') {
    const block = { type: 'tool_use', id: 'call_fixture', name: 'lookup', input: JSON.parse(args) };
    body.content = [block]; body.stop_reason = 'tool_use';
    if (!streaming) return fixture;
    return { text: [
      { type: 'message_start', message: { ...body, content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { ...block, input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: args } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ].map((event) => frame(event, true)).join('') };
  }
  body.candidates[0].content.parts = [{ functionCall: { id: 'call_fixture', name: 'lookup', args: JSON.parse(args) }, thoughtSignature: 'U0lHTkVE' }];
  return streaming ? { text: frame(body) } : fixture;
}

/** Orthogonal positive and refusal cases spanning each installed client/upstream pairing. */
export function nativeCases({ cells }) {
  const cases = [];
  for (const cell of cells.filter((cell) => cell.name !== 'fallback')) for (const streaming of [false, true]) {
    const operation = `native.${nativeResources[cell.clientDialect]}.${streaming ? 'stream' : 'create'}`;
    for (const tools of [false, true]) cases.push({
      name: `${cell.clientDialect} over ${cell.dialect} ${streaming ? 'stream' : 'create'} ${tools ? 'tools' : 'text'}`,
      operation, input: request(cell, streaming, tools), cell, accepted: true,
      fixtures: [tools ? nativeToolFixture(cell, streaming) : nativeFixture(cell, streaming)],
    });
  }
  const responses = cells.find((cell) => cell.name === 'responses' && cell.clientDialect === 'openai.responses');
  for (const streaming of [false, true]) {
    const operation = `native.responses.${streaming ? 'stream' : 'create'}`;
    cases.push({ name: `Responses top_logprobs ${streaming}`, operation,
      input: { ...request(responses, streaming), top_logprobs: 1 }, cell: responses,
      fixtures: [nativeFixture(responses, streaming)], accepted: true });
    for (const [label, stream_options] of [['unknown', { fixture_unknown: true }], ['string', 'bad'], ['number', 4]]) {
      cases.push({ name: `Responses invalid stream_options ${label} ${streaming}`, operation,
        input: { ...request(responses, streaming), stream_options }, cell: responses,
        fixtures: [], accepted: false });
    }
  }
  const messages = cells.find((cell) => cell.name === 'messages' && cell.clientDialect === 'anthropic.messages');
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
  for (const cell of cells.filter((cell) => cell.name !== 'fallback' && cell.clientDialect === 'openai.responses')) {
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
  for (const cell of cells.filter((cell) => cell.name === 'google' && cell.clientDialect !== 'openai.responses')) {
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
export function nativeGeminiCases({ geminiCell: cell, cells }) {
  const input = { model: cell.model, contents: [{ role: 'user', parts: [{ text: 'Reply ready.' }] }] };
  const cases = [false, true].flatMap((stream) => {
    const operation = `native.generate_content.${stream ? 'stream' : 'create'}`;
    const upstream = nativeFixture(cell, false).json;
    const { candidates: [candidate], ...metadata } = upstream;
    const native = (body) => stream ? { text: frame(body) } : { json: body };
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
  const withParts = (parts, metadata = {}) => ({ ...body, candidates: [{ ...candidate, ...metadata, content: { role: 'model', parts } }] });
  const samples = [
    ['adjacent text parts', withParts([{ text: 'one' }, { text: ' two' }]), true],
    ['signed text followed by unsigned text', withParts([{ text: 'one', thoughtSignature: 'c2ln' }, { text: ' two' }]), true],
    ['signed tool closing part', withParts([{ functionCall: { name: 'lookup', args: {} }, thoughtSignature: 'c2ln' }, { text: '', thoughtSignature: 'c2ln' }]), true],
    ['unknown populated part', withParts([{ text: 'one' }, { unknownPart: 'two' }]), false],
    ['empty provider call id', withParts([{ functionCall: { name: 'lookup', args: {}, id: '' } }]), false],
    ['malformed usage details', { ...body, usageMetadata: { ...body.usageMetadata, promptTokensDetails: 'TEXT' } }, false],
    ['unrecognized usage counter', { ...body, usageMetadata: { ...body.usageMetadata, unrecognizedCount: 1 } }, false],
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
  for (const address of cells.filter((entry) => entry.name === 'google')) {
    const packet = nativeFixture(address, false).json;
    packet.candidates[0].content.parts = [{ text: 'answer' }, { text: '', thoughtSignature: 'c2ln' }];
    for (const stream of [false, true]) cases.push({
      name: `Gemini signature-only closing part on ${address.clientDialect} ${stream ? 'stream' : 'create'}`,
      cell: address, operation: `native.${nativeResources[address.clientDialect]}.${stream ? 'stream' : 'create'}`,
      input: request(address, stream), fixtures: [stream ? { text: frame(packet) } : { json: packet }], accepted: true,
    });
  }
  return cases;
}

/** Preserve authored schema presence and the provider's integer-valued wire numbers. */
export function nativeWireValueCases({ cells, geminiCell }) {
  const same = (name) => cells.find((cell) => cell.name === name && cell.clientDialect === cell.dialect);
  const numbers = [
    [same('chat'), 'chat.completions', { prompt_tokens: '3.0', index: '0e0' }],
    [same('responses'), 'responses', { input_tokens: '3.0', created_at: '1e0', completed_at: '2.0' }],
    [same('messages'), 'messages', { input_tokens: '3.0' }],
    [geminiCell, 'generate_content', { index: '0e0' }],
  ].map(([cell, resource, spellings]) => {
    const { json } = nativeFixture(cell, false);
    if ('completed_at' in spellings) json.completed_at = 2;
    const text = JSON.stringify(json, (key, value) =>
      Object.hasOwn(spellings, key) ? JSON.rawJSON(spellings[key]) : value);
    return { name: resource + ' integer-valued provider numbers', operation: 'native.' + resource + '.create',
      input: resource === 'generate_content' ? { model: cell.model, contents: [{ parts: [{ text: 'Ready?' }] }] } : request(cell, false),
      cell, accepted: true, fixtures: [{ text, headers: { 'content-type': 'application/json' } }] };
  });
  const chat = same('chat');
  const responses = cells.find((cell) => cell.clientDialect === chat.dialect && cell.dialect === 'openai.responses');
  const schemas = [
    [chat, 'omitted', {}, true], [chat, 'empty', { parameters: {} }, true],
    [chat, 'null', { parameters: null }, false], [responses, 'null', { parameters: null }, true],
  ].map(([cell, label, schema, accepted]) => ({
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
export function nativeScalarCases({ cells, authority }) {
  const cell = cells.find((entry) => entry.clientDialect === 'openai.chat-completions' && entry.dialect === entry.clientDialect);
  const cases = [
    ['integer seed', { seed: 1 }, true],
    ['finite numbers', { seed: -1.5, max_completion_tokens: 12.5, top_p: 0.25, logprobs: true, top_logprobs: 0.5 }, true],
    ['null limit uses legacy limit', { max_completion_tokens: null, max_tokens: 8.5 }, true],
    ['invalid preferred limit shadows legacy limit', { max_completion_tokens: 'invalid', max_tokens: 3 }, true],
    ['ignore mistyped controls', { top_p: false, seed: '8', logprobs: 1, top_logprobs: '1', parallel_tool_calls: null, max_tokens: '99' }, true],
    ...['frequency_penalty', 'presence_penalty'].map((key) => [`null ${key}`, { [key]: null }, true]),
    ['unsupported null unknown_fixture', { unknown_fixture: null }, false],
  ];
  const chat = cases.map(([label, fields, accepted]) => ({
    name: `Chat scalar ${label}`, operation: 'native.chat.completions.create', cell,
    input: { ...request(cell, false), ...fields }, accepted, fixtures: accepted ? [nativeFixture(cell, false)] : [],
  }));
  const other = [
    ['openai.responses', { max_output_tokens: 12.5, max_tool_calls: 1.5, top_logprobs: 0.5 }],
    ['anthropic.messages', { max_tokens: 12.5 }],
  ].map(([dialect, fields]) => {
    const cell = cells.find((entry) => entry.clientDialect === dialect && entry.dialect === dialect);
    return { name: `${dialect} fractional limits`, operation: `native.${nativeResources[dialect]}.create`, cell,
      input: { ...request(cell, false), ...fields }, accepted: true, fixtures: [nativeFixture(cell, false)] };
  });
  const budget = cells.find((cell) => cell.clientDialect === 'openai.responses' && authority.deploymentGroups.some((group) =>
    group.publicModelId === cell.model && group.clientDialectId === cell.clientDialect
    && singleWireOperation(group).effectiveBehaviorBindings.some((binding) => binding.parameterBindings.some((parameter) => parameter.parameterId === 'reasoning.thinking-budget-tokens'))));
  if (!budget) throw new Error('native scalar fixtures require a reviewed manual thinking budget');
  return [...chat, ...other, { name: 'Responses manual thinking budget reaches its admitted provider', cell: budget,
    operation: 'native.responses.create', input: { ...request(budget, false), max_output_tokens: 4096, reasoning: { mode: 'manual', budget_tokens: 2048 } },
    fixtures: [nativeFixture(budget, false)], accepted: true }];
}

/** Presence and router metadata must survive native DTOs until gateway-equivalent admission. */
export function nativeAdmissionCases({ cells }) {
  const cases = [];
  for (const cell of cells.filter((cell) => cell.name !== 'fallback' && cell.clientDialect === cell.dialect)) {
    for (const streaming of [false, true]) {
      const operation = `native.${nativeResources[cell.clientDialect]}.${streaming ? 'stream' : 'create'}`;
      const add = (label, fields, accepted) => cases.push({
        name: `${cell.clientDialect} admission ${label} ${streaming}`, operation, cell,
        input: { ...request(cell, streaming), ...fields }, accepted,
        fixtures: accepted ? [nativeFixture(cell, streaming)] : [],
      });
      if (!streaming) cases.push({ name: `${cell.clientDialect} invalid fidelity header`, cell, operation,
        input: request(cell, false), fidelity: 'strict', nativeHeaders: { 'x-tokedex-fidelity-policy': 'unknown' }, accepted: false, fixtures: [] });
      for (const [label, task_type, accepted] of [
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
export function nativePresenceCases({ cells }) {
  const cases = [];
  for (const cell of cells.filter((cell) => cell.name !== 'fallback' && cell.clientDialect === cell.dialect)) {
    const responses = cell.clientDialect === 'openai.responses';
    const messages = cell.clientDialect === 'anthropic.messages';
    const field = responses ? 'input' : 'messages';
    const variants = [['omitted', undefined], ['null', null], ['number', 42], ['object', {}]];
    const add = (label, streaming, input, accepted) => cases.push({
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
      for (const [label, content] of [...variants, ['boolean', false], ['empty array', []]]) {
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
    const nested = responses ? [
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
export function nativeGeminiControlCases({ geminiCell: cell }) {
  const contents = [{ role: 'user', parts: [{ text: 'Hello' }] }];
  const jsonSchema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
  const openApi = { type: 'OBJECT', properties: { answer: { type: 'STRING', nullable: true } }, propertyOrdering: ['answer'] };
  const safetySettings = [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' }];
  // A model the catalogue reviews as refusing penalties or logprobs is refused them before the call.
  const refuses = (control) => cell.refusedControls.includes(control);
  const penalties = { presencePenalty: 0.5, frequencyPenalty: -0.25 };
  const logprobs = { responseLogprobs: true, logprobs: 3 };
  const sampling = { temperature: 0.4, topP: 0.9, topK: 32, seed: 7, maxOutputTokens: 256,
    ...(refuses('penalties') ? {} : penalties), ...(refuses('logprobs') ? {} : logprobs) };
  const tools = [{ functionDeclarations: [{ name: 'weather' }, { name: 'time' }, { name: 'news' }] }];
  const image = { inlineData: { mimeType: 'image/png', data: 'AA==' }, mediaResolution: { level: 'MEDIA_RESOLUTION_HIGH' } };
  const sent = (fields, check) => ({ requests: [{ body }] }) => {
    for (const [key, value] of Object.entries(fields)) assert.deepEqual(body[key], value, key);
    check?.(body);
  };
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
  ].flatMap(([label, fields, streamed]) => [false, ...(streamed ? [true] : [])].map((stream) => ({
    name: `Gemini ${label} ${stream}`, cell, operation: `native.generate_content.${stream ? 'stream' : 'create'}`,
    input: { model: cell.model, contents, ...fields }, accepted: true, fixtures: [nativeFixture(cell, stream)],
    checkGateway: sent(fields),
  })));
  const refused = [
    ['fractional topK', { generationConfig: { topK: 2.5 } }],
    ['fractional seed', { generationConfig: { seed: 1.5 } }],
    ['logprobs without responseLogprobs', { generationConfig: { logprobs: 3 } }],
    ['both response schemas', { generationConfig: { responseMimeType: 'application/json', responseSchema: openApi, responseJsonSchema: jsonSchema } }],
    ['a response schema without a MIME type', { generationConfig: { responseJsonSchema: jsonSchema } }],
    ['repeated text modality', { generationConfig: { responseModalities: ['TEXT', 'TEXT'] } }],
    ['functions limited outside a forced call', { tools, toolConfig: { functionCallingConfig: { mode: 'AUTO', allowedFunctionNames: ['weather', 'time'] } } }],
  ].map(([label, fields]) => ({
    name: `Gemini refuses ${label}`, cell, operation: 'native.generate_content.create',
    input: { model: cell.model, contents, ...fields }, accepted: false, fixtures: [],
    checkGateway({ status }) { assert.equal(status, 400); },
  }));
  const modelRefused = [['penalties', penalties, '$.presencePenalty'], ['logprobs', logprobs, '$.logprobs']]
    .filter(([control]) => refuses(control)).map(([control, generationConfig, issuePath]) => ({
      name: `Gemini model refuses ${control}`, cell, operation: 'native.generate_content.create',
      input: { model: cell.model, contents, generationConfig }, accepted: false, fixtures: [], errorStatus: 422, issuePath,
    }));
  return [...accepted, ...refused, ...modelRefused];
}

/** Explicitly nullable native fields and malformed upstream metadata at the transport boundary. */
export function nativeGeminiMetadataCases({ geminiCell: cell }) {
  const operation = 'native.generate_content.create';
  const input = { model: cell.model, contents: [{ parts: [{ text: 'Hello' }] }] };
  const fixture = nativeFixture(cell, false);
  const candidate = fixture.json.candidates[0];
  const cases = [
    ['null function parameters', { parameters: null }, true],
    ['explicit null JSON Schema', { parametersJsonSchema: null }, false],
  ].map(([name, fields, accepted]) => ({
    name, cell, operation, input: { ...input, generationConfig: { maxOutputTokens: 512 }, tools: [{ functionDeclarations: [{ name: 'lookup', ...fields }] }] },
    accepted, fixtures: accepted ? [fixture] : [], ...(accepted ? {} : { errorStatus: 400 }),
  }));
  const parts = [{ text: 'Keep the answer short.' }];
  for (const role of ['user', 'arbitrary-role', null, 1]) {
    const accepted = typeof role === 'string';
    cases.push({
      name: `Gemini system instruction role ${JSON.stringify(role)}`, cell, operation,
      input: { ...input, systemInstruction: { role, parts } }, accepted, fixtures: accepted ? [fixture] : [],
      checkGateway({ requests, status }) {
        if (accepted) assert.deepEqual(requests[0].body.systemInstruction, { parts });
        else assert.equal(status, 400);
      },
    });
  }
  const samples = [
    ['absent finish reason, null identities and optional metadata', {
      responseId: null, modelVersion: null, promptFeedback: null, candidates: [{
        index: 0, content: candidate.content, safetyRatings: null, citationMetadata: null, finishMessage: null,
        groundingMetadata: null, urlContextMetadata: null, avgLogprobs: null, logprobsResult: null, tokenCount: null,
      }],
    }, true],
    ...[{ finishMessage: {} }, { avgLogprobs: '-0.2' }, { citationMetadata: [] }].map(fields =>
      ['invalid ' + Object.keys(fields)[0], { candidates: [{ ...candidate, ...fields }] }, false]),
    ...[null, { name: 'unknown' }, { message: 12 }].map(modelStatus =>
      ['invalid modelStatus ' + JSON.stringify(modelStatus), { modelStatus }, false]),
  ];
  return [...cases, ...samples.map(([name, fields, accepted]) => ({
    name, cell, operation, input, accepted, calls: 1, fixtures: [{ json: { ...fixture.json, ...fields } }],
    ...(accepted ? {} : { errorStatus: 502 }),
  }))];
}
