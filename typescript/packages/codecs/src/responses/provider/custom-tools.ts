import { FidelityError, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { audioFormatRoundTrips } from '../../shared/audio-format.js';
import { pathedItems } from '../../shared/pathed-items.js';
import { MAX_NESTED_TOOL_DEPTH } from './request-tools.js';
import { modelItemStatus } from './output-items.js';

function customToolFidelityError(path: string, feature: string): never {
  throw new FidelityError([{ path, feature, fidelity: 'unsupported' }]);
}

function exactCustomFields(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
  const unexpected = Object.keys(value).find((key) => !allowed.includes(key));
  if (unexpected !== undefined) customToolFidelityError(`${path}.${unexpected}`, 'unqualified custom tool control');
}

function customRecord(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return customToolFidelityError(path, 'invalid custom tool control');
  }
  return value as Record<string, unknown>;
}

/** What a tool, a call or a part may carry besides. Whether the target takes either is its codec's to judge. */
const JUDGED = ['promptCacheBreakpoint', 'extensions'] as const;

function assertCustomToolOutputPart(value: unknown, path: string, responsesTarget: boolean): void {
  const part = customRecord(value, path);
  if (part.type === 'input_text') {
    exactCustomFields(part, ['type', 'text', ...JUDGED], path);
    if (typeof part.text === 'string') return;
  }
  if (part.type === 'input_image') {
    exactCustomFields(part, ['type', 'source', 'detail', ...JUDGED], path);
    assertCustomToolBinarySource(part.source, `${path}.source`);
    return;
  }
  if (part.type === 'input_file') {
    exactCustomFields(part, ['type', 'source', 'filename', 'detail', ...JUDGED], path);
    if (part.detail !== undefined) customToolFidelityError(`${path}.detail`, 'unpreserved custom tool output control');
    const source = customRecord(part.source, `${path}.source`);
    if (source.type === 'base64') customToolFidelityError(`${path}.source.mediaType`, 'unpreserved custom tool output control');
    // Responses sends no name beside a URL or file ID.
    if (responsesTarget && part.filename != null) customToolFidelityError(`${path}.filename`, 'unpreserved custom tool output control');
    assertCustomToolBinarySource(source, `${path}.source`);
    return;
  }
  if (part.type === 'input_audio') {
    exactCustomFields(part, ['type', 'source', 'format', ...JUDGED], path);
    const source = customRecord(part.source, `${path}.source`);
    exactCustomFields(source, ['type', 'mediaType', 'data'], `${path}.source`);
    if (
      source.type === 'base64'
      && typeof source.mediaType === 'string'
      && typeof source.data === 'string'
      && (part.format === undefined || typeof part.format === 'string')
      && audioFormatRoundTrips(part.format, source.mediaType)
    ) return;
  }
  customToolFidelityError(path, 'unsupported custom tool output part');
}

function assertCustomToolBinarySource(value: unknown, path: string): void {
  const source = customRecord(value, path);
  if (source.type === 'url') {
    exactCustomFields(source, ['type', 'url', 'mediaType'], path);
    if (source.mediaType !== undefined) customToolFidelityError(`${path}.mediaType`, 'unpreserved custom tool output control');
    if (typeof source.url === 'string') return;
  }
  if (source.type === 'file_id') {
    // The owner is admission's; the request analysis refuses a foreign one.
    exactCustomFields(source, ['type', 'fileId', 'mediaType', 'provider'], path);
    if (source.mediaType !== undefined) customToolFidelityError(`${path}.mediaType`, 'unpreserved custom tool output control');
    if (typeof source.fileId === 'string') return;
  }
  if (source.type === 'base64') {
    exactCustomFields(source, ['type', 'mediaType', 'data'], path);
    if (typeof source.mediaType === 'string' && typeof source.data === 'string') return;
  }
  customToolFidelityError(path, 'invalid custom tool output source');
}

function assertCustomToolFormat(value: unknown, path: string): void {
  const format = customRecord(value, path);
  if (format.type === 'text') {
    exactCustomFields(format, ['type'], path);
    return;
  }
  if (format.type === 'grammar') {
    exactCustomFields(format, ['type', 'syntax', 'definition'], path);
    if ((format.syntax === 'lark' || format.syntax === 'regex') && typeof format.definition === 'string') return;
  }
  customToolFidelityError(path, 'unsupported custom tool format');
}

