import {
  type SensitiveValueRegistry,
  type InputItem,
  type OutputContentPart,
  isRouterReasoningId,
  FidelityError,
  createCanonicalIdGenerator,
  isRouterItemId,
  type JsonValue,
  type OutputItem,
} from '@tokedex/core/ir';
import { restoreUnsignedThinking, withoutNoReplayStateMarker, envelopedReplayState, opaqueEncryptedContent } from './encrypted-content.js';
import { object, string, enumString, optionalEnumString, exactObject, mapKnownKeys, exactJson } from './wire-values.js';
import { WireParseError } from '../../shared/errors.js';
import { attachExtension, extensionFor, outputPartFromWire, inputPart, outputPartToWire, inputPartToWire } from './content-parts.js';
import { decodeTool } from './tools.js';
import { WIRE_TO_CANONICAL_KEYS } from './wire-keys.js';
import { assertResponsesInputReplay } from '../input-replay.js';
import { mergeExtension } from '../wire-common.js';
import { outputItemToWire } from './output-items.js';

const ASSISTANT_ITEM_TYPES = new Set([
  'reasoning', 'function_call', 'custom_tool_call', 'file_search_call', 'web_search_call', 'computer_call',
  'code_interpreter_call', 'image_generation_call', 'mcp_call', 'mcp_list_tools', 'mcp_approval_request',
  'local_shell_call', 'shell_call', 'apply_patch_call', 'tool_search_call', 'program', 'compaction', 'context_compaction',
]);

// A provider-executed tool search returns its output inside the assistant message.
function isAssistantItem(row: Record<string, unknown>): boolean {
  return typeof row['type'] === 'string' && (ASSISTANT_ITEM_TYPES.has(row['type']) || (row['type'] === 'tool_search_output' && row['execution'] === 'server'));
}

const MESSAGE_ROLES = ['user', 'system', 'developer', 'assistant'] as const;

const RESPONSES_MODEL_ITEM_STATUSES = ['in_progress', 'completed', 'incomplete'] as const;

const RESPONSES_ITEM_STATUSES = [
  'in_progress', 'searching', 'interpreting', 'generating', 'completed', 'incomplete', 'failed',
] as const;

const MESSAGE_PHASES = ['commentary', 'final_answer'] as const;

const STRUCTURED_ITEM_KEYS = new Set([
  'type', 'id', 'status', 'role', 'queries', 'results', 'action', 'actions', 'call_id', 'output',
  'pending_safety_checks', 'acknowledged_safety_checks', 'container_id', 'code', 'outputs', 'result',
  'server_label', 'name', 'arguments', 'error', 'approval_request_id', 'approve', 'reason', 'operation',
  'environment', 'caller', 'created_by', 'max_output_length', 'execution', 'tools', 'fingerprint',
  'encrypted_content',
]);

