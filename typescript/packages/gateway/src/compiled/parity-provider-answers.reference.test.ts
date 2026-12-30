// What a client gets when a provider's answer isn't the documented one, for
// every client API on every provider protocol: members, stop reasons and
// events nobody has named yet, no usage, and a stream that fails or stops
// early. The caller gets the answer, or one error that blames the provider.
// It also gets every token count, and can send a tool call back as it likes.
// It is never told to run a tool without being given the call.
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { canonicalJson, CORPUS_ROOT } from '../../../sdk/src/parity.fixtures.js';
import { fixtureCredentials, nativeAuthority, prepareAuthorities, type Cell } from './parity/authority.fixtures.js';
import { FIXTURE_PROVIDER_KEY } from './parity/corpus.fixtures.js';
import { PARITY_OWNER_KEY } from './parity/gateway.fixtures.js';
import { ANSWER_DECISIONS, KNOWN_ANSWER_GAPS, SDK_ANSWER_GAPS, SDK_NEVER_ASKS, type AnswerGap } from './parity/provider-answer-gaps.fixtures.js';
import { isMembers, itemsOf, list, members, openAnswers, rewrite, setMembers, tokens, type Exchange, type Json, type Members, type Received } from './parity/provider-answers.fixtures.js';
import { EVERY_ITEM, opening as openingItem } from './parity/provider-items.fixtures.js';
import { CLIENTS } from './parity/request-matrix.fixtures.js';
import { nativeFixture, nativeRequest, nativeToolFixture } from './parity/upstream.fixtures.js';

await prepareAuthorities();
const data = nativeAuthority();
const cells: readonly Cell[] = [...data.cells, data.geminiCell];
const named = cells.map((cell) => ({ cell, title: `${cell.clientDialect} on ${cell.name}` }));
const TEXT = 'ready END';

const STOP = ['finish_reason', 'stop_reason', 'finishReason'];
const USAGE = ['usage', 'usageMetadata'];
const everywhere = (change: (members: Members) => Members) => (value: Json): Json => rewrite(value, change);
/** The members that hold what the model said. Everything inside them is part of it. */
const SAID: Readonly<Record<string, readonly string[]>> = {
  'openai.chat-completions': ['message', 'delta'],
  'openai.responses': ['output', 'item', 'part'],
  'anthropic.messages': ['content', 'content_block', 'delta'],
  'google.generate-content': ['content'],
};
/** Only what the provider sent holds this. The report names the member and the event, never their values. */
const VALUE = 'a value nobody has named';
/** A member nobody has named, added to every object of what the model said, or to every other one. */
function added(inside: boolean, dialect: string): (value: Json) => Json {
  const add = (value: Json, said: boolean): Json => {
    if (Array.isArray(value)) return value.map((item: Json) => add(item, said));
    if (!isMembers(value)) return value;
    // A Responses event names the item it adds to. Claude's last delta holds no content.
    const here = said || (dialect === 'openai.responses' && typeof value['item_id'] === 'string');
    const holds = value['type'] === 'message_delta' ? [] : SAID[dialect]!;
    return { ...Object.fromEntries(Object.entries(value).map(([name, member]) => [name, add(member, here || holds.includes(name))])), ...(here === inside ? { x_new_member: { added: VALUE } } : {}) };
  };
  return (value) => add(value, false);
}
const AROUND_WHAT_WAS_SAID = 'members nobody has named, around what the model said';
interface Unusual {
  readonly change: (value: Json) => Json;
  /** What a client that is sent it finds in its answer. */
  readonly sent?: string;
  /** What the report says of it. An answer without one loses nothing, or is a recorded decision. */
  readonly told?: string;
  /** Whether no client may be sent it, told or not. */
  readonly withheld?: true;
}
/**
 * Answers that still say the text, with something nobody has named or no
 * usage. The caller finds `sent` in what it gets, or `told` in the report.
 */
