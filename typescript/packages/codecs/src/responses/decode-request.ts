// Server direction (3): OpenAI Responses wire request → IR ChatRequest (+ the
// provider_params collection lane + the Responses stateful side-band). Moved
// from the gateway's `ingress/responses.ts`; the only behavioral change is the
// thrown error type — `WireParseError` (codecs-owned) instead of the gateway's
// `GatewayError`, which the gateway re-maps at the edge with the SAME message
// string. Responses is SERVER-ONLY — no provider speaks the Responses API
// upstream, so this module has no client inverse.
import * as z from 'zod';
import type {
  AssistantMessage,
  ChatRequest,
  ContentPart,
  Decoded,
  Message,
  ReasoningConfig,
  ResponseFormat,
  ToolCall,
  ToolChoice,
  ToolDef,
} from '@tokedex/core';
import { parseWireRequestEnvelope, WireParseError } from '../shared/errors.js';
import { extractToolCallSignature } from '../shared/tool-call-signature.js';

// ── unknown-narrowing helpers (no `as` casts; predicates are checked) ──
function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function isString(v: unknown): v is string {
  return typeof v === 'string';
}
function isNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}
function bad(message: string): never {
  throw new WireParseError(message);
}

// Mirrors the chat ingress: the gateway is a proxy, so a tool's JSON Schema is
// forwarded verbatim via `ToolDef.jsonSchema`; the mandatory Zod `parameters`
// is never consumed on the proxy path, so one shared `z.unknown()` suffices.
const PASSTHROUGH_TOOL_PARAMETERS = z.unknown();

// This retained direct codec carries a stateful decode side-band:
// `previous_response_id`, `store`, and the `target_provider` extension.
// Gateway variants instead install decodeCanonicalResponsesRequest; this side-band
// does not define their routing or persistence contract. `store` is a boolean
// (`body['store'] === true`). The provider_params + rawRequest lanes ride on the
// top-level `Decoded` fields; these four sit in `extra`.
export interface ResponsesExtra {
  readonly store: boolean;
  readonly includeReasoningEncryptedContent: boolean;
  readonly includeReasoningSummary: boolean;
  readonly previousResponseId?: string;
  readonly targetProvider?: string;
}
export type ResponsesDecoded = Decoded<ResponsesExtra>;