function inputItemFromWire(
  raw: unknown,
  assistantMessageId: string,
  secrets: SensitiveValueRegistry,
  path: string,
): InputItem {
  const value = restoreUnsignedThinking(object(raw, path), path);
  // OpenAI accepts input-message objects in the compact `{ role, content }`
  // form. Native SDK clients use that form for user messages. It is
  // semantically identical to `type: "message"`; synthesize only that
  // discriminator while retaining the strict requirement for every
  // non-message input item.
  const type = value['type'] === undefined && value['role'] !== undefined
    ? 'message'
    : string(value['type'], `${path}.type`);
  const id = typeof value['id'] === 'string' ? value['id'] : undefined;
  if (type === 'item_reference') {
    if (Object.prototype.hasOwnProperty.call(value, 'status')) {
      throw new WireParseError(`${path}.status: unsupported for item_reference`);
    }
    return attachExtension(
      { type, id: string(value['id'], `${path}.id`) },
      extensionFor(value, new Set(['type', 'id'])),
    );
  }
  if (type === 'message') {
    const role = enumString(value['role'], MESSAGE_ROLES, `${path}.role`);
    const status = optionalEnumString(value, 'status', RESPONSES_MODEL_ITEM_STATUSES, `${path}.status`);
    const phase = optionalEnumString(value, 'phase', MESSAGE_PHASES, `${path}.phase`, true);
    if (role !== 'assistant' && phase !== undefined) {
      throw new WireParseError(`${path}.phase: unsupported for ${role} message`);
    }
    const content = value['content'];
    const decodedContent = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((part, index) => role === 'assistant'
            ? outputPartFromWire(part, `${path}.content[${index}]`)
            : inputPart(part, `${path}.content[${index}]`))
        : [];
    const common = {
      type,
      ...(id !== undefined ? { id } : {}),
      role,
      content: decodedContent,
      ...(typeof value['name'] === 'string' ? { name: value['name'] } : {}),
    };
    const knownKeys = role === 'assistant'
      ? new Set(['type', 'id', 'role', 'content', 'name', 'status', 'phase'])
      : new Set(['type', 'id', 'role', 'content', 'name', 'phase']);
    return attachExtension(role === 'assistant'
      ? {
          ...common,
          role,
          assistantMessageId,
          ...(status !== undefined ? { status } : {}),
          ...(phase !== undefined ? { phase } : {}),
        }
      : { ...common, role }, extensionFor(value, knownKeys)) as InputItem;
  }
  if (type === 'reasoning') {
    const sentEncryptedContent = value['encrypted_content'] === null || typeof value['encrypted_content'] === 'string'
      ? value['encrypted_content']
      : undefined;
    const wireEncryptedContent = withoutNoReplayStateMarker(sentEncryptedContent, id, path);
    const envelopedState = envelopedReplayState(wireEncryptedContent);
    const encryptedContent = opaqueEncryptedContent(wireEncryptedContent);
    return attachExtension({
      type,
      ...(id !== undefined ? { id } : {}),
      assistantMessageId,
      content: Array.isArray(value['content'])
        ? value['content'].map((part, index) => outputPartFromWire(part, `${path}.content[${index}]`)).filter((part): part is Extract<OutputContentPart, { type: 'reasoning_text' }> => part.type === 'reasoning_text')
        : [],
      summary: Array.isArray(value['summary'])
        ? value['summary'].map((part, index) => {
            const summary = object(part, `${path}.summary[${index}]`);
            if (summary['type'] !== 'summary_text') throw new WireParseError(`${path}.summary[${index}].type: expected summary_text`);
            return attachExtension({ type: 'summary_text' as const, text: string(summary['text'], `${path}.summary[${index}].text`) }, extensionFor(summary, new Set(['type', 'text'])));
          })
        : [],
      ...(encryptedContent !== undefined && envelopedState === undefined ? { encryptedContent } : {}),
      ...(value['status'] !== undefined
        ? { status: enumString(value['status'], RESPONSES_MODEL_ITEM_STATUSES, `${path}.status`) }
        : {}),
      ...(envelopedState !== undefined
        ? { providerState: [envelopedState] as const }
        : id !== undefined && (!isRouterReasoningId(id) || typeof encryptedContent === 'string')
          ? { providerState: [{ type: 'openai.reasoning', itemId: id, ...(typeof encryptedContent === 'string' ? { encryptedContent } : {}) }] as const }
          : {}),
    }, extensionFor(value, new Set(['type', 'id', 'content', 'summary', 'encrypted_content', 'status'])));
  }
  if (type === 'function_call') {
    let providerState: Extract<InputItem, { type: 'function_call' }>['providerState'];
    if (value['extra_content'] !== undefined) {
      const extra = value['extra_content'];
      const google = extra !== null && typeof extra === 'object' && !Array.isArray(extra)
        ? (extra as Record<string, unknown>)['google'] : undefined;
      const signature = google !== null && typeof google === 'object' && !Array.isArray(google)
        ? (google as Record<string, unknown>)['thought_signature'] : undefined;
      if (extra === null || typeof extra !== 'object' || Array.isArray(extra)
        || Object.keys(extra).length !== 1
        || google === null || typeof google !== 'object' || Array.isArray(google)
        || Object.keys(google).length !== 1
        || typeof signature !== 'string' || signature.length === 0) {
        throw new FidelityError([{ path: `${path}.extra_content`, feature: 'function replay carrier', fidelity: 'unsupported' }]);
      }
      providerState = [{ type: 'google.thought_signature', signature, encoding: 'base64' }];
    }
    return attachExtension({
      type,
      ...(id !== undefined ? { id } : {}),
      assistantMessageId,
      callId: string(value['call_id'], `${path}.call_id`),
      callIdSource: 'provider',
      name: string(value['name'], `${path}.name`),
      arguments: string(value['arguments'], `${path}.arguments`),
      ...(providerState !== undefined ? { providerState } : {}),
      ...(typeof value['namespace'] === 'string' ? { namespace: value['namespace'] } : {}),
      ...(value['caller'] !== undefined && value['caller'] !== null ? { caller: exactObject(value['caller'], `${path}.caller`) } : {}),
      ...(value['status'] !== undefined
        ? { status: enumString(value['status'], RESPONSES_MODEL_ITEM_STATUSES, `${path}.status`) }
        : {}),
    }, extensionFor(value, new Set(['type', 'id', 'call_id', 'name', 'arguments', 'namespace', 'caller', 'status', 'extra_content'])));
  }
  if (type === 'function_call_output' || type === 'custom_tool_call_output') return attachExtension({
    type,
    ...(id !== undefined ? { id } : {}),
    callId: string(value['call_id'], `${path}.call_id`),
    output: Array.isArray(value['output'])
      ? value['output'].map((part, index) => inputPart(part, `${path}.output[${index}]`))
      : string(value['output'], `${path}.output`),
    ...(value['is_error'] === null || typeof value['is_error'] === 'boolean' ? { isError: value['is_error'] } : {}),
    ...(typeof value['name'] === 'string' ? { name: value['name'] } : {}),
    ...(typeof value['namespace'] === 'string' ? { namespace: value['namespace'] } : {}),
    ...(value['caller'] !== undefined && value['caller'] !== null ? { caller: exactObject(value['caller'], `${path}.caller`) } : {}),
    ...(typeof value['created_by'] === 'string' ? { createdBy: value['created_by'] } : {}),
    ...(value['status'] !== undefined
      ? { status: enumString(value['status'], RESPONSES_MODEL_ITEM_STATUSES, `${path}.status`) }
      : {}),
  }, extensionFor(value, new Set(['type', 'id', 'call_id', 'output', 'is_error', 'name', 'namespace', 'caller', 'created_by', 'status'])));
  if (type === 'custom_tool_call') return attachExtension({
    type,
    ...(id !== undefined ? { id } : {}),
    assistantMessageId,
    callId: string(value['call_id'], `${path}.call_id`),
    callIdSource: 'provider',
    name: string(value['name'], `${path}.name`),
    input: string(value['input'], `${path}.input`),
    ...(typeof value['namespace'] === 'string' ? { namespace: value['namespace'] } : {}),
    ...(value['caller'] !== undefined && value['caller'] !== null ? { caller: exactObject(value['caller'], `${path}.caller`) } : {}),
    ...(value['status'] !== undefined
      ? { status: enumString(value['status'], RESPONSES_MODEL_ITEM_STATUSES, `${path}.status`) }
      : {}),
  }, extensionFor(value, new Set(['type', 'id', 'call_id', 'name', 'input', 'namespace', 'caller', 'status'])));
  if (type === 'additional_tools') {
    const role = enumString(value['role'], MESSAGE_ROLES, `${path}.role`);
    if (!Array.isArray(value['tools'])) throw new WireParseError(`${path}.tools: expected an array`);
    return attachExtension({
      type,
      ...(id !== undefined ? { id } : {}),
      role,
      ...(role === 'assistant' ? { assistantMessageId } : {}),
      tools: value['tools'].map((entry, index) => decodeTool(entry, secrets, `${path}.tools[${index}]`)),
    }, extensionFor(value, new Set(['type', 'id', 'role', 'tools']))) as InputItem;
  }
  if (type === 'compaction_trigger') return {
    type,
    ...(id !== undefined ? { id } : {}),
    payload: exactObject(Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'type' && key !== 'id')), path),
  };
  if (type === 'context_compaction') return attachExtension({
    type,
    ...(id !== undefined ? { id } : {}),
    assistantMessageId,
    ...(typeof value['encrypted_content'] === 'string' ? { encryptedContent: value['encrypted_content'] } : {}),
    ...(value['status'] !== undefined ? { status: enumString(value['status'], RESPONSES_MODEL_ITEM_STATUSES, `${path}.status`) } : {}),
  }, extensionFor(value, new Set(['type', 'id', 'encrypted_content', 'status'])));
  if (type === 'opaque') throw new WireParseError(`${path}.type: opaque is canonical-only; use the native Responses item type`);
  const knownValue = Object.fromEntries(Object.entries(value).filter(([key, entry]) => STRUCTURED_ITEM_KEYS.has(key) && !(key === 'caller' && entry === null)));
  const knownStructuredType = ASSISTANT_ITEM_TYPES.has(type) || [
    'computer_call_output', 'mcp_approval_response', 'local_shell_call_output', 'shell_call_output',
    'apply_patch_call_output', 'tool_search_output', 'program_output',
  ].includes(type);
  if (!knownStructuredType) {
    return { type: 'opaque', ...(id !== undefined ? { id } : {}), assistantMessageId, dialect: 'openai.responses', nativeType: type, data: exactObject(value, path) };
  }
  if (Object.prototype.hasOwnProperty.call(value, 'status')) {
    knownValue['status'] = enumString(value['status'], RESPONSES_ITEM_STATUSES, `${path}.status`);
  }
  const decoded = mapKnownKeys(knownValue, WIRE_TO_CANONICAL_KEYS, path);
  const rawTools = type === 'tool_search_output' ? value['tools'] : undefined;
  return attachExtension({
    ...decoded,
    ...(Array.isArray(rawTools) ? { tools: rawTools.map((entry, index) => decodeTool(entry, secrets, `${path}.tools[${index}]`)) } : {}),
    ...(isAssistantItem(value) ? { assistantMessageId } : {}),
  }, extensionFor(value, STRUCTURED_ITEM_KEYS)) as unknown as InputItem;
}

