// Opens one gateway cell and answers it with any provider body or stream.
import { createCompiledGatewayApp } from '../app.js';
import { fixtureCredentials, type Cell, type NativeData } from './authority.fixtures.js';
import { PARITY_API_KEY, parityGatewayDeps } from './gateway.fixtures.js';
import { CLIENTS } from './request-matrix.fixtures.js';

export type Json = null | boolean | number | string | readonly Json[] | { readonly [name: string]: Json };
export type Members = Readonly<Record<string, Json>>;

export const isMembers = (value: Json | undefined): value is Members => typeof value === 'object' && value !== null && !Array.isArray(value);
/** `value` with every object in it passed through `change`. */
export const rewrite = (value: Json, change: (members: Members) => Members): Json => (Array.isArray(value) ? value.map((item: Json) => rewrite(item, change))
  : isMembers(value) ? change(Object.fromEntries(Object.entries(value).map(([name, member]) => [name, rewrite(member, change)]))) : value);
export const setMembers = (names: readonly string[], to: Json | undefined) => (members: Members): Members => Object.fromEntries(Object.entries(members)
  .flatMap(([name, member]) => (!names.includes(name) || member === null ? [[name, member]] : to === undefined ? [] : [[name, to]])));

/** What the caller got, in the same terms for every client API. */
export interface Received {
  readonly status: number; readonly text: string; readonly stop: string; readonly errors: readonly Members[];
  /** The JSON bodies or stream events, as sent. */
  readonly parts: readonly Members[];
  /** What Tokedex says it changed or left out, from the header or the stream. */
  readonly report: string;
  /** What that report says of an answer with something nobody has named, or without its usage. */
  readonly told: readonly string[];
}

export const members = (value: Json | undefined): Members => (isMembers(value) ? value : {});
export const list = (value: Json | undefined): readonly Json[] => (Array.isArray(value) ? value as readonly Json[] : []);
const text = (value: Json | undefined): string => (typeof value === 'string' ? value : '');

/** The text, stop reason and errors in one buffered body or stream event, whichever client API it is for. */
function read(part: Members): Pick<Received, 'text' | 'stop' | 'errors'> {
  const type = text(part['type']);
  if (type === 'error' || type === 'response.failed' || isMembers(part['error'])) {
    return { text: '', stop: '', errors: [isMembers(part['error']) ? part['error'] : type === 'error' ? part : members(members(part['response'])['error'])] };
  }
  const [choice, candidate, delta] = [members(list(part['choices'])[0]), members(list(part['candidates'])[0]), members(part['delta'])];
  const response = part['object'] === 'response' ? part : type === 'response.completed' || type === 'response.incomplete' ? members(part['response']) : {};
  const blocks = [...list(part['content']), ...list(members(candidate['content'])['parts']), ...(part['object'] === 'response' ? list(part['output']).map(members).flatMap((item) => (item['type'] === 'message' ? list(item['content']) : [])) : [])];
  return {
    text: [members(choice['message'])['content'], members(choice['delta'])['content'], delta['text'], type === 'response.output_text.delta' ? part['delta'] : '', ...blocks.map((block) => members(block)['text'])].map(text).join(''),
    stop: [choice['finish_reason'], candidate['finishReason'], part['stop_reason'], delta['stop_reason'], response['status']].map(text).join(''),
    errors: [],
  };
}

const number = (value: Json | undefined): number => (typeof value === 'number' ? value : 0);
/** The last usage a caller got, in the same terms for every client API. Empty without one: an unknown count is not 0. */
export function tokens(parts: readonly Members[]): Readonly<Record<string, number>> {
  const usages = parts.map((part) => [part['usage'], part['usageMetadata'], members(part['response'])['usage'], members(part['message'])['usage']].find(isMembers)).filter(isMembers);
  if (usages.length === 0) return {};
  const usage: Members = Object.assign({}, ...usages);
  const [input, output] = [members(usage['prompt_tokens_details'] ?? usage['input_tokens_details']), members(usage['completion_tokens_details'] ?? usage['output_tokens_details'])];
  const cached = number(input['cached_tokens'] ?? usage['cache_read_input_tokens'] ?? usage['cachedContentTokenCount']);
  const written = number(input['cache_write_tokens'] ?? usage['cache_creation_input_tokens']);
  const thought = number(output['reasoning_tokens'] ?? output['thinking_tokens'] ?? usage['thoughtsTokenCount']);
  return { cached, written, thought,
    input: number(usage['prompt_tokens'] ?? usage['input_tokens'] ?? usage['promptTokenCount']) + (usage['cache_read_input_tokens'] === undefined ? 0 : cached + written),
    output: number(usage['completion_tokens'] ?? usage['output_tokens'] ?? usage['candidatesTokenCount']) + (usage['candidatesTokenCount'] === undefined ? 0 : thought) };
}

