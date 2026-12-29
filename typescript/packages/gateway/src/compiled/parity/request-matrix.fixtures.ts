// Sends one request per row of request-fields.fixtures.ts through the compiled
// gateway, in this process: once per provider protocol and fidelity policy.
import { createCompiledGatewayApp } from '../app.js';
import type { Cell, NativeData } from './authority.fixtures.js';
import { fixtureCredentials } from './authority.fixtures.js';
import { PARITY_API_KEY, parityGatewayDeps } from './gateway.fixtures.js';
import { chatFields, fieldRows, geminiFields, messageFields, responseFields, responseUnlisted, type FieldRow } from './request-fields.fixtures.js';
import { nativeFixture } from './upstream.fixtures.js';

export const POLICIES = ['strict', 'best_effort'] as const;
export type Policy = (typeof POLICIES)[number];

/** The answer holds the stop text the rows ask for, so cutting it there shows. */
export const ANSWER = 'ready END';

const user = [{ role: 'user', content: 'Reply ready.' }];
/** Each client API: how to send a request to it, and every field it takes. */
export const CLIENTS: Readonly<Record<string, { readonly operation: string; readonly path: (model: string) => string; readonly base: Readonly<Record<string, unknown>>; readonly rows: readonly FieldRow[] }>> = {
  'openai.chat-completions': { operation: 'chat.completions.create', path: () => '/v1/chat/completions', base: { messages: user }, rows: fieldRows(chatFields) },
  'openai.responses': { operation: 'responses.create', path: () => '/v1/responses', base: { input: user }, rows: [...fieldRows(responseFields), ...fieldRows(responseUnlisted)] },
  'anthropic.messages': { operation: 'messages.create', path: () => '/v1/messages', base: { max_tokens: 4096, messages: user }, rows: fieldRows(messageFields) },
  'google.generate-content': { operation: 'generate_content.create', path: (model) => `/v1/models/${model}:generateContent`,
    base: { contents: [{ role: 'user', parts: [{ text: 'Reply ready.' }] }] }, rows: fieldRows(geminiFields) },
};

/** What one request did: the bodies sent to the provider, and what the client got back. */
export interface Outcome {
  readonly status: number;
  readonly sent: readonly unknown[];
  /** What the gateway said it changed, and what it said it did not, each as its path and code. */
  readonly changed: readonly string[];
  readonly noted: readonly string[];
  /** The client's answer, without the ids and clocks each request mints. */
  readonly answer: string;
}

interface Issue { readonly code: string; readonly path: string }
/** What each request mints for itself, and the report, which the outcome holds separately. */
const MINTED = new Set(['id', 'created', 'created_at', 'completed_at', 'response_id', 'responseId', 'x-tokedex-fidelity-v1']);

/** A gateway that serves one cell, and the provider answer it replays. */
export function openCell({ authority }: Pick<NativeData, 'authority'>, cell: Cell) {
  const client = CLIENTS[cell.clientDialect]!;
  const answer = (nativeFixture(cell, false, ANSWER) as { readonly json: unknown }).json;
  // A Group may span wires, so the answer is on the wire of whoever was asked.
  const answerTo = (url: string, body: Readonly<Record<string, unknown>>): unknown => {
    const dialect = url.includes('cohere') ? 'cohere.chat' : url.endsWith('/converse') ? 'bedrock.converse' : 'contents' in body ? 'google.generate-content' : 'input' in body ? 'openai.responses' : url.endsWith('/messages') ? 'anthropic.messages' : 'openai.chat-completions';
    return dialect === cell.dialect ? answer : (nativeFixture({ ...cell, dialect }, false, ANSWER) as { readonly json: unknown }).json;
  };
  let sent: unknown[] = [];
  let counting = false;
  const upstream = async (input: unknown, init?: { readonly body?: unknown }): Promise<Response> => {
    const body = JSON.parse(await new Response(init?.body as string).text()) as Readonly<Record<string, unknown>>;
    sent.push(body);
    return new Response(JSON.stringify(counting ? { input_tokens: 3 } : answerTo(String(input), body)), { headers: { 'content-type': 'application/json' } });
  };
  const { app, runtime } = createCompiledGatewayApp(parityGatewayDeps(authority, fixtureCredentials(authority, 'upstream-fixture-key'), upstream));
  const gemini = cell.clientDialect === 'google.generate-content';
  const send = async (fields: Readonly<Record<string, unknown>>, policy: Policy, { path, base }: { readonly path: string; readonly base: Readonly<Record<string, unknown>> } = { path: client.path(cell.model), base: client.base }): Promise<Outcome> => {
    sent = [];
    const response = await app.fetch(new Request(`http://gateway.test${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tokedex-fidelity-policy': policy,
        ...(gemini ? { 'x-goog-api-key': PARITY_API_KEY } : { authorization: `Bearer ${PARITY_API_KEY}` }) },
      body: JSON.stringify({ ...(gemini ? {} : { model: cell.model }), ...base, ...fields }),
    }));
    const report = JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? '{}') as { readonly degradations?: readonly Issue[]; readonly issues?: readonly Issue[] };
    const body = JSON.parse(await response.text(), (key, value: unknown) => (MINTED.has(key) ? undefined : value)) as unknown;
    const named = (issues: readonly Issue[] = []): string[] => issues.map(({ code, path }) => `${path} ${code}`);
    return { status: response.status, sent, changed: named(report.degradations), noted: named(report.issues), answer: JSON.stringify(body) };
  };
  /** The same request to the Messages token count, which takes no `max_tokens`. */
  const count = async (fields: Readonly<Record<string, unknown>>, policy: Policy): Promise<Outcome> => {
    counting = true;
    const { max_tokens: _base, ...base } = client.base;
    const { max_tokens: _row, ...rest } = fields;
    return send(rest, policy, { path: `${client.path(cell.model)}/count_tokens`, base }).finally(() => { counting = false; });
  };
  return { client, answer, send, count, close: () => runtime.close() };
}
