// The OpenTelemetry GenAI message content of a call: what `gen_ai.input.messages`
// and `gen_ai.output.messages` hold, built from the request and result a call's
// trace events carry under text capture.
//
// The gateway serves every client API through one canonical lifecycle, so its
// events hold a canonical request (`input`, `instructions`) and result
// (`responses[].output`). A chat-lifecycle router observed by the same recorder
// holds `messages` and a flat response instead. Both become one shape, the
// convention's: messages with a `role` and typed `parts`.
//
// The values are read structurally, since an event's data is untyped by the
// time it is exported.

/** One typed part of a message: `text`, `reasoning`, `tool_call`, `tool_call_response`, `blob`, `file`, `uri`, or an item kind the convention has no part for. */
export type GenAiPart = Readonly<Record<string, unknown>> & { readonly type: string };

export interface GenAiMessage {
  readonly role: string;
  readonly parts: ReadonlyArray<GenAiPart>;
  readonly name?: string;
  /** Output messages only. */
  readonly finish_reason?: string;
}

/**
 * The input of a captured request, canonical or chat.
 *
 * Instructions a request carries outside its input lead the list as system
 * messages. The convention also has `gen_ai.system_instructions` for them, but
 * few tracing services read it, and the gateway already dispatches a Chat
 * Completions or Messages system prompt as a message, so every client API's
 * system prompt is found in the one place.
 */
export function genAiInput(request: unknown): ReadonlyArray<GenAiMessage> | undefined {
  if (!isRecord(request)) return undefined;
  if (Array.isArray(request['messages'])) return nonEmpty(request['messages'].flatMap(chatMessage));
  const instructions = request['instructions'];
  return nonEmpty([
    ...(typeof instructions === 'string' ? message('system', textParts(instructions)) : itemMessages(array(instructions))),
    ...canonicalInputMessages(request['input']),
  ]);
}

/** The output of a captured completion event: one message per response the provider returned. */
export function genAiOutput(data: unknown): ReadonlyArray<GenAiMessage> | undefined {
  if (!isRecord(data)) return undefined;
  const result = data['result'];
  if (isRecord(result) && Array.isArray(result['responses'])) return nonEmpty(result['responses'].filter(isRecord).map(canonicalResponseMessage));
  const response = data['response'];
  return isRecord(response) ? [chatResponseMessage(response)] : undefined;
}

function canonicalInputMessages(input: unknown): GenAiMessage[] {
  if (typeof input === 'string') return message('user', textParts(input));
  if (Array.isArray(input)) return itemMessages(input);
  // A batch of prompts: each text prompt is its own user message. Token ids are not text.
  if (isRecord(input) && Array.isArray(input['prompts'])) {
    return input['prompts'].flatMap((prompt) => (typeof prompt === 'string' ? message('user', textParts(prompt)) : []));
  }
  return [];
}

function canonicalResponseMessage(response: Record<string, unknown>): GenAiMessage {
  const output = Array.isArray(response['output']) ? response['output'] : [];
  const termination = response['termination'];
  const reason = isRecord(termination) ? termination['reason'] : undefined;
  return {
    role: 'assistant',
    parts: output.filter(isRecord).flatMap(itemParts),
    finish_reason: finishReason(reason),
  };
}

/**
 * Items as messages. The canonical form holds an assistant turn as separate
 * items (its text, its reasoning, each tool call), so neighbouring assistant
 * items become one message unless they name different assistant messages.
 */
function itemMessages(items: ReadonlyArray<unknown>): GenAiMessage[] {
  const messages: Array<{ role: string; parts: GenAiPart[]; name?: string }> = [];
  let open: { readonly parts: GenAiPart[]; readonly assistantMessageId: unknown } | undefined;
  for (const item of items) {
    if (!isRecord(item)) continue;
    const role = itemRole(item);
    const parts = itemParts(item);
    if (parts.length === 0) continue;
    const assistantMessageId = item['assistantMessageId'];
    if (role === 'assistant' && open !== undefined
      && (open.assistantMessageId === undefined || assistantMessageId === undefined || open.assistantMessageId === assistantMessageId)) {
      open.parts.push(...parts);
      continue;
    }
    const name = item['type'] === 'message' && typeof item['name'] === 'string' ? item['name'] : undefined;
    const next = { role, parts: [...parts], ...(name === undefined ? {} : { name }) };
    messages.push(next);
    open = role === 'assistant' ? { parts: next.parts, assistantMessageId } : undefined;
  }
  return messages;
}

function itemRole(item: Record<string, unknown>): string {
  const type = item['type'];
  if (type === 'message') return typeof item['role'] === 'string' ? item['role'] : 'user';
  if (type === 'function_call_output' || type === 'custom_tool_call_output') return 'tool';
  if (type === 'function_call' || type === 'custom_tool_call' || type === 'reasoning' || item['assistantMessageId'] !== undefined) return 'assistant';
  // What is left is a hosted tool's result, or something the caller supplied.
  return typeof type === 'string' && type.endsWith('_output') ? 'tool' : 'user';
}

function itemParts(item: Record<string, unknown>): GenAiPart[] {
  const type = item['type'];
  switch (type) {
    case 'message':
      return contentParts(item['content']);
    case 'reasoning':
      return [...array(item['summary']), ...array(item['content'])]
        .flatMap((part) => (isRecord(part) && typeof part['text'] === 'string' && part['text'] !== '' ? [{ type: 'reasoning', content: part['text'] }] : []));
    case 'function_call':
      return [toolCall(item['callId'], item['name'], jsonArguments(item['arguments']))];
    case 'custom_tool_call':
      return [toolCall(item['callId'], item['name'], item['input'])];
    case 'function_call_output':
    case 'custom_tool_call_output':
      return [toolCallResponse(item['callId'], item['output'])];
    default:
      // A hosted tool call, a compaction, a native block: the convention has no
      // part for these, so the item goes out as it is, under its own type.
      return typeof type === 'string' ? [{ ...item, type }] : [];
  }
}