export function decodeItems(value: unknown, secrets: SensitiveValueRegistry, path: string): readonly InputItem[] {
  assertResponsesInputReplay(value, path);
  if (!Array.isArray(value)) throw new WireParseError(`${path}: expected an array`);
  const ids = createCanonicalIdGenerator();
  let assistantMessageId = ids.next('message');
  let inAssistantRun = false;
  return value.map((entry, index) => {
    const row = object(entry, `${path}[${index}]`);
    // Compact `{ role, content }` rows are messages too (see inputItemFromWire).
    const role = row['type'] === 'message' || row['type'] === undefined ? row['role'] : undefined;
    const assistant = role === 'assistant' || isAssistantItem(row);
    if (assistant && !inAssistantRun) assistantMessageId = ids.next('message');
    inAssistantRun = assistant;
    return routerIdentified(inputItemFromWire(entry, assistantMessageId, secrets, `${path}[${index}]`));
  });
}

// A client that switches model mid-conversation echoes the ids the router
// minted for the previous provider. They identify nothing to the next one,
// so they go no further than the router.
function routerIdentified(item: InputItem): InputItem {
  if (item.type === 'item_reference' || item.id === undefined) return item;
  // One with encrypted content is known by its id, whoever made that.
  if (item.type === 'reasoning' ? !isRouterReasoningId(item.id) || item.providerState !== undefined : !isRouterItemId(item.id)) return item;
  return { ...item, idSource: 'router' };
}

