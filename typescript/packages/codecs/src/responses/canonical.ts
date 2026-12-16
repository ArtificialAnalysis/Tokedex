import {
  FidelityError,
  canonicalJson,
  applyProviderDegradations,
  analyzeFunctionInputSchemas,
  createCanonicalIdGenerator,
  evaluateProviderConstraints,
  fidelityReport,
  mergeFidelityReports,
  analyzeReasoningEffort,
  normalizeProviderUsage,
  isCandidateModelStreamEvent,
  type Annotation,
  type CanonicalResponse,
  type CanonicalResponseRequest,
  type CanonicalStreamEvent,
  type FidelityIssue,
  type FidelityPolicy,
  type FunctionInputSchemaTarget,
  type FunctionTool,
  type HostedCallType,
  type InputContentPart,
  type InputItem,
  type JsonObject,
  type JsonValue,
  type ModelInvocationResult,
  type ModelItemStatus,
  type ModelStreamEvent,
  type OutputContentPart,
  type OutputItem,
  type ProviderIngressContext,
  type ProviderEgressContext,
  type ProviderProfile,
  type ProviderRequestAnalysis,
  type ProviderRequestFeature,
  type Termination,
  type TokenLogprob,
  type ToolDefinition,
  type Usage,
} from '@tokedex/core/ir';
import { foreignFileReferenceIssues } from '../shared/file-reference.js';
import { createFromWire, finite, object, snake, string, toWire as genericToWire } from '../shared/wire.js';
import { webSearchUsage } from '../shared/web-search-usage.js';
import { mergeExtension, textToWire, toolChoiceToWire } from './wire-common.js';
import { inputItemToWire as publicInputItemToWire } from './public-canonical.js';
import { xaiReasoningOrigin } from './xai-origin.js';
import { audioFormatRoundTrips, openAiAudioFormat } from '../shared/audio-format.js';
import { foreignAnthropicBetaDegradation, foreignAnthropicBetaFeature, foreignAnthropicBetaIssue, hasForeignAnthropicBetas, hasOtherAnthropicOptions } from '../shared/foreign-anthropic-beta.js';
import { isImageFile, omittedFileNameIssues } from '../shared/file-name.js';
import { refuseNonImageInImage } from '../shared/image-carrier.js';
import { documentCitationFeatures, documentCitationIssues, documentCitationsDegradation, documentContextIssues, isAnthropicCitation, replayedCitationIssues, withDocumentContext } from '../shared/anthropic-document.js';
import { foreignCacheBreakpointDegradation, foreignCacheBreakpointFeature, foreignCacheBreakpointIssue, hasForeignCacheBreakpoints } from '../shared/foreign-cache-breakpoint.js';

export type OpenAiResponsesBody = Readonly<Record<string, unknown>>;

/**
 * Code-owned admission for the narrow native Responses cache-breakpoint
 * contract. Direct `encodeResponsesRequest` intentionally does not accept it;
 * only a trusted compiled provider receives this policy.
 */
export interface CompiledResponsesCacheBreakpointPolicy {
  readonly mode: 'explicit';
  readonly ttl: '30m';
  readonly placements: readonly ('message.input_text' | 'message.input_image' | 'function_call_output.input_text')[];
  readonly maxBreakpoints: number;
}

const CACHE_EXTENSION_KEYS = new Set([
  'prompt_cache_breakpoint',
  'prompt_cache_key',
  'prompt_cache_retention',
  'prompt_cache_options',
]);

function cacheFidelityError(path: string, feature: string): FidelityError {
  return new FidelityError([{ path, feature, fidelity: 'unsupported' }], 'request');
}

function assertNoCacheExtension(value: unknown, path: string): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
  const carrier = value as Record<string, unknown>;
  const key = [...CACHE_EXTENSION_KEYS].find((candidate) => Object.hasOwn(carrier, candidate));
  if (key !== undefined) throw cacheFidelityError(`${path}.${key}`, 'raw Responses cache extension');
}

function assertNoCacheToolExtensions(tools: unknown, path: string, depth = 0): void {
  if (!Array.isArray(tools)) return;
  if (depth >= MAX_NESTED_TOOL_DEPTH) {
    throw cacheFidelityError(path, 'nested Responses tool declaration exceeds the codec depth limit');
  }
  tools.forEach((tool, index) => {
    if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) return;
    const record = tool as Record<string, unknown>;
    const extensions = record['extensions'];
    if (extensions !== null && typeof extensions === 'object' && !Array.isArray(extensions)) {
      assertNoCacheExtension((extensions as Record<string, unknown>)['openai.responses'], `${path}[${index}].extensions.openai.responses`);
    }
    if (record['type'] !== 'namespace') return;
    const config = record['config'];
    if (config === null || typeof config !== 'object' || Array.isArray(config)) return;
    assertNoCacheToolExtensions((config as Record<string, unknown>)['tools'], `${path}[${index}].config.tools`, depth + 1);
  });
}

/**
 * Check the complete canonical request immediately before a compiled native
 * Responses invocation. It is deliberately strict about location, count, and
 * raw extension controls so defaults cannot inject a cache policy after the
 * Engine admits the public request.
 */
export function assertCompiledResponsesCacheBreakpoints(
  request: CanonicalResponseRequest,
  policy: CompiledResponsesCacheBreakpointPolicy,
): void {
  assertNoCacheExtension(request.extensions?.['openai.responses'], '$.extensions.openai.responses');
  assertNoCacheToolExtensions(request.tools, '$.tools');
  let count = 0;
  const assertPart = (
    part: unknown,
    path: string,
    placement: CompiledResponsesCacheBreakpointPolicy['placements'][number] | 'unsupported',
  ): void => {
    if (part === null || typeof part !== 'object' || Array.isArray(part)) return;
    const record = part as {
      readonly type?: unknown;
      readonly promptCacheBreakpoint?: unknown;
      readonly extensions?: { readonly ['openai.responses']?: unknown };
    };
    assertNoCacheExtension(record.extensions?.['openai.responses'], `${path}.extensions.openai.responses`);
    const breakpoint = record.promptCacheBreakpoint;
    if (breakpoint === undefined) return;
    if (breakpoint === null || typeof breakpoint !== 'object' || Array.isArray(breakpoint)) {
      throw cacheFidelityError(`${path}.promptCacheBreakpoint`, 'malformed Responses cache breakpoint');
    }
    const marker = breakpoint as Record<string, unknown>;
    const unexpected = Object.keys(marker).find((key) => key !== 'type' && key !== 'ttl');
    if (marker['type'] !== 'prompt_cache_breakpoint' || unexpected !== undefined) {
      throw cacheFidelityError(`${path}.promptCacheBreakpoint`, 'malformed Responses cache breakpoint');
    }
    if ((record.type !== 'input_text' && record.type !== 'input_image')
      || placement === 'unsupported' || !policy.placements.includes(placement)
      || (record.type === 'input_image') !== (placement === 'message.input_image')) {
      throw cacheFidelityError(`${path}.promptCacheBreakpoint`, 'unadmitted Responses cache breakpoint placement');
    }
    if (marker['ttl'] !== undefined) {
      throw cacheFidelityError(`${path}.promptCacheBreakpoint.ttl`, 'per-part Responses cache TTL');
    }
    count += 1;
  };
  if (Array.isArray(request.input)) {
    request.input.forEach((item, itemIndex) => {
      const path = `$.input[${itemIndex}]`;
      assertNoCacheExtension(item.extensions?.['openai.responses'], `${path}.extensions.openai.responses`);
      if (item.type === 'additional_tools') assertNoCacheToolExtensions(item.tools, `${path}.tools`);
      if (item.type === 'message' && Array.isArray(item.content)) {
        (item.content as readonly unknown[]).forEach((raw: unknown, partIndex: number) => {
          // An image file is placed as the input_image it is sent as.
          const file = raw as Partial<Extract<InputContentPart, { type: 'input_file' }>> | null;
          const part = file?.type === 'input_file' && typeof file.source === 'object' && file.source !== null
            ? responsesImageFile(file as Extract<InputContentPart, { type: 'input_file' }>) ?? raw : raw;
          const placement = item.role === 'assistant' ? 'unsupported'
            : part !== null && typeof part === 'object' && (part as { type?: unknown }).type === 'input_image'
              ? 'message.input_image' : 'message.input_text';
          assertPart(part, `${path}.content[${partIndex}]`, placement);
        });
      } else if (item.type === 'function_call_output' && Array.isArray(item.output)) {
        (item.output as readonly unknown[]).forEach((part: unknown, partIndex: number) => assertPart(part, `${path}.output[${partIndex}]`, 'function_call_output.input_text'));
      } else if (item.type === 'custom_tool_call_output' && Array.isArray(item.output)) {
        (item.output as readonly unknown[]).forEach((part: unknown, partIndex: number) => assertPart(part, `${path}.output[${partIndex}]`, 'unsupported'));
      }
    });
  }
  if (count > policy.maxBreakpoints) throw cacheFidelityError('$.input', 'too many Responses cache breakpoints');
  const promptCache = request.promptCache;
  // Cache controls reach the upstream whether or not any breakpoint marks the
  // input, so they face the same admission in both cases.
  const declaresControls = promptCache !== undefined && promptCache !== null
    && (promptCache.mode !== undefined || promptCache.ttl !== undefined);
  if (count === 0 && !declaresControls) return;
  if (
    promptCache === undefined
    || promptCache === null
    || promptCache.mode !== policy.mode
    || promptCache.ttl !== policy.ttl
  ) {
    throw cacheFidelityError('$.promptCache', 'unadmitted Responses cache controls');
  }
}

const CONFIGURED_TOOL_TO_WIRE_KEYS: Readonly<Record<string, string>> = {
  serverLabel: 'server_label',
  containerId: 'container_id',
  approvalRequestId: 'approval_request_id',
  pendingSafetyChecks: 'pending_safety_checks',
  acknowledgedSafetyChecks: 'acknowledged_safety_checks',
  maxOutputLength: 'max_output_length',
  createdBy: 'created_by',
  vectorStoreIds: 'vector_store_ids',
  maxNumResults: 'max_num_results',
  rankingOptions: 'ranking_options',
  userLocation: 'user_location',
  searchContextSize: 'search_context_size',
  displayWidth: 'display_width',
  displayHeight: 'display_height',
  outputFormat: 'output_format',
  outputCompression: 'output_compression',
  inputFidelity: 'input_fidelity',
  serverUrl: 'server_url',
  connectorId: 'connector_id',
  fileIds: 'file_ids',
  encryptedContent: 'encrypted_content',
  allowedTools: 'allowed_tools',
  requireApproval: 'require_approval',
};

const CONFIGURED_TOOL_FROM_WIRE_KEYS = Object.fromEntries(
  Object.entries(CONFIGURED_TOOL_TO_WIRE_KEYS).map(([canonical, wire]) => [wire, canonical]),
) as Readonly<Record<string, string>>;

function configuredToolConfigToWire(config: JsonObject): Record<string, unknown> {
  return Object.fromEntries(Object.entries(config).map(([key, value]) => [CONFIGURED_TOOL_TO_WIRE_KEYS[key] ?? key, value]));
}