function chatMessage(value: unknown): GenAiMessage[] {
  if (!isRecord(value) || typeof value['role'] !== 'string') return [];
  if (value['role'] === 'tool') return message('tool', [toolCallResponse(value['toolCallId'], value['content'])]);
  return message(value['role'], chatAssistantParts(value['content'], value));
}

function chatResponseMessage(response: Record<string, unknown>): GenAiMessage {
  return { role: 'assistant', parts: chatAssistantParts(response['text'], response), finish_reason: finishReason(response['finishReason']) };
}

// A chat turn's reasoning, text, refusal and tool calls, which only an assistant turn has beyond its text.
function chatAssistantParts(content: unknown, turn: Record<string, unknown>): GenAiPart[] {
  return [
    ...(typeof turn['reasoning'] === 'string' && turn['reasoning'] !== '' ? [{ type: 'reasoning', content: turn['reasoning'] }] : []),
    ...contentParts(content),
    ...(typeof turn['refusal'] === 'string' ? textParts(turn['refusal']) : []),
    ...array(turn['toolCalls']).filter(isRecord).map((call) => toolCall(call['id'], call['name'], call['arguments'])),
  ];
}

function contentParts(content: unknown): GenAiPart[] {
  if (typeof content === 'string') return textParts(content);
  return array(content).filter(isRecord).flatMap(contentPart);
}

function contentPart(part: Record<string, unknown>): GenAiPart[] {
  const type = part['type'];
  switch (type) {
    case 'text':
    case 'input_text':
    case 'output_text':
    case 'summary_text':
      return typeof part['text'] === 'string' ? textParts(part['text']) : [];
    case 'refusal':
      return typeof part['refusal'] === 'string' ? textParts(part['refusal']) : [];
    case 'reasoning_text':
      return typeof part['text'] === 'string' && part['text'] !== '' ? [{ type: 'reasoning', content: part['text'] }] : [];
    case 'image':
    case 'input_image':
      return mediaParts('image', part['source']);
    case 'audio':
    case 'input_audio':
      return mediaParts('audio', part['source']);
    case 'input_video':
      return mediaParts('video', part['source']);
    case 'file':
    case 'input_file':
      return mediaParts(undefined, part['source']);
    case 'output_media':
      return mediaParts(typeof part['modality'] === 'string' ? part['modality'] : undefined, part['source']);
    case 'output_audio':
      return [
        ...(typeof part['data'] === 'string' && part['data'] !== ''
          ? [{ type: 'blob', modality: 'audio', ...(typeof part['format'] === 'string' ? { mime_type: `audio/${part['format']}` } : {}), content: part['data'] }]
          : []),
        ...(typeof part['transcript'] === 'string' ? textParts(part['transcript']) : []),
      ];
    default:
      return typeof type === 'string' ? [{ ...part, type }] : [];
  }
}

// Binary content, by where it comes from: inline bytes are a `blob`, a URL a `uri`, a provider's stored file a `file`.
function mediaParts(modality: string | undefined, source: unknown): GenAiPart[] {
  if (!isRecord(source)) return [];
  const mediaType = typeof source['mediaType'] === 'string' ? source['mediaType'] : undefined;
  const described = { modality: modality ?? modalityOf(mediaType), ...(mediaType === undefined ? {} : { mime_type: mediaType }) };
  if (source['type'] === 'url' && typeof source['url'] === 'string') return [{ type: 'uri', ...described, uri: source['url'] }];
  if (source['type'] === 'file_id' && typeof source['fileId'] === 'string') return [{ type: 'file', ...described, file_id: source['fileId'] }];
  if (source['type'] === 'base64' && typeof source['data'] === 'string') return [{ type: 'blob', ...described, content: source['data'] }];
  if (source['type'] === 'bytes' && source['data'] instanceof Uint8Array) return [{ type: 'blob', ...described, content: base64(source['data']) }];
  return [];
}

function modalityOf(mediaType: string | undefined): string {
  const family = mediaType?.split('/')[0];
  return family === 'image' || family === 'audio' || family === 'video' ? family : 'document';
}

function toolCall(id: unknown, name: unknown, args: unknown): GenAiPart {
  return {
    type: 'tool_call',
    ...(typeof id === 'string' ? { id } : {}),
    name: typeof name === 'string' ? name : '',
    ...(args === undefined ? {} : { arguments: args }),
  };
}

function toolCallResponse(id: unknown, output: unknown): GenAiPart {
  return {
    type: 'tool_call_response',
    ...(typeof id === 'string' ? { id } : {}),
    response: typeof output === 'string' ? output : contentParts(output),
  };
}

// Canonical function-call arguments are JSON text; a collector shows them as the object they encode.
function jsonArguments(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

// The convention spells a tool-call stop in the singular; the other reasons already match it.
function finishReason(reason: unknown): string {
  if (typeof reason !== 'string' || reason === '') return 'unknown';
  return reason === 'tool_calls' ? 'tool_call' : reason;
}

function message(role: string, parts: GenAiPart[]): GenAiMessage[] {
  return parts.length === 0 ? [] : [{ role, parts }];
}

function nonEmpty(messages: GenAiMessage[]): GenAiMessage[] | undefined {
  return messages.length === 0 ? undefined : messages;
}

function textParts(text: string): GenAiPart[] {
  return text === '' ? [] : [{ type: 'text', content: text }];
}

function array(value: unknown): ReadonlyArray<unknown> {
  return Array.isArray(value) ? value : [];
}

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return globalThis.btoa(binary);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