/** The items in a whole Responses answer, or in the one a stream ends with. */
export const itemsOf = (parts: readonly Members[]): readonly Members[] => parts.flatMap((part) => (part['object'] === 'response' ? list(part['output'])
  : part['type'] === 'response.completed' ? list(members(part['response'])['output']) : [])).map(members);

/** One answer and what the caller got for it, for the Python and Rust SDKs to replay. A failure is the provider's unless it says `callersFault`. */
export interface Exchange { readonly kind: string; readonly streamed: boolean; readonly fields: Members; readonly answer: string; readonly got: Json }

/** The gateway for one cell: send a request, and answer it with `body`. */
export function openAnswers({ authority }: NativeData, cell: Cell) {
  const client = CLIENTS[cell.clientDialect]!;
  const gemini = cell.clientDialect === 'google.generate-content';
  let answer = new Response();
  let sent = '';
  const exchanges: Exchange[] = [];
  const upstream = async (_input: unknown, init?: { readonly body?: unknown }): Promise<Response> => {
    sent = await new Response(init?.body as string).text();
    return answer;
  };
  const { app, runtime } = createCompiledGatewayApp(parityGatewayDeps(authority, fixtureCredentials(authority, 'upstream-fixture-key'), upstream));
  // A Gemini stream has no place for a report, so none is recorded for one.
  /** `items` records the items the caller got too, for an answer whose IDs are all the provider's. `strict` asks under that policy, and records nothing. */
  const ask = async (kind: string, body: string, streamed: boolean, fields: Members = {}, { items, strict }: { readonly items?: true; readonly strict?: true } = {}): Promise<Received> => {
    answer = new Response(body, { headers: { 'content-type': streamed ? 'text/event-stream' : 'application/json' } });
    const path = client.path(cell.model).replace(':generateContent', streamed ? ':streamGenerateContent?alt=sse' : ':generateContent');
    const response = await app.fetch(new Request(`http://gateway.test${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(gemini ? { 'x-goog-api-key': PARITY_API_KEY } : { authorization: `Bearer ${PARITY_API_KEY}` }), ...(strict ? { 'x-tokedex-fidelity-policy': 'strict' } : {}) },
      body: JSON.stringify({ ...(gemini ? {} : { model: cell.model, stream: streamed }), ...client.base, ...fields }),
    }));
    const received = await response.text();
    const parts = (received.startsWith('{') ? [received] : received.split('\n').filter((line) => line.startsWith('data: {')).map((line) => line.slice(6))).map((part) => JSON.parse(part) as Members);
    const said = parts.map(read);
    const report = [response.headers.get('x-tokedex-fidelity-v1') ?? '', ...received.split('\n').filter((line) => line.includes('degradations'))].join('\n');
    const told = [...new Set([...report.matchAll(/"provider\.(?:degradation\.)?answer\.([a-z_]+)"/gu)].map(([, code]) => code!))].toSorted();
    const all = { status: response.status, parts, report, told, text: said.map((part) => part.text).join(''), stop: said.map((part) => part.stop).join(' ').trim(), errors: said.flatMap((part) => part.errors) };
    if (!strict) exchanges.push({ kind, streamed, fields, answer: body, got: all.errors.length > 0 ? { failed: true, ...(all.errors[0]!['type'] === 'invalid_request_error' ? { callersFault: true } : {}) } : { text: all.text, stop: all.stop, tokens: tokens(parts), ...(gemini && streamed ? {} : { told }), ...(items ? { items: itemsOf(parts) } : {}) } });
    return all;
  };
  return { ask, exchanges, sent: () => sent, close: () => runtime.close() };
}