function configuredToolConfigFromWire(config: Readonly<Record<string, unknown>>): JsonObject {
  return Object.fromEntries(Object.entries(config).map(([key, value]) => [CONFIGURED_TOOL_FROM_WIRE_KEYS[key] ?? key, value])) as JsonObject;
}

const genericFromWire = createFromWire('wire value is not finite JSON');
const MAX_NESTED_TOOL_DEPTH = 8;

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

function assertCustomToolOutputPart(value: unknown, path: string, responsesTarget: boolean): void {
  const part = customRecord(value, path);
  if (part.type === 'input_text') {
    exactCustomFields(part, ['type', 'text'], path);
    if (typeof part.text === 'string') return;
  }
  if (part.type === 'input_image') {
    exactCustomFields(part, ['type', 'source', 'detail'], path);
    assertCustomToolBinarySource(part.source, `${path}.source`);
    return;
  }
  if (part.type === 'input_file') {
    exactCustomFields(part, ['type', 'source', 'filename', 'detail'], path);
    if (part.detail !== undefined) customToolFidelityError(`${path}.detail`, 'unpreserved custom tool output control');
    const source = customRecord(part.source, `${path}.source`);
    if (source.type === 'base64') customToolFidelityError(`${path}.source.mediaType`, 'unpreserved custom tool output control');
    // Responses sends no name beside a URL or file ID.
    if (responsesTarget && part.filename != null) customToolFidelityError(`${path}.filename`, 'unpreserved custom tool output control');
    assertCustomToolBinarySource(source, `${path}.source`);
    return;
  }
  if (part.type === 'input_audio') {
    exactCustomFields(part, ['type', 'source', 'format'], path);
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
  exactCustomFields(record, ['type', 'name', 'description', 'format'], path);
  if (record.type !== 'custom' || typeof record.name !== 'string') customToolFidelityError(path, 'invalid custom tool');
  if (record.description !== undefined && record.description !== null && typeof record.description !== 'string') {
    customToolFidelityError(`${path}.description`, 'invalid custom tool description');
  }
  if (record.format !== undefined) assertCustomToolFormat(record.format, `${path}.format`);
}

function assertCompiledFunctionToolDefinition(value: unknown, path: string): void {
  const record = customRecord(value, path);
  exactCustomFields(record, ['type', 'name', 'description', 'parameters', 'strict', 'outputSchema', 'allowedCallers', 'deferLoading'], path);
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
      exactCustomFields(record, ['type', 'id', 'idSource', 'assistantMessageId', 'callId', 'callIdSource', 'name', 'arguments', 'argumentsMalformed', 'namespace', 'status'], path);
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
      exactCustomFields(record, ['type', 'id', 'idSource', 'callId', 'output', 'name', 'namespace', 'status'], path);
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
    exactCustomFields(record, ['type', 'id', 'idSource', 'assistantMessageId', 'callId', 'callIdSource', 'name', 'namespace', 'input', 'status'], path);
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
  const customItems = Array.isArray(request.input)
    && request.input.some((item) => item.type === 'custom_tool_call' || item.type === 'custom_tool_call_output');
  const choice = request.toolChoice;
  const customChoice = choice !== undefined && choice !== null && typeof choice === 'object' && (
    choice.type === 'custom' || choice.type === 'allowed_tools' && choice.tools.some((target) => target.type === 'custom')
  );
  if (!customTools && !customItems && !customChoice) return;
  if (!admitted) customToolFidelityError('$.tools', 'cross-native custom tool round trip');

  for (const [index, tool] of request.tools?.entries() ?? []) {
    if (tool.type !== 'custom') continue;
    assertCompiledCustomToolDefinition(tool, `$.tools[${index}]`);
  }

  for (const [index, item] of Array.isArray(request.input) ? request.input.entries() : []) {
    if (item.type !== 'custom_tool_call' && item.type !== 'custom_tool_call_output') continue;
    const path = `$.input[${index}]`;
    const record = customRecord(item, path);
    if (record.type === 'custom_tool_call') {
      exactCustomFields(record, ['type', 'id', 'idSource', 'assistantMessageId', 'callId', 'callIdSource', 'name', 'namespace', 'input', 'status'], path);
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
      exactCustomFields(record, ['type', 'id', 'idSource', 'callId', 'output', 'status'], path);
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

/** A stream `error` event may carry an explicit null code (the SDKs' `code: string | null`); a response's error may not. */
function responseErrorFromWire(raw: unknown, path: string, nullCode = false): { readonly code: string; readonly message: string } {
  const value = object(raw, path);
  if (!(nullCode && value['code'] === null)) string(value['code'], `${path}.code`);
  string(value['message'], `${path}.message`);
  if (value['param'] !== undefined && value['param'] !== null && typeof value['param'] !== 'string') {
    throw new TypeError(`${path}.param: expected a string or null`);
  }
  return { code: 'provider_error', message: 'openai: provider response failed' };
}

/** How inline file bytes leave: OpenAI takes a data URL, xAI bare base64 beside `mime_type`. */
export type ResponsesInlineFiles = 'data-url' | 'base64-with-mime-type';

function binarySource(
  source: Extract<InputContentPart, { type: 'input_image' | 'input_file' | 'input_audio' }>['source'],
  family: string,
  inlineFiles: ResponsesInlineFiles = 'data-url',
): Record<string, unknown> {
  if (source.type === 'url') return family === 'input_image' ? { image_url: source.url } : { file_url: source.url };
  if (source.type === 'file_id') return { file_id: source.fileId };
  if (family === 'input_image') return { image_url: `data:${source.mediaType};base64,${source.data}` };
  // Bytes of unknown type leave as they arrived.
  if (source.mediaType === 'application/octet-stream') return { file_data: source.data };
  return inlineFiles === 'data-url'
    ? { file_data: `data:${source.mediaType};base64,${source.data}` }
    : { file_data: source.data, mime_type: source.mediaType };
}

/** Responses input_file carries documents; an image file goes as the image it is. */
function responsesImageFile(part: Extract<InputContentPart, { type: 'input_file' }>): Extract<InputContentPart, { type: 'input_image' }> | undefined {
  const mediaType = part.source.mediaType?.trim().toLowerCase();
  if (!mediaType?.startsWith('image/')) return undefined;
  return {
    type: 'input_image',
    source: part.source.type === 'base64' ? { ...part.source, mediaType } : part.source,
    ...(part.detail != null ? { detail: part.detail } : {}),
    ...(part.promptCacheBreakpoint !== undefined ? { promptCacheBreakpoint: part.promptCacheBreakpoint } : {}),
    ...(part.extensions !== undefined ? { extensions: part.extensions } : {}),
  };
}

function computerScreenshot(source: Extract<OutputItem, { type: 'computer_call_output' }>['output']['source']): Record<string, unknown> {
  if (source.type === 'url') return { type: 'computer_screenshot', image_url: source.url };
  if (source.type === 'file_id') return { type: 'computer_screenshot', file_id: source.fileId };
  return { type: 'computer_screenshot', image_url: `data:${source.mediaType};base64,${source.data}` };
}

function inputPart(
  part: InputContentPart,
  path: string,
  cachePolicy?: CompiledResponsesCacheBreakpointPolicy,
  inlineFiles?: ResponsesInlineFiles,
): unknown {
  // Without a compiled cache policy a breakpoint is dropped here; the request
  // analysis reports it.
  switch (part.type) {
    case 'input_text': return {
      type: 'input_text', text: part.text,
      ...(part.promptCacheBreakpoint !== undefined && cachePolicy !== undefined ? { prompt_cache_breakpoint: { mode: cachePolicy.mode } } : {}),
    };
    case 'input_image': refuseNonImageInImage(part.source, path); return {
      type: 'input_image', ...binarySource(part.source, part.type), ...(part.detail != null ? { detail: part.detail } : {}),
      ...(part.promptCacheBreakpoint !== undefined && cachePolicy !== undefined ? { prompt_cache_breakpoint: { mode: cachePolicy.mode } } : {}),
    };
    case 'input_file': {
      const image = responsesImageFile(part);
      if (image !== undefined) return inputPart(image, path, cachePolicy, inlineFiles);
      // OpenAI and xAI take a name only beside inline bytes, and require one
      // there. OpenAI also takes the PDF rendering detail.
      return {
        type: 'input_file', ...binarySource(part.source, part.type, inlineFiles),
        ...(part.source.type === 'base64' ? { filename: part.filename || 'file' } : {}),
        ...(inlineFiles !== 'base64-with-mime-type' && part.detail != null ? { detail: part.detail } : {}),
      };
    }
    case 'input_audio': {
      if (part.source.type !== 'base64') throw new FidelityError([{ path, feature: 'non-base64 input audio', fidelity: 'unsupported' }]);
      return { type: 'input_audio', input_audio: { data: part.source.data, format: openAiAudioFormat(part) } };
    }
    case 'input_video': throw new FidelityError([{ path, feature: 'input_video', fidelity: 'unsupported' }]);
  }
}

// A Messages document's context goes just before it as text; the request
// analysis reports that.
function encodedInputParts(
  parts: readonly InputContentPart[],
  path: string,
  cachePolicy?: CompiledResponsesCacheBreakpointPolicy,
  inlineFiles?: ResponsesInlineFiles,
): unknown[] {
  return withDocumentContext(parts, (part, index) => inputPart(part, `${path}[${index}]`, cachePolicy, inlineFiles), (text) => ({ type: 'input_text', text }));
}

function carriesNoReasoning(item: InputItem): boolean {
  return item.type === 'reasoning'
    && (item.id === undefined || item.idSource === 'router')
    && item.summary.length === 0
    && item.content.every((part) => part.text === '')
    && item.encryptedContent == null
    && (item.providerState ?? []).length === 0;
}

function inputItem(
  item: InputItem,
  index: number,
  context?: ProviderEgressContext,
  cachePolicy?: CompiledResponsesCacheBreakpointPolicy,
  inlineFiles?: ResponsesInlineFiles,
): unknown {
  const path = `$.input[${index}]`;
  const providerId = item.type !== 'item_reference' && item.id !== undefined && item.idSource !== 'router' ? { id: item.id } : {};
  if (item.type === 'message') {
    return mergeExtension({
      type: 'message', role: item.role,
      content: typeof item.content === 'string' ? item.content : item.role === 'assistant' ? item.content.map((part) => outputPart(part as OutputContentPart)) : encodedInputParts(item.content as readonly InputContentPart[], `${path}.content`, cachePolicy, inlineFiles),
      ...providerId, ...(item.name !== undefined ? { name: item.name } : {}),
      ...(item.role === 'assistant' && item.status !== undefined ? { status: item.status } : {}),
      ...(item.role === 'assistant' && item.phase != null ? { phase: item.phase } : {}),
    }, item, path);
  }
  if (xaiReasoningOrigin(item) && !(item.type === 'reasoning' && item.providerState?.[0]?.type === 'xai.reasoning')) {
    throw new FidelityError([{
      code: 'provider.fidelity.openai.foreign_reasoning_state', path, feature: 'xAI reasoning reference', fidelity: 'unsupported',
      reason: 'The item refers to reasoning xAI returned; OpenAI Responses is never sent its id.',
    }]);
  }
  if (item.type === 'reasoning' && item.providerState?.[0]?.type === 'minimax.thinking') {
    throw new FidelityError([{
      code: 'provider.fidelity.openai.foreign_reasoning_state', path: `${path}.providerState`, feature: 'MiniMax signed reasoning', fidelity: 'unsupported',
      reason: 'OpenAI Responses cannot interpret or replay MiniMax signed thinking.',
    }]);
  }
  if (item.type === 'reasoning' && (item.providerState?.[0]?.type === 'bedrock.reasoning' || item.providerState?.[0]?.type === 'bedrock.redacted_reasoning')) {
    throw new FidelityError([{
      code: 'provider.fidelity.openai.foreign_reasoning_state', path: `${path}.providerState`, feature: 'Bedrock signed reasoning', fidelity: 'unsupported',
      reason: 'OpenAI Responses cannot interpret or replay Bedrock Converse signed reasoning.',
    }]);
  }
  if (item.type === 'reasoning' && item.providerState?.[0]?.type === 'xai.reasoning') {
    throw new FidelityError([{
      code: 'provider.fidelity.openai.foreign_reasoning_state', path: `${path}.providerState`, feature: 'xAI encrypted reasoning', fidelity: 'unsupported',
      reason: 'The item carries xAI encrypted reasoning, which only xAI can read; OpenAI Responses is never sent it.',
    }]);
  }
  if (item.type === 'reasoning') return { type: 'reasoning', ...providerId, summary: item.summary.map(outputPart), ...(item.content.length > 0 ? { content: item.content.map(outputPart) } : {}), ...(item.encryptedContent != null ? { encrypted_content: item.encryptedContent } : {}) };
  if (item.type === 'function_call') return { type: 'function_call', ...providerId, call_id: item.callId, name: item.name, ...(item.namespace !== undefined ? { namespace: item.namespace } : {}), arguments: item.arguments };
  if (item.type === 'function_call_output') return { type: 'function_call_output', ...providerId, call_id: item.callId, ...(item.namespace !== undefined ? { ...(item.name !== undefined ? { name: item.name } : {}), namespace: item.namespace } : {}), output: typeof item.output === 'string' ? item.output : encodedInputParts(item.output, `${path}.output`, cachePolicy, inlineFiles) };
  if (item.type === 'item_reference') return { type: 'item_reference', id: item.id };
  if (item.type === 'custom_tool_call') return { type: 'custom_tool_call', ...providerId, ...(item.status !== undefined ? { status: item.status } : {}), call_id: item.callId, name: item.name, ...(item.namespace !== undefined ? { namespace: item.namespace } : {}), input: item.input };
  if (item.type === 'custom_tool_call_output') return { type: 'custom_tool_call_output', ...providerId, ...(item.status !== undefined ? { status: item.status } : {}), call_id: item.callId, output: typeof item.output === 'string' ? item.output : encodedInputParts(item.output, `${path}.output`, cachePolicy, inlineFiles) };
  if (item.type === 'additional_tools') return mergeExtension({
    type: 'additional_tools',
    ...providerId,
    role: item.role,
    tools: item.tools.map((tool, toolIndex) => toolDefinitionToWire(tool as unknown as JsonValue, toolIndex, context, 0)),
  }, item, path);
  if (item.type === 'tool_search_call') {
    const { assistantMessageId: _assistantMessageId, arguments: searchArguments, ...rest } = item;
    return { ...genericToWire(rest as unknown as JsonValue) as object, arguments: searchArguments };
  }
  if (item.type === 'tool_search_output') {
    const { assistantMessageId: _assistantMessageId, tools, ...rest } = item as InputItem & { readonly assistantMessageId?: string; readonly type: 'tool_search_output' };
    return { ...genericToWire(rest as unknown as JsonValue) as object, tools: tools.map((tool, toolIndex) => toolDefinitionToWire(tool as unknown as JsonValue, toolIndex, context, 0)) };
  }
  if (item.type === 'computer_call_output') return { type: item.type, ...providerId, call_id: item.callId, output: computerScreenshot(item.output.source), ...(item.acknowledgedSafetyChecks !== undefined ? { acknowledged_safety_checks: genericToWire(item.acknowledgedSafetyChecks as JsonValue) } : {}) };
  if (item.type === 'opaque' && item.dialect === 'openai.responses') return item.data;
  if (item.type === 'opaque') throw new FidelityError([{ path, feature: `opaque ${item.dialect} item`, fidelity: 'unsupported' }]);
  if (item.type === 'compaction') return mergeExtension({ type: 'compaction', encrypted_content: item.encryptedContent }, item, path);
  if (item.type === 'context_compaction') {
    if (item.encryptedContent === undefined) throw new FidelityError([{
      code: 'provider.degradation.openai.context_compaction_marker_omitted', path: '$.input', feature: 'Codex context-compaction marker without encrypted state', fidelity: 'unsupported',
      reason: 'OpenAI Responses accepts durable compaction history only when encrypted state is present.',
    }]);
    return mergeExtension({ type: 'compaction', encrypted_content: item.encryptedContent }, item, path);
  }
  if (item.type === 'compaction_trigger') {
    if (Object.hasOwn(item.payload, 'type')) throw new FidelityError([{ path: `${path}.payload.type`, feature: 'compaction payload cannot replace its item type', fidelity: 'unsupported' }], 'request');
    return { type: 'compaction_trigger', ...genericToWire(item.payload) as object };
  }
  const { assistantMessageId: _assistantMessageId, ...wireItem } = item as InputItem & { readonly assistantMessageId?: string };
  return genericToWire(wireItem as unknown as JsonValue);
}

function outputPart(part: OutputContentPart | { readonly type: 'summary_text'; readonly text: string }): unknown {
  // Anthropic citations are dropped here; the request analysis reports them.
  if (part.type === 'output_text') return { type: 'output_text', text: part.text, annotations: part.annotations.filter((annotation) => !isAnthropicCitation(annotation)).map(annotationToWire), ...(part.logprobs !== undefined ? { logprobs: genericToWire(part.logprobs as unknown as JsonValue) } : {}) };
  if (part.type === 'refusal') return { type: 'refusal', refusal: part.refusal };
  if (part.type === 'reasoning_text') return { type: 'reasoning_text', text: part.text };
  if (part.type === 'summary_text') return { type: 'summary_text', text: part.text };
  if (part.type === 'output_media') throw new FidelityError([{ path: '$.content', feature: 'output_media', fidelity: 'unsupported' }]);
  return { type: 'output_audio', ...(part.id != null ? { id: part.id } : {}), ...(part.data != null ? { data: part.data } : {}), ...(part.transcript != null ? { transcript: part.transcript } : {}), ...(part.expiresAt != null ? { expires_at: part.expiresAt } : {}), ...(part.format != null ? { format: part.format } : {}) };
}

function annotationToWire(annotation: Annotation): unknown {
  if (annotation.type === 'provider_citation') {
    if (annotation.dialect !== 'openai.responses') throw new FidelityError([{ path: '$.annotation', feature: annotation.dialect, fidelity: 'unsupported' }]);
    return annotation.citation;
  }
  return genericToWire(annotation as unknown as JsonValue);
}

function tool(tool: ToolDefinition, index: number, context: ProviderEgressContext | undefined, depth = 0): unknown {
  const path = `$.tools[${index}]`;
  if (tool.type === 'function') {
    return mergeExtension({
      type: 'function',
      name: tool.name,
      ...(tool.description != null ? { description: tool.description } : {}),
      ...(Object.prototype.hasOwnProperty.call(tool, 'parameters') ? { parameters: tool.parameters } : {}),
      ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
      ...(tool.outputSchema !== undefined ? { output_schema: tool.outputSchema } : {}),
      ...(tool.allowedCallers !== undefined ? { allowed_callers: tool.allowedCallers } : {}),
      ...(tool.deferLoading !== undefined ? { defer_loading: tool.deferLoading } : {}),
    }, tool, path);
  }
  if (tool.type === 'mcp') {
    if (context === undefined) throw new FidelityError([{ path, feature: 'MCP tool declaration analysis without egress context', fidelity: 'unsupported' }]);
    return mergeExtension({
      type: 'mcp', server_label: tool.serverLabel,
      ...(tool.serverUrl !== undefined ? { server_url: tool.serverUrl } : {}),
      ...(tool.connectorId !== undefined ? { connector_id: tool.connectorId } : {}),
      ...(tool.authorization !== undefined ? { authorization: context.sensitiveValues.resolve(tool.authorization) } : {}),
      ...(tool.headers !== undefined ? { headers: Object.fromEntries(Object.entries(tool.headers).map(([name, reference]) => [name, context.sensitiveValues.resolve(reference)])) } : {}),
      ...(tool.allowedTools !== undefined ? { allowed_tools: genericToWire(tool.allowedTools as JsonValue) } : {}),
      ...(tool.requireApproval !== undefined ? { require_approval: genericToWire(tool.requireApproval as JsonValue) } : {}),
    }, tool, path);
  }
  if (tool.type === 'namespace' || tool.type === 'tool_search' || tool.type === 'deferred') {
    if (depth >= MAX_NESTED_TOOL_DEPTH) {
      throw new FidelityError([{ path, feature: 'nested tool declaration exceeds the codec depth limit', fidelity: 'unsupported' }]);
    }
    const nested = tool.config['tools'];
    if (nested !== undefined && !Array.isArray(nested)) {
      throw new FidelityError([{ path: `${path}.config.tools`, feature: 'non-array configured tools', fidelity: 'unsupported' }]);
    }
    const { tools: _tools, ...config } = tool.config;
    const wireConfig = configuredToolConfigToWire(config);
    if ('type' in wireConfig) throw new FidelityError([{ path: `${path}.config.type`, feature: 'canonical field override', fidelity: 'unsupported' }]);
    return mergeExtension({
      type: tool.type,
      ...wireConfig,
      ...(Array.isArray(nested)
        ? { tools: nested.map((entry, nestedIndex) => toolDefinitionToWire(entry, nestedIndex, context, depth + 1)) }
        : {}),
    }, tool, path);
  }
  const { extensions: _extensions, ...rest } = tool;
  return mergeExtension(genericToWire(rest as unknown as JsonValue) as Record<string, unknown>, tool, path);
}

function toolDefinitionToWire(raw: JsonValue, index: number, context: ProviderEgressContext | undefined, depth = 0): unknown {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return genericToWire(raw);
  return tool(raw as unknown as ToolDefinition, index, context, depth);
}

function nestedFunctionSchemaTargets(rawTools: unknown, basePath: string): FunctionInputSchemaTarget[] {
  if (!Array.isArray(rawTools)) return [];
  const targets: FunctionInputSchemaTarget[] = [];
  for (const [index, raw] of rawTools.entries()) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    if (entry['type'] === 'function' && typeof entry['name'] === 'string') {
      targets.push({ tool: entry as unknown as FunctionTool, path: `${basePath}[${index}].parameters` });
      continue;
    }
    if (entry['type'] === 'namespace' || entry['type'] === 'tool_search' || entry['type'] === 'deferred') {
      const config = entry['config'];
      if (config !== null && typeof config === 'object' && !Array.isArray(config)) {
        targets.push(...nestedFunctionSchemaTargets((config as Record<string, unknown>)['tools'], `${basePath}[${index}].config.tools`));
      }
    }
  }
  return targets;
}

function functionSchemaTargets(request: CanonicalResponseRequest) {
  const targets = nestedFunctionSchemaTargets(request.tools, '$.tools');
  if (!Array.isArray(request.input)) return targets;
  for (const [itemIndex, item] of request.input.entries()) {
    if (item.type !== 'additional_tools' && item.type !== 'tool_search_output') continue;
    targets.push(...nestedFunctionSchemaTargets(item.tools, `$.input[${itemIndex}].tools`));
  }
  return targets;
}

const CONTROL_KEYS: readonly (keyof CanonicalResponseRequest)[] = [
  'background', 'store', 'previousResponseId', 'conversation', 'prompt', 'truncation', 'contextManagement', 'user',
  'toolChoice', 'parallelToolCalls', 'maxToolCalls', 'temperature', 'topP', 'maxOutputTokens', 'text', 'reasoning', 'include',
  'metadata', 'serviceTier', 'promptCache', 'candidateCount', 'stop', 'topK', 'frequencyPenalty', 'presencePenalty', 'logitBias',
  'seed', 'logprobs', 'modalities', 'audio', 'bestOf', 'echo', 'suffix',
];

const UNSUPPORTED_CONTROLS: readonly (keyof CanonicalResponseRequest)[] = [
  'stop', 'topK', 'frequencyPenalty', 'presencePenalty', 'logitBias', 'seed', 'bestOf', 'echo', 'suffix',
];

// OpenAI Responses context management only compacts; an edit from another
// dialect names a history shape this target never built, so forwarding it
// would put an unreadable control on the wire.
const NATIVE_CONTEXT_MANAGEMENT_EDITS: ReadonlySet<unknown> = new Set(['compaction']);

function carriesForeignContextManagement(request: CanonicalResponseRequest): boolean {
  return request.contextManagement != null
    && request.contextManagement.some((edit) => !NATIVE_CONTEXT_MANAGEMENT_EDITS.has(edit['type']));
}

// Bedrock serves the Responses wire, but answers 400 to a metadata value outside
// this grammar, such as the JSON Claude Code sends as its user id.
const BEDROCK_METADATA_VALUE = /^[a-zA-Z0-9\s:_@$#=/+,.-]{0,256}$/u;

function carriesRefusedMetadata(request: CanonicalResponseRequest, profile: ProviderProfile): boolean {
  return profile.provider === 'amazon-bedrock' && Object.values(request.metadata ?? {}).some((value) => !BEDROCK_METADATA_VALUE.test(value));
}

function reasoningIssues(request: CanonicalResponseRequest): FidelityIssue[] {
  const reasoning = request.reasoning;
  if (reasoning === undefined || reasoning === null) return [];
  const issues: FidelityIssue[] = [];
  if (reasoning.budgetTokens !== undefined) {
    issues.push({ code: 'provider.fidelity.openai.manual_thinking_budget', path: '$.reasoning.budgetTokens', relatedPaths: ['$.reasoning.mode'], feature: 'reasoning token budget', fidelity: 'unsupported', reason: 'OpenAI Responses has no reasoning budget_tokens request field' });
  }
  if (reasoning.display !== undefined) {
    issues.push({
      code: reasoning.display === 'omitted'
        ? 'provider.degradation.openai.reasoning_display_noop'
        : 'provider.degradation.openai.reasoning_display_omitted',
      path: '$.reasoning.display',
      feature: 'Anthropic reasoning display policy',
      fidelity: 'unsupported',
      reason: 'OpenAI Responses has no reasoning display request field',
    });
  }
  if (reasoning.includeThoughts !== undefined) {
    issues.push({ path: '$.reasoning.includeThoughts', feature: 'Google thought-summary inclusion', fidelity: 'unsupported', reason: 'OpenAI Responses has no caller-controlled thought-summary request field' });
  }
  if (reasoning.mode !== undefined && reasoning.mode !== null && reasoning.mode !== 'standard' && reasoning.mode !== 'pro') {
    issues.push({ code: 'provider.fidelity.openai.manual_thinking_mode', path: '$.reasoning.mode', relatedPaths: ['$.reasoning.budgetTokens'], feature: `reasoning mode ${reasoning.mode}`, fidelity: 'unsupported', reason: 'OpenAI Responses accepts only its native standard/pro reasoning modes' });
  }
  const extension = reasoning.extensions?.['openai.responses'];
  if (extension !== undefined) {
    const typedFields = [
      ['mode', reasoning.mode],
      ['effort', reasoning.effort],
      ['summary', reasoning.summary],
      ['context', reasoning.context],
      ['display', reasoning.display],
    ] as const;
    for (const [wireKey, value] of typedFields) {
      if (value !== undefined && Object.prototype.hasOwnProperty.call(extension, wireKey)) {
        issues.push({ path: `$.reasoning.extensions.openai.responses.${wireKey}`, feature: 'canonical field override', fidelity: 'unsupported' });
      }
    }
    if (Object.prototype.hasOwnProperty.call(extension, 'budget_tokens')) {
      issues.push({ path: '$.reasoning.extensions.openai.responses.budget_tokens', feature: 'reasoning token budget', fidelity: 'unsupported', reason: 'OpenAI Responses has no reasoning budget_tokens request field' });
    }
  }
  return issues;
}

function reasoningToWire(value: NonNullable<CanonicalResponseRequest['reasoning']>): unknown {
  return mergeExtension({
    ...(value.mode !== undefined ? { mode: value.mode } : {}),
    ...(value.effort !== undefined ? { effort: value.effort } : {}),
    ...(value.summary !== undefined ? { summary: value.summary } : {}),
    ...(value.context !== undefined ? { context: value.context } : {}),
  }, value, '$.reasoning');
}

function promptToWire(value: NonNullable<CanonicalResponseRequest['prompt']>): unknown {
  return mergeExtension({
    id: value.id,
    ...(value.version !== undefined ? { version: value.version } : {}),
    ...(value.variables !== undefined ? { variables: value.variables } : {}),
  }, value, '$.prompt');
}

function controlToWire(key: keyof CanonicalResponseRequest, value: Exclude<CanonicalResponseRequest[keyof CanonicalResponseRequest], undefined | null>): unknown {
  if (key === 'text') return textToWire(value as NonNullable<CanonicalResponseRequest['text']>, '$.text');
  if (key === 'reasoning') return reasoningToWire(value as NonNullable<CanonicalResponseRequest['reasoning']>);
  if (key === 'toolChoice') return toolChoiceToWire(value as NonNullable<CanonicalResponseRequest['toolChoice']>);
  if (key === 'prompt') return promptToWire(value as NonNullable<CanonicalResponseRequest['prompt']>);
  if (key === 'metadata' || key === 'contextManagement') return value;
  return genericToWire(value as JsonValue);
}

export const RESPONSES_FILE_NAME_OMITTED = 'provider.openai.file_name_omitted';

/** The names the Responses API cannot carry, reported at the caller's paths. */
export function responsesOmittedFileNameIssues(request: CanonicalResponseRequest): FidelityIssue[] {
  return omittedFileNameIssues(
    request, RESPONSES_FILE_NAME_OMITTED, 'The Responses API takes a file name only beside inline bytes, and sends an image file as an image',
    (part) => part.source.type !== 'base64' || isImageFile(part),
  );
}

const RESPONSES_DOCUMENT_CONTEXT_INLINED = 'provider.openai.document_context_inlined';
const RESPONSES_DOCUMENT_CITATIONS_OMITTED = 'provider.degradation.openai.document_citations_omitted';
const RESPONSES_REPLAYED_CITATIONS_OMITTED = 'provider.openai.replayed_citations_omitted';
export const RESPONSES_DOCUMENT_ISSUE_CODES: ReadonlySet<string> = new Set([RESPONSES_DOCUMENT_CONTEXT_INLINED, RESPONSES_DOCUMENT_CITATIONS_OMITTED, RESPONSES_REPLAYED_CITATIONS_OMITTED]);

/** A Messages document's fields and cited history, which the Responses API has no carrier for, at the caller's paths. */
export function responsesDocumentIssues(request: CanonicalResponseRequest): FidelityIssue[] {
  return [
    ...documentContextIssues(request, RESPONSES_DOCUMENT_CONTEXT_INLINED, 'The Responses API'),
    ...documentCitationIssues(request, RESPONSES_DOCUMENT_CITATIONS_OMITTED, 'The Responses API'),
    ...replayedCitationIssues(request, RESPONSES_REPLAYED_CITATIONS_OMITTED, 'The Responses API'),
  ];
}

export function analyzeResponsesRequest(
  request: CanonicalResponseRequest,
  profile: ProviderProfile = OPENAI_RESPONSES_PROFILE,
  policy: FidelityPolicy = 'strict',
): ProviderRequestAnalysis {
  return analyzeResponsesRequestWithCachePolicy(request, profile, policy);
}

/** Compiled-only analysis; direct Responses analysis remains cache-denying. */
export function analyzeCompiledResponsesRequest(
  request: CanonicalResponseRequest,
  cachePolicy: CompiledResponsesCacheBreakpointPolicy,
  profile: ProviderProfile = OPENAI_RESPONSES_PROFILE,
  policy: FidelityPolicy = 'strict',
): ProviderRequestAnalysis {
  assertCompiledResponsesCacheBreakpoints(request, cachePolicy);
  return analyzeResponsesRequestWithCachePolicy(request, profile, policy, cachePolicy);
}

function analyzeResponsesRequestWithCachePolicy(
  request: CanonicalResponseRequest,
  profile: ProviderProfile,
  policy: FidelityPolicy,
  cachePolicy?: CompiledResponsesCacheBreakpointPolicy,
  encodeItem: typeof inputItem = inputItem,
): ProviderRequestAnalysis {
  const issues: FidelityIssue[] = [];
  const contextCompactionMarkerWithoutState = Array.isArray(request.input) && request.input.some((item) => item.type === 'context_compaction' && item.encryptedContent === undefined);
  if (Array.isArray(request.instructions)) issues.push({ path: '$.instructions', feature: 'item instructions', fidelity: 'unsupported' });
  if (typeof request.input !== 'string' && !Array.isArray(request.input)) issues.push({ path: '$.input', feature: (request.input as { readonly type: string }).type, fidelity: 'unsupported' });
  if (request.candidateCount != null && request.candidateCount !== 1) issues.push({ path: '$.candidateCount', feature: 'multiple candidates', fidelity: 'unsupported' });
  for (const key of UNSUPPORTED_CONTROLS) if (request[key] != null) issues.push({ path: `$.${key}`, feature: key, fidelity: 'unsupported' });
  if (request.logprobs?.enabled === false && request.include?.includes('message.output_text.logprobs') === true) issues.push({ path: '$.include', feature: 'logprobs requested while disabled', fidelity: 'unsupported' });
  if (request.providerOptions?.openai?.prediction != null) issues.push({ path: '$.providerOptions.openai.prediction', feature: 'Chat prediction control', fidelity: 'unsupported' });
  if (hasOtherAnthropicOptions(request)) issues.push({ path: '$.providerOptions.anthropic', feature: 'Anthropic options on OpenAI Responses target', fidelity: 'unsupported' });
  if (hasForeignAnthropicBetas(request)) issues.push(foreignAnthropicBetaIssue('provider.degradation.openai.public_beta_omitted', 'OpenAI Responses'));
  // A compiled cache policy carries content-part breakpoints natively.
  const cacheBreakpoints = hasForeignCacheBreakpoints(request, { parts: cachePolicy === undefined });
  if (cacheBreakpoints) issues.push(foreignCacheBreakpointIssue('provider.degradation.openai.cache_control_omitted', 'OpenAI Responses'));
  if (request.providerOptions?.google !== undefined) issues.push({ path: '$.providerOptions.google', feature: 'Google options on OpenAI Responses target', fidelity: 'unsupported' });
  if (request.providerOptions?.other !== undefined && Object.keys(request.providerOptions.other).length > 0) issues.push({ path: '$.providerOptions.other', feature: 'provider options for another dialect', fidelity: 'unsupported' });
  if (contextCompactionMarkerWithoutState) issues.push({
    code: 'provider.degradation.openai.context_compaction_marker_omitted', path: '$.input', feature: 'Codex context-compaction marker without encrypted state', fidelity: 'unsupported',
    reason: 'OpenAI Responses accepts durable compaction history only when encrypted state is present.',
  });
  issues.push(...responsesOmittedFileNameIssues(request), ...responsesDocumentIssues(request));
  // The Responses wire names an uploaded file by ID alone, so the ID goes
  // only to the provider that issued it; one of unknown owner was bound to
  // this target before dispatch.
  issues.push(...foreignFileReferenceIssues(request, profile.provider, 'The Responses API'));
  if (Array.isArray(request.input)) request.input.forEach((item, index) => {
    if (item.type === 'context_compaction' && item.encryptedContent === undefined) return;
    try { encodeItem(item, index, undefined, cachePolicy); } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; }
  });
  const foreignContextManagement = carriesForeignContextManagement(request);
  if (foreignContextManagement) issues.push({
    code: 'provider.degradation.openai.context_management_noop', path: '$.contextManagement', feature: 'context management edits', fidelity: 'unsupported',
    reason: 'OpenAI Responses context management has no carrier for another dialect\'s history edit.',
  });
  const refusedMetadata = carriesRefusedMetadata(request, profile);
  if (refusedMetadata) issues.push({
    code: 'provider.degradation.openai.request_metadata_omitted', path: '$.metadata', feature: 'metadata', fidelity: 'unsupported',
    reason: 'Bedrock takes a metadata value of at most 256 letters, digits, spaces and a few symbols.',
  });
  const features = new Set<ProviderRequestFeature>();
  if (refusedMetadata) features.add('request.metadata');
  if (request.parallelToolCalls != null) features.add('tool_calls.parallel');
  if (request.promptCache != null) features.add('prompt_cache.transport_hint');
  for (const feature of foreignAnthropicBetaFeature(request)) features.add(feature);
  for (const feature of foreignCacheBreakpointFeature(cacheBreakpoints)) features.add(feature);
  if (request.text?.verbosity != null) features.add('text.verbosity');
  if (contextCompactionMarkerWithoutState) features.add('responses.context_compaction_marker');
  if (foreignContextManagement) features.add('request.context_management');
  for (const feature of documentCitationFeatures(request)) features.add(feature);
  if (request.reasoning?.display !== undefined) {
    features.add(request.reasoning.display === 'omitted' ? 'reasoning.display_omitted' : 'reasoning.display');
  }
  const report = mergeFidelityReports(
    fidelityReport([...issues, ...reasoningIssues(request)]),
    analyzeFunctionInputSchemas(profile, functionSchemaTargets(request)),
    analyzeReasoningEffort(request, profile),
    evaluateProviderConstraints(profile, features),
  );
  const degraded = applyProviderDegradations(profile, features, report.issues, policy);
  return { ...degraded, features };
}

export function encodeResponsesRequest(
  request: CanonicalResponseRequest,
  context: ProviderEgressContext,
  inlineFiles?: ResponsesInlineFiles,
): OpenAiResponsesBody {
  return encodeResponsesRequestWithCachePolicy(request, context, undefined, inlineFiles);
}

// The gateway receives public reasoning handles and envelopes, then decides
// which of them the selected provider may receive.
const gatewayInputItem: typeof inputItem = (item, index, context) => {
  if (item.type !== 'reasoning' && item.type !== 'item_reference') return inputItem(item, index, context);
  const wire = publicInputItemToWire(item, `$.input[${index}]`) as Record<string, unknown>;
  if (item.type === 'reasoning' && item.idSource === 'router') delete wire['id'];
  return wire;
};

/** Encode a helper request to the public Responses endpoint on a Tokedex gateway. */
export const gatewayResponsesRequestCodec = {
  analyze(request: CanonicalResponseRequest, profile: ProviderProfile, policy: FidelityPolicy = 'strict') {
    return analyzeResponsesRequestWithCachePolicy(request, profile, policy, undefined, gatewayInputItem);
  },
  encode(request: CanonicalResponseRequest, context: ProviderEgressContext) {
    return encodeResponsesRequestWithCachePolicy(request, context, undefined, undefined, gatewayInputItem);
  },
};

/** Compiled-only encoding; direct Responses encoding remains cache-denying. */
export function encodeCompiledResponsesRequest(
  request: CanonicalResponseRequest,
  context: ProviderEgressContext,
  cachePolicy: CompiledResponsesCacheBreakpointPolicy,
): OpenAiResponsesBody {
  assertCompiledResponsesCacheBreakpoints(request, cachePolicy);
  return encodeResponsesRequestWithCachePolicy(request, context, cachePolicy);
}

function encodeResponsesRequestWithCachePolicy(
  request: CanonicalResponseRequest,
  context: ProviderEgressContext,
  cachePolicy?: CompiledResponsesCacheBreakpointPolicy,
  inlineFiles?: ResponsesInlineFiles,
  encodeItem: typeof inputItem = inputItem,
): OpenAiResponsesBody {
  const report = analyzeResponsesRequestWithCachePolicy(request, context.profile, context.fidelity.policy, cachePolicy, encodeItem);
  if (report.fidelity === 'unsupported') throw new FidelityError(report.issues, 'request');
  const result: Record<string, unknown> = {
    model: request.model,
    input: typeof request.input === 'string' ? request.input : (request.input as readonly InputItem[]).filter((item) => (item.type !== 'context_compaction' || item.encryptedContent !== undefined) && !carriesNoReasoning(item)).map((item, index) => encodeItem(item, index, context, cachePolicy, inlineFiles)),
    ...(typeof request.instructions === 'string' ? { instructions: request.instructions } : {}),
    ...(request.stream === true ? { stream: true } : {}),
    ...(request.streamOptions?.includeObfuscation != null ? { stream_options: { include_obfuscation: request.streamOptions.includeObfuscation } } : {}),
    ...(request.tools != null ? { tools: request.tools.map((entry, index) => tool(entry, index, context)) } : {}),
  };
  for (const key of CONTROL_KEYS) {
    const value = request[key];
    if (value === undefined || value === null || key === 'candidateCount' || key === 'include' || key === 'logprobs' || key === 'promptCache' || UNSUPPORTED_CONTROLS.includes(key)) continue;
    if (key === 'contextManagement' && carriesForeignContextManagement(request)) continue;
    if (key === 'metadata' && carriesRefusedMetadata(request, context.profile)) continue;
    result[snake(key)] = controlToWire(key, value);
  }
  if (request.promptCache !== undefined && request.promptCache !== null) {
    if (request.promptCache.key !== undefined) result['prompt_cache_key'] = request.promptCache.key;
    if (request.promptCache.retention !== undefined) result['prompt_cache_retention'] = request.promptCache.retention;
    const promptCacheOptions: Record<string, unknown> = {};
    if (request.promptCache.mode !== undefined) promptCacheOptions['mode'] = request.promptCache.mode;
    if (request.promptCache.ttl !== undefined) promptCacheOptions['ttl'] = request.promptCache.ttl;
    if (Object.keys(promptCacheOptions).length > 0) result['prompt_cache_options'] = promptCacheOptions;
  }
  const include = [...(request.include ?? [])];
  if (request.logprobs?.enabled === true && !include.includes('message.output_text.logprobs')) include.push('message.output_text.logprobs');
  if (include.length > 0) result['include'] = include;
  if (request.logprobs?.topLogprobs != null) result['top_logprobs'] = request.logprobs.topLogprobs;
  const openai = request.providerOptions?.openai;
  if (openai?.moderation != null) result['moderation'] = genericToWire(openai.moderation);
  if (openai?.safetyIdentifier != null) result['safety_identifier'] = openai.safetyIdentifier;
  return mergeExtension(result, request, '$');
}

function annotationFromWire(raw: unknown): Annotation {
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

function outputPartFromWire(raw: unknown): OutputContentPart {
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

function jsonObjectFromWire(value: unknown, path: string): JsonObject {
  const decoded = genericFromWire(value);
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) throw new TypeError(`${path}: expected JSON object`);
  return decoded as JsonObject;
}

// A schema's property names are the caller's own, so they keep their wire spelling.
function jsonSchemaFromWire(value: unknown, path: string): JsonObject {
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
        : jsonSchemaFromWire(value['parameters'], '$.tools[].parameters');
    const outputSchema = value['output_schema'] === null ? null : value['output_schema'] === undefined ? undefined : jsonSchemaFromWire(value['output_schema'], '$.tools[].output_schema');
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
    return { type, config } as ToolDefinition;
  }
  return genericFromWire(value) as unknown as ToolDefinition;
}

function modelItemStatus(value: unknown): ModelItemStatus | undefined {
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
  shell_call: { call_id: string, action: jsonObjectFromWire, environment: genericFromWire },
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
  shell_call: { caller: jsonObjectFromWire, created_by: string },
  apply_patch_call: { caller: jsonObjectFromWire, created_by: string },
  tool_search_call: { created_by: string },
};

function outputItemFromWire(raw: unknown, assistantMessageId: string, allowPartial = false): OutputItem {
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
  if (type === 'function_call') return { type, id, callId: string(value['call_id'], '$.call_id'), callIdSource: 'provider', name: string(value['name'], '$.name'), ...(typeof value['namespace'] === 'string' ? { namespace: value['namespace'] } : {}), arguments: typeof value['arguments'] === 'string' ? value['arguments'] : '', ...assistantModel };
  if (type === 'function_call_output') return { type, id, callId: string(value['call_id'], '$.call_id'), ...(typeof value['name'] === 'string' ? { name: value['name'] } : {}), ...(typeof value['namespace'] === 'string' ? { namespace: value['namespace'] } : {}), output: typeof value['output'] === 'string' ? value['output'] : '', ...(modelStatus !== undefined ? { status: modelStatus } : {}) };
  if (type === 'custom_tool_call') return { type, id, callId: string(value['call_id'], '$.call_id'), callIdSource: 'provider', name: string(value['name'], '$.name'), ...(typeof value['namespace'] === 'string' ? { namespace: value['namespace'] } : {}), input: typeof value['input'] === 'string' ? value['input'] : '', ...assistantModel };
  if (type === 'custom_tool_call_output') return { type, id, callId: string(value['call_id'], '$.call_id'), output: typeof value['output'] === 'string' ? value['output'] : '', ...(modelStatus !== undefined ? { status: modelStatus } : {}) };
  if (type === 'file_search_call') return { type, id, queries: stringsFromWire(value['queries'], '$.queries'), ...(Array.isArray(value['results']) ? { results: jsonObjectsFromWire(value['results'], '$.results') } : value['results'] === null ? { results: null } : {}), ...assistantHosted };
  if (type === 'web_search_call') return { type, id, action: jsonObjectFromWire(value['action'], '$.action'), ...assistantHosted };
  if (type === 'computer_call') return { type, id, callId: string(value['call_id'], '$.call_id'), ...(value['action'] !== undefined ? { action: jsonObjectFromWire(value['action'], '$.action') } : {}), ...(Array.isArray(value['actions']) ? { actions: jsonObjectsFromWire(value['actions'], '$.actions') } : {}), pendingSafetyChecks: Array.isArray(value['pending_safety_checks']) ? jsonObjectsFromWire(value['pending_safety_checks'], '$.pending_safety_checks') : [], ...assistantHosted };
  if (type === 'computer_call_output') return { type, id, callId: string(value['call_id'], '$.call_id'), output: { source: computerSourceFromWire(value['output']) }, ...(Array.isArray(value['acknowledged_safety_checks']) ? { acknowledgedSafetyChecks: jsonObjectsFromWire(value['acknowledged_safety_checks'], '$.acknowledged_safety_checks') } : {}), ...itemStatus };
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
  if (type === 'local_shell_call_output') return { type, id, callId: string(value['call_id'], '$.call_id'), output: string(value['output'], '$.output'), ...itemStatus };
  if (type === 'shell_call') return { type, id, callId: string(value['call_id'], '$.call_id'), action: jsonObjectFromWire(value['action'], '$.action'), environment: genericFromWire(value['environment']), ...(value['caller'] !== undefined ? { caller: jsonObjectFromWire(value['caller'], '$.caller') } : {}), ...(typeof value['created_by'] === 'string' ? { createdBy: value['created_by'] } : {}), ...assistantHosted };
  if (type === 'shell_call_output') return { type, id, callId: string(value['call_id'], '$.call_id'), output: jsonObjectsFromWire(value['output'], '$.output'), maxOutputLength: finite(value['max_output_length']) ?? 0, ...(value['caller'] !== undefined ? { caller: jsonObjectFromWire(value['caller'], '$.caller') } : {}), ...(typeof value['created_by'] === 'string' ? { createdBy: value['created_by'] } : {}), ...itemStatus };
  if (type === 'apply_patch_call') return { type, id, callId: string(value['call_id'], '$.call_id'), operation: jsonObjectFromWire(value['operation'], '$.operation'), ...(value['caller'] !== undefined ? { caller: jsonObjectFromWire(value['caller'], '$.caller') } : {}), ...(typeof value['created_by'] === 'string' ? { createdBy: value['created_by'] } : {}), ...assistantHosted };
  if (type === 'apply_patch_call_output') return { type, id, callId: string(value['call_id'], '$.call_id'), ...optionalStringProperty('output', value['output']), ...(value['caller'] !== undefined ? { caller: jsonObjectFromWire(value['caller'], '$.caller') } : {}), ...(typeof value['created_by'] === 'string' ? { createdBy: value['created_by'] } : {}), ...itemStatus };
  if (type === 'tool_search_call') return { type, id, callId: value['call_id'] === null ? null : string(value['call_id'], '$.call_id'), execution: string(value['execution'], '$.execution'), arguments: canonicalJson(value['arguments']), ...(typeof value['created_by'] === 'string' ? { createdBy: value['created_by'] } : {}), ...assistantHosted };
  if (type === 'tool_search_output') return { type, id, callId: value['call_id'] === null ? null : string(value['call_id'], '$.call_id'), execution: string(value['execution'], '$.execution'), tools: Array.isArray(value['tools']) ? value['tools'].map(toolDefinitionFromWire) : [], ...(typeof value['created_by'] === 'string' ? { createdBy: value['created_by'] } : {}), ...(value['execution'] === 'server' ? assistantHosted : itemStatus) };
  if (type === 'additional_tools') return { type, id, role: 'assistant', tools: Array.isArray(value['tools']) ? value['tools'].map(toolDefinitionFromWire) : [], ...assistantModel };
  if (type === 'compaction') return { type, id, encryptedContent: string(value['encrypted_content'], '$.encrypted_content'), ...assistantModel };
  if (type === 'context_compaction') return { type, id, ...(typeof value['encrypted_content'] === 'string' ? { encryptedContent: value['encrypted_content'] } : {}), ...assistantModel };
  if (type === 'program') return { type, id, callId: string(value['call_id'], '$.call_id'), code: string(value['code'], '$.code'), fingerprint: string(value['fingerprint'], '$.fingerprint'), ...assistantHosted };
  if (type === 'program_output') return { type, id, callId: string(value['call_id'], '$.call_id'), result: string(value['result'], '$.result'), ...itemStatus };
  return { type: 'opaque', id, assistantMessageId, dialect: 'openai.responses', nativeType: type, data: canonicalJson(value) as JsonObject };
}

function usageFromWire(raw: unknown, profile: ProviderProfile): Usage | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const inputTokens = finite(value['input_tokens']);
  const outputTokens = finite(value['output_tokens']);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const input = typeof value['input_tokens_details'] === 'object' && value['input_tokens_details'] !== null ? value['input_tokens_details'] as Record<string, unknown> : {};
  const output = typeof value['output_tokens_details'] === 'object' && value['output_tokens_details'] !== null ? value['output_tokens_details'] as Record<string, unknown> : {};
  return normalizeProviderUsage({
    inputTokens,
    outputTokens,
    totalTokens: finite(value['total_tokens']),
    cachedTokens: finite(input['cached_tokens']),
    cacheWriteTokens: finite(input['cache_write_tokens']),
    reasoningTokens: finite(output['reasoning_tokens']),
    acceptedPredictionTokens: finite(output['accepted_prediction_tokens']),
    rejectedPredictionTokens: finite(output['rejected_prediction_tokens']),
  }, profile);
}

function responseStatusFromWire(value: unknown): CanonicalResponse['status'] {
  if (value === undefined) return 'completed';
  if (value === 'queued' || value === 'in_progress' || value === 'completed' || value === 'incomplete' || value === 'failed' || value === 'cancelled') return value;
  throw new TypeError('$.status: expected a canonical response status');
}

function responseTerminationFromWire(
  status: CanonicalResponse['status'],
  incompleteDetails: JsonObject | null | undefined,
  output: readonly OutputItem[],
): Termination | undefined {
  if (status === 'completed') {
    return { reason: output.some((item) => item.type === 'function_call' || item.type === 'custom_tool_call') ? 'tool_calls' : 'stop' };
  }
  if (status === 'failed') return { reason: 'error' };
  if (status === 'cancelled') return { reason: 'cancelled' };
  if (status !== 'incomplete') return undefined;
  const nativeReason = incompleteDetails !== null && typeof incompleteDetails?.['reason'] === 'string'
    ? incompleteDetails['reason']
    : null;
  const reason = nativeReason === 'max_output_tokens'
    ? 'length'
    : nativeReason === 'content_filter'
      ? 'content_filter'
      : 'unknown';
  return {
    reason,
    ...(nativeReason !== null ? { nativeReason } : {}),
    ...(incompleteDetails !== undefined && incompleteDetails !== null ? { details: incompleteDetails } : {}),
  };
}

// Azure reports underlying requests separately from output items. xAI's
// successful web calls exclude failed attempts and other server tools.
function responseSearchUsage(response: Record<string, unknown>) {
  const field = (value: unknown, key: string) => typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key] : undefined;
  const search = field(response['tool_usage'], 'web_search');
  const tools = field(response['usage'], 'server_side_tool_usage_details');
  return webSearchUsage(field(search, 'num_requests')) ?? webSearchUsage(field(tools, 'web_search_calls'));
}

export function decodeResponsesResponseObject(
  raw: unknown,
  context: ProviderIngressContext,
  assistantMessageId = createCanonicalIdGenerator().next('message'),
  requireCompleteItems?: boolean,
): CanonicalResponse {
  const value = object(raw, '$');
  const providerResponseId = string(value['id'], '$.id');
  const responseId = context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 }, providerResponseId);
  const decodedUsage = usageFromWire(value['usage'], context.profile);
  const searchUsage = responseSearchUsage(value);
  const completedAt = finite(value['completed_at']);
  const status = responseStatusFromWire(value['status']);
  const partialSnapshot = requireCompleteItems === false
    || (requireCompleteItems === undefined && ['incomplete', 'failed', 'cancelled'].includes(status));
  const nativeIncompleteDetails = value['incomplete_details'];
  if (nativeIncompleteDetails !== undefined && nativeIncompleteDetails !== null
    && (typeof nativeIncompleteDetails !== 'object' || Array.isArray(nativeIncompleteDetails))) {
    throw new TypeError('$.incomplete_details: expected an object or null');
  }
  const incompleteDetails = nativeIncompleteDetails === null
    ? null
    : nativeIncompleteDetails !== undefined
      ? genericFromWire(nativeIncompleteDetails) as JsonObject
      : undefined;
  const output = Array.isArray(value['output']) ? value['output'].map((item) => {
    const row = object(item, '$.output[]');
    const inProgress = ['in_progress', 'searching', 'interpreting', 'generating', 'calling'].includes(String(row['status']));
    return outputItemFromWire(row, assistantMessageId, partialSnapshot && status !== 'completed' && inProgress);
  }) : [];
  const termination = responseTerminationFromWire(status, incompleteDetails, output);
  const prompt = typeof value['prompt'] === 'object' && value['prompt'] !== null && !Array.isArray(value['prompt'])
    ? value['prompt'] as Record<string, unknown>
    : undefined;
  return {
    id: responseId, providerResponseId, object: 'response', provider: context.profile.provider,
    model: typeof value['model'] === 'string' ? value['model'] : '', createdAt: finite(value['created_at']) ?? Math.floor(Date.now() / 1000),
    ...(completedAt !== undefined ? { completedAt } : {}), status,
    output,
    ...(searchUsage !== undefined ? { extensions: searchUsage } : {}),
    ...(decodedUsage !== undefined ? { usage: decodedUsage } : {}),
    ...(incompleteDetails !== undefined ? { incompleteDetails } : {}),
    ...(termination !== undefined ? { termination } : {}),
    ...(typeof value['previous_response_id'] === 'string' ? { previousResponseId: value['previous_response_id'] } : {}),
    ...(prompt !== undefined && typeof prompt['id'] === 'string' ? { prompt: {
      id: prompt['id'],
      ...(typeof prompt['version'] === 'string' ? { version: prompt['version'] } : {}),
      ...(typeof prompt['variables'] === 'object' && prompt['variables'] !== null && !Array.isArray(prompt['variables']) ? { variables: genericFromWire(prompt['variables']) as JsonObject } : {}),
    } } : {}),
    ...(typeof value['user'] === 'string' ? { user: value['user'] } : {}),
    ...(value['error'] !== undefined && value['error'] !== null ? { error: responseErrorFromWire(value['error'], '$.error') } : {}),
  };
}

