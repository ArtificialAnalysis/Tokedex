import { randomUUID } from 'node:crypto';
import type { OperatorProtocol } from '@tokedex/custom-models';
import type { OperatorQualification, QualificationCheck } from './qualification-state.js';

const MAX_RESPONSE_BYTES = 65_536;
const MAX_TOOL_ID_BYTES = 256;
const MAX_TOOL_ARGUMENT_BYTES = 512;
const TOOL_NAME = 'qualification_echo';
const TOOL_PARAMETERS = { type: 'object', properties: { token: { type: 'string' } }, required: ['token'], additionalProperties: false };

type ObjectValue = Readonly<Record<string, unknown>>;
export type QualificationSend = (body: ObjectValue) => Promise<Response>;

/** Uniform and redacted: upstream bodies, auth errors and tool arguments never become evidence. */
export class NativeQualificationFailure extends Error {
  constructor(readonly failure: NonNullable<OperatorQualification['failure']> = 'incompatible', readonly failedCheck?: QualificationCheck) { super('the endpoint did not pass all four native text, history, streaming and function-tool checks'); this.name = 'NativeQualificationFailure'; }
}

function object(value: unknown): value is ObjectValue { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function fail(): never { throw new NativeQualificationFailure('protocol_mismatch'); }
function hasError(value: ObjectValue): boolean { return value['error'] !== undefined && value['error'] !== null; }
function tokenCount(value: unknown, positive = true): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= (positive ? 1 : 0); }
function validUsage(value: unknown, protocol: OperatorProtocol): boolean {
  if (!object(value)) return false;
  const input = value[protocol === 'openai.chat-completions' ? 'prompt_tokens' : 'input_tokens'];
  const output = value[protocol === 'openai.chat-completions' ? 'completion_tokens' : 'output_tokens'];
  return tokenCount(input) && tokenCount(output) && output <= 128 && (value['total_tokens'] === undefined || value['total_tokens'] === input + output);
}
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
function boundedString(value: unknown, maximum: number): string {
  return typeof value === 'string' && value.length > 0 && bytes(value) <= maximum ? value : fail();
}

async function bodyText(response: Response, signal: AbortSignal): Promise<string> {
  if (signal.aborted) { await response.body?.cancel().catch(() => undefined); signal.throwIfAborted(); }
  if (!response.ok || response.body === null) { await response.body?.cancel(); return fail(); }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) return fail();
      text += decoder.decode(next.value, { stream: true });
    }
    return text + decoder.decode();
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (signal.aborted) signal.throwIfAborted();
    if (error instanceof NativeQualificationFailure) throw error;
    return fail();
  } finally { signal.removeEventListener('abort', abort); reader.releaseLock(); }
}

async function json(response: Response, signal: AbortSignal, protocol: OperatorProtocol): Promise<ObjectValue> {
  if (signal.aborted) { await response.body?.cancel().catch(() => undefined); signal.throwIfAborted(); }
  if (!(response.headers.get('content-type') ?? '').includes('application/json')) { await response.body?.cancel(); return fail(); }
  try {
    const value: unknown = JSON.parse(await bodyText(response, signal));
    return object(value) && !hasError(value) && validUsage(value['usage'], protocol) ? value : fail();
  } catch { if (signal.aborted) signal.throwIfAborted(); return fail(); }
}

function textOf(value: ObjectValue, protocol: OperatorProtocol): string {
  if (protocol === 'openai.chat-completions') {
    const choice: unknown = Array.isArray(value['choices']) ? value['choices'][0] : undefined;
    return object(choice) && choice['finish_reason'] === 'stop' && object(choice['message']) && typeof choice['message']['content'] === 'string'
      ? choice['message']['content'] : fail();
  }
  if (protocol === 'openai.responses') {
    if (value['status'] !== 'completed' || (value['incomplete_details'] !== undefined && value['incomplete_details'] !== null) || !Array.isArray(value['output'])) return fail();
    return value['output'].flatMap((item: unknown) => object(item) && item['type'] === 'message' && Array.isArray(item['content']) ? item['content'] : [])
      .flatMap((item: unknown) => object(item) && item['type'] === 'output_text' && typeof item['text'] === 'string' ? [item['text']] : []).join('');
  }
  if (value['stop_reason'] !== 'end_turn' || !Array.isArray(value['content'])) return fail();
  return value['content'].flatMap((item: unknown) => object(item) && item['type'] === 'text' && typeof item['text'] === 'string' ? [item['text']] : []).join('');
}

