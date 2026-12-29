import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { parsePublicToolCallId } from '@tokedex/engine';
import type { CompiledDeploymentGroup, CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import type { ChatTranscriptConventionId, PostSdkOfflinePublicRichCellV2 } from './offline-public-rich-inventory-v2.js';
import { nativeRichStreamResponseV2 } from './offline-public-rich-stream-v2.js';

export type RichGatewayRequestV2 = Readonly<{ path: string; headers: HeadersInit; body: string }>;
const weather = 'Weather in Paris?';
const result = '{"tempC":22}';
const toolCallId = 'weather_call_1';
const googleSignature = 'U0lHTkVE';
const tool = { type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } };
const responseTool = { type: 'function', name: 'get_weather', parameters: tool.function.parameters };
const messageTool = { name: 'get_weather', input_schema: tool.function.parameters };
const auth = (key: string) => ({ authorization: `Bearer ${key}`, 'content-type': 'application/json' });
/** Recognizes the opaque handle a gateway names a call by while it keeps that call's Google state in custody. */
export type PublicRichCustodyHandleV2 = (id: string) => boolean;

/**
 * Whether a Group's operation holds public tool custody, by the public replay
 * custody rule: only a Group whose one slice is the sealed cross-native
 * Chat/Messages Google operation with the function-roundtrip and
 * opaque-signed-tool-continuation behavior bindings.
 */
export function documentedPublicToolCustodyV2(group: CompiledDeploymentGroup): boolean {
  if (group.operations.length > 1) return false;
  const operation = singleWireOperation(group);
  const behaviors = new Set(operation.effectiveBehaviorBindings.map((binding) => binding.behaviorContractId));
  return (group.clientDialectId === 'openai.chat-completions' || group.clientDialectId === 'anthropic.messages')
    && operation.providerDialectId === 'google.generate-content'
    && behaviors.has('behavior.google.generate-content.function-roundtrip.v1')
    && behaviors.has('behavior.google.generate-content.opaque-signed-tool-continuation.v1');
}

/**
 * How a gateway whose public requests carry a key names a Group's tool calls. The
 * gateway keeps a custody Group's Google tool state for the key that made the
 * call and names the call by a handle; a master-key request holds no custody,
 * and any other Group returns the provider's id.
 */
export function keyedPublicToolCustodyV2(compiled: CompiledProviderConfiguration, groupId: string): PublicRichCustodyHandleV2 | undefined {
  const group = compiled.deploymentGroups.find((item) => item.groupId === groupId);
  if (group === undefined) throw new Error(`no sealed Group ${groupId}`);
  return documentedPublicToolCustodyV2(group) ? (id) => parsePublicToolCallId(id) !== undefined : undefined;
}