export function decodeResponsesResponse(raw: unknown, context: ProviderIngressContext): ModelInvocationResult {
  return { responses: [decodeResponsesResponseObject(raw, context)], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
}

interface ResponsesAudioCarrier {
  readonly publicResponseId: string;
  readonly nativeResponseId: string;
  readonly itemId: string;
  readonly outputIndex: number;
  readonly contentIndex: number;
}

interface ResponsesFunctionCallCarrier {
  readonly itemId: string;
  readonly outputIndex: number;
  readonly callId: string;
  readonly name: string;
}

function functionCallCarrierKey(itemId: string, outputIndex: number): string {
  return `${outputIndex}:${itemId}`;
}

export function decodeResponsesEvent(
  raw: unknown,
  context: ProviderIngressContext,
  assistantMessageId = createCanonicalIdGenerator().next('message'),
  audioCarrier?: ResponsesAudioCarrier,
): readonly ModelStreamEvent[] {
  const value = object(raw, '$');
  const type = string(value['type'], '$.type');
  const sequenceNumber = finite(value['sequence_number']) ?? 0;
  const nativeResponse = typeof value['response'] === 'object' && value['response'] !== null ? value['response'] as Record<string, unknown> : undefined;
  const nativeResponseId = nativeResponse !== undefined && typeof nativeResponse['id'] === 'string' ? nativeResponse['id'] : typeof value['response_id'] === 'string' ? value['response_id'] : '';
  const responseId = audioCarrier?.publicResponseId
    ?? context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 }, nativeResponseId || undefined);
  const common = { type, sequenceNumber, responseId };
  let event: CanonicalStreamEvent;
  if (type.startsWith('response.') && ['response.created', 'response.queued', 'response.in_progress', 'response.completed', 'response.incomplete', 'response.failed'].includes(type) && nativeResponse !== undefined) {
    event = { ...common, type: type as Extract<CanonicalStreamEvent, { response: CanonicalResponse }>['type'], response: decodeResponsesResponseObject(nativeResponse, context, assistantMessageId, type === 'response.completed') } as CanonicalStreamEvent;
  } else if (type === 'response.output_item.added' || type === 'response.output_item.done') {
    const item = object(value['item'], '$.item');
    const inProgress = item['status'] === undefined || ['in_progress', 'searching', 'interpreting', 'generating', 'calling'].includes(String(item['status']));
    event = { ...common, type, outputIndex: finite(value['output_index']) ?? 0, item: outputItemFromWire(item, assistantMessageId, type === 'response.output_item.added' && inProgress) };
  } else if (type === 'response.content_part.added' || type === 'response.content_part.done') {
    const part = outputPartFromWire(value['part']);
    event = { ...common, type, itemId: string(value['item_id'], '$.item_id'), outputIndex: finite(value['output_index']) ?? 0, contentIndex: finite(value['content_index']) ?? 0, part };
  } else if (type === 'response.output_text.delta' || type === 'response.reasoning_text.delta' || type === 'response.reasoning_summary_text.delta') {
    const summaryIndex = finite(value['summary_index']);
    const logprobs = type === 'response.output_text.delta'
      ? Array.isArray(value['logprobs'])
        ? genericFromWire(value['logprobs'])
        : (() => { throw new TypeError('$.logprobs: expected array'); })()
      : undefined;
    event = { ...common, type, itemId: string(value['item_id'], '$.item_id'), outputIndex: finite(value['output_index']) ?? 0, contentIndex: finite(value['content_index']) ?? summaryIndex ?? 0, ...(summaryIndex !== undefined ? { summaryIndex } : {}), delta: string(value['delta'], '$.delta'), ...(logprobs !== undefined ? { logprobs } : {}) } as CanonicalStreamEvent;
  } else if (type === 'response.output_text.done' || type === 'response.reasoning_text.done' || type === 'response.reasoning_summary_text.done') {
    const summaryIndex = finite(value['summary_index']);
    const logprobs = type === 'response.output_text.done'
      ? Array.isArray(value['logprobs'])
        ? genericFromWire(value['logprobs'])
        : (() => { throw new TypeError('$.logprobs: expected array'); })()
      : undefined;
    event = { ...common, type, itemId: string(value['item_id'], '$.item_id'), outputIndex: finite(value['output_index']) ?? 0, contentIndex: finite(value['content_index']) ?? summaryIndex ?? 0, ...(summaryIndex !== undefined ? { summaryIndex } : {}), text: string(value['text'], '$.text'), ...(logprobs !== undefined ? { logprobs } : {}) } as CanonicalStreamEvent;
  } else if (type === 'response.reasoning_summary_part.added' || type === 'response.reasoning_summary_part.done') {
    const part = object(value['part'], '$.part');
    event = { ...common, type, itemId: string(value['item_id'], '$.item_id'), outputIndex: finite(value['output_index']) ?? 0, summaryIndex: finite(value['summary_index']) ?? 0, part: { type: 'summary_text', text: typeof part['text'] === 'string' ? part['text'] : '' } };
  } else if (type === 'response.output_text.annotation.added') {
    event = { ...common, type, itemId: string(value['item_id'], '$.item_id'), outputIndex: finite(value['output_index']) ?? 0, contentIndex: finite(value['content_index']) ?? 0, annotationIndex: finite(value['annotation_index']) ?? 0, annotation: annotationFromWire(value['annotation']) };
  } else if (type === 'response.refusal.delta') {
    event = { ...common, type, itemId: string(value['item_id'], '$.item_id'), outputIndex: finite(value['output_index']) ?? 0, contentIndex: finite(value['content_index']) ?? 0, delta: string(value['delta'], '$.delta') } as CanonicalStreamEvent;
  } else if (type === 'response.audio.delta' || type === 'response.audio.transcript.delta') {
    const audioResponseId = string(value['response_id'], '$.response_id');
    if (audioCarrier === undefined) throw new TypeError(`${type}: expected exactly one active output_audio carrier`);
    if (audioCarrier.nativeResponseId !== audioResponseId) throw new TypeError(`${type}: response_id does not match the native lifecycle response id`);
    event = {
      ...common,
      type,
      itemId: audioCarrier.itemId,
      outputIndex: audioCarrier.outputIndex,
      contentIndex: audioCarrier.contentIndex,
      delta: string(value['delta'], '$.delta'),
    } as CanonicalStreamEvent;
  } else if (type === 'response.refusal.done') {
    event = { ...common, type, itemId: string(value['item_id'], '$.item_id'), outputIndex: finite(value['output_index']) ?? 0, contentIndex: finite(value['content_index']) ?? 0, refusal: string(value['refusal'], '$.refusal') };
  } else if (type === 'response.audio.done' || type === 'response.audio.transcript.done') {
    const audioResponseId = string(value['response_id'], '$.response_id');
    if (audioCarrier === undefined) throw new TypeError(`${type}: expected exactly one active output_audio carrier`);
    if (audioCarrier.nativeResponseId !== audioResponseId) throw new TypeError(`${type}: response_id does not match the native lifecycle response id`);
    event = {
      ...common,
      type,
      itemId: audioCarrier.itemId,
      outputIndex: audioCarrier.outputIndex,
      contentIndex: audioCarrier.contentIndex,
    } as CanonicalStreamEvent;
  } else if (type.endsWith('.delta') && (type.includes('function_call_arguments') || type.includes('custom_tool_call_input') || type.includes('mcp_call_arguments') || type.includes('code_interpreter_call_code'))) {
    event = { ...common, type: type as Extract<CanonicalStreamEvent, { delta?: string; value?: string }>['type'], itemId: string(value['item_id'], '$.item_id'), outputIndex: finite(value['output_index']) ?? 0, delta: string(value['delta'], '$.delta') } as CanonicalStreamEvent;
  } else if (type.endsWith('.done') && (type.includes('function_call_arguments') || type.includes('custom_tool_call_input') || type.includes('mcp_call_arguments') || type.includes('code_interpreter_call_code'))) {
    const payloadField = type.includes('function_call') || type.includes('mcp_call')
      ? 'arguments'
      : type.includes('custom_tool')
        ? 'input'
        : 'code';
    event = {
      ...common,
      type: type as Extract<CanonicalStreamEvent, { delta?: string; value?: string }>['type'],
      itemId: string(value['item_id'], '$.item_id'),
      outputIndex: finite(value['output_index']) ?? 0,
      ...(type === 'response.function_call_arguments.done' ? { name: string(value['name'], '$.name') } : {}),
      value: string(value[payloadField], `$.${payloadField}`),
    } as CanonicalStreamEvent;
  } else if (type === 'error') {
    const error = responseErrorFromWire(value, '$', true);
    event = {
      ...common,
      type,
      error,
    };
  } else {
    const hostedFamily = ([
      'file_search_call', 'web_search_call', 'computer_call', 'computer_call_output', 'code_interpreter_call',
      'image_generation_call', 'mcp_call', 'mcp_list_tools', 'mcp_approval_request', 'mcp_approval_response',
      'local_shell_call', 'local_shell_call_output', 'shell_call', 'shell_call_output', 'apply_patch_call',
      'apply_patch_call_output', 'tool_search_call', 'tool_search_output', 'program', 'program_output',
    ] as const).find((family) => type.startsWith(`response.${family}.`));
    if (hostedFamily !== undefined) {
      const nativeStatus = type.slice(`response.${hostedFamily}.`.length);
      event = {
        ...common,
        type: 'response.hosted_tool.progress',
        itemId: string(value['item_id'], '$.item_id'),
        outputIndex: finite(value['output_index']) ?? 0,
        family: hostedFamily as HostedCallType,
        nativeEventType: type,
        status: nativeStatus,
        payload: canonicalJson(value) as JsonObject,
      };
    } else {
    event = { ...common, type: 'opaque', dialect: 'openai.responses', nativeType: type, data: canonicalJson(value) as JsonObject };
    }
  }
  return [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event }];
}

