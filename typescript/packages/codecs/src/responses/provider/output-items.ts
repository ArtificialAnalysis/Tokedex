import { createFromWire, object, string, finite } from '../../shared/wire.js';
import {
  type Annotation,
  canonicalJson,
  type InputContentPart,
  type JsonObject,
  type TokenLogprob,
  type OutputContentPart,
  type OutputItem,
  type ToolDefinition,
  type JsonValue,
  type ModelItemStatus,
} from '@tokedex/core/ir';
import { inputPart } from '../public/content-parts.js';
import { configuredToolConfigFromWire } from './configured-tools.js';

export const genericFromWire = createFromWire('wire value is not finite JSON');

export function annotationFromWire(raw: unknown): Annotation {
  const value = object(raw, '$.annotation');
  const type = value['type'];
  if (type === 'url_citation') return { type, url: string(value['url'], '$.annotation.url'), title: typeof value['title'] === 'string' ? value['title'] : '', startIndex: finite(value['start_index']) ?? 0, endIndex: finite(value['end_index']) ?? 0 };
  if (type === 'file_citation') return { type, fileId: string(value['file_id'], '$.annotation.file_id'), filename: typeof value['filename'] === 'string' ? value['filename'] : '', index: finite(value['index']) ?? 0 };
  return { type: 'provider_citation', dialect: 'openai.responses', citation: canonicalJson(value) as JsonObject };
}

/** Token logprobs as the Responses wire spells them; fields it does not define are not kept. */
function tokenLogprobsFromWire(raw: readonly unknown[], path: string): TokenLogprob[] {
  return raw.map((entry, index) => {
    const value = object(entry, `${path}[${index}]`);
    const bytes = value['bytes'];
    if (bytes !== undefined && bytes !== null && (!Array.isArray(bytes) || bytes.some((byte) => !Number.isInteger(byte)))) {
      throw new TypeError(`${path}[${index}].bytes: expected an integer array or null`);
    }
    const logprob = finite(value['logprob']);
    if (logprob === undefined) throw new TypeError(`${path}[${index}].logprob: expected number`);
    const top = value['top_logprobs'];
    return {
      token: string(value['token'], `${path}[${index}].token`),
      logprob,
      ...(bytes === null || Array.isArray(bytes) ? { bytes: bytes as readonly number[] | null } : {}),
      ...(Array.isArray(top) ? { topLogprobs: tokenLogprobsFromWire(top, `${path}[${index}].top_logprobs`) } : {}),
    };
  });
}

export function outputPartFromWire(raw: unknown): OutputContentPart {
  const value = object(raw, '$.content[]');
  const type = string(value['type'], '$.content[].type');
  if (type === 'output_text') {
    // OpenAI sends an empty list on every part; only requested tokens are kept.
    const logprobs = Array.isArray(value['logprobs']) && value['logprobs'].length > 0 ? tokenLogprobsFromWire(value['logprobs'], '$.content[].logprobs') : undefined;
    return { type, text: typeof value['text'] === 'string' ? value['text'] : '', annotations: Array.isArray(value['annotations']) ? value['annotations'].map(annotationFromWire) : [], ...(logprobs !== undefined ? { logprobs } : {}) };
  }
  if (type === 'refusal') return { type, refusal: typeof value['refusal'] === 'string' ? value['refusal'] : '' };
  if (type === 'reasoning_text') return { type, text: typeof value['text'] === 'string' ? value['text'] : '' };
  if (type === 'output_audio') {
    const expiresAt = finite(value['expires_at']);
    return { type, ...(typeof value['id'] === 'string' ? { id: value['id'] } : {}), ...(typeof value['data'] === 'string' ? { data: value['data'] } : {}), ...(typeof value['transcript'] === 'string' ? { transcript: value['transcript'] } : {}), ...(expiresAt !== undefined ? { expiresAt } : {}) };
  }
  throw new TypeError(`unsupported Responses content part ${type}`);
}

/** An object only the provider or the caller defines, such as a shell action or a schema: it keeps its own spelling. */
function jsonObjectFromWire(value: unknown, path: string): JsonObject {
  const decoded = canonicalJson(value);
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) throw new TypeError(`${path}: expected JSON object`);
  return decoded as JsonObject;
}

function jsonObjectsFromWire(value: unknown, path: string): readonly JsonObject[] {
  if (!Array.isArray(value)) throw new TypeError(`${path}: expected array`);
  return value.map((entry, index) => jsonObjectFromWire(entry, `${path}[${index}]`));
}

function stringsFromWire(value: unknown, path: string): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) throw new TypeError(`${path}: expected string array`);
  return value as readonly string[];
}