const answersOf = (dialect: string): Readonly<Record<string, Unusual>> => ({
  'members nobody has named, in what the model said': { change: added(true, dialect), sent: VALUE, told: 'unknown_members', withheld: true },
  [AROUND_WHAT_WAS_SAID]: { change: added(false, dialect), sent: VALUE, withheld: true },
  // Only a Chat message has a place for either, and nothing asked for them.
  'content no client can be sent': { change: everywhere((members) => (typeof members['content'] === 'string'
    ? { ...members, audio: { id: 'audio_1', data: 'c291bmQ=', transcript: VALUE, expires_at: 1 }, function_call: { name: 'lookup', arguments: '{}' } } : members)), sent: VALUE, told: 'content_omitted' },
  // It says whether the text is reasoning or the answer, which the member that holds the text says already.
  'a label on the text': { change: everywhere((members) => (dialect === 'openai.chat-completions' && typeof members['content'] === 'string' ? { ...members, channel: 'commentary' } : members)), sent: 'commentary', withheld: true },
  // Claude's own is refused, as its API rules it out. No other API states one.
  'a tool call the provider names but never sends': { change: everywhere(dialect === 'openai.chat-completions' ? setMembers(STOP, 'tool_calls') : (members) => members), told: 'stop_reason_replaced' },
  'a stop reason nobody has named': { change: everywhere(setMembers(STOP, 'new_reason')), sent: 'new_reason', told: 'stop_reason_replaced' },
  'an answer cut short for a reason nobody has named': { change: everywhere((members) => (members['object'] === 'response' && members['status'] === 'completed' ? { ...members, status: 'incomplete', incomplete_details: { reason: 'new_reason' } }
    : members['type'] === 'response.completed' ? { ...members, type: 'response.incomplete' } : members)), sent: 'new_reason', told: 'stop_reason_replaced' },
  'no usage': { change: everywhere(setMembers(USAGE, undefined)), told: 'usage_unknown' },
  'null usage': { change: everywhere(setMembers(USAGE, null)), told: 'usage_unknown' },
  'empty usage': { change: everywhere(setMembers(USAGE, {})), told: 'usage_unknown' },
});
/** The events of a stream, numbered in order where they are numbered at all. */
const numbered = (stream: string): string => { let position = 0; return stream.replace(/"sequence_number":\d+/gu, () => `"sequence_number":${position++}`); };

const FAILURE: Readonly<Record<string, string>> = {
  'openai.chat-completions': 'data: {"error":{"message":"busy","type":"server_error","code":503}}\n\n',
  'openai.responses': 'event: error\ndata: {"type":"error","sequence_number":90,"code":"server_error","message":"busy","param":null}\n\n',
  'anthropic.messages': 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n',
  'google.generate-content': 'data: {"error":{"code":503,"message":"busy","status":"UNAVAILABLE"}}\n\n',
};

/** Every answer sent below, by cell: what the Python and Rust SDKs replay. */
const replayed = new Map<string, Exchange[]>();
function open(cell: Cell, title: string): ReturnType<typeof openAnswers> {
  const opened = openAnswers(data, cell);
  const ask: typeof opened.ask = async (kind, ...sent) => {
    const received = await opened.ask(kind, ...sent);
    if (/tool_calls|tool_use/u.test(received.stop)) expect(JSON.stringify(received.parts), `${kind}: the call the client is told to run`).toMatch(/"tool_calls":\[\{|"type":"tool_use"/u);
    return received;
  };
  return { ...opened, ask, close: () => { replayed.set(title, [...replayed.get(title) ?? [], ...opened.exchanges]); return opened.close(); } };
}

/** Text around a tool call, as a provider may write it in one answer. */
const AROUND: Readonly<Record<string, Members>> = {
  'openai.responses': { output: [
    { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ready ', annotations: [] }] },
    { id: 'fc_1', type: 'function_call', status: 'completed', call_id: 'call_fixture', name: 'lookup', arguments: '{}' },
    { id: 'msg_2', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'END', annotations: [] }] }] },
  'anthropic.messages': { stop_reason: 'tool_use', content: [{ type: 'text', text: 'ready ' }, { type: 'tool_use', id: 'call_fixture', name: 'lookup', input: {} }, { type: 'text', text: 'END' }] },
  'google.generate-content': { candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'ready ' }, { functionCall: { id: 'call_fixture', name: 'lookup', args: {} } }, { text: 'END' }] } }] },
};