export interface ResponsesStreamDecoder {
  decode(raw: unknown): readonly ModelStreamEvent[];
  finish(): readonly ModelStreamEvent[];
}

/** How a host's Responses stream departs from OpenAI's own. */
export interface ResponsesStreamHost {
  /** The host streams text events without the `logprobs` field OpenAI always sends; a missing field reads as none. */
  readonly streamsTextWithoutLogprobs?: boolean;
}

export function createResponsesStreamDecoder(context: ProviderIngressContext, host: ResponsesStreamHost = {}): ResponsesStreamDecoder {
  const assistantMessageId = createCanonicalIdGenerator().next('message');
  const audioCarriers = new Map<string, ResponsesAudioCarrier>();
  const functionCallCarriers = new Map<string, ResponsesFunctionCallCarrier>();
  let responseId: string | undefined;
  let nativeResponseId: string | undefined;
  let lastSequence = -1;
  let terminal = false;

  const activeFunctionCall = (itemId: string, outputIndex: number): ResponsesFunctionCallCarrier => {
    const carrier = functionCallCarriers.get(functionCallCarrierKey(itemId, outputIndex));
    if (carrier !== undefined) return carrier;
    if ([...functionCallCarriers.values()].some((candidate) => candidate.itemId === itemId)) {
      throw new TypeError('$.output_index: does not match the active function call');
    }
    if ([...functionCallCarriers.values()].some((candidate) => candidate.outputIndex === outputIndex)) {
      throw new TypeError('$.item_id: does not match the active function call');
    }
    throw new TypeError('$.item_id: no active function call was observed');
  };

  const functionCallForWireEvent = (wire: Record<string, unknown>): ResponsesFunctionCallCarrier => {
    const itemId = string(wire['item_id'], '$.item_id');
    const outputIndex = finite(wire['output_index']);
    if (outputIndex === undefined) throw new TypeError('$.output_index: expected number');
    const carrier = activeFunctionCall(itemId, outputIndex);
    if (wire['call_id'] !== undefined && string(wire['call_id'], '$.call_id') !== carrier.callId) {
      throw new TypeError('$.call_id: does not match the active function call');
    }
    if (wire['name'] !== undefined && string(wire['name'], '$.name') !== carrier.name) {
      throw new TypeError('$.name: does not match the active function call');
    }
    return carrier;
  };

  const addFunctionCall = (carrier: ResponsesFunctionCallCarrier): void => {
    const key = functionCallCarrierKey(carrier.itemId, carrier.outputIndex);
    const existing = functionCallCarriers.get(key);
    if (existing !== undefined) {
      if (existing.callId !== carrier.callId) throw new TypeError('$.item.call_id: conflicts with the active function call');
      if (existing.name !== carrier.name) throw new TypeError('$.item.name: conflicts with the active function call');
      throw new TypeError('$.item: duplicate active function call');
    }
    if ([...functionCallCarriers.values()].some((candidate) => candidate.itemId === carrier.itemId)) {
      throw new TypeError('$.item.id: conflicts with an active function call at another output_index');
    }
    if ([...functionCallCarriers.values()].some((candidate) => candidate.outputIndex === carrier.outputIndex)) {
      throw new TypeError('$.output_index: already belongs to another active function call');
    }
    functionCallCarriers.set(key, carrier);
  };

  return {
    decode(raw) {
      if (terminal) throw new TypeError('OpenAI Responses stream received data after a terminal event');
      const wire = object(raw, '$');
      const wireType = string(wire['type'], '$.type');
      const lifecycleResponse = typeof wire['response'] === 'object' && wire['response'] !== null
        ? wire['response'] as Record<string, unknown>
        : undefined;
      const lifecycleNativeResponseId = lifecycleResponse === undefined
        ? undefined
        : string(lifecycleResponse['id'], '$.response.id');
      if (lifecycleNativeResponseId !== undefined) {
        if (nativeResponseId !== undefined && nativeResponseId !== lifecycleNativeResponseId) throw new TypeError('OpenAI Responses stream native response id changed');
        nativeResponseId = lifecycleNativeResponseId;
      }
      const responseScopedAudio = wireType === 'response.audio.delta'
        || wireType === 'response.audio.done'
        || wireType === 'response.audio.transcript.delta'
        || wireType === 'response.audio.transcript.done';
      let audioCarrier: ResponsesAudioCarrier | undefined;
      if (responseScopedAudio) {
        if (nativeResponseId === undefined) throw new TypeError(`${wireType}: native lifecycle response id was not observed`);
        const wireResponseId = string(wire['response_id'], '$.response_id');
        if (wireResponseId !== nativeResponseId) throw new TypeError(`${wireType}: response_id does not match the native lifecycle response id`);
        if (audioCarriers.size !== 1) throw new TypeError(`${wireType}: expected exactly one active output_audio carrier, found ${audioCarriers.size}`);
        audioCarrier = audioCarriers.values().next().value;
      }
      const functionArgumentEvent = wireType === 'response.function_call_arguments.delta'
        || wireType === 'response.function_call_arguments.done';
      const functionCallCarrier = functionArgumentEvent
        ? functionCallForWireEvent(wire)
        : undefined;
      const decoderInput = wireType === 'response.function_call_arguments.done'
        && wire['name'] === undefined
        && functionCallCarrier !== undefined
        ? { ...wire, name: functionCallCarrier.name }
        : host.streamsTextWithoutLogprobs === true
          && (wireType === 'response.output_text.delta' || wireType === 'response.output_text.done')
          && wire['logprobs'] === undefined
          ? { ...wire, logprobs: [] }
          : raw;
      const events = decodeResponsesEvent(decoderInput, context, assistantMessageId, audioCarrier);
      for (const wrapped of events) {
        if (!isCandidateModelStreamEvent(wrapped)) throw new TypeError('OpenAI Responses stream cannot contain an invocation-level terminal');
        if (responseId !== undefined && wrapped.event.responseId !== responseId) throw new TypeError('OpenAI Responses stream response id changed');
        responseId ??= wrapped.event.responseId;
        if (wrapped.event.sequenceNumber <= lastSequence) throw new TypeError('OpenAI Responses stream sequence number did not increase');
        lastSequence = wrapped.event.sequenceNumber;
        terminal ||= wrapped.event.type === 'response.completed' || wrapped.event.type === 'response.incomplete' || wrapped.event.type === 'response.failed' || wrapped.event.type === 'error';
        const event = wrapped.event;
        if (event.type === 'response.output_item.added') {
          if (event.item.type === 'message' && Array.isArray(event.item.content)) {
            event.item.content.forEach((part, contentIndex) => {
              if (part.type !== 'output_audio') return;
              if (nativeResponseId === undefined) throw new TypeError('OpenAI Responses output_audio carrier arrived before the native lifecycle response id');
              const carrier = { publicResponseId: event.responseId, nativeResponseId, itemId: event.item.id, outputIndex: event.outputIndex, contentIndex };
              audioCarriers.set(`${carrier.outputIndex}:${carrier.contentIndex}:${carrier.itemId}`, carrier);
            });
          } else if (event.item.type === 'function_call') {
            addFunctionCall({
              itemId: event.item.id,
              outputIndex: event.outputIndex,
              callId: event.item.callId,
              name: event.item.name,
            });
          }
        } else if (event.type === 'response.content_part.added' && event.part.type === 'output_audio') {
          if (nativeResponseId === undefined) throw new TypeError('OpenAI Responses output_audio carrier arrived before the native lifecycle response id');
          const carrier = { publicResponseId: event.responseId, nativeResponseId, itemId: event.itemId, outputIndex: event.outputIndex, contentIndex: event.contentIndex };
          audioCarriers.set(`${carrier.outputIndex}:${carrier.contentIndex}:${carrier.itemId}`, carrier);
        } else if (event.type === 'response.content_part.done' && event.part.type === 'output_audio') {
          audioCarriers.delete(`${event.outputIndex}:${event.contentIndex}:${event.itemId}`);
        } else if (event.type === 'response.output_item.done') {
          for (const [key, carrier] of audioCarriers) if (carrier.itemId === event.item.id && carrier.outputIndex === event.outputIndex) audioCarriers.delete(key);
          if (event.item.type === 'function_call') {
            const carrier = activeFunctionCall(event.item.id, event.outputIndex);
            if (event.item.callId !== carrier.callId) throw new TypeError('$.item.call_id: does not match the active function call');
            if (event.item.name !== carrier.name) throw new TypeError('$.item.name: does not match the active function call');
            functionCallCarriers.delete(functionCallCarrierKey(carrier.itemId, carrier.outputIndex));
          }
        }
        if (terminal) {
          audioCarriers.clear();
          functionCallCarriers.clear();
        }
      }
      return events;
    },
    finish() {
      if (responseId !== undefined && !terminal) throw new TypeError('OpenAI Responses stream ended before a terminal event');
      return [];
    },
  };
}