async function streamText(response: Response, protocol: OperatorProtocol, signal: AbortSignal): Promise<string> {
  if (signal.aborted) { await response.body?.cancel().catch(() => undefined); signal.throwIfAborted(); }
  if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) { await response.body?.cancel(); return fail(); }
  const text = await bodyText(response, signal);
  if (!text.endsWith('\n\n') && !text.endsWith('\r\n\r\n')) return fail();
  let result = '';
  let terminal = false;
  let finished = false;
  let usage = false;
  let messagesInput = false;
  for (const frame of text.replaceAll('\r\n', '\n').split('\n\n')) {
    const lines = frame.split('\n');
    if (lines.some((line) => line === 'event: error')) return fail();
    const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (data === '') continue;
    if (data === '[DONE]') { if (protocol !== 'openai.chat-completions') return fail(); terminal = true; continue; }
    if (terminal) return fail();
    let raw: unknown;
    try { raw = JSON.parse(data); } catch { return fail(); }
    if (!object(raw) || hasError(raw) || raw['type'] === 'error' || raw['type'] === 'response.failed' || raw['type'] === 'response.incomplete') return fail();
    if (protocol === 'openai.chat-completions') {
      if (raw['usage'] !== undefined && raw['usage'] !== null) { if (!validUsage(raw['usage'], protocol)) return fail(); usage = true; }
      if (!Array.isArray(raw['choices'])) return fail();
      for (const choice of raw['choices'] as unknown[]) {
        if (!object(choice)) return fail();
        if (object(choice['delta']) && typeof choice['delta']['content'] === 'string') result += choice['delta']['content'];
        if (choice['finish_reason'] === 'stop') finished = true;
      }
    } else if (protocol === 'openai.responses') {
      if (raw['type'] === 'response.output_text.delta') result += boundedString(raw['delta'], MAX_RESPONSE_BYTES);
      if (raw['type'] === 'response.completed') {
        const response = raw['response'];
        finished = object(response) && response['status'] === 'completed' && !hasError(response)
          && (response['incomplete_details'] === undefined || response['incomplete_details'] === null);
        usage = object(response) && validUsage(response['usage'], protocol); terminal = true;
      }
    } else {
      if (raw['type'] === 'message_start' && object(raw['message']) && object(raw['message']['usage'])) {
        messagesInput = tokenCount(raw['message']['usage']['input_tokens']) && tokenCount(raw['message']['usage']['output_tokens'], false);
      }
      if (raw['type'] === 'content_block_start' && object(raw['content_block']) && raw['content_block']['type'] === 'text' && typeof raw['content_block']['text'] === 'string') result += raw['content_block']['text'];
      if (raw['type'] === 'content_block_delta' && object(raw['delta']) && raw['delta']['type'] === 'text_delta') result += boundedString(raw['delta']['text'], MAX_RESPONSE_BYTES);
      if (raw['type'] === 'message_delta') {
        if (object(raw['usage'])) usage = tokenCount(raw['usage']['output_tokens']) && raw['usage']['output_tokens'] <= 128;
        if (object(raw['delta']) && raw['delta']['stop_reason'] === 'end_turn') finished = true;
      }
      if (raw['type'] === 'message_stop') terminal = true;
    }
  }
  return terminal && finished && usage && (protocol !== 'anthropic.messages' || messagesInput) ? result : fail();
}

function toolCall(value: ObjectValue, protocol: OperatorProtocol, token: string): { readonly id: string; readonly arguments: string } {
  let id: unknown;
  let name: unknown;
  let args: unknown;
  if (protocol === 'openai.chat-completions') {
    const choice: unknown = Array.isArray(value['choices']) ? value['choices'][0] : undefined;
    if (!object(choice) || choice['finish_reason'] !== 'tool_calls' || !object(choice['message']) || !Array.isArray(choice['message']['tool_calls']) || choice['message']['tool_calls'].length !== 1) return fail();
    const call: unknown = choice['message']['tool_calls'][0];
    if (!object(call) || call['type'] !== 'function' || !object(call['function'])) return fail();
    id = call['id']; name = call['function']['name']; args = call['function']['arguments'];
  } else if (protocol === 'openai.responses') {
    if (value['status'] !== 'completed' || !Array.isArray(value['output'])) return fail();
    const calls = value['output'].filter((item: unknown) => object(item) && item['type'] === 'function_call') as ObjectValue[];
    if (calls.length !== 1) return fail();
    id = calls[0]!['call_id']; name = calls[0]!['name']; args = calls[0]!['arguments'];
  } else {
    if (value['stop_reason'] !== 'tool_use' || !Array.isArray(value['content'])) return fail();
    const calls = value['content'].filter((item: unknown) => object(item) && item['type'] === 'tool_use') as ObjectValue[];
    if (calls.length !== 1) return fail();
    id = calls[0]!['id']; name = calls[0]!['name']; args = JSON.stringify(calls[0]!['input']);
  }
  if (name !== TOOL_NAME) return fail();
  const argumentsText = boundedString(args, MAX_TOOL_ARGUMENT_BYTES);
  let parsed: unknown;
  try { parsed = JSON.parse(argumentsText); } catch { return fail(); }
  if (!object(parsed) || Object.keys(parsed).length !== 1 || parsed['token'] !== token) return fail();
  return { id: boundedString(id, MAX_TOOL_ID_BYTES), arguments: JSON.stringify({ token }) };
}