export function textFromWire(value: unknown, path: string): JsonValue {
  if (value === null) return null;
  const text = object(value, path);
  const decoded: Record<string, JsonValue> = {};
  if (Object.prototype.hasOwnProperty.call(text, 'verbosity')) decoded['verbosity'] = exactJson(text['verbosity'], `${path}.verbosity`);
  if (Object.prototype.hasOwnProperty.call(text, 'format')) {
    if (text['format'] === null) decoded['format'] = null;
    else {
      const format = object(text['format'], `${path}.format`);
      const known = new Set(['type', 'name', 'description', 'schema', 'strict', 'syntax', 'definition']);
      const residual = extensionFor(format, known);
      if (residual !== undefined) throw new WireParseError(`${path}.format: unsupported fields ${Object.keys(residual).join(', ')}`);
      decoded['format'] = {
        type: exactJson(format['type'], `${path}.format.type`),
        ...(Object.prototype.hasOwnProperty.call(format, 'name') ? { name: exactJson(format['name'], `${path}.format.name`) } : {}),
        ...(Object.prototype.hasOwnProperty.call(format, 'description') ? { description: exactJson(format['description'], `${path}.format.description`) } : {}),
        ...(Object.prototype.hasOwnProperty.call(format, 'schema') ? { schema: exactObject(format['schema'], `${path}.format.schema`) } : {}),
        ...(Object.prototype.hasOwnProperty.call(format, 'strict') ? { strict: exactJson(format['strict'], `${path}.format.strict`) } : {}),
        ...(Object.prototype.hasOwnProperty.call(format, 'syntax') ? { syntax: exactJson(format['syntax'], `${path}.format.syntax`) } : {}),
        ...(Object.prototype.hasOwnProperty.call(format, 'definition') ? { definition: exactJson(format['definition'], `${path}.format.definition`) } : {}),
      };
    }
  }
  const extension = extensionFor(text, new Set(['verbosity', 'format']));
  return attachExtension(decoded, extension);
}