/** What made a tool call. OpenAI sends null for a call it names no caller for. */
function callerFromWire(value: unknown): { readonly caller?: JsonObject } {
  return value === undefined || value === null ? {} : { caller: jsonObjectFromWire(value, '$.caller') };
}

function createdByFromWire(value: unknown): { readonly createdBy?: string } {
  return typeof value === 'string' ? { createdBy: value } : {};
}

function toolOutputFromWire(value: unknown): string | readonly InputContentPart[] {
  if (Array.isArray(value)) return value.map((part, index) => inputPart(part, `$.output[${index}]`));
  return typeof value === 'string' ? value : '';
}

function optionalString(value: unknown): string | null | undefined {
  return typeof value === 'string' ? value : value === null ? null : undefined;
}

function optionalStringProperty(name: string, value: unknown): Readonly<Record<string, string | null>> {
  const decoded = optionalString(value);
  return decoded === undefined ? {} : { [name]: decoded };
}

function computerSourceFromWire(raw: unknown): Extract<OutputItem, { type: 'computer_call_output' }>['output']['source'] {
  const value = object(raw, '$.output');
  if (typeof value['file_id'] === 'string') return { type: 'file_id', fileId: value['file_id'] };
  const imageUrl = string(value['image_url'], '$.output.image_url');
  const data = /^data:([^;,]+);base64,(.*)$/s.exec(imageUrl);
  return data === null ? { type: 'url', url: imageUrl } : { type: 'base64', mediaType: data[1] ?? 'application/octet-stream', data: data[2] ?? '' };
}

function toolDefinitionFromWire(raw: unknown): ToolDefinition {
  const value = object(raw, '$.tools[]');
  const type = string(value['type'], '$.tools[].type');
  if (type === 'function') {
    const parameters = value['parameters'] === null
      ? null
      : value['parameters'] === undefined
        ? undefined
        : jsonObjectFromWire(value['parameters'], '$.tools[].parameters');
    const outputSchema = value['output_schema'] === null ? null : value['output_schema'] === undefined ? undefined : jsonObjectFromWire(value['output_schema'], '$.tools[].output_schema');
    const allowedCallers = value['allowed_callers'];
    if (allowedCallers !== undefined && allowedCallers !== null && (!Array.isArray(allowedCallers) || allowedCallers.some((caller) => caller !== 'direct' && caller !== 'programmatic'))) {
      throw new TypeError('$.tools[].allowed_callers: expected direct/programmatic array');
    }
    return {
      type,
      name: string(value['name'], '$.tools[].name'),
      ...(value['description'] === null ? { description: null } : typeof value['description'] === 'string' ? { description: value['description'] } : {}),
      ...(parameters !== undefined ? { parameters } : {}),
      ...(typeof value['strict'] === 'boolean' ? { strict: value['strict'] } : value['strict'] === null ? { strict: null } : {}),
      ...(outputSchema !== undefined ? { outputSchema } : {}),
      ...(allowedCallers === null ? { allowedCallers: null } : Array.isArray(allowedCallers) ? { allowedCallers: allowedCallers as readonly ('direct' | 'programmatic')[] } : {}),
      ...(typeof value['defer_loading'] === 'boolean' ? { deferLoading: value['defer_loading'] } : value['defer_loading'] === null ? { deferLoading: null } : {}),
    };
  }
  if (type === 'namespace' || type === 'tool_search' || type === 'deferred') {
    const hasConfig = Object.prototype.hasOwnProperty.call(value, 'config');
    const topLevelConfig = Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'type' && key !== 'config'));
    if (hasConfig && Object.keys(topLevelConfig).length > 0) throw new TypeError('$.tools[]: cannot combine config with top-level configured-tool fields');
    const rawConfig = hasConfig ? object(value['config'], '$.tools[].config') : topLevelConfig;
    const nested = rawConfig['tools'];
    let tools: JsonValue | undefined;
    if (nested !== undefined) {
      if (!Array.isArray(nested)) throw new TypeError(`$.tools[]${hasConfig ? '.config' : ''}.tools: expected array`);
      tools = nested.map(toolDefinitionFromWire) as unknown as JsonValue;
    }
    const config = {
      ...configuredToolConfigFromWire(rawConfig),
      ...(tools !== undefined ? { tools } : {}),
    };
    return { type, config };
  }
  return genericFromWire(value) as unknown as ToolDefinition;
}

export function modelItemStatus(value: unknown): ModelItemStatus | undefined {
  return value === 'in_progress' || value === 'completed' || value === 'incomplete' || value === 'failed'
    ? value
    : undefined;
}