const SEALED = 'c2VhbGVk';
const event = (value: Members & { readonly type: string }): string => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;
/** What a provider may send before the text: the finished item, and the same one as it streams. */
const BEFORE: Readonly<Record<string, Readonly<Record<string, { readonly item: Members; readonly streamed: readonly (Members & { readonly type: string })[] }>>>> = {
  'openai.responses': Object.fromEntries([
    ['sealed reasoning', { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'A thought.' }], encrypted_content: SEALED }, { type: 'reasoning', id: 'rs_1', summary: [] }] as const,
    // The fields of a hosted call arrive once it has run.
    ['a hosted search', { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'ready' } }, { type: 'web_search_call', id: 'ws_1', status: 'in_progress' }] as const,
  ].map(([kind, item, begun]) => [kind, { item, streamed: [{ type: 'response.output_item.added', output_index: 0, item: begun }, { type: 'response.output_item.done', output_index: 0, item }] }])),
  'anthropic.messages': {
    'sealed reasoning': { item: { type: 'thinking', thinking: 'A thought.', signature: SEALED }, streamed: [
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'A thought.' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: SEALED } },
      { type: 'content_block_stop', index: 0 }] },
    'reasoning only the provider can read': { item: { type: 'redacted_thinking', data: SEALED }, streamed: [
      { type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: SEALED } }, { type: 'content_block_stop', index: 0 }] },
  },
};
/** An answer with `item` before its text. The events after it move along one. */
function withBefore(item: Members, streamed: readonly (Members & { readonly type: string })[], json: Json, frames: readonly string[]): { readonly body: string; readonly stream: string } {
  const add = (value: Json): Json => rewrite(value, (part) => {
    const place = ['output', 'content'].find((name) => list(part[name]).some((entry) => ['message', 'text'].includes(String(members(entry)['type']))));
    return { ...part, ...(place === undefined || part['type'] === 'message' && place === 'output' || members(list(part[place])[0])['type'] === 'output_text' ? {} : { [place]: [item, ...list(part[place])] }),
      ...Object.fromEntries(['output_index', 'index'].flatMap((name) => (typeof part[name] === 'number' ? [[name, part[name] + 1]] : []))) };
  });
  const later = frames.slice(1).map((record) => record.replace(/^data: (\{.*\})$/mu, (_line, data: string) => `data: ${JSON.stringify(add(JSON.parse(data) as Json))}`));
  let position = 0;
  return { body: JSON.stringify(add(json)), stream: [frames[0]!, ...streamed.map((part) => event(part['output_index'] === undefined ? part : { response_id: 'resp_fixture', ...part })), ...later].join('')
    .replace(/"sequence_number":\d+,?/gu, '').replace(/^data: \{"response_id"/gmu, () => `data: {"sequence_number":${++position},"response_id"`) };
}

const MEDIA_DATA = 'aW1hZ2U';
const MEDIA: Readonly<Record<string, Members>> = {
  'only an image': { inlineData: { mimeType: 'image/png', data: `${MEDIA_DATA}=` } },
  'only a file': { fileData: { mimeType: 'image/png', fileUri: `https://example.test/${MEDIA_DATA}` } },
};

/** What Gemini did with code of its own, before the text. Only its own API can ask for that. */
const CODE_RUN: readonly Members[] = [
  { executableCode: { language: 'PYTHON', code: 'print("ready")', id: 'code_1' }, thoughtSignature: SEALED },
  { codeExecutionResult: { outcome: 'OUTCOME_OK', output: 'ready\n', id: 'code_1' } },
];

const parameters = { type: 'object', properties: { key: { type: 'string' }, path: { type: 'string' }, all: { type: 'boolean', default: false } }, required: ['key', 'path'] };
/** The fixture tool, as the cell's client API declares it, with an argument that has a default. */
function toolsFor(cell: Cell): Json {
  if (cell.clientDialect === 'google.generate-content') return [{ functionDeclarations: [{ name: 'lookup', parametersJsonSchema: parameters }] }];
  const declared = nativeRequest(cell, false, true) as Members;
  return rewrite(declared['tools']!, (part) => Object.fromEntries(Object.entries(part).map(([name, member]) => [name, name === 'parameters' || name === 'input_schema' ? parameters : member])));
}

/** The provider answered badly: the caller's request was fine, and so was the gateway. */
const blamesProvider = (error: Members | undefined): boolean => /upstream|provider/u.test(JSON.stringify(error ?? {})) && error?.['type'] !== 'invalid_request_error';

const found: Record<AnswerGap, Map<string, string[]>> = { notServed: new Map(), notTold: new Map(), wrongBlame: new Map(), streamDiffers: new Map(), notTakenBack: new Map() };
const note = (gap: AnswerGap, kind: string, title: string): void => { found[gap].set(kind, [...new Set([...found[gap].get(kind) ?? [], title])]); };

describe.each(named)('$title', ({ cell, title }) => {
  test('gives the caller the answer, or one error that blames the provider', async () => {
    const { ask, close } = open(cell, title);
    try {
      const { json } = nativeFixture(cell, false, TEXT) as { readonly json: Json };
      const frames = (nativeFixture(cell, true, TEXT) as { readonly text: string }).text.split(/(?<=\n\n)/u);
      const inFrames = (change: (value: Json) => Json, of = frames): string => of.map((record) => record.replace(/^(?:event: .*\n)?data: (\{.*\})$/mu, (line, data: string) => {
        const changed = change(JSON.parse(data) as Json) as Members;
        return `${line.startsWith('event: ') ? `event: ${String(changed['type'])}\n` : ''}data: ${JSON.stringify(changed)}`;
      })).join('');
      const plain = { buffered: await ask('the documented answer', JSON.stringify(json), false), streamed: await ask('the documented answer', frames.join(''), true) };
      for (const received of Object.values(plain)) expect(received).toMatchObject({ status: 200, text: TEXT, errors: [], told: [] });
      expect(plain.streamed.stop, 'the documented answer, streamed and buffered').toBe(plain.buffered.stop);

      const served = (kind: string, received: Received): boolean => {
        if (received.errors.length === 0) {
          expect(received, kind).toMatchObject({ status: 200, text: TEXT });
          return true;
        }
        expect(received.errors.length, `${kind}: errors sent`).toBe(1);
        note('notServed', kind, title);
        if (!blamesProvider(received.errors[0])) note('wrongBlame', kind, title);
        return false;
      };
      const reaches = (kind: string, received: Received, { sent, told, withheld }: Omit<Unusual, 'change'>): void => {
        const read = sent !== undefined && JSON.stringify(received.parts).includes(sent);
        if (withheld) expect(read, `${kind}: may say what the operator pays`).toBe(false);
        if (told === undefined) return expect(received.told, `${kind}: ${ANSWER_DECISIONS[kind] ?? 'no decision says so'}`).toEqual([]);
        const silent = cell.clientDialect === 'google.generate-content' && received.parts.length > 1;
        if (!silent && !read && !received.told.includes(told)) note('notTold', kind, title);
      };
      for (const [kind, answer] of Object.entries(answersOf(cell.dialect))) {
        const changed = answer.change(json);
        if (JSON.stringify(changed) === JSON.stringify(json)) continue;
        const [buffered, streamed] = [await ask(kind, JSON.stringify(changed), false), await ask(kind, inFrames(answer.change), true)];
        const [whole, inParts] = [served(kind, buffered), served(kind, streamed)];
        if (whole !== inParts || buffered.stop !== streamed.stop) note('streamDiffers', kind, title);
        // Nothing can be taken back once the answer is here, so strict delivers and tells the same.
        const outcome = ({ status, text, stop, told }: Received) => ({ status, text, stop, told });
        expect(outcome(await ask(kind, JSON.stringify(changed), false, {}, { strict: true })), `${kind}, under strict`).toEqual(outcome(buffered));
        if (whole) reaches(kind, buffered, answer);
        if (inParts) reaches(kind, streamed, answer);
      }
      const unnamed = await ask('an event nobody has named', numbered([frames[0]!, `event: new.event\ndata: {"type":"new.event","note":"${VALUE}"${cell.dialect === 'openai.responses' ? ',"sequence_number":0' : ''}}\n\n`, ...frames.slice(1)].join('')), true);
      // Only Responses hands its own clients an event whole. Gemini names no events, so there it is a member around the answer.
      const whole = cell.dialect === 'openai.responses' && cell.clientDialect === cell.dialect;
      if (served('an event nobody has named', unnamed)) reaches(cell.dialect === 'google.generate-content' ? AROUND_WHAT_WAS_SAID : 'an event nobody has named', unnamed, {
        sent: VALUE, ...(cell.dialect === 'google.generate-content' ? {} : { told: 'unknown_events' }), ...(whole ? {} : { withheld: true as const }),
      });
      served('a comment', await ask('a comment', [frames[0]!, ': waiting\n\n', ...frames.slice(1)].join(''), true));

      const around = AROUND[cell.dialect];
      if (around !== undefined) served('text around a tool call', await ask('text around a tool call', JSON.stringify({ ...members(json), ...around }), false, { tools: toolsFor(cell) }));

      // Bytes only the provider can read back arrive, or the caller is told they don't.
      for (const [kind, { item, streamed }] of Object.entries(BEFORE[cell.dialect] ?? {})) {
        const { body, stream } = withBefore(item, streamed, json, frames);
        for (const received of [await ask(kind, body, false), await ask(kind, stream, true)]) {
          if (served(kind, received) && JSON.stringify(item).includes(SEALED) && !JSON.stringify(received.parts).includes(SEALED)) expect(received.report, kind).toMatch(/_omitted/u);
        }
      }

      // An answer the client API has no way to say is an error, not an empty success.
      if (cell.dialect === 'google.generate-content') {
        for (const [kind, part] of Object.entries(MEDIA)) {
          const answer = JSON.stringify({ ...members(json), candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [part] } }] });
          for (const { parts, errors } of [await ask(kind, answer, false), await ask(kind, `data: ${answer}\n\n`, true)]) {
            if (errors.length === 0) expect(JSON.stringify(parts), kind).toContain(MEDIA_DATA);
            else if (!blamesProvider(errors[0])) note('wrongBlame', kind, title);
          }
        }
      }

      if (cell.clientDialect === 'google.generate-content') {
        const answer = JSON.stringify({ ...members(json), candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [...CODE_RUN, { text: TEXT }] } }] });
        for (const streamed of [false, true]) {
          const received = await ask('a code run', streamed ? `data: ${answer}\n\n` : answer, streamed, { tools: [{ codeExecution: {} }] });
          expect(received).toMatchObject({ status: 200, text: TEXT, errors: [], told: [] });
          const parts = received.parts.flatMap((part) => list(members(members(list(part['candidates'])[0])['content'])['parts']));
          expect(parts.filter((part) => members(part)['text'] === undefined), 'the code and what it printed').toEqual(CODE_RUN);
        }
      }

      const failure = FAILURE[cell.dialect]!;
      const said = frames.findIndex((record) => record.includes(TEXT)) + 1;
      const opening = inFrames(everywhere(setMembers([...STOP, ...USAGE.filter(() => cell.dialect === 'google.generate-content')], undefined)), frames.slice(0, said));
      const failed = await ask('only a failure', failure, true);
      expect(failed.status, 'a stream that only fails is answered with an error status').toBeGreaterThanOrEqual(500);
      expect(blamesProvider(failed.errors[0]), JSON.stringify(failed.errors)).toBe(true);
      for (const [kind, stream] of Object.entries({ 'a failure midway': opening + failure, 'a stream cut short': opening })) {
        const { errors, stop } = await ask(kind, stream, true);
        expect([errors.length, stop], `${kind}: one error, and no stop reason that says the answer is whole`).toEqual([1, '']);
        if (!blamesProvider(errors[0])) note('wrongBlame', kind, title);
      }

      // Only Responses has a failed response of its own. Elsewhere it is an error, not an empty success.
      if (cell.dialect === 'openai.responses') {
        const response = { ...members(json), status: 'failed', error: { code: 'server_error', message: 'busy' }, output: [], usage: null };
        const ends = event({ type: 'response.failed', sequence_number: 90, response });
        for (const received of [await ask('a failed response', JSON.stringify(response), false), await ask('a failed response', opening + ends, true)]) {
          expect([received.errors.length, received.stop], 'a failed response: one error, and no stop reason').toEqual([1, '']);
          if (!blamesProvider(received.errors[0])) note('wrongBlame', 'a failed response', title);
        }
      }
    } finally {
      await close();
    }
  });
});