/** A custody gateway must name each call by its own handle; any other gateway must return the provider's id. */
function publicToolId(value: unknown, label: string, custody: PublicRichCustodyHandleV2 | undefined): void {
  const id = text(value, label);
  if (custody === undefined) assert.equal(id, toolCallId, `${label} is the provider's own id`);
  else assert.ok(custody(id), `${label} ${id} is not a custody handle`);
}
type Wire = Record<string, unknown>;
export type PublicRichReplayFactsV2 = Readonly<{
  readonly responsesFunctionCall?: Readonly<Record<string, unknown>>;
  readonly responsesAssistantMessage?: Readonly<Record<string, unknown>>;
  /** Router Chat ingress preserves its initial user turn as a Responses message item. */
  readonly initialResponsesInput?: 'single_user_message';
  /** Public Messages clients retain user text as a string; native defaults use text blocks. */
  readonly messagesUserText?: 'string';
  /** Router-generated native Responses item IDs are per-request opaque values. */
  readonly responsesItemIdentity?: 'router_generated';
}>;
const json = (wire: string): Wire => JSON.parse(wire) as Wire;
function text(value: unknown, label: string): string {
  assert.equal(typeof value, 'string', label);
  assert.ok((value as string).length > 0, label);
  return value as string;
}
function count(value: unknown, expected: number, label: string): void {
  assert.equal(typeof value, 'number', label); assert.ok(Number.isSafeInteger(value) && (value as number) >= 0, label); assert.equal(value, expected, label);
}
function nonnegativeInteger(value: unknown, label: string): void {
  assert.equal(typeof value, 'number', label); assert.ok(Number.isSafeInteger(value) && (value as number) >= 0, label);
}
function usage(value: unknown, turn: number, fields: readonly ['prompt_tokens', 'completion_tokens'] | readonly ['input_tokens', 'output_tokens']): void {
  assert.ok(value && typeof value === 'object', 'usage'); const source = value as Wire; count(source[fields[0]], turn, fields[0]); count(source[fields[1]], 1, fields[1]); count(source.total_tokens, turn + 1, 'total_tokens');
}
const ephemeral = { cache_control: { type: 'ephemeral' } } as const;
function assertToolDefaults(actual: unknown, expected: Wire, defaults: Readonly<{ description?: boolean; strict?: boolean }>, label: string): void {
  assert.ok(Array.isArray(actual) && actual.length === 1, `${label} has one tool`);
  const candidate = { ...(actual[0] as Wire) };
  if (defaults.description) { assert.ok(candidate.description === undefined || candidate.description === '', `${label} description default`); delete candidate.description; }
  if (defaults.strict) { assert.ok(candidate.strict === undefined || candidate.strict === false, `${label} strict default`); delete candidate.strict; }
  assert.deepEqual(candidate, expected, `${label} schema`);
}
function assertChatToolDefaults(actual: unknown): void {
  assert.ok(Array.isArray(actual) && actual.length === 1, 'native Chat tool has one tool');
  const outer = { ...(actual[0] as Wire) }; const fn = { ...(outer.function as Wire) };
  assert.ok(fn.description === undefined || fn.description === '', 'native Chat tool description default'); assert.ok(fn.strict === undefined || fn.strict === false, 'native Chat tool strict default'); delete fn.description; delete fn.strict; outer.function = fn;
  assert.deepEqual(outer, tool, 'native Chat tool schema');
}
function chatCall(wire: string, custody: PublicRichCustodyHandleV2 | undefined): Wire {
  const calls = (((json(wire).choices as Wire[] | undefined)?.[0]?.message as Wire | undefined)?.tool_calls as Wire[] | undefined);
  assert.equal(calls?.length, 1, 'public Chat response has one tool call'); const item = calls?.[0];
  assert.ok(item, 'public Chat response omitted a tool call');
  const fn = item.function as Wire | undefined;
  assert.equal(item.type, 'function'); assert.equal(fn?.name, 'get_weather');
  assert.deepEqual(JSON.parse(text(fn?.arguments, 'public Chat tool arguments')), { city: 'Paris' });
  publicToolId(item.id, 'public Chat tool id', custody); return item;
}
function responseOutput(wire: string): Wire[] {
  const output = json(wire).output; assert.ok(Array.isArray(output), 'public Responses wire omitted output'); return output as Wire[];
}
function responseCall(wire: string, custody: PublicRichCustodyHandleV2 | undefined): Wire {
  const item = responseOutput(wire).find((output) => output.type === 'function_call');
  assert.ok(item, 'public Responses response omitted a function call');
  text(item.id, 'public Responses function item id'); assert.equal(item.status, 'completed'); assert.equal(item.name, 'get_weather'); assert.deepEqual(JSON.parse(text(item.arguments, 'public Responses tool arguments')), { city: 'Paris' });
  publicToolId(item.call_id, 'public Responses tool call id', custody); return item;
}
export function publicRichReplayFactsV2(cell: PostSdkOfflinePublicRichCellV2, wire: string): PublicRichReplayFactsV2 {
  if (cell.clientDialectId !== 'openai.responses') return Object.freeze({});
  const output = responseOutput(wire);
  const functionCall = output.find((item) => item.type === 'function_call');
  const assistantMessage = output.find((item) => item.type === 'message');
  return Object.freeze({
    ...(functionCall === undefined ? {} : { responsesFunctionCall: Object.freeze({ ...functionCall }) }),
    ...(assistantMessage === undefined ? {} : { responsesAssistantMessage: Object.freeze({ ...assistantMessage }) }),
  });
}
function messageCall(wire: string, custody: PublicRichCustodyHandleV2 | undefined): Wire {
  const content = json(wire).content as Wire[] | undefined; assert.equal(content?.length, 1, 'public Messages response has one tool item'); const item = content?.[0];
  assert.ok(item, 'public Messages response omitted a tool use');
  assert.equal(item.type, 'tool_use'); assert.equal(item.name, 'get_weather'); assert.deepEqual(item.input, { city: 'Paris' }); publicToolId(item.id, 'public Messages tool id', custody); return item;
}
/**
 * A route that admits exactly one reasoning effort must state it beside its
 * tools. Only the public request carries it: the installed-SDK consumer drives
 * the same native assertions without a public reasoning control of its own.
 */