export function reasoningFromWire(value: unknown, path: string): JsonValue {
  if (value === null) return null;
  const reasoning = object(value, path);
  const decoded: Record<string, JsonValue> = {};
  for (const key of ['mode', 'effort', 'summary', 'context'] as const) {
    if (Object.prototype.hasOwnProperty.call(reasoning, key)) decoded[key] = exactJson(reasoning[key], `${path}.${key}`);
  }
  if (Object.prototype.hasOwnProperty.call(reasoning, 'budget_tokens')) decoded['budgetTokens'] = exactJson(reasoning['budget_tokens'], `${path}.budget_tokens`);
  return attachExtension(decoded, extensionFor(reasoning, new Set(['mode', 'effort', 'summary', 'context', 'budget_tokens'])));
}

export function inputItemToWire(item: InputItem, path: string): unknown {
  if (item.type === 'item_reference') return mergeExtension({ type: item.type, id: item.id }, item, path);
  if (item.type === 'compaction_trigger') {
    if (Object.hasOwn(item.payload, 'type')) throw new FidelityError([{ path: `${path}.payload.type`, feature: 'compaction payload cannot replace its item type', fidelity: 'unsupported' }]);
    if (Object.hasOwn(item.payload, 'id')) throw new FidelityError([{ path: `${path}.payload.id`, feature: 'compaction payload cannot replace its item id', fidelity: 'unsupported' }]);
    return mergeExtension({
      type: item.type,
      ...(item.id !== undefined ? { id: item.id } : {}),
      ...item.payload,
    }, item, path);
  }
  if (item.type === 'message') {
    const content = typeof item.content === 'string'
      ? item.content
      : item.role === 'assistant'
        ? item.content.map((part, index) => outputPartToWire(part, `${path}.content[${index}]`))
        : item.content.map((part, index) => inputPartToWire(part, `${path}.content[${index}]`));
    return mergeExtension({
      type: item.type,
      ...(item.id !== undefined ? { id: item.id } : {}),
      role: item.role,
      content,
      ...(item.name !== undefined ? { name: item.name } : {}),
      ...('status' in item && item.status !== undefined ? { status: item.status } : {}),
      ...(item.role === 'assistant' && item.phase !== undefined ? { phase: item.phase } : {}),
    }, item, path);
  }
  if (item.id === undefined) {
    const synthetic = { ...item, id: '' } as OutputItem;
    const wire = outputItemToWire(synthetic, path) as Record<string, unknown>;
    delete wire['id'];
    return wire;
  }
  return outputItemToWire(item as OutputItem, path);
}
