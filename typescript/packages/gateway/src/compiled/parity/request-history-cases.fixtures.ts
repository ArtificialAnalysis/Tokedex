// Parity cases: the gateway reference driver
// evaluates these against the installed catalogue and writes each entry to
// conformance/parity/cases as language-neutral JSON.
import { nativeFixture, nativeResources, nativeToolFixture } from './upstream.fixtures.js';
import type { NativeData } from './authority.fixtures.js';

/** Compare the gateway's admission and the actual provider payload for replayed conversation turns. */
export function nativeRequestHistoryCases({ cells }: NativeData): any[] {
  const chat = 'openai.chat-completions', responses = 'openai.responses', messages = 'anthropic.messages';
  const user = (content: any) => ({ role: 'user', content });
  const history = (turn: any) => [user('Hello'), turn, user('Again')];
  const url = 'https://example.test/input.png';
  const partPath = '$.input[1].content[0]';
  const cases: any[] = [];
  function add(client: any, upstream: any, label: any, fields: any, issuePath?: any) {
    const cell = cells.find((entry: any) => entry.name === upstream && entry.clientDialect === client);
    const entry: any = {
      name: `${client} on ${upstream}: ${label}`, cell, operation: `native.${nativeResources[client]}.create`,
      input: { model: cell.model, ...fields }, accepted: !issuePath, fixtures: issuePath ? [] : [nativeFixture(cell, false)],
      ...(issuePath ? { errorStatus: 422, issuePath } : {}),
    };
    cases.push(entry);
    return entry;
  }
  /** Best effort sends what this provider has a place for. Strict refuses the rest. */
  function addPartly(client: any, upstream: any, label: any, fields: any, issuePath?: any) {
    add(client, upstream, label, fields);
    if (issuePath === undefined) return;
    Object.assign(add(client, upstream, `${label} under strict`, fields, issuePath), { fidelity: 'strict', nativeHeaders: { 'x-tokedex-fidelity-policy': 'strict' } });
  }
  for (const upstream of ['chat', 'responses', 'messages', 'google']) {
    for (const [label, fields] of <any[]>[
      ['standalone refusal', { content: null, refusal: 'Nope' }],
      ['refusal content parts', { content: [{ type: 'refusal', refusal: 'No' }, { type: 'refusal', refusal: 'pe' }] }],
    ]) {
      addPartly(chat, upstream, label, { messages: history({ role: 'assistant', ...fields }) },
        ['messages', 'google'].includes(upstream) ? partPath : undefined);
    }
    add(chat, upstream, 'named assistant history', { messages: [
      { role: 'system', name: 'manager', content: 'Intro' }, ...history({ role: 'assistant', name: 'writer', content: 'Okay' }),
    ] });
    add(chat, upstream, 'unsigned reasoning echo', { messages: history({
      role: 'assistant', content: 'Okay', reasoning_content: 'I checked.',
    }) });
    const annotation = { type: 'url_citation', start_index: 0, end_index: 3, url: 'https://example.test', title: 'Example' };
    addPartly(responses, upstream, 'replayed URL citation', { input: history({
      type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'yes', annotations: [annotation] }],
    }) }, upstream === 'responses' ? undefined : upstream === 'messages' ? partPath + '.annotations' : partPath);
    if (upstream !== 'messages') {
      add(messages, upstream, 'document context before its document', { max_tokens: 128, messages: [user([
        { type: 'document', title: 'excerpt', context: 'read this first', source: { type: 'text', media_type: 'text/plain', data: 'the document' } },
        { type: 'text', text: 'What does it say?' },
      ])] });
    }
  }
  add(chat, 'chat', 'empty standalone refusal', { messages: history({ role: 'assistant', content: null, refusal: '' }) });
  for (const [label, index] of [['matching', 0], ['conflicting', 1]] as const) {
    add(chat, 'responses', `${label} streamed function call index in history`, { messages: [
      user('Look up a value.'),
      { role: 'assistant', tool_calls: [{ id: 'call_fixture', type: 'function', index, function: { name: 'lookup', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_fixture', content: 'value' },
    ] }, index === 0 ? undefined : '$.messages');
  }
  const input = [user('Hello'), { type: 'custom_tool_call', id: 'ctc_fixture', call_id: 'custom-1', name: 'patch', input: 'one two' },
    { type: 'custom_tool_call_output', call_id: 'custom-1', output: 'done' }];
  add(responses, 'messages', 'custom tool history without a current declaration', { input });
  add(responses, 'messages', 'cache placement across adjacent user and custom result blocks', {
    input: [input[0], input[1], user('Background'), input[2], user('Latest')],
  });
  const strict = add(responses, 'messages', 'strict custom tool history', { input }, '$.input[1]');
  strict.nativeHeaders = { 'x-tokedex-fidelity-policy': 'strict' };
  strict.fidelity = 'strict';
  const instructions = { input: [input[0]], instructions: input.slice(1) };
  add(responses, 'messages', 'custom tool history in instructions', instructions);
  add(responses, 'messages', 'best effort custom tool history in instructions', instructions).nativeHeaders = { 'x-tokedex-fidelity-policy': 'best_effort' };
  add(responses, 'chat', 'custom tool history in instructions', instructions);
  const strictInstructions = add(responses, 'messages', 'strict custom tool history in instructions', instructions, '$.instructions[0]');
  strictInstructions.nativeHeaders = { 'x-tokedex-fidelity-policy': 'strict' };
  strictInstructions.fidelity = 'strict';
  const reused = [{ ...input[1], name: 'lookup' }, input[2]];
  const lookup = { tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' } } } }] };
  add(responses, 'chat', 'function named like an earlier custom tool', { ...lookup, input: [input[0], ...reused] }, '$.input');
  add(responses, 'chat', 'function named like an earlier custom tool in instructions', { ...lookup, input: [input[0]], instructions: reused }, '$.input');
  for (const upstream of ['messages', 'google']) {
    const entry = add(responses, upstream, 'function named like an earlier custom tool', { ...lookup, input: [input[0], ...reused, user('Again')] });
    entry.fixtures = [nativeToolFixture(entry.cell, false)];
  }
  for (const [label, metadata] of <any[]>[['direct', { caller: { type: 'direct' }, toolset_name: null }],
    ['programmatic', { caller: { type: 'code_execution_20250825', tool_id: 'srv_fixture' } }], ['named toolset', { toolset_name: 'fixture' }]]) {
    const entry = add(messages, 'messages', label + ' tool use', {
      max_tokens: 128, messages: [user('Hello'), { role: 'assistant', content: [
        { type: 'tool_use', id: 'call_fixture', name: 'patch', input: {}, ...metadata },
      ] }, user([{ type: 'tool_result', tool_use_id: 'call_fixture', content: 'done' }])],
    });
    if (label !== 'direct') Object.assign(entry, { accepted: false, errorStatus: 400, fixtures: [],
      messagePath: '$.messages[1].content[0].' + (label === 'programmatic' ? 'caller.tool_id' : 'toolset_name') });
  }
  add(chat, 'google', 'URL image without an explicit MIME type', { messages: [user([{ type: 'image_url', image_url: { url, detail: 'low' } }])] });
  add(responses, 'google', 'URL image without an explicit MIME type', { input: [user([{ type: 'input_image', image_url: url, detail: 'low' }])] });
  const replay = add(responses, 'google', 'reasoning summary without encrypted state', {
    input: history({ type: 'reasoning', id: 'rs_fixture', summary: [{ type: 'summary_text', text: 'detail' }] }),
  });
  replay.fixtures[0].json.candidates[0].content.parts.unshift({ text: 'a thought', thought: true });
  // The reviewed omission is unavailable under strict.
  replay.nativeHeaders = { 'x-tokedex-fidelity-policy': 'best_effort' };
  const exact = add(responses, 'google', 'reasoning summary without encrypted state under strict', {
    input: history({ type: 'reasoning', id: 'rs_fixture', summary: [{ type: 'summary_text', text: 'detail' }] }),
  }, '$.input[1].providerState');
  exact.nativeHeaders = { 'x-tokedex-fidelity-policy': 'strict' };
  exact.fidelity = 'strict';
  const owned = add(responses, 'google', 'router-owned reasoning summary without provider state', {
    input: history({ type: 'reasoning', id: 'rs_tokedex_0123456789abcdef0123456789abcdef', summary: [{ type: 'summary_text', text: 'detail' }] }),
  });
  owned.fixtures[0].json.candidates[0].content.parts.unshift({ text: 'a thought', thought: true });
  owned.nativeHeaders = { 'x-tokedex-fidelity-policy': 'best_effort' };
  return cases;
}