function statedEffort(cell: PostSdkOfflinePublicRichCellV2): Wire {
  const value = cell.parameterValues.find((parameter) => parameter.parameterId === 'reasoning.effort')?.value;
  return value === undefined ? {} : { reasoning_effort: value };
}
function publicRequest(cell: PostSdkOfflinePublicRichCellV2, previous: string | undefined, key: string, firstWire: string | undefined, custody: PublicRichCustodyHandleV2 | undefined): RichGatewayRequestV2 {
  let selection: Wire = {};
  if (cell.requiresExplicitToolChoice) {
    const named = previous === undefined;
    if (cell.clientDialectId === 'anthropic.messages') selection = { tool_choice: named ? { type: 'tool', name: 'get_weather' } : { type: 'none' } };
    else if (cell.clientDialectId === 'openai.responses') selection = { tool_choice: named ? { type: 'function', name: 'get_weather' } : 'none' };
    else selection = { tool_choice: named ? { type: 'function', function: { name: 'get_weather' } } : 'none' };
  }
  if (cell.clientDialectId === 'openai.chat-completions') {
    if (previous === undefined) return { path: '/v1/chat/completions', headers: auth(key), body: JSON.stringify({ model: cell.publicModelId, messages: [{ role: 'user', content: weather }], tools: [tool], ...selection, ...statedEffort(cell) }) };
    const first = ((json(firstWire ?? previous).choices as Wire[])[0]?.message as Wire | undefined);
    const call = chatCall(firstWire ?? previous, custody); const prior = ((json(previous).choices as Wire[])[0]?.message as Wire | undefined);
    const messages: Wire[] = [{ role: 'user', content: weather }, { role: 'assistant', ...first }, { role: 'tool', tool_call_id: call.id, content: result }];
    if (prior?.content === 'Paris is 22C.') messages.push({ role: 'assistant', ...prior }, { role: 'user', content: 'Summarize it' });
    return { path: '/v1/chat/completions', headers: auth(key), body: JSON.stringify({ model: cell.publicModelId, messages, tools: [tool], ...selection, ...statedEffort(cell) }) };
  }
  if (cell.clientDialectId === 'openai.responses') {
    if (previous === undefined) return { path: '/v1/responses', headers: auth(key), body: JSON.stringify({ model: cell.publicModelId, input: weather, tools: [responseTool], ...selection }) };
    const call = responseCall(firstWire ?? previous, custody); const reply = responseOutput(previous).find((item) => item.type === 'message');
    const input: Wire[] = [{ type: 'message', role: 'user', content: weather }, call, { type: 'function_call_output', call_id: call.call_id, output: result }];
    if (reply !== undefined) input.push(reply, { type: 'message', role: 'user', content: 'Summarize it' });
    return { path: '/v1/responses', headers: auth(key), body: JSON.stringify({ model: cell.publicModelId, input, tools: [responseTool], ...selection }) };
  }
  if (previous === undefined) return { path: '/v1/messages', headers: auth(key), body: JSON.stringify({ model: cell.publicModelId, max_tokens: 32, messages: [{ role: 'user', content: weather }], tools: [messageTool], ...selection }) };
  const call = messageCall(firstWire ?? previous, custody); const firstParts = json(firstWire ?? previous).content as Wire[]; const parts = json(previous).content as Wire[]; const reply = parts.find((part) => part.type === 'text')?.text;
  const messages: Wire[] = [{ role: 'user', content: weather }, { role: 'assistant', content: firstParts }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: result }] }];
  if (reply === 'Paris is 22C.') messages.push({ role: 'assistant', content: parts }, { role: 'user', content: 'Summarize it' });
  return { path: '/v1/messages', headers: auth(key), body: JSON.stringify({ model: cell.publicModelId, max_tokens: 32, messages, tools: [messageTool], ...selection }) };
}
function assertPublicState(cell: PostSdkOfflinePublicRichCellV2, wire: string, turn: number, custody: PublicRichCustodyHandleV2 | undefined): void {
  if (turn !== 1) return;
  const signed = cell.providerDialectId === 'google.generate-content';
  const body = json(wire);
  const carrier = cell.clientDialectId === 'openai.chat-completions'
    ? (((body.choices as Wire[] | undefined)?.[0]?.message as Wire | undefined)?.tool_calls as Wire[] | undefined)?.[0]?.extra_content
    : cell.clientDialectId === 'openai.responses'
      ? responseOutput(wire).find((item) => item.type === 'function_call')?.extra_content
      : (body.content as Wire[] | undefined)?.find((item) => item.type === 'tool_use')?.signature;
  if (signed) {
    // The public replay custody rule keeps the signature out of a custody
    // handle but is silent on an in-band copy, so a custody turn is held to neither.
    if (custody !== undefined) return;
    if (cell.clientDialectId === 'anthropic.messages') assert.equal(carrier, googleSignature, 'public Messages preserves Google thought signature');
    else assert.deepEqual(carrier, { google: { thought_signature: googleSignature } }, 'public OpenAI dialect preserves Google thought signature');
  } else assert.equal(carrier, undefined, 'unsigned native fixture must not invent Google state');
}
function assertPublic(cell: PostSdkOfflinePublicRichCellV2, wire: string, turn: number, custody: PublicRichCustodyHandleV2 | undefined): 'continue' | 'passed' {
  const protocol = cell.clientDialectId;
  const body = json(wire); assert.equal(body.error, undefined);
  if (turn === 3 && cell.providerDialectId === 'openai.responses') {
    const expected = ['Preparing the summary. ', 'Summary: Paris is 22C.'];
    if (protocol === 'openai.chat-completions') {
      assert.equal(body.object, 'chat.completion'); text(body.id, 'public Chat id'); nonnegativeInteger(body.created, 'public Chat created');
      const choices = body.choices as Wire[]; assert.equal(choices.length, 1); assert.equal(choices[0]?.finish_reason, 'stop');
      const message = choices[0]?.message as Wire; assert.equal(message.role, 'assistant'); assert.equal(message.content, expected.join(''));
      usage(body.usage, turn, ['prompt_tokens', 'completion_tokens']);
    } else if (protocol === 'openai.responses') {
      assert.equal(body.object, 'response'); assert.equal(body.status, 'completed'); text(body.id, 'public Responses id'); nonnegativeInteger(body.created_at, 'public Responses created_at');
      const output = responseOutput(wire); assert.equal(output.length, 2);
      assert.deepEqual(output.map((item) => item.phase), ['commentary', 'final_answer']);
      assert.deepEqual(output.map((item) => { assert.equal(item.type, 'message'); assert.equal(item.role, 'assistant'); assert.equal(item.status, 'completed'); text(item.id, 'public Responses message id'); const content = item.content as Wire[]; assert.equal(content.length, 1); assert.equal(content[0]?.type, 'output_text'); return content[0]?.text; }), expected);
      usage(body.usage, turn, ['input_tokens', 'output_tokens']);
    } else {
      assert.equal(body.type, 'message'); text(body.id, 'public Messages id'); assert.equal(body.role, 'assistant'); assert.equal(body.stop_reason, 'end_turn');
      assert.deepEqual(body.content, expected.map((value) => ({ type: 'text', text: value })), 'each phased item remains its own ordered text block');
      const source = body.usage as Wire; count(source.input_tokens, turn, 'input_tokens'); count(source.output_tokens, 1, 'output_tokens');
    }
    return 'passed';
  }
  if (turn === 1) {
    if (protocol === 'openai.chat-completions') {
      assert.equal((body.choices as Wire[] | undefined)?.length, 1); assert.equal((body.choices as Wire[])[0]?.finish_reason, 'tool_calls');
      text(body.id, 'public Chat id'); assert.equal(body.object, 'chat.completion'); nonnegativeInteger(body.created, 'public Chat created'); assert.equal(((body.choices as Wire[])[0]?.message as Wire | undefined)?.role, 'assistant'); usage(body.usage, turn, ['prompt_tokens', 'completion_tokens']); chatCall(wire, custody);
    } else if (protocol === 'openai.responses') {
      assert.equal(body.object, 'response'); assert.equal(body.status, 'completed'); text(body.id, 'public Responses id'); nonnegativeInteger(body.created_at, 'public Responses created_at'); assert.equal(responseOutput(wire).length, 1); usage(body.usage, turn, ['input_tokens', 'output_tokens']); responseCall(wire, custody);
    } else { assert.equal(body.type, 'message'); text(body.id, 'public Messages id'); assert.equal(body.role, 'assistant'); assert.equal(body.stop_reason, 'tool_use'); const source = body.usage as Wire; count(source?.input_tokens, turn, 'input_tokens'); count(source?.output_tokens, 1, 'output_tokens'); messageCall(wire, custody); }
  } else if (protocol === 'openai.chat-completions') {
    text(body.id, 'public Chat id'); assert.equal(body.object, 'chat.completion'); nonnegativeInteger(body.created, 'public Chat created'); assert.equal((body.choices as Wire[] | undefined)?.length, 1); assert.equal((body.choices as Wire[])[0]?.finish_reason, 'stop'); usage(body.usage, turn, ['prompt_tokens', 'completion_tokens']); assert.equal(((body.choices as Wire[])[0]?.message as Wire | undefined)?.content, turn === 2 ? 'Paris is 22C.' : 'Summary: Paris is 22C.');
  } else if (protocol === 'openai.responses') {
    assert.equal(body.object, 'response'); assert.equal(body.status, 'completed'); text(body.id, 'public Responses id'); nonnegativeInteger(body.created_at, 'public Responses created_at'); usage(body.usage, turn, ['input_tokens', 'output_tokens']); const output = responseOutput(wire); assert.equal(output.length, 1); const content = output[0]?.content as Wire[] | undefined; assert.equal(output[0]?.type, 'message'); assert.equal(output[0]?.role, 'assistant'); assert.equal(output[0]?.status, 'completed'); text(output[0]?.id, 'public Responses message item id'); assert.equal(content?.length, 1); assert.equal(content?.[0]?.type, 'output_text'); assert.equal(content?.[0]?.text, turn === 2 ? 'Paris is 22C.' : 'Summary: Paris is 22C.');
  } else { assert.equal(body.type, 'message'); text(body.id, 'public Messages id'); assert.equal(body.role, 'assistant'); assert.equal(body.stop_reason, 'end_turn'); const source = body.usage as Wire; count(source?.input_tokens, turn, 'input_tokens'); count(source?.output_tokens, 1, 'output_tokens'); const content = body.content as Wire[]; assert.equal(content.length, 1); assert.equal(content[0]?.text, turn === 2 ? 'Paris is 22C.' : 'Summary: Paris is 22C.'); }
  assertPublicState(cell, wire, turn, custody); return turn === 3 ? 'passed' : 'continue';
}
const toolCallFormat = 'To call a function, respond with only the function call(s) in the format [func_name1(...), …] and no other text. After you get the results, call more functions or answer the user.';
const unfencedToolCallInstruction = 'When using a function, emit the bare tool-call syntax. Markdown code fences, backticks, explanations, and an example tool call prevent execution. Output only the call, then wait for the tool result.';
const jsonToolCallFormat = 'To call a function, respond with only the function call in the format {"name": function name, "parameters": dictionary of argument name and its value} and no other text. After you get the results, call more functions or answer the user.';
function nativeChatMessages(cell: PostSdkOfflinePublicRichCellV2, turn: number): Wire[] {
  const binds = (id: ChatTranscriptConventionId) => cell.chatConventionIds.includes(id);
  const format = binds('behavior.chat.unfenced-tool-calls.v1') ? `${toolCallFormat}\n\n${unfencedToolCallInstruction}` : toolCallFormat;
  const [user, ...rest] = nativeHistory(turn, binds('behavior.chat.kimi-tool-call-ids.v1') ? 'functions.get_weather:0' : toolCallId, binds('behavior.chat.tool-message-text.v1') ? '' : null);
  return [
    ...(binds('behavior.chat.tool-call-format-instruction.v1') ? [{ role: cell.chatInstructionRole ?? 'developer', content: format }] : []),
    binds('behavior.chat.json-tool-call-format-instruction.v1') ? { ...user, content: `${jsonToolCallFormat}\n\n${weather}` } : user!,
    ...rest,
  ];
}
function nativeHistory(turn: number, callId: string, toolCallContent: string | null): Wire[] {
  if (turn === 1) return [{ role: 'user', content: weather }];
  const history: Wire[] = [{ role: 'user', content: weather }, { role: 'assistant', content: toolCallContent, tool_calls: [{ id: callId, type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] }, { role: 'tool', tool_call_id: callId, content: result }];
  if (turn === 3) history.push({ role: 'assistant', content: 'Paris is 22C.' }, { role: 'user', content: 'Summarize it' }); return history;
}
export async function assertPublicRichNativeRequestV2(cell: PostSdkOfflinePublicRichCellV2, request: Request, turn: number, replayFacts: PublicRichReplayFactsV2 = {}, stream = false): Promise<void> {
  assert.equal(request.url, stream ? cell.nativeStreamUrl : cell.nativeUrl, 'trusted native origin, path, and query'); assert.equal(request.method, 'POST', 'native method');
  for (const name of ['authorization', 'x-api-key', 'x-goog-api-key', 'api-key']) assert.equal(request.headers.has(name), false, `native request must not carry ${name}`);
  const body = await request.json() as Wire; const messagesUserText = replayFacts.messagesUserText === 'string' ? weather : [{ type: 'text', text: weather }]; if (cell.providerDialectId !== 'google.generate-content') { assert.equal(body.model, cell.upstreamModelId, 'native upstream model'); if (stream) assert.equal(body.stream, true, 'native stream flag'); else assert.ok(body.stream === undefined || body.stream === false, 'buffered native stream flag'); }
  if (cell.providerDialectId === 'openai.chat-completions') {
    assertChatToolDefaults(body.tools);
    if (cell.requiresExplicitToolChoice) {
      const expected = turn === 1 ? { type: 'function', function: { name: 'get_weather' } } : 'none';
      assert.deepEqual(body.tool_choice, expected, 'native Chat must preserve the declared tool choice on each turn');
    }
    if (turn === 1) { assert.deepEqual(body.messages, nativeChatMessages(cell, turn)); return; }
  } else if (cell.providerDialectId === 'openai.responses') {
    assertToolDefaults(body.tools, responseTool, { description: true, strict: true }, 'native Responses tool');
    if (turn === 1) { assert.deepEqual(body.input, replayFacts.initialResponsesInput === 'single_user_message' ? [{ type: 'message', role: 'user', content: weather }] : weather); return; }
  } else if (cell.providerDialectId === 'anthropic.messages') {
    const routerCaches = cell.clientDialectId !== 'anthropic.messages';
    // For a caller with no breakpoint carrier the router places Anthropic cache
    // breakpoints: the last tool and the two user turns before the newest.
    assertToolDefaults(body.tools, routerCaches ? { ...messageTool, ...ephemeral } : messageTool, { description: true, strict: true }, 'native Messages tool');
    if (turn === 1) { assert.deepEqual(body.messages, [{ role: 'user', content: messagesUserText }]); return; }
  } else {
    const outer = { ...((body.tools as Wire[] | undefined)?.[0]) }; const declarations = outer.functionDeclarations as Wire[] | undefined; assert.equal((body.tools as Wire[] | undefined)?.length, 1); assert.equal(declarations?.length, 1); const declaration = { ...declarations?.[0] }; assert.ok(declaration.description === undefined || declaration.description === '', 'native Google declaration description default'); delete declaration.description; outer.functionDeclarations = [declaration]; assert.deepEqual(outer, { functionDeclarations: [{ name: 'get_weather', parametersJsonSchema: tool.function.parameters }] }, 'native Google declaration schema');
    if (turn === 1) { assert.deepEqual(body.contents, [{ role: 'user', parts: [{ text: weather }] }]); return; }
  }
  if (cell.providerDialectId === 'openai.chat-completions') assert.deepEqual(body.messages, nativeChatMessages(cell, turn));
  else if (cell.providerDialectId === 'openai.responses') {
    if (replayFacts.responsesItemIdentity === 'router_generated') {
      assert.equal(replayFacts.responsesFunctionCall, undefined, 'generated Responses items cannot use echoed function identity');
      assert.equal(replayFacts.responsesAssistantMessage, undefined, 'generated Responses items cannot use echoed assistant identity');
    }
    const functionCall = replayFacts.responsesFunctionCall;
    const callId = typeof functionCall?.call_id === 'string' ? functionCall.call_id : 'weather_call_1';
    const received = body.input as Wire[] | undefined;
    if (replayFacts.responsesItemIdentity === 'router_generated') assert.equal(received?.[1]?.id, undefined, 'router-minted Responses function item id stays off the wire');
    const functionItem: Wire = { type: 'function_call', ...(replayFacts.responsesItemIdentity === 'router_generated' || functionCall?.id === undefined ? {} : { id: functionCall.id }), call_id: callId, name: 'get_weather', arguments: '{"city":"Paris"}' };
    const input: Wire[] = [{ type: 'message', role: 'user', content: weather }, functionItem, { type: 'function_call_output', call_id: callId, output: result }];
    if (turn === 3) {
      const message = replayFacts.responsesAssistantMessage;
      if (replayFacts.responsesItemIdentity === 'router_generated') assert.equal(received?.[3]?.id, undefined, 'router-minted Responses assistant item id stays off the wire');
      input.push({ type: 'message', ...(replayFacts.responsesItemIdentity === 'router_generated' || message?.id === undefined ? {} : { id: message.id }), role: 'assistant', ...(replayFacts.responsesItemIdentity === 'router_generated' ? {} : message?.status === undefined ? {} : { status: message.status }), content: [{ type: 'output_text', text: 'Paris is 22C.', annotations: [] }] }, { type: 'message', role: 'user', content: 'Summarize it' });
    }
    assert.deepEqual(body.input, input);
  }
  else if (cell.providerDialectId === 'anthropic.messages') {
    const routerCaches = cell.clientDialectId !== 'anthropic.messages';
    const cached = routerCaches ? ephemeral : {};
    const firstUser = routerCaches ? [{ type: 'text', text: weather, ...ephemeral }] : messagesUserText;
    const messages: Wire[] = [{ role: 'user', content: firstUser }, { role: 'assistant', content: [{ type: 'tool_use', id: 'weather_call_1', name: 'get_weather', input: { city: 'Paris' } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'weather_call_1', content: result, ...(turn === 3 ? cached : {}) }] }];
    if (turn === 3) messages.push({ role: 'assistant', content: [{ type: 'text', text: 'Paris is 22C.' }] }, { role: 'user', content: replayFacts.messagesUserText === 'string' ? 'Summarize it' : [{ type: 'text', text: 'Summarize it' }] }); assert.deepEqual(body.messages, messages);
  } else {
    const contents: Wire[] = [{ role: 'user', parts: [{ text: weather }] }, { role: 'model', parts: [{ functionCall: { id: toolCallId, name: 'get_weather', args: { city: 'Paris' } }, thoughtSignature: googleSignature }] }, { role: 'user', parts: [{ functionResponse: { id: toolCallId, name: 'get_weather', response: { result } } }] }];
    if (turn === 3) contents.push({ role: 'model', parts: [{ text: 'Paris is 22C.' }] }, { role: 'user', parts: [{ text: 'Summarize it' }] }); assert.deepEqual(body.contents, contents);
  }
}
function nativeBodyForPublicRichCellV2(cell: PostSdkOfflinePublicRichCellV2, turn: number): Wire {
  const reply = turn === 2 ? 'Paris is 22C.' : 'Summary: Paris is 22C.';
  if (cell.providerDialectId === 'openai.chat-completions') return { id: `chat-rich-${turn}`, object: 'chat.completion', created: 1, model: cell.upstreamModelId, choices: [{ index: 0, message: turn === 1 ? { role: 'assistant', content: null, tool_calls: [{ id: 'weather_call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] } : { role: 'assistant', content: reply }, finish_reason: turn === 1 ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: turn, completion_tokens: 1, total_tokens: turn + 1 } };
  if (cell.providerDialectId === 'openai.responses') return { id: `resp-rich-${turn}`, object: 'response', created_at: 1, model: cell.upstreamModelId, status: 'completed', output: turn === 3 ? ['commentary', 'final_answer'].map((phase, index) => ({ type: 'message', id: `msg-rich-3-${index}`, role: 'assistant', status: 'completed', phase, content: [{ type: 'output_text', text: index === 0 ? 'Preparing the summary. ' : reply, annotations: [] }] })) : turn === 1 ? [{ type: 'function_call', id: 'fc_weather_1', call_id: 'weather_call_1', name: 'get_weather', arguments: '{"city":"Paris"}', status: 'completed' }] : [{ type: 'message', id: `msg-rich-${turn}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: reply, annotations: [] }] }], usage: { input_tokens: turn, output_tokens: 1, total_tokens: turn + 1 } };
  if (cell.providerDialectId === 'anthropic.messages') return { id: `msg-rich-${turn}`, type: 'message', role: 'assistant', model: cell.upstreamModelId, content: turn === 1 ? [{ type: 'tool_use', id: 'weather_call_1', name: 'get_weather', input: { city: 'Paris' } }] : [{ type: 'text', text: reply }], stop_reason: turn === 1 ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: turn, output_tokens: 1 } };
  return { responseId: `google-rich-${turn}`, modelVersion: cell.upstreamModelId, candidates: [{ index: 0, content: { role: 'model', parts: turn === 1 ? [{ functionCall: { id: toolCallId, name: 'get_weather', args: { city: 'Paris' } }, thoughtSignature: googleSignature }] : [{ text: reply }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: turn, candidatesTokenCount: 1, totalTokenCount: turn + 1 } };
}
export function nativeResponseForPublicRichCellV2(cell: PostSdkOfflinePublicRichCellV2, turn: number, stream = false): Response {
  const body = nativeBodyForPublicRichCellV2(cell, turn);
  return stream ? nativeRichStreamResponseV2(cell.providerDialectId, body) : Response.json(body);
}
/**
 * Closed three-turn tool/history fixture. Public continuations reuse returned IDs, arguments, and opaque items.
 * A gateway that keeps Google tool state in custody passes the recognizer for its handles.
 */
export function createPublicRichSessionV2(cell: PostSdkOfflinePublicRichCellV2, custody?: PublicRichCustodyHandleV2) {
  let requests = 0; let publicResponses = 0; let nativeResponses = 0; let firstWire: string | undefined; let lastWire: string | undefined; let replayFacts: PublicRichReplayFactsV2 = cell.clientDialectId === 'openai.responses' ? {} : { initialResponsesInput: 'single_user_message', ...(cell.clientDialectId === 'anthropic.messages' ? { messagesUserText: 'string' as const, responsesItemIdentity: 'router_generated' as const } : {}) }; let phase: 'request' | 'native' | 'public' | 'finished' = 'request';
  return Object.freeze({
    nextRequest(previousPublicWire: string | undefined, publicKey: string): RichGatewayRequestV2 {
      assert.equal(phase, 'request', 'public request follows the preceding asserted public response'); assert.equal(previousPublicWire, lastWire, 'public request must use the exact preceding asserted wire'); if (requests === 1) firstWire = previousPublicWire; if (previousPublicWire !== undefined) replayFacts = { ...replayFacts, ...publicRichReplayFactsV2(cell, previousPublicWire) }; requests += 1; assert.ok(requests <= 3, 'rich session has exactly three public turns'); phase = 'native'; return publicRequest(cell, previousPublicWire, publicKey, firstWire, custody);
    },
    assertResponse(wire: string): 'continue' | 'passed' { assert.equal(phase, 'public', 'public response follows its native response'); const turn = publicResponses + 1; assert.ok(turn <= 3, 'rich session has exactly three public responses'); const outcome = assertPublic(cell, wire, turn, custody); publicResponses = turn; lastWire = wire; phase = outcome === 'passed' ? 'finished' : 'request'; return outcome; },
    async nativeResponse(request: Request): Promise<Response> { assert.equal(phase, 'native', 'native response follows its public request'); nativeResponses += 1; assert.ok(nativeResponses <= 3, 'rich session has exactly three native responses'); await assertPublicRichNativeRequestV2(cell, request, nativeResponses, replayFacts); phase = 'public'; return nativeResponseForPublicRichCellV2(cell, nativeResponses); },
    assertComplete(): void { assert.equal(phase, 'finished', 'terminal public response completed'); assert.equal(requests, 3, 'three public requests completed'); assert.equal(publicResponses, 3, 'three public responses completed'); assert.equal(nativeResponses, 3, 'three native responses completed'); },
  });
}