export function decodeRequest(value: unknown): ResponsesDecoded {
  const { body, model } = parseWireRequestEnvelope(value);
  const messages: Message[] = [];
  const instructions = body['instructions'];
  if (isString(instructions) && instructions !== '') {
    messages.push({ role: 'system', content: instructions });
  }
  for (const msg of parseInput(body['input'])) messages.push(msg);

  const temperature = body['temperature'];
  const topP = body['top_p'];
  const maxOutputTokens = body['max_output_tokens'];
  const stream = body['stream'];
  const tools = parseTools(body['tools']);
  const toolChoice = parseToolChoice(body['tool_choice']);
  const responseFormat = parseTextFormat(body['text']);
  const reasoningEffort = parseReasoningEffort(body['reasoning']);
  // `parallel_tool_calls` IS a native Responses top-level field
  // → source it into the core `parallelToolCalls`.
  const parallelToolCalls = body['parallel_tool_calls'];
  // responses ingress sources NEITHER logprobs field. On the
  // Responses API the logprobs ENABLE rides `include: ["...logprobs"]`,
  // which we don't parse — so a top-level `top_logprobs` could never be
  // paired with an enable here, and sourcing it alone would emit an ORPHAN count
  // downstream (the count requires the enable). So we deliberately do NOT source
  // `top_logprobs`. FOLLOW-UP (tracked): parsing `include:[...logprobs]` would let
  // responses ingress carry logprobs, paired with response-side logprobs surfacing.

  const request: ChatRequest = {
    model,
    messages,
    ...(isNumber(temperature) ? { temperature } : {}),
    ...(isNumber(topP) ? { topP } : {}),
    ...(isNumber(maxOutputTokens) ? { maxOutputTokens } : {}),
    ...(stream === true ? { stream: true } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(toolChoice !== undefined ? { toolChoice } : {}),
    ...(responseFormat !== undefined ? { responseFormat } : {}),
    ...(typeof parallelToolCalls === 'boolean' ? { parallelToolCalls } : {}),
    ...(reasoningEffort !== undefined ? { reasoning: { effort: reasoningEffort } } : {}),
  };

  const providerParams = body['provider_params'];
  const targetProvider = body['target_provider'];
  // A PRESENT-but-non-string `target_provider` is invalid input — reject at the
  // ingress edge (WireParseError → 400) rather than silently dropping it (which
  // would read as "absent" → forwarded). Consistent with the gateway guard's
  // ''→reject: a present target_provider is always validated, never coalesced.
  // Absent/undefined → omitted below; a present string (incl. '') → carried, and
  // the gateway resolve guard decides agree/disagree.
  if (targetProvider !== undefined && !isString(targetProvider)) {
    bad('"target_provider" must be a string');
  }
  const previousResponseId = body['previous_response_id'];
  const include = body['include'];

  return {
    request,
    ...(isObject(providerParams) ? { providerParams } : {}),
    rawRequest: body,
    extra: {
      store: body['store'] === true,
      includeReasoningEncryptedContent:
        Array.isArray(include) && include.includes('reasoning.encrypted_content'),
      includeReasoningSummary:
        isObject(body['reasoning']) && body['reasoning']['summary'] === 'auto',
      ...(isString(targetProvider) ? { targetProvider } : {}),
      ...(isString(previousResponseId) ? { previousResponseId } : {}),
    },
  };
}

// `input` is either a plain string (→ one user text message) or an ordered
// array of message items / typed items (function calls + their outputs).
function parseInput(input: unknown): Message[] {
  if (input === undefined) return [];
  if (isString(input)) return [{ role: 'user', content: input }];
  if (!Array.isArray(input)) bad('"input" must be a string or an array of input items');
  const messages: Message[] = [];
  for (const item of input) {
    const message = parseInputItem(item);
    const previous = messages.at(-1);
    if (
      previous?.role === 'assistant' &&
      message.role === 'assistant' &&
      previous.content === '' &&
      message.content === '' &&
      previous.toolCalls !== undefined &&
      message.toolCalls !== undefined
    ) {
      messages[messages.length - 1] = {
        ...previous,
        toolCalls: [...previous.toolCalls, ...message.toolCalls],
      };
    } else {
      messages.push(message);
    }
  }
  return messages;
}

function parseInputItem(raw: unknown): Message {
  if (!isObject(raw)) bad('each input item must be an object');
  const type = raw['type'];

  if (type === 'function_call') {
    const callId = raw['call_id'];
    const name = raw['name'];
    if (!isString(callId)) bad('function_call item requires a string "call_id"');
    if (!isString(name)) bad('function_call item requires a string "name"');
    const args = raw['arguments'];
    // Read back the opaque tool-call signature a client echoed verbatim off the
    // shared `extra_content` wire home (see `shared/tool-call-signature.ts`).
    const signature = extractToolCallSignature(raw['extra_content']);
    const toolCall: ToolCall = {
      id: callId,
      name,
      arguments: isString(args) ? args : JSON.stringify(args ?? {}),
      ...(signature !== undefined ? { signature } : {}),
    };
    const message: AssistantMessage = { role: 'assistant', content: '', toolCalls: [toolCall] };
    return message;
  }

  if (type === 'function_call_output') {
    const callId = raw['call_id'];
    if (!isString(callId)) bad('function_call_output item requires a string "call_id"');
    return { role: 'tool', toolCallId: callId, content: outputToString(raw['output']) };
  }

  // Otherwise it is a message item (`type:'message'` or a bare {role, content}).
  return parseMessageItem(raw);
}

function parseMessageItem(raw: Record<string, unknown>): Message {
  const role = raw['role'];
  switch (role) {
    case 'system':
    case 'developer':
      return { role: 'system', content: contentToString(raw['content']) };
    case 'assistant':
      return parseAssistantMessage(raw['content']);
    case 'user':
      return { role: 'user', content: parseUserContent(raw['content']) };
    default:
      return bad(`unsupported input message role "${String(role)}"`);
  }
}

// Join any content blocks (input_text/output_text/text) to a flat string — used
// for the single-string channels (system, assistant, tool).
function textContentBlockValue(part: Record<string, unknown>): string | undefined {
  const type = part['type'];
  const text = part['text'];
  return (type === 'input_text' || type === 'output_text' || type === 'text') && isString(text)
    ? text
    : undefined;
}

function parseAssistantMessage(content: unknown): AssistantMessage {
  if (!Array.isArray(content)) {
    return { role: 'assistant', content: contentToString(content) };
  }
  let text = '';
  let refusal = '';
  for (const part of content) {
    if (!isObject(part)) bad('each message content block must be an object');
    const textPart = textContentBlockValue(part);
    if (textPart !== undefined) {
      text += textPart;
      continue;
    }
    if (part['type'] === 'refusal' && isString(part['refusal'])) {
      refusal += part['refusal'];
      continue;
    }
    bad(`unsupported message content block type "${String(part['type'])}"`);
  }
  return {
    role: 'assistant',
    content: text,
    ...(refusal !== '' ? { refusal } : {}),
  };
}

function contentToString(content: unknown): string {
  if (content === null || content === undefined) return '';
  if (isString(content)) return content;
  if (Array.isArray(content)) {
    return content.map(contentBlockToString).join('');
  }
  bad('message content must be a string or an array of content blocks');
}

function contentBlockToString(part: unknown): string {
  if (!isObject(part)) bad('each message content block must be an object');
  const text = textContentBlockValue(part);
  if (text !== undefined) return text;
  return bad(`unsupported message content block type "${String(part['type'])}"`);
}

function outputToString(output: unknown): string {
  if (isString(output)) return output;
  if (Array.isArray(output)) return contentToString(output);
  if (isObject(output) && isString(output['text'])) return output['text'];
  return JSON.stringify(output ?? '');
}

function parseUserContent(content: unknown): string | ReadonlyArray<ContentPart> {
  if (isString(content)) return content;
  if (!Array.isArray(content)) bad('user message content must be a string or an array of content blocks');
  return content.map(parseUserPart);
}

function parseUserPart(raw: unknown): ContentPart {
  if (!isObject(raw)) bad('each content block must be an object');
  const type = raw['type'];
  if (type === 'input_text' || type === 'text') {
    const text = raw['text'];
    if (!isString(text)) bad(`${String(type)} block requires a string "text"`);
    return { type: 'text', text };
  }
  if (type === 'input_image') {
    const url = raw['image_url'];
    if (!isString(url)) bad('input_image block requires a string "image_url"');
    const detail = raw['detail'];
    return detail === 'low' || detail === 'high' || detail === 'auto'
      ? { type: 'image', source: { type: 'url', url }, detail }
      : { type: 'image', source: { type: 'url', url } };
  }
  return bad(`unsupported content block type "${String(type)}"`);
}

// Responses function tools are FLAT: { type:'function', name, description?, parameters }.
function parseTools(value: unknown): ReadonlyArray<ToolDef> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) bad('"tools" must be an array');
  if (value.length === 0) return undefined;
  return value.map(parseTool);
}