function assertCompiledCustomToolDefinition(value: unknown, path: string): void {
  const record = customRecord(value, path);
  exactCustomFields(record, ['type', 'name', 'description', 'format', ...JUDGED], path);
  if (record.type !== 'custom' || typeof record.name !== 'string') customToolFidelityError(path, 'invalid custom tool');
  if (record.description !== undefined && record.description !== null && typeof record.description !== 'string') {
    customToolFidelityError(`${path}.description`, 'invalid custom tool description');
  }
  if (record.format !== undefined) assertCustomToolFormat(record.format, `${path}.format`);
}

function assertCompiledFunctionToolDefinition(value: unknown, path: string): void {
  const record = customRecord(value, path);
  exactCustomFields(record, ['type', 'name', 'description', 'parameters', 'strict', 'outputSchema', 'allowedCallers', 'deferLoading', ...JUDGED], path);
  if (record.type !== 'function' || typeof record.name !== 'string') customToolFidelityError(path, 'invalid nested function tool');
  if (record.description !== undefined && record.description !== null && typeof record.description !== 'string') {
    customToolFidelityError(`${path}.description`, 'invalid nested function tool description');
  }
  for (const key of ['parameters', 'outputSchema'] as const) {
    const value = record[key];
    if (value !== undefined && value !== null) customRecord(value, `${path}.${key}`);
  }
  if (record.strict !== undefined && record.strict !== null && typeof record.strict !== 'boolean') {
    customToolFidelityError(`${path}.strict`, 'invalid nested function tool strict control');
  }
  if (record.deferLoading !== undefined && record.deferLoading !== null && typeof record.deferLoading !== 'boolean') {
    customToolFidelityError(`${path}.deferLoading`, 'invalid nested function tool defer-loading control');
  }
  if (record.allowedCallers !== undefined && record.allowedCallers !== null && (
    !Array.isArray(record.allowedCallers)
    || record.allowedCallers.some((caller) => caller !== 'direct' && caller !== 'programmatic')
  )) customToolFidelityError(`${path}.allowedCallers`, 'invalid nested function tool callers');
}

function assertNamespacedCustomToolDefinition(
  value: unknown,
  path: string,
  depth: number,
): void {
  if (depth >= MAX_NESTED_TOOL_DEPTH) customToolFidelityError(path, 'nested tool declaration exceeds the compiled depth limit');
  const record = customRecord(value, path);
  if (record.type === 'custom') return assertCompiledCustomToolDefinition(record, path);
  if (record.type === 'function') return assertCompiledFunctionToolDefinition(record, path);
  exactCustomFields(record, ['type', 'config'], path);
  if (record.type !== 'namespace') customToolFidelityError(path, 'unqualified nested tool family');
  const config = customRecord(record.config, `${path}.config`);
  exactCustomFields(config, ['name', 'description', 'tools'], `${path}.config`);
  if (typeof config.name !== 'string' || config.name.length === 0 || typeof config.description !== 'string' || !Array.isArray(config.tools)) {
    customToolFidelityError(`${path}.config`, 'invalid namespace declaration');
  }
  const names = new Set<string>();
  for (const [index, nested] of config.tools.entries()) {
    const nestedPath = `${path}.config.tools[${index}]`;
    const nestedRecord = customRecord(nested, nestedPath);
    const name = nestedRecord.type === 'namespace'
      ? customRecord(nestedRecord.config, `${nestedPath}.config`).name
      : nestedRecord.name;
    if (typeof name !== 'string' || names.has(name)) customToolFidelityError(`${nestedPath}.name`, 'ambiguous nested tool identity');
    names.add(name);
    assertNamespacedCustomToolDefinition(nestedRecord, nestedPath, depth + 1);
  }
}

/**
 * The Codex default declaration form is deliberately narrower than the
 * Responses superset: developer additional tools, named namespaces, and the
 * existing exact function/custom forms only. It neither dispatches tools nor
 * admits hosted tool families.
 */
