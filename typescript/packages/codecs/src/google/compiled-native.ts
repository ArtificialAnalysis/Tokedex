import { reportsSchemaFailure, schemaFailureMessage } from '../anthropic/schema-failure.js';
import { publicStreamRecord, encodePublicStreamRecord, type PublicStreamRecord } from '../shared/public-wire.js';
import {
  CanonicalUsageSchema,
  FidelityError,
  canonicalJson,
  createCanonicalIdGenerator,
  type CanonicalResponse,
  type CanonicalResponseRequest,
  type BinarySource,
  type InputContentPart,
  type InputItem,
  type JsonObject,
  type JsonValue,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type OutputContentPart,
  type OutputItem,
  type ToolDefinition,
  type Usage,
  isCandidateModelStreamEvent,
} from '@tokedex/core/ir';
import { REASONING_EFFORTS } from '@tokedex/core';
import { assertWireRequestBounds, WireParseError } from '../shared/errors.js';
import { namesCaller } from '../shared/tool-caller.js';
import { GEMINI_GENERATION_CONFIG_EXTENSION } from './provider/request-options.js';
import { videoMetadataProblem } from './video-metadata.js';
import {
  GEMINI_BUILT_IN_TOOLS,
  GEMINI_BUILT_IN_TOOLS_EXTENSION,
  builtInToolProblem,
  isGeminiServerToolItem,
  retrievalConfigProblem,
  serverToolPartKind,
  serverToolPartProblem,
  type GeminiBuiltInTool,
} from './built-in-tools.js';

type ObjectValue = Record<string, unknown>;

function bad(message: string): never { throw new WireParseError(message); }
function object(value: unknown, path: string): ObjectValue {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) bad(`${path}: expected an object`);
  return value as ObjectValue;
}
function string(value: unknown, path: string): string {
  if (typeof value !== 'string') bad(`${path}: expected a string`);
  return value;
}
function jsonObject(value: unknown, path: string): JsonObject {
  try {
    const json = canonicalJson(value);
    if (typeof json !== 'object' || json === null || Array.isArray(json)) bad(`${path}: expected an object`);
    return json as JsonObject;
  } catch (error) {
    if (error instanceof WireParseError) throw error;
    return bad(`${path}: expected finite JSON`);
  }
}
function only(value: ObjectValue, path: string, allowed: readonly string[]): void {
  const unexpected = Object.keys(value).find((key) => !allowed.includes(key));
  if (unexpected !== undefined) bad(`${path}.${unexpected}: parameter is not installed on this gateway`);
}

/** Gemini names no level for no thinking, or for more than `xhigh`. */
const THINKING_LEVELS = REASONING_EFFORTS.filter((effort) => effort !== 'none' && effort !== 'max');
const isThinkingLevel = (value: string): value is (typeof THINKING_LEVELS)[number] => THINKING_LEVELS.some((level) => level === value);
const MEDIA_RESOLUTION_LEVELS = ['MEDIA_RESOLUTION_UNSPECIFIED', 'MEDIA_RESOLUTION_LOW', 'MEDIA_RESOLUTION_MEDIUM', 'MEDIA_RESOLUTION_HIGH', 'MEDIA_RESOLUTION_ULTRA_HIGH'];

// A Part's own `mediaResolution` is Gemini's per-medium tokenization control.
function partMediaResolution(raw: unknown, path: string): JsonObject {
  const value = object(raw, path);
  only(value, path, ['level']);
  if (typeof value.level !== 'string' || !MEDIA_RESOLUTION_LEVELS.includes(value.level)) bad(`${path}.level: expected a MEDIA_RESOLUTION_* level`);
  return { level: value.level };
}