function parseTool(raw: unknown): ToolDef {
  if (!isObject(raw) || raw['type'] !== 'function') bad('each tool must be an object with type "function"');
  const name = raw['name'];
  if (!isString(name)) bad('function tool requires a string "name"');
  const parameters = raw['parameters'];
  if (parameters !== undefined && parameters !== null && !isObject(parameters)) {
    bad('function tool "parameters" must be an object or null');
  }
  return {
    name,
    description: isString(raw['description']) ? raw['description'] : '',
    parameters: PASSTHROUGH_TOOL_PARAMETERS,
    ...(parameters === null ? { jsonSchema: null } : isObject(parameters) ? { jsonSchema: parameters } : {}),
    strictCompatible: raw['strict'] === true,
  };
}

function parseToolChoice(value: unknown): ToolChoice | undefined {
  if (value === undefined) return undefined;
  if (value === 'auto' || value === 'none' || value === 'required') return value;
  // Responses forced-function tool_choice is FLAT: { type:'function', name }.
  if (isObject(value) && value['type'] === 'function' && isString(value['name'])) {
    return { type: 'tool', name: value['name'] };
  }
  return bad('"tool_choice" must be "auto" | "none" | "required" | { type: "function", name }');
}

// `text.format` carries structured-output config; the Responses json_schema
// shape is FLAT (name/strict/schema as siblings of type).
function parseTextFormat(text: unknown): ResponseFormat | undefined {
  if (text === undefined) return undefined;
  if (!isObject(text)) bad('"text" must be an object');
  const format = text['format'];
  if (format === undefined) return undefined;
  if (!isObject(format)) bad('"text.format" must be an object');
  const type = format['type'];
  if (type === 'text') return 'text';
  if (type === 'json_object') return 'json';
  if (type === 'json_schema') {
    const schema = format['schema'];
    if (!isObject(schema)) bad('json_schema format requires a "schema" object');
    return {
      jsonSchema: schema,
      ...(isString(format['name']) ? { name: format['name'] } : {}),
      ...(isString(format['description']) ? { description: format['description'] } : {}),
      ...(format['strict'] === null || typeof format['strict'] === 'boolean'
        ? { strict: format['strict'] }
        : {}),
    };
  }
  return bad(`unsupported text.format type "${String(type)}"`);
}

function parseReasoningEffort(reasoning: unknown): NonNullable<ReasoningConfig['effort']> | undefined {
  if (!isObject(reasoning)) return undefined;
  const effort = reasoning['effort'];
  return effort === 'none'
    || effort === 'minimal'
    || effort === 'low'
    || effort === 'medium'
    || effort === 'high'
    || effort === 'xhigh'
    || effort === 'max'
    ? effort
    : undefined;
}