export function assertCompiledOpenAiResponsesNamespacedCustomTools(
  request: CanonicalResponseRequest,
  sameNative: boolean,
): void {
  const input = Array.isArray(request.input) ? request.input : [];
  const additional = input.filter((item) => item.type === 'additional_tools');
  const namespacedCalls = input.filter((item) => item.type === 'custom_tool_call' && item.namespace !== undefined);
  const namespacedFunctions = input.filter((item) => (
    item.type === 'function_call' || item.type === 'function_call_output'
  ) && item.namespace !== undefined);
  if (additional.length === 0 && namespacedCalls.length === 0 && namespacedFunctions.length === 0) return;
  if (!sameNative) customToolFidelityError('$.input', 'cross-native namespaced custom tool round trip');

  const additionalIds = new Set<string>();
  for (const [index, item] of input.entries()) {
    if (item.type !== 'additional_tools') continue;
    const path = `$.input[${index}]`;
    const record = customRecord(item, path);
    exactCustomFields(record, ['type', 'id', 'idSource', 'role', 'tools'], path);
    if (record.type !== 'additional_tools' || (record.id !== undefined && typeof record.id !== 'string') || record.role !== 'developer' || !Array.isArray(record.tools)) {
      customToolFidelityError(path, 'invalid additional tools declaration');
    }
    // Codex's responses-lite variant omits id; synthesize a positional identity for
    // the ambiguity check only — never round-tripped onto the wire (see inputItem egress).
    const additionalId = typeof record.id === 'string' ? record.id : `additional_tools_${index}`;
    if (additionalIds.has(additionalId)) customToolFidelityError(`${path}.id`, 'ambiguous additional tools identity');
    additionalIds.add(additionalId);
    for (const [toolIndex, tool] of record.tools.entries()) {
      const toolPath = `${path}.tools[${toolIndex}]`;
      const toolRecord = customRecord(tool, toolPath);
      if (toolRecord.type !== 'namespace') customToolFidelityError(toolPath, 'unqualified additional tool family');
      // OpenAI accepts a namespace declared more than once, in one item or across items:
      // Codex declares its namespaces again when its tool set changes mid-conversation.
      assertNamespacedCustomToolDefinition(toolRecord, toolPath, 0);
    }
  }

  for (const [index, item] of input.entries()) {
    if ((item.type !== 'function_call' && item.type !== 'function_call_output') || item.namespace === undefined) continue;
    const path = `$.input[${index}]`;
    const record = customRecord(item, path);
    if (record.type === 'function_call') {
      exactCustomFields(record, ['type', 'id', 'idSource', 'assistantMessageId', 'callId', 'callIdSource', 'name', 'arguments', 'argumentsMalformed', 'namespace', 'status', 'caller', 'extensions'], path);
      if (
        typeof record.assistantMessageId !== 'string'
        || typeof record.callId !== 'string'
        || record.callIdSource !== 'provider'
        || typeof record.name !== 'string'
        || typeof record.arguments !== 'string'
        || typeof record.namespace !== 'string'
        || record.namespace.length === 0
      ) customToolFidelityError(path, 'invalid namespaced function call replay');
      if (record.status !== undefined && modelItemStatus(record.status) === undefined) {
        customToolFidelityError(`${path}.status`, 'invalid namespaced function call lifecycle status');
      }
    } else {
      exactCustomFields(record, ['type', 'id', 'idSource', 'callId', 'output', 'name', 'namespace', 'status', 'caller', 'createdBy', 'extensions'], path);
      if (typeof record.callId !== 'string' || typeof record.namespace !== 'string' || record.namespace.length === 0) {
        customToolFidelityError(path, 'invalid namespaced function output replay');
      }
      if (typeof record.output !== 'string' && !Array.isArray(record.output)) {
        customToolFidelityError(`${path}.output`, 'invalid namespaced function output replay');
      }
      if (record.status !== undefined && modelItemStatus(record.status) === undefined) {
        customToolFidelityError(`${path}.status`, 'invalid namespaced function output lifecycle status');
      }
      if (Array.isArray(record.output)) {
        for (const [partIndex, part] of record.output.entries()) assertCustomToolOutputPart(part, `${path}.output[${partIndex}]`, true);
      }
    }
  }

  for (const [index, item] of input.entries()) {
    if (item.type !== 'custom_tool_call' || item.namespace === undefined) continue;
    const path = `$.input[${index}]`;
    const record = customRecord(item, path);
    exactCustomFields(record, ['type', 'id', 'idSource', 'assistantMessageId', 'callId', 'callIdSource', 'name', 'namespace', 'input', 'status', 'caller', ...JUDGED], path);
    if (typeof record.namespace !== 'string' || record.namespace.length === 0) {
      customToolFidelityError(`${path}.namespace`, 'invalid custom tool namespace');
    }
  }
}