// A part carrying Gemini's per-clip controls is a video. They, and a Part's
// own media resolution, ride its Gemini extension, which only the Gemini
// encoder reads; every other target refuses a video part, so they are never
// dropped on the way.
function binaryInputPart(part: ObjectValue, source: BinarySource, path: string): InputContentPart {
  const mediaResolution = part.mediaResolution === undefined ? undefined : partMediaResolution(part.mediaResolution, `${path}.mediaResolution`);
  const resolution = mediaResolution === undefined ? {} : { mediaResolution };
  if (part.videoMetadata === undefined) {
    return { type: 'input_file', source, ...(mediaResolution === undefined ? {} : { extensions: { 'google.gemini': resolution } }) };
  }
  if (!/^video\//iu.test(source.mediaType?.trim() ?? '')) bad(`${path}.videoMetadata: applies only to a part with a video mimeType`);
  const videoMetadata = jsonObject(part.videoMetadata, `${path}.videoMetadata`);
  const problem = videoMetadataProblem(videoMetadata);
  if (problem !== undefined) bad(`${path}.videoMetadata${problem.at}: ${problem.reason}`);
  return { type: 'input_video', source, extensions: { 'google.gemini': { videoMetadata, ...resolution } } };
}

function inputPart(raw: unknown, path: string): InputContentPart {
  const part = object(raw, path);
  if (typeof part.text === 'string') {
    only(part, path, ['text']);
    return { type: 'input_text', text: part.text };
  }
  if (part.inlineData !== undefined) {
    only(part, path, ['inlineData', 'videoMetadata', 'mediaResolution']);
    const value = object(part.inlineData, `${path}.inlineData`);
    only(value, `${path}.inlineData`, ['mimeType', 'data']);
    return binaryInputPart(part, { type: 'base64', mediaType: string(value.mimeType, `${path}.inlineData.mimeType`), data: string(value.data, `${path}.inlineData.data`) }, path);
  }
  if (part.fileData !== undefined) {
    only(part, path, ['fileData', 'videoMetadata', 'mediaResolution']);
    const value = object(part.fileData, `${path}.fileData`);
    only(value, `${path}.fileData`, ['mimeType', 'fileUri']);
    return binaryInputPart(part, { type: 'url', url: string(value.fileUri, `${path}.fileData.fileUri`), ...(value.mimeType === undefined ? {} : { mediaType: string(value.mimeType, `${path}.fileData.mimeType`) }) }, path);
  }
  bad(`${path}: unsupported Gemini content part`);
}

function requestItems(contents: unknown): InputItem[] {
  if (!Array.isArray(contents) || contents.length === 0) bad('$.contents: expected a non-empty array');
  const ids = createCanonicalIdGenerator();
  const pendingCallIdsByName = new Map<string, string[]>();
  const knownCallNames = new Map<string, string>();
  const consumedCallIds = new Set<string>();
  const output: InputItem[] = [];
  for (const [index, raw] of contents.entries()) {
    const content = object(raw, `$.contents[${index}]`);
    only(content, `$.contents[${index}]`, ['role', 'parts']);
    const role = content.role === undefined ? 'user' : string(content.role, `$.contents[${index}].role`);
    if (role !== 'user' && role !== 'model') bad(`$.contents[${index}].role: expected "user" or "model"`);
    if (!Array.isArray(content.parts) || content.parts.length === 0) bad(`$.contents[${index}].parts: expected a non-empty array`);
    const parts = content.parts;
    if (role === 'user') {
      let messageParts: InputContentPart[] = [];
      const flushMessage = () => {
        if (messageParts.length !== 0) output.push({ type: 'message', role: 'user', content: messageParts });
        messageParts = [];
      };
      for (const [partIndex, rawPart] of parts.entries()) {
        const part = object(rawPart, `$.contents[${index}].parts[${partIndex}]`);
        if (part.functionResponse === undefined) {
          messageParts.push(inputPart(part, `$.contents[${index}].parts[${partIndex}]`));
          continue;
        }
        flushMessage();
        only(part, `$.contents[${index}].parts[${partIndex}]`, ['functionResponse']);
        const response = object(part.functionResponse, `$.contents[${index}].parts[${partIndex}].functionResponse`);
        only(response, `$.contents[${index}].parts[${partIndex}].functionResponse`, ['id', 'name', 'response']);
        const name = string(response.name, `$.contents[${index}].parts[${partIndex}].functionResponse.name`);
        const explicitId = response.id === undefined ? undefined : string(response.id, `$.contents[${index}].parts[${partIndex}].functionResponse.id`);
        const pending = pendingCallIdsByName.get(name) ?? [];
        const callId = explicitId === undefined || explicitId === ''
          ? (() => {
              if (pending.length !== 1) bad(`$.contents[${index}].parts[${partIndex}].functionResponse: an id is required when ${pending.length === 0 ? 'no matching' : 'multiple matching'} function calls exist`);
              pendingCallIdsByName.delete(name);
              return pending[0]!;
            })()
          : explicitId;
        if (consumedCallIds.has(callId)) bad(`$.contents[${index}].parts[${partIndex}].functionResponse.id: function call ${callId} already has a response`);
        if (knownCallNames.has(callId) && knownCallNames.get(callId) !== name) bad(`$.contents[${index}].parts[${partIndex}].functionResponse.name: does not match function call ${callId}`);
        const pendingIndex = pending.indexOf(callId);
        if (pendingIndex !== -1) {
          const remaining = [...pending.slice(0, pendingIndex), ...pending.slice(pendingIndex + 1)];
          if (remaining.length === 0) pendingCallIdsByName.delete(name);
          else pendingCallIdsByName.set(name, remaining);
        }
        consumedCallIds.add(callId);
        const nativeResponse = jsonObject(response.response, `$.contents[${index}].parts[${partIndex}].functionResponse.response`);
        output.push({ type: 'function_call_output', callId, name, output: JSON.stringify(nativeResponse), extensions: { 'google.gemini': { functionResponse: nativeResponse, functionResponseIdPresent: explicitId !== undefined && explicitId !== '' } } });
      }
      flushMessage();
      continue;
    }
    const assistantMessageId = ids.next('message');
    for (const [partIndex, rawPartValue] of parts.entries()) {
      const rawPart = object(rawPartValue, `$.contents[${index}].parts[${partIndex}]`);
      if (rawPart.functionCall !== undefined) {
        only(rawPart, `$.contents[${index}].parts[${partIndex}]`, ['functionCall', 'thoughtSignature']);
        const call = object(rawPart.functionCall, `$.contents[${index}].parts[${partIndex}].functionCall`);
        only(call, `$.contents[${index}].parts[${partIndex}].functionCall`, ['id', 'name', 'args']);
        const callId = call.id === undefined ? ids.next('call') : string(call.id, `$.contents[${index}].parts[${partIndex}].functionCall.id`);
        const name = string(call.name, `$.contents[${index}].parts[${partIndex}].functionCall.name`);
        if (knownCallNames.has(callId)) bad(`$.contents[${index}].parts[${partIndex}].functionCall.id: duplicate function call ${callId}`);
        if (consumedCallIds.has(callId)) bad(`$.contents[${index}].parts[${partIndex}].functionCall.id: function call ${callId} already has a response`);
        knownCallNames.set(callId, name);
        if (call.id === undefined) pendingCallIdsByName.set(name, [...(pendingCallIdsByName.get(name) ?? []), callId]);
        if (rawPart.thoughtSignature !== undefined && typeof rawPart.thoughtSignature !== 'string') bad(`$.contents[${index}].parts[${partIndex}].thoughtSignature: expected a string`);
        output.push({ type: 'function_call', id: ids.next('call'), idSource: 'router', assistantMessageId, callId, callIdSource: call.id === undefined ? 'router' : 'provider', name, arguments: JSON.stringify(jsonObject(call.args ?? {}, `$.contents[${index}].parts[${partIndex}].functionCall.args`)), ...(typeof rawPart.thoughtSignature !== 'string' || rawPart.thoughtSignature === '' ? {} : { providerState: [{ type: 'google.thought_signature', signature: rawPart.thoughtSignature, encoding: 'base64' }] }) });
        continue;
      }
      const serverTool = serverToolPartKind(rawPart);
      if (serverTool !== undefined) {
        // A built-in tool's Part goes back to Gemini whole, signature and all.
        const problem = serverToolPartProblem(serverTool, rawPart);
        if (problem !== undefined) bad(`$.contents[${index}].parts[${partIndex}]${problem.at}: ${problem.reason}`);
        output.push({ type: 'opaque', dialect: 'google.gemini', nativeType: serverTool, data: jsonObject(rawPart, `$.contents[${index}].parts[${partIndex}]`), assistantMessageId });
        continue;
      }
      if (typeof rawPart.text !== 'string') bad(`$.contents[${index}]: model content supports text, functionCall or a built-in tool part only`);
      only(rawPart, `$.contents[${index}].parts[${partIndex}]`, ['text', 'thought', 'thoughtSignature']);
      if (rawPart.thought !== undefined && typeof rawPart.thought !== 'boolean') bad(`$.contents[${index}].parts[${partIndex}].thought: expected a boolean`);
      if (rawPart.thoughtSignature !== undefined && typeof rawPart.thoughtSignature !== 'string') bad(`$.contents[${index}].parts[${partIndex}].thoughtSignature: expected a string`);
      const signature = typeof rawPart.thoughtSignature === 'string' && rawPart.thoughtSignature !== ''
        ? { providerState: [{ type: 'google.thought_signature' as const, signature: rawPart.thoughtSignature, encoding: 'base64' as const }] as const }
        : undefined;
      const signed = signature === undefined ? {} : signature;
      if (rawPart.thought === true) output.push({ type: 'reasoning', id: ids.next('reasoning'), idSource: 'router', assistantMessageId, content: [{ type: 'reasoning_text', text: rawPart.text, ...signed }], summary: [] });
      else output.push({ type: 'message', id: ids.next('message'), idSource: 'router', assistantMessageId, role: 'assistant', content: [{ type: 'output_text', text: rawPart.text, annotations: [], ...signed }] });
    }
  }
  return output;
}

interface NativeTools {
  readonly functions?: readonly ToolDefinition[];
  /** Built-in Tool entries, each exactly as the caller sent it. */
  readonly builtIns?: readonly JsonObject[];
}

/**
 * Each Tool entry holds one kind: `functionDeclarations`, or one of Gemini's
 * built-in tools. Functions become canonical tools; a built-in tool has no
 * canonical form and rides the request's built-in tools extension as the Tool it is.
 */
function nativeTools(value: unknown): NativeTools {
  if (value === undefined) return {};
  if (!Array.isArray(value)) bad('$.tools: expected an array');
  const functions: ToolDefinition[] = [];
  const builtIns: JsonObject[] = [];
  const seen = new Set<string>();
  value.forEach((raw, index) => {
    const tool = object(raw, `$.tools[${index}]`);
    const keys = Object.keys(tool);
    const builtIn = keys.length === 1 && (GEMINI_BUILT_IN_TOOLS as readonly string[]).includes(keys[0]!) ? keys[0] as GeminiBuiltInTool : undefined;
    if (builtIn !== undefined) {
      if (seen.has(builtIn)) bad(`$.tools[${index}].${builtIn}: each built-in tool may be named once`);
      seen.add(builtIn);
      const problem = builtInToolProblem(builtIn, tool[builtIn]);
      if (problem !== undefined) bad(`$.tools[${index}].${builtIn}${problem.at}: ${problem.reason}`);
      builtIns.push({ [builtIn]: jsonObject(tool[builtIn], `$.tools[${index}].${builtIn}`) });
      return;
    }
    only(tool, `$.tools[${index}]`, ['functionDeclarations']);
    if (!Array.isArray(tool.functionDeclarations)) bad(`$.tools[${index}].functionDeclarations: expected an array`);
    tool.functionDeclarations.forEach((entry, entryIndex) => {
      const declaration = object(entry, `$.tools[${index}].functionDeclarations[${entryIndex}]`);
      only(declaration, `$.tools[${index}].functionDeclarations[${entryIndex}]`, ['name', 'description', 'parameters', 'parametersJsonSchema']);
      if (declaration.parameters !== undefined && declaration.parametersJsonSchema !== undefined) {
        bad(`$.tools[${index}].functionDeclarations[${entryIndex}]: parameters and parametersJsonSchema are mutually exclusive`);
      }
      const parameters = declaration.parameters ?? declaration.parametersJsonSchema;
      functions.push({ type: 'function', name: string(declaration.name, '$.tools[].functionDeclarations[].name'), ...(declaration.description === undefined ? {} : { description: string(declaration.description, '$.tools[].functionDeclarations[].description') }), ...(parameters === undefined ? {} : { parameters: jsonObject(parameters, `$.tools[${index}].functionDeclarations[].${declaration.parameters === undefined ? 'parametersJsonSchema' : 'parameters'}`) }), ...(parameters === undefined ? {} : { extensions: { 'google.gemini': { functionParametersField: declaration.parameters === undefined ? 'parametersJsonSchema' : 'parameters' } } }) });
    });
  });
  return { ...(functions.length === 0 ? {} : { functions }), ...(builtIns.length === 0 ? {} : { builtIns }) };
}

const GENERATION_CONFIG_FIELDS = [
  'temperature', 'topP', 'topK', 'seed', 'presencePenalty', 'frequencyPenalty', 'maxOutputTokens', 'stopSequences',
  'candidateCount', 'thinkingConfig', 'responseLogprobs', 'logprobs',
  'responseMimeType', 'responseSchema', 'responseJsonSchema', 'responseModalities', 'mediaResolution', 'enableEnhancedCivicAnswers',
];

/**
 * Gemini's output shape. JSON output has a canonical home: `application/json`
 * alone is a JSON object, and with `responseJsonSchema` a JSON Schema format.
 * What has none — an OpenAPI `responseSchema`, another MIME type such as
 * `text/x.enum`, the text-only `responseModalities`, media resolution and
 * civic answers — rides the request's Gemini generationConfig extension as
 * the fields they are, which only the Gemini encoder writes.
 */
function outputShape(config: ObjectValue): { readonly text?: NonNullable<CanonicalResponseRequest['text']>; readonly generationConfig?: JsonObject } {
  const at = '$.generationConfig';
  const mime = config.responseMimeType === undefined ? undefined : string(config.responseMimeType, `${at}.responseMimeType`);
  const schema = config.responseSchema === undefined ? undefined : jsonObject(config.responseSchema, `${at}.responseSchema`);
  const jsonSchema = config.responseJsonSchema === undefined ? undefined : jsonObject(config.responseJsonSchema, `${at}.responseJsonSchema`);
  if (schema !== undefined && jsonSchema !== undefined) bad(`${at}: responseSchema and responseJsonSchema are mutually exclusive`);
  if ((schema !== undefined || jsonSchema !== undefined) && mime === undefined) bad(`${at}.responseMimeType: a response schema needs a responseMimeType`);
  const extra: Record<string, JsonValue> = {};
  let text: NonNullable<CanonicalResponseRequest['text']> | undefined;
  if (mime === 'application/json') {
    text = { format: jsonSchema === undefined ? { type: 'json_object' } : { type: 'json_schema', name: 'response', schema: jsonSchema } };
    if (schema !== undefined) extra.responseSchema = schema;
  } else if (mime !== undefined) {
    extra.responseMimeType = mime;
    if (schema !== undefined) extra.responseSchema = schema;
    if (jsonSchema !== undefined) extra.responseJsonSchema = jsonSchema;
  }
  if (config.responseModalities !== undefined) {
    const modalities = config.responseModalities;
    if (!Array.isArray(modalities) || modalities.length !== 1 || modalities[0] !== 'TEXT') bad(`${at}.responseModalities: this gateway returns text only, so only ["TEXT"] is installed`);
    extra.responseModalities = ['TEXT'];
  }
  if (config.mediaResolution !== undefined) {
    if (typeof config.mediaResolution !== 'string' || !MEDIA_RESOLUTION_LEVELS.includes(config.mediaResolution)) bad(`${at}.mediaResolution: expected a MEDIA_RESOLUTION_* level`);
    extra.mediaResolution = config.mediaResolution;
  }
  if (config.enableEnhancedCivicAnswers !== undefined) {
    if (typeof config.enableEnhancedCivicAnswers !== 'boolean') bad(`${at}.enableEnhancedCivicAnswers: expected a boolean`);
    extra.enableEnhancedCivicAnswers = config.enableEnhancedCivicAnswers;
  }
  return { ...(text === undefined ? {} : { text }), ...(Object.keys(extra).length === 0 ? {} : { generationConfig: extra }) };
}

/** Decode the supported native Google public request subset, never a model or stream field from JSON. */
export function decodeCompiledGoogleGenerateContentRequest(
  body: unknown,
  ingress: { readonly publicModelId: string; readonly stream: boolean },
  requestContract: 'google.generate-content.request.v1' | 'google.generate-content.request.v2' = 'google.generate-content.request.v1',
): CanonicalResponseRequest {
  assertWireRequestBounds(body);
  const value = object(body, '$');
  only(value, '$', ['contents', 'systemInstruction', 'tools', 'toolConfig', 'generationConfig', 'safetySettings']);
  if (Object.hasOwn(value, 'model') || Object.hasOwn(value, 'stream')) bad('$.model/$.stream: URL route authority is required');
  const input = requestItems(value.contents);
  const instructions = value.systemInstruction === undefined ? undefined : (() => {
    const instruction = object(value.systemInstruction, '$.systemInstruction');
    // Google's SDKs send a string system instruction as `{ role: 'user', parts }`,
    // and Gemini ignores the role there, so it is admitted and dropped.
    only(instruction, '$.systemInstruction', ['role', 'parts']);
    if (instruction.role !== undefined && typeof instruction.role !== 'string') bad('$.systemInstruction.role: expected a string');
    if (!Array.isArray(instruction.parts)) bad('$.systemInstruction.parts: expected an array');
    return instruction.parts.map((part, index) => {
      const parsed = inputPart(part, `$.systemInstruction.parts[${index}]`);
      if (!('type' in parsed) || parsed.type !== 'input_text') bad('$.systemInstruction: supports text parts only');
      return parsed.text;
    }).join('');
  })();
  const config = value.generationConfig === undefined ? undefined : object(value.generationConfig, '$.generationConfig');
  const tools = nativeTools(value.tools);
  if (config !== undefined) only(config, '$.generationConfig', GENERATION_CONFIG_FIELDS);
  const finite = (raw: unknown, path: string): number | undefined => raw === undefined ? undefined : (typeof raw === 'number' && Number.isFinite(raw) ? raw : bad(`${path}: expected a finite number`));
  const integer = (raw: unknown, path: string): number | undefined => raw === undefined ? undefined : (typeof raw === 'number' && Number.isInteger(raw) ? raw : bad(`${path}: expected an integer`));
  const temperature = finite(config?.temperature, '$.generationConfig.temperature');
  const topP = finite(config?.topP, '$.generationConfig.topP');
  const topK = integer(config?.topK, '$.generationConfig.topK');
  const seed = integer(config?.seed, '$.generationConfig.seed');
  const presencePenalty = finite(config?.presencePenalty, '$.generationConfig.presencePenalty');
  const frequencyPenalty = finite(config?.frequencyPenalty, '$.generationConfig.frequencyPenalty');
  const maxOutputTokens = finite(config?.maxOutputTokens, '$.generationConfig.maxOutputTokens');
  if (config?.responseLogprobs !== undefined && typeof config.responseLogprobs !== 'boolean') bad('$.generationConfig.responseLogprobs: expected a boolean');
  const topLogprobs = integer(config?.logprobs, '$.generationConfig.logprobs');
  if (topLogprobs !== undefined && config?.responseLogprobs !== true) bad('$.generationConfig.logprobs: needs responseLogprobs: true');
  const logprobs = config?.responseLogprobs === undefined && topLogprobs === undefined ? undefined : {
    enabled: config?.responseLogprobs === true,
    ...(topLogprobs === undefined ? {} : { topLogprobs }),
  };
  const output = config === undefined ? {} : outputShape(config);
  const candidateCount = config?.candidateCount === undefined ? undefined : (() => {
    if (typeof config.candidateCount !== 'number' || !Number.isInteger(config.candidateCount) || config.candidateCount < 1) bad('$.generationConfig.candidateCount: expected a positive integer');
    return config.candidateCount;
  })();
  const stop = config?.stopSequences === undefined ? undefined : (() => { if (!Array.isArray(config.stopSequences) || config.stopSequences.some((item) => typeof item !== 'string')) bad('$.generationConfig.stopSequences: expected a string array'); return config.stopSequences; })();
  const thinking = config?.thinkingConfig === undefined ? undefined : object(config.thinkingConfig, '$.generationConfig.thinkingConfig');
  let reasoning: CanonicalResponseRequest['reasoning'];
  if (thinking !== undefined) {
    only(thinking, '$.generationConfig.thinkingConfig', requestContract === 'google.generate-content.request.v1'
      ? ['thinkingBudget', 'includeThoughts']
      : ['thinkingBudget', 'thinkingLevel', 'includeThoughts']);
    const budget = thinking.thinkingBudget;
    // The public grammar only establishes an integer. The exact permitted
    // range is the selected compiled Group's parameter domain, enforced by
    // the Engine after URL/group admission.
    if (requestContract === 'google.generate-content.request.v1') {
      if (typeof budget !== 'number' || !Number.isInteger(budget)) bad('$.generationConfig.thinkingConfig.thinkingBudget: expected an integer');
      if (thinking.includeThoughts !== true) bad('$.generationConfig.thinkingConfig.includeThoughts: this gateway admits only true');
      reasoning = { budgetTokens: budget };
    } else {
      if (budget !== undefined && (typeof budget !== 'number' || !Number.isInteger(budget))) bad('$.generationConfig.thinkingConfig.thinkingBudget: expected an integer');
      const rawLevel = thinking.thinkingLevel;
      const level = rawLevel === undefined ? undefined : (() => {
        if (typeof rawLevel !== 'string') bad('$.generationConfig.thinkingConfig.thinkingLevel: expected an official level string');
        const normalized = rawLevel === rawLevel.toUpperCase() ? rawLevel.toLowerCase() : rawLevel;
        if (!isThinkingLevel(normalized) || (rawLevel !== normalized && rawLevel !== rawLevel.toUpperCase())) bad('$.generationConfig.thinkingConfig.thinkingLevel: expected lower-case REST or upper-case SDK enum level');
        return normalized;
      })();
      if (budget !== undefined && level !== undefined) bad('$.generationConfig.thinkingConfig: thinkingBudget and thinkingLevel are mutually exclusive');
      if (thinking.includeThoughts !== undefined && typeof thinking.includeThoughts !== 'boolean') bad('$.generationConfig.thinkingConfig.includeThoughts: expected a boolean');
      if (budget === undefined && level === undefined && thinking.includeThoughts === undefined) bad('$.generationConfig.thinkingConfig: empty config has no canonical representation');
      reasoning = {
        ...(budget === undefined ? {} : { budgetTokens: budget }),
        ...(level === undefined ? {} : { effort: level }),
        ...(thinking.includeThoughts === undefined ? {} : { includeThoughts: thinking.includeThoughts }),
      };
    }
  }
  const toolConfig = value.toolConfig === undefined ? undefined : object(value.toolConfig, '$.toolConfig');
  if (toolConfig !== undefined) only(toolConfig, '$.toolConfig', ['functionCallingConfig', 'retrievalConfig', 'includeServerSideToolInvocations']);
  const toolChoice = toolConfig?.functionCallingConfig === undefined ? undefined : (() => {
    const calling = object(toolConfig.functionCallingConfig, '$.toolConfig.functionCallingConfig');
    only(calling, '$.toolConfig.functionCallingConfig', ['mode', 'allowedFunctionNames']);
    const mode = string(calling.mode, '$.toolConfig.functionCallingConfig.mode');
    const allowed = calling.allowedFunctionNames === undefined ? undefined : (() => {
      if (!Array.isArray(calling.allowedFunctionNames) || calling.allowedFunctionNames.some((name) => typeof name !== 'string' || name === '')) bad('$.toolConfig.functionCallingConfig.allowedFunctionNames: expected a non-empty string array');
      return calling.allowedFunctionNames as string[];
    })();
    if (mode === 'AUTO' && allowed === undefined) return 'auto' as const;
    if (mode === 'NONE' && allowed === undefined) return 'none' as const;
    if (mode === 'ANY' && allowed === undefined) return 'required' as const;
    if (mode === 'ANY' && allowed?.length === 1) return { type: 'function' as const, name: allowed[0]! };
    if (mode === 'ANY' && allowed !== undefined) return { type: 'allowed_tools' as const, mode: 'required' as const, tools: allowed.map((name) => ({ type: 'function' as const, name })) };
    bad('$.toolConfig.functionCallingConfig: unsupported mode/allowedFunctionNames combination');
  })();
  // A built-in tool's own controls: the location Maps and Search ground on,
  // and whether its calls come back as Parts, which Gemini requires once
  // built-in tools and functions are declared together.
  const builtInConfig: Record<string, JsonValue> = {};
  if (toolConfig?.retrievalConfig !== undefined) {
    const problem = retrievalConfigProblem(toolConfig.retrievalConfig);
    if (problem !== undefined) bad(`$.toolConfig.retrievalConfig${problem.at}: ${problem.reason}`);
    builtInConfig.retrievalConfig = jsonObject(toolConfig.retrievalConfig, '$.toolConfig.retrievalConfig');
  }
  if (toolConfig?.includeServerSideToolInvocations !== undefined) {
    if (typeof toolConfig.includeServerSideToolInvocations !== 'boolean') bad('$.toolConfig.includeServerSideToolInvocations: expected a boolean');
    builtInConfig.includeServerSideToolInvocations = toolConfig.includeServerSideToolInvocations;
  }
  if (Object.keys(builtInConfig).length > 0 && tools.builtIns === undefined) bad(`$.toolConfig.${Object.keys(builtInConfig)[0]}: applies only with a built-in tool in $.tools`);
  const builtIns: JsonObject | undefined = tools.builtIns === undefined ? undefined : {
    tools: [...tools.builtIns],
    ...(Object.keys(builtInConfig).length === 0 ? {} : { toolConfig: builtInConfig }),
  };
  const safetySettings = value.safetySettings === undefined ? undefined : (() => {
    if (!Array.isArray(value.safetySettings)) bad('$.safetySettings: expected an array');
    return value.safetySettings.map((raw, index) => {
      const setting = object(raw, `$.safetySettings[${index}]`);
      only(setting, `$.safetySettings[${index}]`, ['category', 'threshold']);
      return { category: string(setting.category, `$.safetySettings[${index}].category`), threshold: string(setting.threshold, `$.safetySettings[${index}].threshold`) };
    });
  })();
  return {
    model: ingress.publicModelId, input, stream: ingress.stream, fidelity: 'strict',
    ...(instructions === undefined ? {} : { instructions }),
    ...(tools.functions === undefined ? {} : { tools: tools.functions }),
    ...(toolChoice === undefined ? {} : { toolChoice }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(topP === undefined ? {} : { topP }),
    ...(topK === undefined ? {} : { topK }),
    ...(seed === undefined ? {} : { seed }),
    ...(presencePenalty === undefined ? {} : { presencePenalty }),
    ...(frequencyPenalty === undefined ? {} : { frequencyPenalty }),
    ...(logprobs === undefined ? {} : { logprobs }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(candidateCount === undefined ? {} : { candidateCount }),
    ...(stop === undefined ? {} : { stop }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(output.text === undefined ? {} : { text: output.text }),
    ...(safetySettings === undefined ? {} : { providerOptions: { google: { safetySettings } } }),
    ...(output.generationConfig === undefined && builtIns === undefined ? {} : { extensions: {
      ...(output.generationConfig === undefined ? {} : { [GEMINI_GENERATION_CONFIG_EXTENSION]: output.generationConfig }),
      ...(builtIns === undefined ? {} : { [GEMINI_BUILT_IN_TOOLS_EXTENSION]: builtIns }),
    } }),
  };
}

/**
 * Decode a native Google `countTokens` body: `{ contents }`, or
 * `{ generateContentRequest }` holding the request a generateContent call
 * would send, whose `model`, when present, must name the URL's model. Either
 * form decodes as one buffered request, never a stream.
 */
export function decodeCompiledGoogleCountTokensRequest(
  body: unknown,
  ingress: { readonly publicModelId: string },
  requestContract: 'google.generate-content.request.v1' | 'google.generate-content.request.v2' = 'google.generate-content.request.v1',
): CanonicalResponseRequest {
  assertWireRequestBounds(body);
  const value = object(body, '$');
  only(value, '$', ['contents', 'generateContentRequest']);
  const target = { publicModelId: ingress.publicModelId, stream: false };
  if (value.generateContentRequest === undefined) return decodeCompiledGoogleGenerateContentRequest({ contents: value.contents }, target, requestContract);
  if (value.contents !== undefined) bad('$: contents and generateContentRequest are mutually exclusive');
  const { model, ...request } = object(value.generateContentRequest, '$.generateContentRequest');
  if (model !== undefined && model !== `models/${ingress.publicModelId}` && model !== ingress.publicModelId) {
    bad('$.generateContentRequest.model: must name the model in the URL');
  }
  try {
    return decodeCompiledGoogleGenerateContentRequest(request, target, requestContract);
  } catch (error) {
    // The nested request's refusals name the field the caller sent.
    if (error instanceof WireParseError && error.message.startsWith('$')) throw new WireParseError(`$.generateContentRequest${error.message.slice(1)}`);
    throw error;
  }
}

function googleExtensions(value: { readonly extensions?: unknown }): ObjectValue {
  const all = value.extensions;
  if (typeof all !== 'object' || all === null || Array.isArray(all)) return {};
  const google = (all as ObjectValue)['google.gemini'];
  return typeof google === 'object' && google !== null && !Array.isArray(google) ? google as ObjectValue : {};
}
function checkedUsage(usage: Usage | null | undefined): Usage | undefined {
  if (usage === undefined || usage === null) return undefined;
  const parsed = CanonicalUsageSchema.safeParse(usage);
  if (!parsed.success) bad('$.usageMetadata: canonical usage is invalid');
  return parsed.data;
}
const GOOGLE_USAGE_METADATA_FIELDS = new Set([
  'promptTokenCount', 'toolUsePromptTokenCount', 'cachedContentTokenCount',
  'candidatesTokenCount', 'thoughtsTokenCount', 'totalTokenCount',
  'cacheTokensDetails', 'candidatesTokensDetails', 'promptTokensDetails',
  'toolUsePromptTokensDetails', 'trafficType', 'serviceTier',
]);
function usageMetadata(usage: Usage | null | undefined, ext: ObjectValue = {}): ObjectValue | undefined {
  const canonicalUsage = checkedUsage(usage);
  const native = ext.usageMetadata;
  if (native !== undefined) {
    if (typeof native !== 'object' || native === null || Array.isArray(native))
      bad('$.usageMetadata: native snapshot must be an object');
    const value = native as ObjectValue;
    const unsupported = Object.keys(value).find((key) => !GOOGLE_USAGE_METADATA_FIELDS.has(key));
    if (unsupported !== undefined) bad(`$.usageMetadata.${unsupported}: unrecognized Gemini usage field`);
    const count = (key: string): number | undefined => {
      const field = value[key];
      if (field === undefined) return undefined;
      if (typeof field !== 'number' || !Number.isInteger(field) || field < 0)
        bad(`$.usageMetadata.${key}: expected a non-negative integer`);
      return field;
    };
    const prompt = count('promptTokenCount');
    const tool = count('toolUsePromptTokenCount');
    const cached = count('cachedContentTokenCount');
    const candidates = count('candidatesTokenCount');
    const thoughts = count('thoughtsTokenCount');
    const total = count('totalTokenCount');
    for (const key of ['cacheTokensDetails', 'candidatesTokensDetails', 'promptTokensDetails', 'toolUsePromptTokensDetails'])
      if (value[key] !== undefined && !Array.isArray(value[key])) bad(`$.usageMetadata.${key}: expected an array`);
    if (value.trafficType !== undefined && (typeof value.trafficType !== 'string' || value.trafficType === ''))
      bad('$.usageMetadata.trafficType: expected a non-empty string');
    if (value.serviceTier !== undefined && (typeof value.serviceTier !== 'string' || value.serviceTier === ''))
      bad('$.usageMetadata.serviceTier: expected a non-empty string');
    const knownSubset = (prompt ?? 0) + (tool ?? 0) + (candidates ?? 0) + (thoughts ?? 0);
    if (total !== undefined && (total < knownSubset || (prompt !== undefined && candidates !== undefined && total !== knownSubset)))
      bad('$.usageMetadata: native snapshot has inconsistent token counts');
    if (canonicalUsage !== undefined) {
      const input = prompt === undefined ? undefined : prompt + (tool ?? 0);
      const output = candidates === undefined ? undefined : candidates + (thoughts ?? 0);
      const canonicalToolUse = canonicalUsage.inputTokensDetails?.toolUseTokens;
      const canonicalCached = canonicalUsage.inputTokensDetails?.cachedTokens;
      const canonicalThoughts = canonicalUsage.outputTokensDetails?.reasoningTokens;
      if ((input !== undefined && input !== canonicalUsage.inputTokens)
        || (output !== undefined && output !== canonicalUsage.outputTokens)
        || (total !== undefined && total !== canonicalUsage.totalTokens)
        || tool !== canonicalToolUse
        || cached !== canonicalCached
        || thoughts !== canonicalThoughts
        || (prompt === undefined && tool !== undefined && tool > canonicalUsage.inputTokens)
        || (candidates === undefined && thoughts !== undefined && thoughts > canonicalUsage.outputTokens)
        || (cached !== undefined && cached > canonicalUsage.inputTokens))
        bad('$.usageMetadata: native snapshot is inconsistent with canonical usage');
    }
    return value;
  }
  if (canonicalUsage === undefined) return undefined;
  const toolUse = canonicalUsage.inputTokensDetails?.toolUseTokens;
  const cached = canonicalUsage.inputTokensDetails?.cachedTokens;
  const thoughts = canonicalUsage.outputTokensDetails?.reasoningTokens;
  return {
    promptTokenCount: canonicalUsage.inputTokens - (toolUse ?? 0),
    ...(toolUse === undefined ? {} : { toolUsePromptTokenCount: toolUse }),
    candidatesTokenCount: canonicalUsage.outputTokens - (thoughts ?? 0),
    totalTokenCount: canonicalUsage.totalTokens,
    ...(cached === undefined ? {} : { cachedContentTokenCount: cached }),
    ...(thoughts === undefined ? {} : { thoughtsTokenCount: thoughts }),
  };
}
function finishReason(response: CanonicalResponse): string | undefined {
  if (response.termination?.nativeReason !== undefined && response.termination.nativeReason !== null) return response.termination.nativeReason;
  const reason = response.termination?.reason;
  return reason === undefined ? undefined : ({ stop: 'STOP', length: 'MAX_TOKENS', tool_calls: 'STOP', content_filter: 'SAFETY', error: 'OTHER', cancelled: 'OTHER', pause: 'OTHER', unknown: 'OTHER' } as const)[reason];
}
/**
 * Refuses an item no Gemini Part can say. A function call has no field for the
 * program that made it or for its namespace, and the client could not send
 * either back. A hosted search is told of in the text and its grounding.
 */
function assertHasPart(item: OutputItem, path: string): void {
  const feature = item.type === 'function_call'
    ? item.namespace !== undefined || namesCaller(item) ? 'function-call metadata outside Gemini functionCall' : undefined
    : item.type === 'message' || item.type === 'reasoning' || item.type === 'web_search_call' || isGeminiServerToolItem(item) ? undefined
      : `${item.type} output`;
  if (feature !== undefined) throw new FidelityError([{ path, feature, fidelity: 'unsupported', reason: `Gemini public projection cannot represent ${feature}.` }]);
}
function outputParts(items: readonly OutputItem[]): readonly ObjectValue[] {
  const parts: ObjectValue[] = [];
  for (const [index, item] of items.entries()) {
    assertHasPart(item, `$.output[${index}]`);
    if (item.type === 'function_call') {
      let args: JsonObject;
      try { args = jsonObject(JSON.parse(item.arguments === '' ? '{}' : item.arguments), '$.function_call.arguments'); } catch { bad('$.function_call.arguments: expected a JSON object'); }
      const signature = item.providerState?.[0]?.type === 'google.thought_signature' ? item.providerState[0].signature : undefined;
      parts.push({ functionCall: { ...(item.callIdSource === 'provider' ? { id: item.callId } : {}), name: item.name, args }, ...(signature === undefined ? {} : { thoughtSignature: signature }) });
      continue;
    }
    if (isGeminiServerToolItem(item)) {
      parts.push(item.data);
      continue;
    }
    if (item.type !== 'message' && item.type !== 'reasoning') continue;
    const content = item.type === 'reasoning' ? item.content : (item.role === 'assistant' && Array.isArray(item.content) ? item.content : []);
    for (const part of content) {
      const signature = part.providerState?.[0]?.type === 'google.thought_signature' ? part.providerState[0].signature : undefined;
      if (part.type === 'output_text') parts.push({ text: part.text, ...(signature === undefined ? {} : { thoughtSignature: signature }) });
      else if (part.type === 'reasoning_text') parts.push({ text: part.text, thought: true, ...(signature === undefined ? {} : { thoughtSignature: signature }) });
      else parts.push(mediaPart(part));
    }
  }
  return parts;
}
function mediaPart(part: OutputContentPart): ObjectValue {
  if (part.type === 'output_media' && part.source.type === 'base64') return { inlineData: { mimeType: part.source.mediaType, data: part.source.data } };
  if (part.type === 'output_media' && part.source.type === 'url') return { fileData: { ...(part.source.mediaType === undefined ? {} : { mimeType: part.source.mediaType }), fileUri: part.source.url } };
  return bad(`$.output: unsupported Google public output part ${part.type}`);
}
const GOOGLE_CANDIDATE_METADATA_FIELDS = [
  'citationMetadata', 'finishMessage', 'groundingMetadata', 'urlContextMetadata',
  'avgLogprobs', 'logprobsResult', 'tokenCount',
] as const;
function candidateMetadata(ext: ObjectValue): ObjectValue {
  return Object.fromEntries(
    GOOGLE_CANDIDATE_METADATA_FIELDS.flatMap((key) =>
      ext[key] === undefined ? [] : [[key, ext[key]]],
    ),
  );
}
function candidate(response: CanonicalResponse, index: number, failed: boolean): ObjectValue {
  const ext = googleExtensions(response);
  return {
    index, content: { role: 'model', parts: outputParts(response.output) },
    ...(finishReason(response) === undefined ? {} : { finishReason: finishReason(response) }),
    ...(ext.safetyRatings === undefined ? {} : { safetyRatings: ext.safetyRatings }),
    ...candidateMetadata(ext),
    ...(failed ? { finishMessage: schemaFailureMessage } : {}),
  };
}

/** Encode a canonical invocation as the native Google GenerateContent response. */
export function encodeCompiledGoogleGenerateContentResponse(result: ModelInvocationResult): ObjectValue {
  const ext = googleExtensions(result);
  const response = result.responses[0];
  const responseExt = response === undefined ? {} : googleExtensions(response);
  const usage = result.invocation?.usage ?? (result.responses.length === 1 ? response?.usage : undefined);
  return {
    ...(result.responses.length === 0 ? {} : { candidates: result.responses.map((response, index) => candidate(response, result.coordinates[index]?.candidateIndex ?? index, reportsSchemaFailure(result.fidelity))) }),
    ...(responseExt.modelVersion === undefined ? (result.invocation?.model === undefined ? {} : { modelVersion: result.invocation.model }) : { modelVersion: responseExt.modelVersion }),
    ...(response?.providerResponseId === undefined || response.providerResponseId === null ? (result.invocation?.providerInvocationId === undefined ? {} : { responseId: result.invocation.providerInvocationId }) : { responseId: response.providerResponseId }),
    ...(usageMetadata(usage, responseExt.usageMetadata === undefined ? ext : responseExt) === undefined ? {} : { usageMetadata: usageMetadata(usage, responseExt.usageMetadata === undefined ? ext : responseExt) }),
    ...(ext.promptFeedback === undefined ? {} : { promptFeedback: ext.promptFeedback }),
    ...(ext.modelStatus === undefined ? {} : { modelStatus: ext.modelStatus }),
  };
}

function publicEvent(value: ObjectValue): PublicStreamRecord { return publicStreamRecord(value); }

/**
 * A native Google structured event projector. Each canonical delta becomes the corresponding
 * Google candidate part; terminal lifecycle only adds terminal metadata, so a
 * streaming client never receives duplicated accumulated text.
 */
export function createGoogleGenerateContentPublicEventProjector() {
  const active = new Map<number, { readonly candidateIndex: number; readonly output: Map<number, Extract<OutputItem, { type: 'function_call' }>>; terminal: boolean }>();
  const signatures = new Map<string, string>();
  return Object.freeze({
    project(wrapped: ModelStreamEvent): readonly PublicStreamRecord[] {
      if (!isCandidateModelStreamEvent(wrapped)) {
        const result = wrapped.event.result;
        const ext = googleExtensions(result);
        if (ext.promptFeedback === undefined) bad('Google invocation terminal lacks promptFeedback');
        return Object.freeze([publicEvent({
          ...(result.invocation?.model === undefined ? {} : { modelVersion: result.invocation.model }),
          ...(result.invocation?.providerInvocationId === undefined ? {} : { responseId: result.invocation.providerInvocationId }),
          ...(usageMetadata(result.invocation?.usage, ext) === undefined ? {} : { usageMetadata: usageMetadata(result.invocation?.usage, ext) }),
          promptFeedback: ext.promptFeedback,
          ...(ext.modelStatus === undefined ? {} : { modelStatus: ext.modelStatus }),
        })]);
      }
      const event = wrapped.event;
      const state = active.get(wrapped.responseIndex);
      if (event.type === 'response.created') {
        if (state !== undefined) bad('Google stream contains duplicate response.created');
        active.set(wrapped.responseIndex, { candidateIndex: wrapped.candidateIndex, output: new Map(), terminal: false });
        return Object.freeze([]);
      }
      if (state === undefined || state.terminal) bad('Google stream event is outside its candidate lifecycle');
      const frame = (part: ObjectValue): readonly PublicStreamRecord[] => Object.freeze([publicEvent({ candidates: [{ index: state.candidateIndex, content: { role: 'model', parts: [part] } }] })]);
      if (event.type === 'response.output_item.added') assertHasPart(event.item, `$.output[${event.outputIndex}]`);
      if (event.type === 'response.output_item.added' && event.item.type === 'function_call') {
        state.output.set(event.outputIndex, event.item);
        return Object.freeze([]);
      }
      // A built-in tool's Part arrives whole, so it is sent as its item closes.
      if (event.type === 'response.output_item.done' && isGeminiServerToolItem(event.item)) return frame(event.item.data);
      // Media arrives whole. Text and thoughts open empty and follow as deltas.
      if (event.type === 'response.content_part.added' && event.part.type === 'output_media') return frame(mediaPart(event.part));
      const signatureKey = `${wrapped.responseIndex}:${event.type === 'response.output_text.delta' || event.type === 'response.reasoning_text.delta' ? event.itemId : ''}`;
      if (event.type === 'response.output_text.delta') {
        const signature = signatures.get(signatureKey); signatures.delete(signatureKey);
        return frame({ text: event.delta, ...(signature === undefined ? {} : { thoughtSignature: signature }) });
      }
      if (event.type === 'response.reasoning_text.delta') {
        const signature = signatures.get(signatureKey); signatures.delete(signatureKey);
        return frame({ text: event.delta, thought: true, ...(signature === undefined ? {} : { thoughtSignature: signature }) });
      }
      if (event.type === 'response.function_call_arguments.done') {
        const item = state.output.get(event.outputIndex);
        if (item === undefined) bad('Google stream function arguments have no function-call item');
        if (event.value === undefined) bad('Google stream function arguments are missing');
        let args: JsonObject;
        try { args = jsonObject(JSON.parse(event.value === '' ? '{}' : event.value), '$.stream.function_call_arguments'); } catch { bad('$.stream.function_call_arguments: expected JSON object'); }
        const signature = item.providerState?.[0]?.type === 'google.thought_signature' ? item.providerState[0].signature : undefined;
        return frame({ functionCall: { ...(item.callIdSource === 'provider' ? { id: item.callId } : {}), name: item.name, args }, ...(signature === undefined ? {} : { thoughtSignature: signature }) });
      }
      if (event.type === 'response.provider_replay_state.added' && event.state.type === 'google.thought_signature') {
        signatures.set(`${wrapped.responseIndex}:${event.itemId}`, event.state.signature);
        return Object.freeze([]);
      }
      if (event.type !== 'response.completed' && event.type !== 'response.incomplete' && event.type !== 'response.failed') return Object.freeze([]);
      state.terminal = true;
      const terminalCandidate = candidate(event.response, state.candidateIndex, reportsSchemaFailure(wrapped.fidelity));
      delete terminalCandidate.content;
      const usage = wrapped.invocation?.usage ?? event.response.usage;
      const responseExt = googleExtensions(event.response);
      return Object.freeze([publicEvent({
        candidates: [terminalCandidate],
        ...(responseExt.modelVersion === undefined ? {} : { modelVersion: responseExt.modelVersion }),
        ...(event.response.providerResponseId === undefined || event.response.providerResponseId === null ? {} : { responseId: event.response.providerResponseId }),
        ...(usageMetadata(usage, responseExt) === undefined ? {} : { usageMetadata: usageMetadata(usage, responseExt) }),
        ...(responseExt.promptFeedback === undefined ? {} : { promptFeedback: responseExt.promptFeedback }),
        ...(responseExt.modelStatus === undefined ? {} : { modelStatus: responseExt.modelStatus }),
      })]);
    },
  });
}

/** HTTP convenience framing over the shared structured Google projection. */
export function createGoogleGenerateContentPublicStreamProjector() {
  const projector = createGoogleGenerateContentPublicEventProjector();
  return Object.freeze({ project: (event: ModelStreamEvent) => projector.project(event).map(encodePublicStreamRecord) });
}