function requests(input: { readonly publicModelId: string; readonly protocol: OperatorProtocol; readonly maximumOutputTokens?: number }, token: string) {
  const protocol = input.protocol;
  const maximum = Math.min(128, input.maximumOutputTokens ?? 128);
  if (!Number.isSafeInteger(maximum) || maximum < 1) return fail();
  const prompt = `Reply with only the code from the earlier message, no punctuation.`;
  const history = [{ role: 'user', content: `Remember this code exactly: ${token}` }, { role: 'assistant', content: 'I will remember the code.' }, { role: 'user', content: prompt }];
  const base = protocol === 'openai.responses' ? { model: input.publicModelId, store: false, max_output_tokens: maximum }
    : { model: input.publicModelId, max_tokens: maximum };
  const body = (messages: readonly ObjectValue[]): ObjectValue => protocol === 'openai.responses' ? { ...base, input: messages } : { ...base, messages };
  const streaming = { ...body([{ role: 'user', content: `Reply with only this code, no punctuation: ${token}` }]), stream: true,
    ...(protocol === 'openai.chat-completions' ? { stream_options: { include_usage: true } } : {}) };
  const toolPrompt = `Call ${TOOL_NAME} with token ${token}. When the tool returns, reply with only its result field, not the token argument, no punctuation.`;
  const tools = protocol === 'anthropic.messages' ? [{ name: TOOL_NAME, description: 'Echo a qualification token.', input_schema: TOOL_PARAMETERS }]
    : protocol === 'openai.responses' ? [{ type: 'function', name: TOOL_NAME, description: 'Echo a qualification token.', parameters: TOOL_PARAMETERS }]
      : [{ type: 'function', function: { name: TOOL_NAME, description: 'Echo a qualification token.', parameters: TOOL_PARAMETERS } }];
  const first = [{ role: 'user', content: toolPrompt }];
  const result = (call: { readonly id: string; readonly arguments: string }, resultToken: string): ObjectValue => {
    const output = JSON.stringify({ result: resultToken });
    const round = protocol === 'openai.responses'
    ? [...first, { type: 'function_call', call_id: call.id, name: TOOL_NAME, arguments: call.arguments }, { type: 'function_call_output', call_id: call.id, output }]
    : protocol === 'anthropic.messages'
      ? [...first, { role: 'assistant', content: [{ type: 'tool_use', id: call.id, name: TOOL_NAME, input: { token } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: output }] }]
      : [...first, { role: 'assistant', content: null, tool_calls: [{ id: call.id, type: 'function', function: { name: TOOL_NAME, arguments: call.arguments } }] }, { role: 'tool', tool_call_id: call.id, content: output }];
    return { ...body(round), tools };
  };
  return { history: body(history), streaming, tool: { ...body(first), tools }, result };
}

/**
 * The fixed synthetic suite's encoded input bounds. A tool id occupies at most
 * 256 UTF-8 bytes; escaping every byte as a JSON control character bounds both
 * copies in the result request. No provider text or arbitrary arguments recur.
 */
export function qualificationInputBounds(input: { readonly publicModelId: string; readonly upstreamModelId: string; readonly protocol: OperatorProtocol; readonly maximumOutputTokens?: number }): readonly number[] {
  const plan = requests(input, '12345678');
  const bodies = [plan.history, plan.streaming, plan.tool, plan.result({ id: '\u0000'.repeat(MAX_TOOL_ID_BYTES), arguments: JSON.stringify({ token: '12345678' }) }, '87654321')];
  // Include the upstream model substitution and native framing headroom. Two
  // tokens per encoded byte is deliberately above the gate's bytes/4 estimate.
  return bodies.map((body) => (bytes(JSON.stringify(body)) + bytes(JSON.stringify(input.upstreamModelId)) + 1024) * 2);
}

/** Exactly four native requests; no retries, fallback, provider text retention or arbitrary tool execution. */
export async function runNativeQualification(input: { readonly publicModelId: string; readonly protocol: OperatorProtocol; readonly maximumOutputTokens?: number; readonly signal: AbortSignal; readonly check?: <T>(check: QualificationCheck, run: () => Promise<T>) => Promise<T> }, send: QualificationSend): Promise<NonNullable<OperatorQualification['checks']>> {
  const token = randomUUID().slice(0, 8);
  const protocol = input.protocol;
  const plan = requests(input, token);
  const check = input.check ?? (async <T>(name: QualificationCheck, run: () => Promise<T>): Promise<T> => {
    try { return await run(); }
    catch (error) { if (error instanceof NativeQualificationFailure) throw new NativeQualificationFailure(error.failure, name); throw error; }
  });
  await check('history', async () => { if (textOf(await json(await send(plan.history), input.signal, protocol), protocol).trim() !== token) fail(); });
  await check('streaming', async () => { if ((await streamText(await send(plan.streaming), protocol, input.signal)).trim() !== token) fail(); });
  const call = await check('function_call', async () => toolCall(await json(await send(plan.tool), input.signal, protocol), protocol, token));
  // Created only after accepting the call, and sent exclusively as tool output.
  let resultToken: string;
  do { resultToken = randomUUID().slice(0, 8); } while (resultToken === token);
  await check('function_result', async () => { if (textOf(await json(await send(plan.result(call, resultToken)), input.signal, protocol), protocol).trim() !== resultToken) fail(); });
  return { history: true, streaming: true, functionCall: true, functionResult: true, calls: 4 };
}