/**
 * The sealed Responses custom-tool behavior admits OpenAI's same-native custom
 * contract, or a cross-native Group that approves the reviewed custom-tool
 * approximation, whose target codec sends each custom tool as a function tool.
 * Keep this projection check local: generic canonical ingress intentionally
 * represents a broader Responses superset for other dialects.
 */
export function assertCompiledOpenAiResponsesCustomTools(
  request: CanonicalResponseRequest,
  admitted: boolean,
  responsesTarget = true,
): void {
  const customTools = request.tools?.some((tool) => tool.type === 'custom') ?? false;
  // Responses takes earlier calls in `instructions` as well as in `input`.
  const items = pathedItems(request).filter(({ item }) => item.type === 'custom_tool_call' || item.type === 'custom_tool_call_output');
  const choice = request.toolChoice;
  const customChoice = choice !== undefined && choice !== null && typeof choice === 'object' && (
    choice.type === 'custom' || choice.type === 'allowed_tools' && choice.tools.some((target) => target.type === 'custom')
  );
  if (!customTools && items.length === 0 && !customChoice) return;
  if (!admitted) customToolFidelityError('$.tools', 'cross-native custom tool round trip');

  for (const [index, tool] of request.tools?.entries() ?? []) {
    if (tool.type !== 'custom') continue;
    assertCompiledCustomToolDefinition(tool, `$.tools[${index}]`);
  }

  for (const { item, path } of items) {
    const record = customRecord(item, path);
    // Whether the target takes `caller`, a result's `name` or an unknown field is its codec's to judge.
    if (record.type === 'custom_tool_call') {
      exactCustomFields(record, ['type', 'id', 'idSource', 'assistantMessageId', 'callId', 'callIdSource', 'name', 'namespace', 'input', 'status', 'caller', ...JUDGED], path);
      // A translated tool may come back without a provider ID. Stored Responses
      // history then carries the ID the router returned to the caller.
      const translatedId = !responsesTarget && request.fidelity === 'best_effort' && record.callIdSource === 'router';
      if (
        typeof record.assistantMessageId !== 'string'
        || typeof record.callId !== 'string'
        || (record.callIdSource !== 'provider' && !translatedId)
        || typeof record.name !== 'string'
        || typeof record.input !== 'string'
        || record.namespace !== undefined && typeof record.namespace !== 'string'
      ) customToolFidelityError(path, 'invalid custom tool call replay');
    } else {
      exactCustomFields(record, ['type', 'id', 'idSource', 'callId', 'output', 'name', 'status', 'createdBy', 'caller', ...JUDGED], path);
      if (typeof record.callId !== 'string' || (typeof record.output !== 'string' && !Array.isArray(record.output))) {
        customToolFidelityError(path, 'invalid custom tool output replay');
      }
      if (Array.isArray(record.output)) {
        for (const [partIndex, part] of record.output.entries()) assertCustomToolOutputPart(part, `${path}.output[${partIndex}]`, responsesTarget);
      }
    }
  }

  if (customChoice) {
    const record = customRecord(choice, '$.toolChoice');
    if (record.type === 'allowed_tools') {
      exactCustomFields(record, ['type', 'mode', 'tools'], '$.toolChoice');
      if (!Array.isArray(record.tools)) customToolFidelityError('$.toolChoice.tools', 'invalid custom tool choice');
      for (const [index, target] of record.tools.entries()) {
        const targetRecord = customRecord(target, `$.toolChoice.tools[${index}]`);
        if (targetRecord.type === 'custom') {
          exactCustomFields(targetRecord, ['type', 'name'], `$.toolChoice.tools[${index}]`);
          if (typeof targetRecord.name !== 'string') customToolFidelityError(`$.toolChoice.tools[${index}].name`, 'invalid custom tool choice');
        }
      }
    } else {
      exactCustomFields(record, ['type', 'name'], '$.toolChoice');
      if (typeof record.name !== 'string') customToolFidelityError('$.toolChoice.name', 'invalid custom tool choice');
    }
  }
}