describe.each(named.filter(({ cell }) => cell.dialect === 'openai.responses'))('$title', ({ cell, title }) => {
  test('gives the caller every item as the provider sent it, or an error', async () => {
    const { ask, close } = open(cell, title);
    try {
      const { json } = nativeFixture(cell, false, TEXT) as { readonly json: Json };
      const frames = (nativeFixture(cell, true, TEXT) as { readonly text: string }).text.split(/(?<=\n\n)/u);
      const send = async (kind: string, items: readonly Members[]) => {
        const { body, stream } = items.toReversed().reduce<{ readonly body: string; readonly stream: string }>((sent, item) => withBefore(item, [
          { type: 'response.output_item.added', output_index: 0, item: openingItem(item) }, { type: 'response.output_item.done', output_index: 0, item },
        ], JSON.parse(sent.body) as Json, sent.stream.split(/(?<=\n\n)/u)), { body: JSON.stringify(json), stream: frames.join('') });
        return [await ask(kind, body, false, {}, { items: true }), await ask(kind, stream, true, {}, { items: true })];
      };
      if (cell.clientDialect !== 'openai.responses') {
        // A search is told of in the text and its citations. No other client API has a place for the rest, and the request asked for none of it.
        for (const item of EVERY_ITEM.filter(({ type }) => type !== 'web_search_call')) {
          const kind = `an item: ${String(item['type'])}`;
          for (const { errors } of await send(kind, [item])) {
            expect(errors.length, JSON.stringify(item)).toBe(1);
            if (!blamesProvider(errors[0])) note('wrongBlame', kind, title);
          }
        }
        return;
      }
      for (const received of await send('every kind of item', EVERY_ITEM)) {
        expect(received).toMatchObject({ status: 200, text: TEXT, errors: [] });
        expect(itemsOf(received.parts).slice(0, EVERY_ITEM.length)).toEqual(EVERY_ITEM);
      }
    } finally {
      await close();
    }
  });
});