const hostedCallFields: Readonly<Record<string, Readonly<Record<string, (value: unknown, path: string) => unknown>>>> = {
  file_search_call: { queries: stringsFromWire },
  web_search_call: { action: jsonObjectFromWire },
  computer_call: { call_id: string, pending_safety_checks: jsonObjectsFromWire },
  code_interpreter_call: { container_id: string },
  mcp_call: { server_label: string, name: string, arguments: string },
  mcp_list_tools: { server_label: string, tools: jsonObjectsFromWire },
  mcp_approval_request: { server_label: string, name: string, arguments: string },
  local_shell_call: { call_id: string, action: jsonObjectFromWire },
  shell_call: { call_id: string, action: jsonObjectFromWire, environment: canonicalJson },
  apply_patch_call: { call_id: string, operation: jsonObjectFromWire },
  tool_search_call: { call_id: nullableStringFromWire, execution: string, arguments: canonicalJson },
  program: { call_id: string, code: string, fingerprint: string },
};

const hostedLateFields: Readonly<Record<string, readonly string[]>> = {
  file_search_call: ['queries'], web_search_call: ['action'],
  computer_call: ['pending_safety_checks'], code_interpreter_call: ['container_id'],
  mcp_call: ['arguments'], mcp_list_tools: ['tools'], mcp_approval_request: ['arguments'],
  local_shell_call: ['action'], shell_call: ['action', 'environment'],
  apply_patch_call: ['operation'], tool_search_call: ['arguments'], program: ['code', 'fingerprint'],
};

function nullableStringFromWire(value: unknown, path: string): void {
  if (value !== null) string(value, path);
}

function nullableObjectsFromWire(value: unknown, path: string): void {
  if (value !== null) jsonObjectsFromWire(value, path);
}

const hostedOptionalFields: Readonly<Record<string, Readonly<Record<string, (value: unknown, path: string) => unknown>>>> = {
  file_search_call: { results: nullableObjectsFromWire },
  computer_call: { action: jsonObjectFromWire, actions: jsonObjectsFromWire },
  code_interpreter_call: { code: nullableStringFromWire, outputs: nullableObjectsFromWire },
  mcp_call: { output: nullableStringFromWire, error: nullableStringFromWire, approval_request_id: nullableStringFromWire },
  mcp_list_tools: { error: nullableStringFromWire },
  shell_call: { caller: callerFromWire, created_by: string },
  apply_patch_call: { caller: callerFromWire, created_by: string },
  tool_search_call: { created_by: string },
};

/**
 * The assistant message an item belongs to. A tool's result closes the message
 * before it, so what follows `results` of them is a later message.
 */
export function assistantMessageAfter(assistantMessageId: string, results: number): string {
  return results === 0 ? assistantMessageId : `${assistantMessageId}_${results}`;
}