export const OPENAI_RESPONSES_PROFILE: ProviderProfile = {
  id: 'openai-responses', provider: 'openai', dialect: 'openai.responses',
  capabilities: { ordered_items: 'native', reasoning: 'native', function_tools: 'native', hosted_tools: 'native', streaming: 'native', state: 'native' },
  usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
  reasoningEffort: { named: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
  functionInputSchema: { presence: 'optional', nullability: 'nullable', topLevel: 'general_json_schema' },
  degradations: [foreignAnthropicBetaDegradation('provider.degradation.openai.public_beta_omitted', 'OpenAI Responses'), foreignCacheBreakpointDegradation('provider.degradation.openai.cache_control_omitted', 'OpenAI Responses'), {
    code: 'provider.degradation.openai.context_compaction_marker_omitted',
    when: { all: ['responses.context_compaction_marker'] },
    path: '$.input',
    feature: 'Codex context-compaction marker without encrypted state',
    action: 'omit',
    semantic: 'operational',
    source: 'responses.context_compaction_marker',
    target: 'provider_history_without_marker',
    reason: 'The marker has no provider state or model-visible content, so best-effort routing omits it.',
  }, {
    code: 'provider.degradation.openai.context_management_noop',
    when: { all: ['request.context_management'] },
    path: '$.contextManagement',
    feature: 'context management edits',
    action: 'omit',
    semantic: 'operational',
    source: 'request.context_management',
    target: 'provider_default',
    reason: 'Cross-dialect history carries no Anthropic thinking blocks, so a clear-thinking edit has nothing to clear.',
  }, {
    code: 'provider.degradation.openai.request_metadata_omitted',
    when: { all: ['request.metadata'] },
    path: '$.metadata',
    feature: 'request metadata',
    action: 'omit',
    semantic: 'advisory',
    source: 'request.metadata',
    target: 'provider_default',
    reason: 'This host refuses the metadata value, so the label is dropped rather than forwarded.',
  }, {
    code: 'provider.degradation.openai.reasoning_display_noop',
    when: { all: ['reasoning.display_omitted'] },
    path: '$.reasoning.display',
    feature: 'omitted reasoning display policy',
    action: 'approximate',
    semantic: 'advisory',
    source: 'reasoning.display_omitted',
    target: 'openai.thoughts_excluded',
    reason: 'OpenAI Responses returns no reasoning content on this route, so withholding it is already what the caller asked for.',
  }, {
    code: 'provider.degradation.openai.reasoning_display_omitted',
    when: { all: ['reasoning.display'] },
    path: '$.reasoning.display',
    feature: 'reasoning display policy',
    action: 'omit',
    semantic: 'advisory',
    source: 'reasoning.display',
    target: 'provider_default',
    reason: 'OpenAI Responses has no reasoning display carrier, so a presentation policy it cannot already satisfy is dropped rather than forwarded.',
  }, documentCitationsDegradation(RESPONSES_DOCUMENT_CITATIONS_OMITTED, 'The Responses API')],
};