/** What each provider may run on its own side, before the text. A request that enables none of it asked for none of it. */
const RAN: Readonly<Record<string, Readonly<Record<string, readonly Members[]>>>> = {
  'google.generate-content': {
    'a code run nobody asked for': CODE_RUN,
    'a server-side search nobody asked for': [
      { toolCall: { toolType: 'GOOGLE_SEARCH_WEB', id: 'search_1', args: { queries: ['ready'] } }, thoughtSignature: SEALED },
      { toolResponse: { toolType: 'GOOGLE_SEARCH_WEB', id: 'search_1', response: {} } },
    ],
    'a server-side tool nobody has named': [{ toolCall: { toolType: 'NEW_TOOL', id: 'new_1', args: {} } }],
  },
  'anthropic.messages': {
    'a code run nobody asked for': [
      { type: 'server_tool_use', id: 'srvtoolu_1', name: 'code_execution', input: { code: 'print("ready")' } },
      { type: 'code_execution_tool_result', tool_use_id: 'srvtoolu_1', content: { type: 'code_execution_result', stdout: 'ready\n', stderr: '', return_code: 0, content: [] } },
    ],
  },
};
describe.each(named.filter(({ cell }) => RAN[cell.dialect] !== undefined))('$title', ({ cell, title }) => {
  test('blames the provider for a tool run nobody asked for that the client API has no place for', async () => {
    const { ask, close } = open(cell, title);
    // A Messages caller has no way to ask for Claude's code execution here, so it is never sent one.
    const holds = cell.clientDialect === cell.dialect && cell.dialect !== 'anthropic.messages';
    try {
      const { json } = nativeFixture(cell, false, TEXT) as { readonly json: Json };
      const frames = (nativeFixture(cell, true, TEXT) as { readonly text: string }).text.split(/(?<=\n\n)/u);
      for (const [kind, items] of Object.entries(RAN[cell.dialect]!)) {
        const google = JSON.stringify({ ...members(json), candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [...items, { text: TEXT }] } }] });
        const { body, stream } = cell.dialect === 'google.generate-content' ? { body: google, stream: `data: ${google}\n\n` }
          : items.toReversed().reduce<{ readonly body: string; readonly stream: string }>((sent, item) => withBefore(item, [
            { type: 'content_block_start', index: 0, content_block: item }, { type: 'content_block_stop', index: 0 },
          ], JSON.parse(sent.body) as Json, sent.stream.split(/(?<=\n\n)/u)), { body: JSON.stringify(json), stream: frames.join('') });
        const [buffered, streamed] = [await ask(kind, body, false), await ask(kind, stream, true)];
        const received = [buffered, streamed];
        // The run may also come once the client has been sent some of the text.
        if (cell.dialect === 'google.generate-content') {
          const chunk = (parts: readonly Json[], ends: Members = {}): string => `data: ${JSON.stringify({ ...members(json), candidates: [{ index: 0, content: { role: 'model', parts }, ...ends }] })}\n\n`;
          received.push(await ask(kind, chunk([{ text: TEXT }]) + chunk(items, { finishReason: 'STOP' }), true));
        }
        for (const { errors, text, stop } of received) {
          if (holds) expect({ errors, text }, kind).toEqual({ errors: [], text: TEXT });
          else {
            expect([errors.length, stop], `${kind}: one error, and no stop reason that says the answer is whole`).toEqual([1, '']);
            expect(errors[0], kind).toMatchObject({ message: 'upstream returned an invalid response' });
            expect(blamesProvider(errors[0]), `${kind}: ${JSON.stringify(errors)}`).toBe(true);
          }
        }
        if (!holds) expect(buffered.status, kind).toBe(502);
      }
    } finally {
      await close();
    }
  });
});