export function outputItemFromWire(raw: unknown, assistantMessageId: string, allowPartial = false): OutputItem {
  const value = object(raw, '$.output[]');
  const type = string(value['type'], '$.output[].type');
  const id = string(value['id'], '$.output[].id');
  const fields = hostedCallFields[type];
  if (allowPartial && fields !== undefined && Object.keys(fields).some((key) => value[key] === undefined)) {
    for (const [key, decode] of Object.entries(fields)) {
      if (value[key] === undefined && hostedLateFields[type]?.includes(key)) continue;
      decode(value[key], `$.${key}`);
      if (['call_id', 'server_label', 'name', 'execution'].includes(key) && value[key] === '') throw new TypeError(`$.${key}: expected non-empty string`);
    }
    for (const [key, decode] of Object.entries(hostedOptionalFields[type] ?? {})) {
      if (value[key] !== undefined) decode(value[key], `$.${key}`);
    }
    // Native partial calls cannot satisfy the complete IR item yet; preserve their exact field set.
    return { type: 'opaque', id, assistantMessageId, dialect: 'openai.responses', nativeType: type, data: canonicalJson(value) as JsonObject };
  }
  const modelStatus = modelItemStatus(value['status']);
  const itemStatus = typeof value['status'] === 'string' && ['in_progress', 'searching', 'interpreting', 'generating', 'completed', 'incomplete', 'failed'].includes(value['status'])
    ? { status: value['status'] as 'in_progress' | 'searching' | 'interpreting' | 'generating' | 'completed' | 'incomplete' | 'failed' }
    : {};
  const assistantModel = { assistantMessageId, ...(modelStatus !== undefined ? { status: modelStatus } : {}) };
  const assistantHosted = { assistantMessageId, ...itemStatus };
  if (type === 'message') return { type, id, role: 'assistant', content: Array.isArray(value['content']) ? value['content'].map(outputPartFromWire) : typeof value['content'] === 'string' ? value['content'] : [], ...assistantModel, ...(value['phase'] === 'commentary' || value['phase'] === 'final_answer' ? { phase: value['phase'] } : {}) };
  if (type === 'reasoning') return { type, id, content: Array.isArray(value['content']) ? value['content'].map(outputPartFromWire).filter((part): part is Extract<OutputContentPart, { type: 'reasoning_text' }> => part.type === 'reasoning_text') : [], summary: Array.isArray(value['summary']) ? value['summary'].flatMap((part) => { const row = object(part, '$.summary[]'); return row['type'] === 'summary_text' && typeof row['text'] === 'string' ? [{ type: 'summary_text' as const, text: row['text'] }] : []; }) : [], ...(typeof value['encrypted_content'] === 'string' ? { encryptedContent: value['encrypted_content'] } : {}), ...assistantModel };
  if (type === 'function_call') return { type, id, callId: string(value['call_id'], '$.call_id'), callIdSource: 'provider', name: string(value['name'], '$.name'), ...(typeof value['namespace'] === 'string' ? { namespace: value['namespace'] } : {}), ...callerFromWire(value['caller']), arguments: typeof value['arguments'] === 'string' ? value['arguments'] : '', ...assistantModel };
  if (type === 'function_call_output') return { type, id, callId: string(value['call_id'], '$.call_id'), ...(typeof value['name'] === 'string' ? { name: value['name'] } : {}), ...(typeof value['namespace'] === 'string' ? { namespace: value['namespace'] } : {}), ...callerFromWire(value['caller']), output: toolOutputFromWire(value['output']), ...(typeof value['is_error'] === 'boolean' ? { isError: value['is_error'] } : {}), ...createdByFromWire(value['created_by']), ...(modelStatus !== undefined ? { status: modelStatus } : {}) };
  if (type === 'custom_tool_call') return { type, id, callId: string(value['call_id'], '$.call_id'), callIdSource: 'provider', name: string(value['name'], '$.name'), ...(typeof value['namespace'] === 'string' ? { namespace: value['namespace'] } : {}), ...callerFromWire(value['caller']), input: typeof value['input'] === 'string' ? value['input'] : '', ...assistantModel };
  if (type === 'custom_tool_call_output') return { type, id, callId: string(value['call_id'], '$.call_id'), ...(typeof value['name'] === 'string' ? { name: value['name'] } : {}), ...callerFromWire(value['caller']), output: toolOutputFromWire(value['output']), ...createdByFromWire(value['created_by']), ...(modelStatus !== undefined ? { status: modelStatus } : {}) };
  if (type === 'file_search_call') return { type, id, queries: stringsFromWire(value['queries'], '$.queries'), ...(Array.isArray(value['results']) ? { results: jsonObjectsFromWire(value['results'], '$.results') } : value['results'] === null ? { results: null } : {}), ...assistantHosted };
  if (type === 'web_search_call') return { type, id, action: jsonObjectFromWire(value['action'], '$.action'), ...assistantHosted };
  if (type === 'computer_call') return { type, id, callId: string(value['call_id'], '$.call_id'), ...(value['action'] !== undefined ? { action: jsonObjectFromWire(value['action'], '$.action') } : {}), ...(Array.isArray(value['actions']) ? { actions: jsonObjectsFromWire(value['actions'], '$.actions') } : {}), pendingSafetyChecks: Array.isArray(value['pending_safety_checks']) ? jsonObjectsFromWire(value['pending_safety_checks'], '$.pending_safety_checks') : [], ...assistantHosted };
  if (type === 'computer_call_output') return { type, id, callId: string(value['call_id'], '$.call_id'), output: { source: computerSourceFromWire(value['output']) }, ...(Array.isArray(value['acknowledged_safety_checks']) ? { acknowledgedSafetyChecks: jsonObjectsFromWire(value['acknowledged_safety_checks'], '$.acknowledged_safety_checks') } : {}), ...createdByFromWire(value['created_by']), ...itemStatus };
  if (type === 'code_interpreter_call') return { type, id, containerId: string(value['container_id'], '$.container_id'), ...optionalStringProperty('code', value['code']), ...(Array.isArray(value['outputs']) ? { outputs: jsonObjectsFromWire(value['outputs'], '$.outputs') } : value['outputs'] === null ? { outputs: null } : {}), ...assistantHosted };
  if (type === 'image_generation_call') return { type, id, ...optionalStringProperty('result', value['result']), ...assistantHosted };
  if (type === 'mcp_call') return { type, id, serverLabel: string(value['server_label'], '$.server_label'), name: string(value['name'], '$.name'), arguments: typeof value['arguments'] === 'string' ? value['arguments'] : '', ...optionalStringProperty('output', value['output']), ...optionalStringProperty('error', value['error']), ...optionalStringProperty('approvalRequestId', value['approval_request_id']), ...assistantHosted };
  if (type === 'mcp_list_tools') return { type, id, serverLabel: string(value['server_label'], '$.server_label'), tools: jsonObjectsFromWire(value['tools'], '$.tools'), ...optionalStringProperty('error', value['error']), ...assistantHosted };
  if (type === 'mcp_approval_request') return { type, id, serverLabel: string(value['server_label'], '$.server_label'), name: string(value['name'], '$.name'), arguments: typeof value['arguments'] === 'string' ? value['arguments'] : '', ...assistantHosted };
  if (type === 'mcp_approval_response') {
    if (typeof value['approve'] !== 'boolean') throw new TypeError('$.approve: expected boolean');
    return { type, id, approvalRequestId: string(value['approval_request_id'], '$.approval_request_id'), approve: value['approve'], ...optionalStringProperty('reason', value['reason']), ...itemStatus };
  }
  if (type === 'local_shell_call') return { type, id, callId: string(value['call_id'], '$.call_id'), action: jsonObjectFromWire(value['action'], '$.action'), ...assistantHosted };
  // OpenAI gives this result one ID, which is its call's.
  if (type === 'local_shell_call_output') return { type, id, callId: string(value['call_id'] ?? id, '$.call_id'), output: string(value['output'], '$.output'), ...itemStatus };
  if (type === 'shell_call') return { type, id, callId: string(value['call_id'], '$.call_id'), action: jsonObjectFromWire(value['action'], '$.action'), environment: canonicalJson(value['environment']), ...callerFromWire(value['caller']), ...createdByFromWire(value['created_by']), ...assistantHosted };
  if (type === 'shell_call_output') return { type, id, callId: string(value['call_id'], '$.call_id'), output: jsonObjectsFromWire(value['output'], '$.output'), maxOutputLength: finite(value['max_output_length']) ?? null, ...callerFromWire(value['caller']), ...createdByFromWire(value['created_by']), ...itemStatus };
  if (type === 'apply_patch_call') return { type, id, callId: string(value['call_id'], '$.call_id'), operation: jsonObjectFromWire(value['operation'], '$.operation'), ...callerFromWire(value['caller']), ...createdByFromWire(value['created_by']), ...assistantHosted };
  if (type === 'apply_patch_call_output') return { type, id, callId: string(value['call_id'], '$.call_id'), ...optionalStringProperty('output', value['output']), ...callerFromWire(value['caller']), ...createdByFromWire(value['created_by']), ...itemStatus };
  if (type === 'tool_search_call') return { type, id, callId: value['call_id'] === null ? null : string(value['call_id'], '$.call_id'), execution: string(value['execution'], '$.execution'), arguments: canonicalJson(value['arguments']), ...createdByFromWire(value['created_by']), ...assistantHosted };
  if (type === 'tool_search_output') return { type, id, callId: value['call_id'] === null ? null : string(value['call_id'], '$.call_id'), execution: string(value['execution'], '$.execution'), tools: Array.isArray(value['tools']) ? value['tools'].map(toolDefinitionFromWire) : [], ...createdByFromWire(value['created_by']), ...(value['execution'] === 'server' ? assistantHosted : itemStatus) };
  if (type === 'additional_tools') {
    const tools = Array.isArray(value['tools']) ? value['tools'].map(toolDefinitionFromWire) : [];
    const role = value['role'];
    return role === 'user' || role === 'system' || role === 'developer' ? { type, id, role, tools } : { type, id, role: 'assistant', tools, ...assistantModel };
  }
  if (type === 'compaction') return { type, id, encryptedContent: string(value['encrypted_content'], '$.encrypted_content'), ...createdByFromWire(value['created_by']), ...assistantModel };
  if (type === 'context_compaction') return { type, id, ...(typeof value['encrypted_content'] === 'string' ? { encryptedContent: value['encrypted_content'] } : {}), ...assistantModel };
  if (type === 'program') return { type, id, callId: string(value['call_id'], '$.call_id'), code: string(value['code'], '$.code'), fingerprint: string(value['fingerprint'], '$.fingerprint'), ...assistantHosted };
  if (type === 'program_output') return { type, id, callId: string(value['call_id'], '$.call_id'), result: string(value['result'], '$.result'), ...itemStatus };
  return { type: 'opaque', id, assistantMessageId, dialect: 'openai.responses', nativeType: type, data: canonicalJson(value) as JsonObject };
}