/** One turn's tokens, each kind counted once: read from the cache, written to it, and thought. */
const COUNTED: Readonly<Record<string, Members>> = {
  'openai.chat-completions': { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50, prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 5 }, completion_tokens_details: { reasoning_tokens: 7 } },
  'openai.responses': { input_tokens: 30, output_tokens: 20, total_tokens: 50, input_tokens_details: { cached_tokens: 10, cache_write_tokens: 5 }, output_tokens_details: { reasoning_tokens: 7 } },
  'anthropic.messages': { input_tokens: 15, cache_read_input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: 20, output_tokens_details: { thinking_tokens: 7 } },
  'google.generate-content': { promptTokenCount: 30, cachedContentTokenCount: 10, candidatesTokenCount: 13, thoughtsTokenCount: 7, totalTokenCount: 50 },
};

/** How a caller may write a tool call's arguments when it sends the call back. */
const WRITTEN: Readonly<Record<string, (args: Members) => Members>> = {
  'arguments as they came': (args) => args,
  'arguments in another order': (args) => Object.fromEntries(Object.entries(args).toReversed()),
  "arguments with the schema's default filled in": (args) => ({ ...args, all: false }),
};
/** The history a caller sends back after a tool call: what it got, with the arguments as `rewritten`, and the result. */
function sendBack(clientDialect: string, { parts: [answer = {}] }: Received, rewritten: (args: Members) => Members): Members {
  const again = (value: Json): Json => rewrite(value, (part) => Object.fromEntries(Object.entries(part).map(([name, member]) => [name,
    name === 'arguments' && typeof member === 'string' ? JSON.stringify(rewritten(JSON.parse(member) as Members)) : (name === 'input' || name === 'args') && isMembers(member) ? rewritten(member) : member])));
  const { messages, input, contents } = CLIENTS[clientDialect]!.base as Readonly<Record<string, readonly Json[]>>;
  switch (clientDialect) {
    case 'openai.chat-completions': return { messages: [...messages!, again(members(list(answer['choices'])[0])['message']!), { role: 'tool', tool_call_id: 'call_fixture', content: 'found it' }] };
    case 'openai.responses': return { input: [...input!, ...list(answer['output']).map(again), { type: 'function_call_output', call_id: 'call_fixture', output: 'found it' }] };
    case 'anthropic.messages': return { messages: [...messages!, { role: 'assistant', content: again(answer['content']!) },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_fixture', content: 'found it', is_error: false }] }] };
    default: return { contents: [...contents!, again(members(list(answer['candidates'])[0])['content']!),
      { role: 'user', parts: [{ functionResponse: { id: 'call_fixture', name: 'lookup', response: { output: 'found it' } } }] }] };
  }
}
describe.each(named)('$title', ({ cell, title }) => {
  test('counts every kind of token once, buffered and streamed', async () => {
    const { ask, close } = open(cell, title);
    try {
      const counted = COUNTED[cell.dialect]!;
      const { json } = nativeFixture(cell, false, TEXT) as { readonly json: Json };
      const stream = (nativeFixture(cell, true, TEXT) as { readonly text: string }).text.split(/(?<=\n\n)/u);
      const count = (value: Json): Json => rewrite(value, (part) => (isMembers(part['usage']) ? { ...part, usage: { ...counted, ...(part['type'] === 'message' && part['stop_reason'] === null ? { output_tokens: 0, output_tokens_details: { thinking_tokens: 0 } } : {}) } }
        : isMembers(part['usageMetadata']) ? { ...part, usageMetadata: counted } : part));
      const expected = { cached: 10, written: cell.dialect === 'google.generate-content' ? 0 : 5, thought: 7, input: 30, output: 20 };
      const asked = cell.clientDialect === 'openai.chat-completions' ? { stream_options: { include_usage: true } } : {};
      const buffered = await ask('every kind of token', JSON.stringify(count(json)), false);
      const streamed = await ask('every kind of token', stream.map((record) => record.replace(/^data: (\{.*\})$/mu, (_line, event: string) => `data: ${JSON.stringify(count(JSON.parse(event) as Json))}`)).join(''), true, asked);
      expect({ buffered: tokens(buffered.parts), streamed: tokens(streamed.parts) }).toEqual({ buffered: expected, streamed: expected });
      // Claude reports the input first, which is where its clients read it.
      if (cell.clientDialect === 'anthropic.messages' && cell.dialect === 'anthropic.messages') expect(tokens(streamed.parts.slice(0, 1))).toMatchObject({ input: 30, cached: 10, written: 5 });
      if (cell.dialect !== 'anthropic.messages') return;
      // The output isn't known when a stream starts, so its counts are judged once the last of them is in.
      const { output_tokens, output_tokens_details, ...read } = counted;
      const wrote = { output_tokens, output_tokens_details } as Members;
      const parts = (kind: string, start: Members, end: Members) => ask(kind, stream.map((record) => record.replace(/^data: (\{.*\})$/mu, (_line, event: string) => `data: ${JSON.stringify(rewrite(JSON.parse(event) as Json, (part) =>
        (isMembers(part['usage']) ? { ...part, usage: part['type'] === 'message' ? start : end } : part)))}`)).join(''), true, asked);
      const split = await parts('the input counted as a stream starts and the output as it ends', read, wrote);
      expect([split.text, tokens(split.parts)]).toEqual([TEXT, expected]);
      for (const [kind, start, end] of [['a stream that never counts its output', read, read], ['a stream that never counts its input', wrote, wrote]] as const) {
        const half = await parts(kind, start, end);
        expect([half.errors.length, half.stop], `${kind}: one error, and no stop reason that says the answer is whole`).toEqual([1, '']);
        if (!blamesProvider(half.errors[0])) note('wrongBlame', kind, title);
      }
    } finally {
      await close();
    }
  });

  test('takes back a tool call it gave the caller, however the caller writes its arguments', async () => {
    const { ask, sent, close } = open(cell, title);
    try {
      const tools = toolsFor(cell);
      const called = await ask('a tool call', JSON.stringify((nativeToolFixture(cell, false, '{"key":"a","path":"b"}') as { readonly json: Json }).json), false, { tools });
      expect(called).toMatchObject({ status: 200, errors: [] });
      for (const [kind, rewritten] of Object.entries(WRITTEN)) {
        const answered = await ask(kind, JSON.stringify((nativeFixture(cell, false, TEXT) as { readonly json: Json }).json), false, { tools, ...sendBack(cell.clientDialect, called, rewritten) });
        if (answered.status >= 400) note('notTakenBack', kind, title);
        else {
          expect(answered).toMatchObject({ text: TEXT, errors: [] });
          expect(sent()).toContain('found it');
        }
      }
    } finally {
      await close();
    }
  });
});

/** What each client sends back of an answer, before its next question. */
function answered(clientDialect: string, { parts: [answer = {}] }: Received): Members {
  const { messages, input, contents } = CLIENTS[clientDialect]!.base as Readonly<Record<string, readonly Json[]>>;
  switch (clientDialect) {
    case 'openai.chat-completions': return { messages: [...messages!, members(list(answer['choices'])[0])['message']!, ...messages!] };
    case 'openai.responses': return { input: [...input!, ...list(answer['output']), ...input!] };
    case 'anthropic.messages': return { messages: [...messages!, { role: 'assistant', content: answer['content']! }, ...messages!] };
    default: return { contents: [...contents!, members(list(answer['candidates'])[0])['content']!, ...contents!] };
  }
}
describe.each(named)('$title', ({ cell, title }) => {
  test('takes back every kind of answer it gave the caller', async () => {
    const { ask, sent, close } = open(cell, title);
    try {
      const { json } = nativeFixture(cell, false, TEXT) as { readonly json: Json };
      const frames = (nativeFixture(cell, true, TEXT) as { readonly text: string }).text.split(/(?<=\n\n)/u);
      const codeRun = JSON.stringify({ ...members(json), candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [...CODE_RUN, { text: TEXT }] } }] });
      for (const [kind, body, fields] of [
        ['the documented answer', JSON.stringify(json), {}],
        ...Object.entries(BEFORE[cell.dialect] ?? {}).map(([kind, { item, streamed }]) => [kind, withBefore(item, streamed, json, frames).body, {}] as const),
        ...(cell.clientDialect === 'google.generate-content' ? [['a code run', codeRun, { tools: [{ codeExecution: {} }] }] as const] : []),
      ] as const) {
        const got = await ask(kind, body, false, fields);
        expect(got, kind).toMatchObject({ status: 200, errors: [] });
        const next = await ask(`${kind}, sent back`, JSON.stringify(json), false, { ...fields, ...answered(cell.clientDialect, got) });
        if (next.status >= 400) note('notTakenBack', kind, title);
        // What only the provider can read goes back to it, if the caller was given it.
        else {
          expect(sent(), kind).toContain(TEXT);
          if (JSON.stringify(got.parts).includes(SEALED) && !sent().includes(SEALED)) expect(next.report, kind).toMatch(/_dropped/u);
        }
      }
    } finally {
      await close();
    }
  });
});

test('breaks a promise only where the ledger says so', () => {
  const ledger = Object.fromEntries(Object.entries(found).map(([gap, kinds]) => [gap, Object.fromEntries([...kinds].map(([kind, where]) => [kind, where.join(', ')]))]));
  // Fix a gap that appears here. Remove a row whose gap no longer does.
  expect(ledger).toEqual(KNOWN_ANSWER_GAPS);
});

/** A tool ID the gateway made up: only the gateway that did can take it back. */
const MADE_UP = /tokedex_public_tool_/u;
/** Gives the item IDs each answer mints the same ones in every run. */
function withSettledIds<Row>(row: Row): Row {
  const settled = new Map<string, string>();
  return JSON.parse(JSON.stringify(row).replaceAll(/(?<=(?:call|msg|rs|rs_tokedex)_)[0-9a-f]{32}/gu, (id) => {
    if (!settled.has(id)) settled.set(id, String(settled.size + 1).padStart(32, '0'));
    return settled.get(id)!;
  })) as Row;
}

test('the Python and Rust SDKs replay the same answers', async () => {
  const gaps = new Set(Object.entries(SDK_ANSWER_GAPS).flatMap(([language, kinds]) => Object.entries(kinds).flatMap(([kind, where]) => where.split(', ').map((title) => `${language}: ${kind}: ${title}`))));
  const unused = new Set([...gaps, ...Object.keys(SDK_NEVER_ASKS)]);
  const files = Object.fromEntries([...replayed].map(([title, exchanges]) => {
    const { cell } = named.find((entry) => entry.title === title)!;
    const { operation, base } = CLIENTS[cell.clientDialect]!;
    const rows = exchanges.filter(({ fields }) => !MADE_UP.test(JSON.stringify(fields))).map((row) => {
      const differs = Object.keys(SDK_ANSWER_GAPS).filter((language) => [title, `${title} ${row.streamed ? 'streamed' : 'buffered'}`].some((where) => {
        unused.delete(`${language}: ${row.kind}: ${where}`);
        return gaps.has(`${language}: ${row.kind}: ${where}`);
      }));
      const neverAsks = SDK_NEVER_ASKS[row.kind];
      if (neverAsks !== undefined) {
        unused.delete(row.kind);
        expect(ANSWER_DECISIONS, 'an answer an SDK never asks for is a decision').toHaveProperty([row.kind.replace(', sent back', '')]);
      }
      return { ...withSettledIds(row), ...(differs.length === 0 ? {} : { differs }), ...(neverAsks === undefined ? {} : { neverAsks }) };
    });
    return [title, { operation, model: cell.model, base, rows }];
  }));
  expect([...unused], 'each SDK gap and decision names an answer').toEqual([]);
  await expect(canonicalJson({ schemaVersion: 'parity-provider-answers.v1', authority: 'native', ownerKey: PARITY_OWNER_KEY, credentials: fixtureCredentials(data.authority, FIXTURE_PROVIDER_KEY), cells: files })).toMatchFileSnapshot(join(CORPUS_ROOT, 'provider-answers.v1.json'));
});

afterAll(() => replayed.clear());
