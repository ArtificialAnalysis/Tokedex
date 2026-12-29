import * as z from 'zod';
import {
  refineCanonicalResponse,
  refineCanonicalResponseRequest,
  refineCanonicalStreamEvent,
  refineModelInvocationResult,
  refineModelStreamEvent,
  refineUsage,
} from './refinements.js';
import { isSensitiveReference } from './secrets.js';
import { canonicalRequestBoundsIssue } from './request-bounds.js';
import { REASONING_EFFORTS } from '../types.js';
import type { CanonicalInput, CanonicalResponseRequest } from './request.js';
import type { CanonicalResponse, ModelInvocationResult, Usage } from './response.js';
import type { CanonicalStreamEvent, ModelStreamEvent } from './stream-events.js';
import type { JsonValue, SensitiveReference } from './values.js';
import type { StateHandle } from './stored-response.js';
import type { TokenLogprob } from './content.js';
import type { FidelityDecision } from './fidelity-types.js';

const strictObject = <Shape extends z.ZodRawShape>(shape: Shape) => z.strictObject(shape);
const finiteNumber = z.number().finite();
const index = finiteNumber.int().nonnegative();
const nonEmptyString = z.string().min(1);

// A plain union parses every branch and builds an error for each branch that
// fails, so one invalid item of the 34-branch item union cost about 155 issues.
// Request unions are chosen by `type` (then by `role` for an item type with
// role variants), so an invalid element costs only the issues of its own
// branch, and an unknown type costs one.

/** Validates any JSON value: null, boolean, finite number, string, array or object. */
export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => jsonValueUnion);
// Built once: zod calls the lazy getter for every JSON value that it parses.
const jsonValueUnion = z.union([
  z.null(),
  z.boolean(),
  finiteNumber,
  z.string(),
  z.array(JsonValueSchema),
  z.record(z.string(), JsonValueSchema),
]);
/** Validates a JSON object whose values are JSON values. */
export const JsonObjectSchema = z.record(z.string(), JsonValueSchema);
/** Validates a dialect id, which is any string. */
export const DialectSchema = z.string();

const openAIReasoningReplayStateSchema = strictObject({
  type: z.literal('openai.reasoning'),
  itemId: nonEmptyString,
  encryptedContent: z.string().optional(),
});
const xaiReasoningReplayStateSchema = strictObject({ type: z.literal('xai.reasoning'), encryptedContent: nonEmptyString });
const openAIAudioReplayStateSchema = strictObject({ type: z.literal('openai.audio'), audioId: nonEmptyString });
const anthropicThinkingReplayStateSchema = strictObject({ type: z.literal('anthropic.thinking'), signature: z.string() });
const minimaxThinkingReplayStateSchema = strictObject({ type: z.literal('minimax.thinking'), signature: nonEmptyString });
const anthropicRedactedThinkingReplayStateSchema = strictObject({ type: z.literal('anthropic.redacted_thinking'), data: z.string() });
const bedrockReasoningReplayStateSchema = strictObject({ type: z.literal('bedrock.reasoning'), signature: nonEmptyString });
// Bedrock's redacted reasoning is a non-empty base64 blob, kept byte-exact.
const bedrockRedactedReasoningReplayStateSchema = strictObject({
  type: z.literal('bedrock.redacted_reasoning'),
  data: nonEmptyString.regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u),
});
const googleThoughtSignatureReplayStateSchema = strictObject({
  type: z.literal('google.thought_signature'),
  signature: z.string(),
  encoding: z.literal('base64'),
});
/** Validates provider replay state, chosen by its `type` tag, that a provider needs echoed back on a later turn. */
export const ProviderReplayStateSchema = z.discriminatedUnion('type', [
  openAIReasoningReplayStateSchema,
  xaiReasoningReplayStateSchema,
  openAIAudioReplayStateSchema,
  anthropicThinkingReplayStateSchema,
  minimaxThinkingReplayStateSchema,
  anthropicRedactedThinkingReplayStateSchema,
  bedrockReasoningReplayStateSchema,
  bedrockRedactedReasoningReplayStateSchema,
  googleThoughtSignatureReplayStateSchema,
]);

const canonicalNodeShape = {
  extensions: z.record(z.string(), JsonObjectSchema).optional(),
};
const providerStateShape = <Schema extends z.ZodTypeAny>(schema: Schema) => ({
  providerState: z.tuple([schema]).optional(),
});

/**
 * Sensitive references are issued by createInvocationSecretRegistry(). Shape
 * validation does not grant access: registry.resolve() separately proves that
 * the handle belongs to the active invocation.
 */
export const SensitiveReferenceSchema: z.ZodType<SensitiveReference> = z.custom<SensitiveReference>(
  isSensitiveReference,
  { message: 'must be a transient sensitive reference issued by an invocation registry' },
);

const responseStatusSchema = z.enum(['queued', 'in_progress', 'completed', 'incomplete', 'failed', 'cancelled']);
const itemStatusSchema = z.enum(['in_progress', 'searching', 'interpreting', 'generating', 'completed', 'incomplete', 'failed']);
const modelItemStatusSchema = z.enum(['in_progress', 'completed', 'incomplete', 'failed']);
const reasoningEffortSchema = z.union([z.enum(REASONING_EFFORTS), finiteNumber]);

const reasoningConfigSchema = strictObject({
  ...canonicalNodeShape,
  mode: z.string().nullable().optional(),
  effort: reasoningEffortSchema.nullable().optional(),
  summary: z.enum(['auto', 'concise', 'detailed']).nullable().optional(),
  context: z.enum(['auto', 'current_turn', 'all_turns']).nullable().optional(),
  budgetTokens: finiteNumber.nullable().optional(),
  display: z.enum(['summarized', 'omitted']).nullable().optional(),
  includeThoughts: z.boolean().optional(),
});

const fidelityPolicySchema = z.enum(['strict', 'best_effort']);
const fidelityReasoningSettings = strictObject({
  mode: z.enum(['standard', 'pro', 'manual', 'adaptive', 'disabled']).optional(),
  effort: reasoningEffortSchema.optional(),
  budgetTokens: finiteNumber.optional(),
  summary: z.enum(['auto', 'concise', 'detailed']).optional(),
  display: z.enum(['summarized', 'omitted']).optional(),
});
const fidelityDegradationSchema = strictObject({
  reasoning: strictObject({ requested: fidelityReasoningSettings, effective: fidelityReasoningSettings }).optional(),
  code: z.string().regex(/^provider\.degradation\./),
  path: z.string(),
  relatedPaths: z.array(z.string()).optional(),
  feature: z.string(),
  action: z.enum(['omit', 'approximate', 'provider_default', 'forward_unhonoured', 'serialize']),
  source: z.string(),
  target: z.string().optional(),
  reason: z.string(),
  providerProfileId: z.string().optional(),
});
const fidelityIssueSchema = strictObject({
  code: z.string().optional(),
  path: z.string(),
  relatedPaths: z.array(z.string()).optional(),
  feature: z.string(),
  fidelity: z.enum(['native', 'lossless_transform', 'lossy_transform', 'unsupported']),
  reason: z.string().optional(),
  providerProfileId: z.string().optional(),
});
/** Validates the fidelity decision recorded for a request: policy, provider profile, outcome, degradations and issues. */
export const fidelityDecisionSchema: z.ZodType<FidelityDecision> = strictObject({
  policy: fidelityPolicySchema,
  providerProfileId: z.string(),
  fidelity: z.enum(['native', 'lossless_transform', 'lossy_transform']),
  degradations: z.array(fidelityDegradationSchema),
  issues: z.array(fidelityIssueSchema).optional(),
}) as z.ZodType<FidelityDecision>;

const textFormatSchema = z.discriminatedUnion('type', [
  strictObject({ type: z.literal('text') }),
  strictObject({ type: z.literal('json_object') }),
  strictObject({
    type: z.literal('json_schema'),
    name: z.string(),
    description: z.string().optional(),
    schema: JsonObjectSchema,
    strict: z.boolean().nullable().optional(),
  }),
  strictObject({
    type: z.literal('grammar'),
    name: z.string().optional(),
    syntax: z.enum(['lark', 'regex']),
    definition: z.string(),
  }),
  strictObject({ type: z.literal('python') }),
]);

const textConfigSchema = strictObject({
  ...canonicalNodeShape,
  format: textFormatSchema.nullable().optional(),
  verbosity: z.enum(['low', 'medium', 'high']).nullable().optional(),
});
const audioOutputConfigSchema = strictObject({
  ...canonicalNodeShape,
  format: z.string(),
  voice: z.string(),
});
const promptReferenceSchema = strictObject({
  ...canonicalNodeShape,
  id: nonEmptyString,
  version: z.string().nullable().optional(),
  variables: z.record(z.string(), JsonValueSchema).nullable().optional(),
});
const conversationReferenceSchema = z.union([
  z.string(),
  strictObject({ id: nonEmptyString }),
  strictObject({ type: z.literal('new') }),
]);
const promptCacheOptionsSchema = strictObject({
  ...canonicalNodeShape,
  key: z.string().nullable().optional(),
  retention: z.string().nullable().optional(),
  mode: z.string().nullable().optional(),
  ttl: z.string().nullable().optional(),
});
const logprobConfigSchema = strictObject({
  ...canonicalNodeShape,
  enabled: z.boolean(),
  topLogprobs: finiteNumber.nullable().optional(),
});

const binarySourceSchema = z.discriminatedUnion('type', [
  strictObject({ type: z.literal('url'), url: z.string(), mediaType: z.string().nullable().optional() }),
  strictObject({ type: z.literal('base64'), mediaType: z.string(), data: z.string() }),
  strictObject({ type: z.literal('file_id'), fileId: nonEmptyString, mediaType: z.string().nullable().optional(), provider: nonEmptyString.optional() }),
]);
const promptCacheBreakpointSchema = strictObject({
  ...canonicalNodeShape,
  type: z.literal('prompt_cache_breakpoint'),
  ttl: z.string().optional(),
});
const inputTextPartSchema = strictObject({
  ...canonicalNodeShape,
  type: z.literal('input_text'),
  text: z.string(),
  promptCacheBreakpoint: promptCacheBreakpointSchema.optional(),
});
const inputImagePartSchema = strictObject({
  ...canonicalNodeShape,
  type: z.literal('input_image'),
  source: binarySourceSchema,
  detail: z.enum(['auto', 'low', 'high', 'original']).nullable().optional(),
  promptCacheBreakpoint: promptCacheBreakpointSchema.optional(),
});
const inputFilePartSchema = strictObject({
  ...canonicalNodeShape,
  type: z.literal('input_file'),
  source: binarySourceSchema,
  filename: z.string().nullable().optional(),
  detail: z.enum(['auto', 'low', 'high']).nullable().optional(),
  promptCacheBreakpoint: promptCacheBreakpointSchema.optional(),
});
const inputAudioPartSchema = strictObject({
  ...canonicalNodeShape,
  type: z.literal('input_audio'),
  source: binarySourceSchema,
  format: z.string().optional(),
});
const inputVideoPartSchema = strictObject({
  ...canonicalNodeShape,
  type: z.literal('input_video'),
  source: binarySourceSchema,
});
const inputContentPartSchema = z.discriminatedUnion('type', [
  inputTextPartSchema,
  inputImagePartSchema,
  inputFilePartSchema,
  inputAudioPartSchema,
  inputVideoPartSchema,
]);

const annotationSchema = z.discriminatedUnion('type', [
  strictObject({
    type: z.literal('file_citation'),
    fileId: nonEmptyString,
    filename: z.string(),
    index,
  }),
  strictObject({
    type: z.literal('url_citation'),
    url: z.string(),
    title: z.string(),
    startIndex: index,
    endIndex: index,
  }),
  strictObject({
    type: z.literal('container_file_citation'),
    containerId: nonEmptyString,
    fileId: nonEmptyString,
    filename: z.string(),
    startIndex: index,
    endIndex: index,
  }),
  strictObject({ type: z.literal('file_path'), fileId: nonEmptyString, index }),
  strictObject({ type: z.literal('provider_citation'), dialect: DialectSchema, citation: JsonObjectSchema }),
]);

const tokenLogprobSchema: z.ZodType<TokenLogprob> = z.lazy(() => strictObject({
  ...canonicalNodeShape,
  token: z.string(),
  logprob: finiteNumber,
  bytes: z.array(index).nullable().optional(),
  topLogprobs: z.array(tokenLogprobSchema).optional(),
  textOffset: index.nullable().optional(),
})) as z.ZodType<TokenLogprob>;

const outputTextPartSchema = strictObject({
  ...canonicalNodeShape,
  ...providerStateShape(googleThoughtSignatureReplayStateSchema),
  type: z.literal('output_text'),
  text: z.string(),
  annotations: z.array(annotationSchema),
  logprobs: z.array(tokenLogprobSchema).optional(),
  promptCacheBreakpoint: promptCacheBreakpointSchema.optional(),
});
const refusalPartSchema = strictObject({ ...canonicalNodeShape, type: z.literal('refusal'), refusal: z.string() });
const reasoningTextPartSchema = strictObject({
  ...canonicalNodeShape,
  ...providerStateShape(googleThoughtSignatureReplayStateSchema),
  type: z.literal('reasoning_text'),
  text: z.string(),
});
const summaryTextPartSchema = strictObject({ ...canonicalNodeShape, type: z.literal('summary_text'), text: z.string() });
const outputAudioPartSchema = strictObject({
  ...canonicalNodeShape,
  ...providerStateShape(openAIAudioReplayStateSchema),
  type: z.literal('output_audio'),
  id: z.string().nullable().optional(),
  data: z.string().nullable().optional(),
  transcript: z.string().nullable().optional(),
  expiresAt: finiteNumber.nullable().optional(),
  format: z.string().nullable().optional(),
});
const outputMediaPartSchema = strictObject({
  ...canonicalNodeShape,
  type: z.literal('output_media'),
  modality: z.enum(['image', 'audio', 'video', 'file']),
  source: binarySourceSchema,
});
const outputContentPartSchema = z.discriminatedUnion('type', [
  outputTextPartSchema,
  refusalPartSchema,
  reasoningTextPartSchema,
  outputAudioPartSchema,
  outputMediaPartSchema,
]);

const functionToolSchema = strictObject({
  ...canonicalNodeShape,
  type: z.literal('function'),
  name: nonEmptyString,
  description: z.string().nullable().optional(),
  parameters: JsonObjectSchema.nullable().optional(),
  strict: z.boolean().nullable().optional(),
  outputSchema: JsonObjectSchema.nullable().optional(),
  allowedCallers: z.array(z.enum(['direct', 'programmatic'])).nullable().optional(),
  deferLoading: z.boolean().nullable().optional(),
  promptCacheBreakpoint: promptCacheBreakpointSchema.optional(),
});
const customToolSchema = strictObject({
  ...canonicalNodeShape,
  type: z.literal('custom'),
  name: nonEmptyString,
  description: z.string().nullable().optional(),
  format: JsonObjectSchema.nullable().optional(),
  promptCacheBreakpoint: promptCacheBreakpointSchema.optional(),
});
const webSearchToolSchema = strictObject({
  ...canonicalNodeShape,
  type: z.enum(['web_search', 'web_search_preview']),
  searchContextSize: z.enum(['low', 'medium', 'high']).optional(),
  userLocation: JsonObjectSchema.nullable().optional(),
  filters: JsonObjectSchema.nullable().optional(),
});
const fileSearchToolSchema = strictObject({
  ...canonicalNodeShape,
  type: z.literal('file_search'),
  vectorStoreIds: z.array(z.string()),
  maxNumResults: finiteNumber.optional(),
  rankingOptions: JsonObjectSchema.optional(),
  filters: JsonObjectSchema.nullable().optional(),
});
const computerToolSchema = strictObject({
  ...canonicalNodeShape,
  type: z.enum(['computer', 'computer_use_preview']),
  displayWidth: finiteNumber,
  displayHeight: finiteNumber,
  environment: z.string(),
});
const codeInterpreterToolSchema = strictObject({
  ...canonicalNodeShape,
  type: z.literal('code_interpreter'),
  container: z.union([
    z.string(),
    strictObject({ type: z.literal('auto'), fileIds: z.array(z.string()).optional() }),
  ]),
});
const imageGenerationToolSchema = strictObject({
  ...canonicalNodeShape,
  type: z.literal('image_generation'),
  model: z.string().optional(),
  quality: z.string().optional(),
  size: z.string().optional(),
  outputFormat: z.string().optional(),
  outputCompression: finiteNumber.optional(),
  background: z.string().optional(),
  inputFidelity: z.string().optional(),
  moderation: z.string().optional(),
});
const mcpToolSchema = strictObject({
  ...canonicalNodeShape,
  type: z.literal('mcp'),
  serverLabel: nonEmptyString,
  serverUrl: z.string().optional(),
  connectorId: z.string().optional(),
  authorization: SensitiveReferenceSchema.optional(),
  headers: z.record(z.string(), SensitiveReferenceSchema).optional(),
  allowedTools: z.union([z.array(z.string()), JsonObjectSchema]).optional(),
  requireApproval: z.union([z.string(), JsonObjectSchema]).optional(),
});
const localShellToolSchema = strictObject({ ...canonicalNodeShape, type: z.literal('local_shell') });
const configuredHostedToolSchema = strictObject({
  ...canonicalNodeShape,
  type: z.enum(['function_shell', 'apply_patch', 'programmatic', 'namespace', 'tool_search', 'deferred']),
  config: JsonObjectSchema,
});
const toolDefinitionSchema = z.discriminatedUnion('type', [
  functionToolSchema,
  customToolSchema,
  webSearchToolSchema,
  fileSearchToolSchema,
  computerToolSchema,
  codeInterpreterToolSchema,
  imageGenerationToolSchema,
  mcpToolSchema,
  localShellToolSchema,
  configuredHostedToolSchema,
]);
const toolChoiceTargetSchema = z.discriminatedUnion('type', [
  strictObject({ type: z.enum(['function', 'custom']), name: nonEmptyString }),
  strictObject({ type: z.literal('mcp'), serverLabel: nonEmptyString, name: z.string().optional() }),
  strictObject({ type: z.enum([
    'file_search', 'web_search', 'web_search_preview', 'computer', 'computer_use_preview',
    'code_interpreter', 'image_generation', 'local_shell', 'function_shell', 'apply_patch',
    'programmatic', 'namespace', 'tool_search', 'deferred',
  ]) }),
]);
const toolChoiceSchema = z.union([
  z.enum(['none', 'auto', 'required']),
  strictObject({ type: z.literal('allowed_tools'), mode: z.enum(['auto', 'required']), tools: z.array(toolChoiceTargetSchema) }),
  toolChoiceTargetSchema,
]);

const itemBaseShape = {
  ...canonicalNodeShape,
  id: z.string().optional(),
  idSource: z.enum(['provider', 'router']).optional(),
};
const modelLifecycleShape = { status: modelItemStatusSchema.optional() };
const hostedLifecycleShape = { status: itemStatusSchema.optional() };
const assistantMessageMemberShape = { assistantMessageId: nonEmptyString };
const assistantModelItemShape = { ...itemBaseShape, ...modelLifecycleShape, ...assistantMessageMemberShape };
const assistantHostedItemShape = { ...itemBaseShape, ...hostedLifecycleShape, ...assistantMessageMemberShape };
const hostedResultItemShape = { ...itemBaseShape, ...hostedLifecycleShape };
const inputMessageItemSchema = strictObject({
  ...itemBaseShape,
  type: z.literal('message'),
  role: z.enum(['user', 'system', 'developer']),
  content: z.union([z.string(), z.array(inputContentPartSchema)]),
  name: z.string().optional(),
});
const assistantMessageItemSchema = strictObject({
  ...assistantModelItemShape,
  type: z.literal('message'),
  role: z.literal('assistant'),
  content: z.union([z.string(), z.array(outputContentPartSchema)]),
  phase: z.enum(['commentary', 'final_answer']).nullable().optional(),
  name: z.string().optional(),
});
const reasoningItemSchema = strictObject({
  ...assistantModelItemShape,
  ...providerStateShape(z.discriminatedUnion('type', [
    openAIReasoningReplayStateSchema,
    xaiReasoningReplayStateSchema,
    anthropicThinkingReplayStateSchema,
    minimaxThinkingReplayStateSchema,
    anthropicRedactedThinkingReplayStateSchema,
    bedrockReasoningReplayStateSchema,
    bedrockRedactedReasoningReplayStateSchema,
  ])),
  type: z.literal('reasoning'),
  content: z.array(reasoningTextPartSchema),
  summary: z.array(summaryTextPartSchema),
  encryptedContent: z.string().nullable().optional(),
});
const itemReferenceSchema = strictObject({ ...canonicalNodeShape, type: z.literal('item_reference'), id: nonEmptyString });
const functionCallItemSchema = strictObject({
  ...assistantModelItemShape,
  ...providerStateShape(googleThoughtSignatureReplayStateSchema),
  type: z.literal('function_call'),
  callId: nonEmptyString,
  callIdSource: z.enum(['provider', 'router']),
  name: nonEmptyString,
  arguments: z.string(),
  argumentsMalformed: z.boolean().optional(),
  namespace: z.string().optional(),
  caller: JsonObjectSchema.optional(),
  promptCacheBreakpoint: promptCacheBreakpointSchema.optional(),
});
const functionCallOutputItemSchema = strictObject({
  ...itemBaseShape,
  ...modelLifecycleShape,
  type: z.literal('function_call_output'),
  callId: nonEmptyString,
  output: z.union([z.string(), z.array(inputContentPartSchema)]),
  isError: z.boolean().nullable().optional(),
  name: z.string().optional(),
  namespace: z.string().optional(),
  caller: JsonObjectSchema.optional(),
  createdBy: z.string().optional(),
  promptCacheBreakpoint: promptCacheBreakpointSchema.optional(),
});
const customToolCallItemSchema = strictObject({
  ...assistantModelItemShape,
  type: z.literal('custom_tool_call'),
  callId: nonEmptyString,
  callIdSource: z.enum(['provider', 'router']),
  name: nonEmptyString,
  input: z.string(),
  namespace: z.string().optional(),
  caller: JsonObjectSchema.optional(),
  promptCacheBreakpoint: promptCacheBreakpointSchema.optional(),
});
const customToolCallOutputItemSchema = strictObject({
  ...itemBaseShape,
  ...modelLifecycleShape,
  type: z.literal('custom_tool_call_output'),
  callId: nonEmptyString,
  output: z.union([z.string(), z.array(inputContentPartSchema)]),
  name: z.string().optional(),
  caller: JsonObjectSchema.optional(),
  createdBy: z.string().optional(),
  promptCacheBreakpoint: promptCacheBreakpointSchema.optional(),
});
const fileSearchCallItemSchema = strictObject({
  ...assistantHostedItemShape,
  type: z.literal('file_search_call'),
  queries: z.array(z.string()),
  results: z.array(JsonObjectSchema).nullable().optional(),
});
const webSearchCallItemSchema = strictObject({ ...assistantHostedItemShape, type: z.literal('web_search_call'), action: JsonObjectSchema });
const computerCallItemSchema = strictObject({
  ...assistantHostedItemShape,
  type: z.literal('computer_call'),
  callId: nonEmptyString,
  action: JsonObjectSchema.optional(),
  actions: z.array(JsonObjectSchema).optional(),
  pendingSafetyChecks: z.array(JsonObjectSchema),
});
const computerCallOutputItemSchema = strictObject({
  ...hostedResultItemShape,
  type: z.literal('computer_call_output'),
  callId: nonEmptyString,
  output: strictObject({ source: binarySourceSchema }),
  acknowledgedSafetyChecks: z.array(JsonObjectSchema).optional(),
  createdBy: z.string().optional(),
});
const codeInterpreterCallItemSchema = strictObject({
  ...assistantHostedItemShape,
  type: z.literal('code_interpreter_call'),
  containerId: nonEmptyString,
  code: z.string().nullable().optional(),
  outputs: z.array(JsonObjectSchema).nullable().optional(),
});
const imageGenerationCallItemSchema = strictObject({
  ...assistantHostedItemShape,
  type: z.literal('image_generation_call'),
  result: z.string().nullable().optional(),
});
const mcpCallItemSchema = strictObject({
  ...assistantHostedItemShape,
  type: z.literal('mcp_call'),
  serverLabel: nonEmptyString,
  name: nonEmptyString,
  arguments: z.string(),
  output: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  approvalRequestId: z.string().nullable().optional(),
});
const mcpListToolsItemSchema = strictObject({
  ...assistantHostedItemShape,
  type: z.literal('mcp_list_tools'),
  serverLabel: nonEmptyString,
  tools: z.array(JsonObjectSchema),
  error: z.string().nullable().optional(),
});
const mcpApprovalRequestItemSchema = strictObject({
  ...assistantHostedItemShape,
  type: z.literal('mcp_approval_request'),
  serverLabel: nonEmptyString,
  name: nonEmptyString,
  arguments: z.string(),
});
const mcpApprovalResponseItemSchema = strictObject({
  ...hostedResultItemShape,
  type: z.literal('mcp_approval_response'),
  approvalRequestId: nonEmptyString,
  approve: z.boolean(),
  reason: z.string().nullable().optional(),
});
const localShellCallItemSchema = strictObject({
  ...assistantHostedItemShape,
  type: z.literal('local_shell_call'),
  callId: nonEmptyString,
  action: JsonObjectSchema,
});
const localShellCallOutputItemSchema = strictObject({
  ...hostedResultItemShape,
  type: z.literal('local_shell_call_output'),
  callId: nonEmptyString,
  output: z.string(),
});
const shellCallItemSchema = strictObject({
  ...assistantHostedItemShape,
  type: z.literal('shell_call'),
  callId: nonEmptyString,
  action: JsonObjectSchema,
  environment: JsonValueSchema,
  caller: JsonObjectSchema.optional(),
  createdBy: z.string().optional(),
});
const shellCallOutputItemSchema = strictObject({
  ...hostedResultItemShape,
  type: z.literal('shell_call_output'),
  callId: nonEmptyString,
  output: z.array(JsonObjectSchema),
  maxOutputLength: finiteNumber.nullable(),
  caller: JsonObjectSchema.optional(),
  createdBy: z.string().optional(),
});
const applyPatchCallItemSchema = strictObject({
  ...assistantHostedItemShape,
  type: z.literal('apply_patch_call'),
  callId: nonEmptyString,
  operation: JsonObjectSchema,
  caller: JsonObjectSchema.optional(),
  createdBy: z.string().optional(),
});
const applyPatchCallOutputItemSchema = strictObject({
  ...hostedResultItemShape,
  type: z.literal('apply_patch_call_output'),
  callId: nonEmptyString,
  output: z.string().nullable().optional(),
  caller: JsonObjectSchema.optional(),
  createdBy: z.string().optional(),
});
const toolSearchCallItemSchema = strictObject({
  ...assistantHostedItemShape,
  type: z.literal('tool_search_call'),
  callId: nonEmptyString.nullable(),
  execution: z.string(),
  arguments: JsonValueSchema,
  createdBy: z.string().optional(),
});
const toolSearchOutputItemSchema = strictObject({
  ...hostedResultItemShape,
  type: z.literal('tool_search_output'),
  callId: nonEmptyString.nullable(),
  execution: z.string(),
  tools: z.array(toolDefinitionSchema),
  createdBy: z.string().optional(),
  assistantMessageId: nonEmptyString.optional(),
});
const programCallItemSchema = strictObject({
  ...assistantHostedItemShape,
  type: z.literal('program'),
  callId: nonEmptyString,
  code: z.string(),
  fingerprint: z.string(),
});
const programOutputItemSchema = strictObject({
  ...hostedResultItemShape,
  type: z.literal('program_output'),
  callId: nonEmptyString,
  result: z.string(),
});
const nonAssistantAdditionalToolsItemSchema = strictObject({
  ...itemBaseShape,
  type: z.literal('additional_tools'),
  role: z.enum(['user', 'system', 'developer']),
  tools: z.array(toolDefinitionSchema),
});
const assistantAdditionalToolsItemSchema = strictObject({
  ...assistantModelItemShape,
  type: z.literal('additional_tools'),
  role: z.literal('assistant'),
  tools: z.array(toolDefinitionSchema),
});
const compactionItemSchema = strictObject({
  ...assistantModelItemShape,
  type: z.literal('compaction'),
  encryptedContent: z.string(),
  createdBy: z.string().optional(),
});
const contextCompactionItemSchema = strictObject({
  ...assistantModelItemShape,
  type: z.literal('context_compaction'),
  encryptedContent: z.string().optional(),
});
const compactionTriggerItemSchema = strictObject({ ...itemBaseShape, type: z.literal('compaction_trigger'), payload: JsonObjectSchema });
const opaqueItemSchema = strictObject({
  ...itemBaseShape,
  type: z.literal('opaque'),
  dialect: DialectSchema,
  nativeType: nonEmptyString,
  data: JsonObjectSchema,
  assistantMessageId: nonEmptyString.optional(),
});

const structuredItemSchemas = [
  z.discriminatedUnion('role', [inputMessageItemSchema, assistantMessageItemSchema]),
  reasoningItemSchema,
  functionCallItemSchema,
  functionCallOutputItemSchema,
  customToolCallItemSchema,
  customToolCallOutputItemSchema,
  fileSearchCallItemSchema,
  webSearchCallItemSchema,
  computerCallItemSchema,
  computerCallOutputItemSchema,
  codeInterpreterCallItemSchema,
  imageGenerationCallItemSchema,
  mcpCallItemSchema,
  mcpListToolsItemSchema,
  mcpApprovalRequestItemSchema,
  mcpApprovalResponseItemSchema,
  localShellCallItemSchema,
  localShellCallOutputItemSchema,
  shellCallItemSchema,
  shellCallOutputItemSchema,
  applyPatchCallItemSchema,
  applyPatchCallOutputItemSchema,
  toolSearchCallItemSchema,
  toolSearchOutputItemSchema,
  programCallItemSchema,
  programOutputItemSchema,
  z.discriminatedUnion('role', [nonAssistantAdditionalToolsItemSchema, assistantAdditionalToolsItemSchema]),
  compactionItemSchema,
  contextCompactionItemSchema,
] as const;

/** Validates one canonical input item, chosen by its `type` (and `role` where an item has role variants). */
export const InputItemSchema = z.discriminatedUnion('type', [
  ...structuredItemSchemas,
  itemReferenceSchema,
  compactionTriggerItemSchema,
  opaqueItemSchema,
]);

const outputIdShape = { id: nonEmptyString };
/** Validates one canonical output item, which must carry a non-empty `id`. */
export const OutputItemSchema = z.discriminatedUnion('type', [
  assistantMessageItemSchema.extend(outputIdShape),
  reasoningItemSchema.extend(outputIdShape),
  functionCallItemSchema.extend(outputIdShape),
  functionCallOutputItemSchema.extend(outputIdShape),
  customToolCallItemSchema.extend(outputIdShape),
  customToolCallOutputItemSchema.extend(outputIdShape),
  fileSearchCallItemSchema.extend(outputIdShape),
  webSearchCallItemSchema.extend(outputIdShape),
  computerCallItemSchema.extend(outputIdShape),
  computerCallOutputItemSchema.extend(outputIdShape),
  codeInterpreterCallItemSchema.extend(outputIdShape),
  imageGenerationCallItemSchema.extend(outputIdShape),
  mcpCallItemSchema.extend(outputIdShape),
  mcpListToolsItemSchema.extend(outputIdShape),
  mcpApprovalRequestItemSchema.extend(outputIdShape),
  mcpApprovalResponseItemSchema.extend(outputIdShape),
  localShellCallItemSchema.extend(outputIdShape),
  localShellCallOutputItemSchema.extend(outputIdShape),
  shellCallItemSchema.extend(outputIdShape),
  shellCallOutputItemSchema.extend(outputIdShape),
  applyPatchCallItemSchema.extend(outputIdShape),
  applyPatchCallOutputItemSchema.extend(outputIdShape),
  toolSearchCallItemSchema.extend(outputIdShape),
  toolSearchOutputItemSchema.extend(outputIdShape),
  programCallItemSchema.extend(outputIdShape),
  programOutputItemSchema.extend(outputIdShape),
  z.discriminatedUnion('role', [
    nonAssistantAdditionalToolsItemSchema.extend(outputIdShape),
    assistantAdditionalToolsItemSchema.extend(outputIdShape),
  ]),
  compactionItemSchema.extend(outputIdShape),
  contextCompactionItemSchema.extend(outputIdShape),
  opaqueItemSchema.extend(outputIdShape),
]);

const tokenIdInputSchema = strictObject({
  ...canonicalNodeShape,
  type: z.literal('token_ids'),
  tokenIds: z.array(index),
});
const promptBatchInputSchema = strictObject({
  ...canonicalNodeShape,
  type: z.literal('prompt_batch'),
  prompts: z.array(z.union([z.string(), tokenIdInputSchema])).min(1),
});
const canonicalInputStructuralSchema = z.union([
  z.string(),
  z.array(InputItemSchema),
  tokenIdInputSchema,
  promptBatchInputSchema,
]);
/** Validates the `input` of a canonical request: text, a list of items, token ids, or a prompt batch. */
export const CanonicalInputSchema: z.ZodType<CanonicalInput> =
  canonicalInputStructuralSchema as z.ZodType<CanonicalInput>;

const openaiProviderOptionsSchema = strictObject({
  ...canonicalNodeShape,
  prediction: JsonObjectSchema.nullable().optional(),
  moderation: JsonObjectSchema.nullable().optional(),
  safetyIdentifier: z.string().nullable().optional(),
});
const anthropicMcpServerSchema = strictObject({
  ...canonicalNodeShape,
  type: z.literal('url'),
  name: nonEmptyString,
  url: z.string(),
  authorizationToken: SensitiveReferenceSchema.optional(),
  toolConfiguration: JsonObjectSchema.nullable().optional(),
});
const anthropicProviderOptionsSchema = strictObject({
  ...canonicalNodeShape,
  betas: z.array(z.string()).optional(),
  container: z.union([z.string(), JsonObjectSchema]).nullable().optional(),
  mcpServers: z.array(anthropicMcpServerSchema).nullable().optional(),
  outputConfig: JsonObjectSchema.nullable().optional(),
});
const googleProviderOptionsSchema = strictObject({
  ...canonicalNodeShape,
  safetySettings: z.array(JsonObjectSchema).nullable().optional(),
  cachedContent: z.string().nullable().optional(),
});
const providerOptionsSchema = strictObject({
  ...canonicalNodeShape,
  openai: openaiProviderOptionsSchema.optional(),
  anthropic: anthropicProviderOptionsSchema.optional(),
  google: googleProviderOptionsSchema.optional(),
  other: z.record(z.string(), JsonObjectSchema).optional(),
});

const responseControlsShape = {
  ...canonicalNodeShape,
  tools: z.array(toolDefinitionSchema).nullable().optional(),
  toolChoice: toolChoiceSchema.nullable().optional(),
  parallelToolCalls: z.boolean().nullable().optional(),
  maxToolCalls: finiteNumber.nullable().optional(),
  temperature: finiteNumber.nullable().optional(),
  topP: finiteNumber.nullable().optional(),
  maxOutputTokens: finiteNumber.nullable().optional(),
  text: textConfigSchema.nullable().optional(),
  reasoning: reasoningConfigSchema.nullable().optional(),
  include: z.array(z.string()).nullable().optional(),
  metadata: z.record(z.string(), z.string()).nullable().optional(),
  serviceTier: z.string().nullable().optional(),
  promptCache: promptCacheOptionsSchema.nullable().optional(),
  candidateCount: finiteNumber.nullable().optional(),
  stop: z.union([z.string(), z.array(z.string())]).nullable().optional(),
  topK: finiteNumber.nullable().optional(),
  frequencyPenalty: finiteNumber.nullable().optional(),
  presencePenalty: finiteNumber.nullable().optional(),
  logitBias: z.record(z.string(), finiteNumber).nullable().optional(),
  seed: finiteNumber.nullable().optional(),
  logprobs: logprobConfigSchema.nullable().optional(),
  modalities: z.array(z.enum(['text', 'audio'])).nullable().optional(),
  audio: audioOutputConfigSchema.nullable().optional(),
  bestOf: finiteNumber.nullable().optional(),
  echo: z.boolean().nullable().optional(),
  suffix: z.string().nullable().optional(),
};

const canonicalResponseRequestStructuralSchema = strictObject({
  ...responseControlsShape,
  model: nonEmptyString,
  input: canonicalInputStructuralSchema,
  instructions: z.union([z.string(), z.array(InputItemSchema)]).nullable().optional(),
  stream: z.boolean().nullable().optional(),
  streamOptions: strictObject({
    includeObfuscation: z.boolean().optional(),
    includeUsage: z.boolean().optional(),
  }).nullable().optional(),
  background: z.boolean().nullable().optional(),
  store: z.boolean().nullable().optional(),
  previousResponseId: z.string().nullable().optional(),
  conversation: conversationReferenceSchema.nullable().optional(),
  prompt: promptReferenceSchema.nullable().optional(),
  truncation: z.enum(['auto', 'disabled']).nullable().optional(),
  contextManagement: z.array(JsonObjectSchema).nullable().optional(),
  user: z.string().nullable().optional(),
  providerOptions: providerOptionsSchema.optional(),
  fidelity: fidelityPolicySchema.optional(),
});

const inputUsageDetailsSchema = strictObject({
  ...canonicalNodeShape,
  cachedTokens: index.optional(),
  cacheWriteTokens: index.optional(),
  toolUseTokens: index.optional(),
});
const outputUsageDetailsSchema = strictObject({
  ...canonicalNodeShape,
  reasoningTokens: index.optional(),
  acceptedPredictionTokens: index.optional(),
  rejectedPredictionTokens: index.optional(),
  answerTokens: index.optional(),
});
const usageStructuralSchema = strictObject({
  ...canonicalNodeShape,
  inputTokens: index,
  outputTokens: index,
  totalTokens: index,
  inputTokensDetails: inputUsageDetailsSchema.optional(),
  outputTokensDetails: outputUsageDetailsSchema.optional(),
});
const usageSchema = usageStructuralSchema.superRefine((value, ctx) =>
  refineUsage(value as Usage, ctx));
/** Validates canonical usage, including that total tokens equal input plus output and details fit within them. */
export const CanonicalUsageSchema: z.ZodType<Usage> = usageSchema as z.ZodType<Usage>;
const terminationSchema = strictObject({
  ...canonicalNodeShape,
  reason: z.enum(['stop', 'length', 'tool_calls', 'content_filter', 'error', 'cancelled', 'pause', 'unknown']),
  nativeReason: z.string().nullable().optional(),
  stopSequence: z.string().nullable().optional(),
  details: JsonObjectSchema.optional(),
});
const responseErrorSchema = strictObject({
  ...canonicalNodeShape,
  code: z.string(),
  message: z.string(),
  param: z.string().nullable().optional(),
});
const canonicalResponseStructuralSchema = strictObject({
  ...responseControlsShape,
  id: nonEmptyString,
  providerResponseId: z.string().nullable().optional(),
  object: z.literal('response'),
  provider: nonEmptyString,
  model: nonEmptyString,
  createdAt: finiteNumber,
  completedAt: finiteNumber.nullable().optional(),
  status: responseStatusSchema,
  output: z.array(OutputItemSchema),
  usage: usageSchema.nullable().optional(),
  error: responseErrorSchema.nullable().optional(),
  incompleteDetails: JsonObjectSchema.nullable().optional(),
  termination: terminationSchema.nullable().optional(),
  instructions: z.union([z.string(), z.array(InputItemSchema)]).nullable().optional(),
  previousResponseId: z.string().nullable().optional(),
  conversation: conversationReferenceSchema.nullable().optional(),
  store: z.boolean().nullable().optional(),
  background: z.boolean().nullable().optional(),
  truncation: z.enum(['auto', 'disabled']).nullable().optional(),
  prompt: promptReferenceSchema.nullable().optional(),
  user: z.string().nullable().optional(),
  providerOptions: providerOptionsSchema.optional(),
});
const canonicalResponseValidatedStructuralSchema = canonicalResponseStructuralSchema.superRefine((value, ctx) =>
  refineCanonicalResponse(value as CanonicalResponse, ctx));

const eventBaseShape = {
  ...canonicalNodeShape,
  sequenceNumber: index,
  responseId: nonEmptyString,
  obfuscation: z.string().optional(),
};
const responseLifecycleEventSchema = strictObject({
  ...eventBaseShape,
  type: z.enum(['response.created', 'response.queued', 'response.in_progress', 'response.completed', 'response.incomplete', 'response.failed']),
  response: canonicalResponseValidatedStructuralSchema,
});
const outputItemEventSchema = strictObject({
  ...eventBaseShape,
  type: z.enum(['response.output_item.added', 'response.output_item.done']),
  outputIndex: index,
  item: OutputItemSchema,
});
const contentPartEventSchema = strictObject({
  ...eventBaseShape,
  type: z.enum(['response.content_part.added', 'response.content_part.done']),
  itemId: nonEmptyString,
  outputIndex: index,
  contentIndex: index,
  part: outputContentPartSchema,
});
const textDeltaEventSchema = strictObject({
  ...eventBaseShape,
  type: z.enum(['response.output_text.delta', 'response.output_text.done']),
  itemId: nonEmptyString,
  outputIndex: index,
  contentIndex: index,
  delta: z.string().optional(),
  text: z.string().optional(),
  logprobs: z.array(tokenLogprobSchema).optional(),
});
const refusalDeltaEventSchema = strictObject({
  ...eventBaseShape,
  type: z.enum(['response.refusal.delta', 'response.refusal.done']),
  itemId: nonEmptyString,
  outputIndex: index,
  contentIndex: index,
  delta: z.string().optional(),
  refusal: z.string().optional(),
});
const reasoningDeltaEventSchema = strictObject({
  ...eventBaseShape,
  type: z.enum(['response.reasoning_text.delta', 'response.reasoning_text.done', 'response.reasoning_summary_text.delta', 'response.reasoning_summary_text.done']),
  itemId: nonEmptyString,
  outputIndex: index,
  contentIndex: index,
  summaryIndex: index.optional(),
  delta: z.string().optional(),
  text: z.string().optional(),
});
const reasoningSummaryPartEventSchema = strictObject({
  ...eventBaseShape,
  type: z.enum(['response.reasoning_summary_part.added', 'response.reasoning_summary_part.done']),
  itemId: nonEmptyString,
  outputIndex: index,
  summaryIndex: index,
  part: summaryTextPartSchema,
});
const audioDeltaEventSchema = strictObject({
  ...eventBaseShape,
  type: z.enum(['response.audio.delta', 'response.audio.done']),
  itemId: nonEmptyString,
  outputIndex: index,
  contentIndex: index,
  delta: z.string().optional(),
  audio: z.string().optional(),
});
const audioTranscriptDeltaEventSchema = strictObject({
  ...eventBaseShape,
  type: z.enum(['response.audio.transcript.delta', 'response.audio.transcript.done']),
  itemId: nonEmptyString,
  outputIndex: index,
  contentIndex: index,
  delta: z.string().optional(),
  transcript: z.string().optional(),
});
const toolPayloadDeltaEventSchema = strictObject({
  ...eventBaseShape,
  type: z.enum([
    'response.function_call_arguments.delta',
    'response.function_call_arguments.done',
    'response.custom_tool_call_input.delta',
    'response.custom_tool_call_input.done',
    'response.mcp_call_arguments.delta',
    'response.mcp_call_arguments.done',
    'response.code_interpreter_call_code.delta',
    'response.code_interpreter_call_code.done',
  ]),
  itemId: nonEmptyString,
  outputIndex: index,
  name: nonEmptyString.optional(),
  delta: z.string().optional(),
  value: z.string().optional(),
});
const annotationAddedEventSchema = strictObject({
  ...eventBaseShape,
  type: z.literal('response.output_text.annotation.added'),
  itemId: nonEmptyString,
  outputIndex: index,
  contentIndex: index,
  annotationIndex: index,
  annotation: annotationSchema,
});
const hostedCallTypeSchema = z.enum([
  'file_search_call',
  'web_search_call',
  'computer_call',
  'computer_call_output',
  'code_interpreter_call',
  'image_generation_call',
  'mcp_call',
  'mcp_list_tools',
  'mcp_approval_request',
  'mcp_approval_response',
  'local_shell_call',
  'local_shell_call_output',
  'shell_call',
  'shell_call_output',
  'apply_patch_call',
  'apply_patch_call_output',
  'tool_search_call',
  'tool_search_output',
  'program',
  'program_output',
]);
const hostedToolProgressEventSchema = strictObject({
  ...eventBaseShape,
  type: z.literal('response.hosted_tool.progress'),
  itemId: nonEmptyString,
  outputIndex: index,
  family: hostedCallTypeSchema,
  nativeEventType: nonEmptyString,
  status: z.string().optional(),
  payload: JsonObjectSchema.optional(),
});
const providerReplayStateEventSchema = strictObject({
  ...eventBaseShape,
  type: z.literal('response.provider_replay_state.added'),
  itemId: nonEmptyString,
  outputIndex: index,
  contentIndex: index.optional(),
  state: ProviderReplayStateSchema,
});
const responseErrorEventSchema = strictObject({ ...eventBaseShape, type: z.literal('error'), error: responseErrorSchema });
const opaqueStreamEventSchema = strictObject({
  ...eventBaseShape,
  type: z.literal('opaque'),
  dialect: DialectSchema,
  nativeType: nonEmptyString,
  data: JsonObjectSchema,
});

const canonicalStreamEventStructuralSchema = z.union([
  responseLifecycleEventSchema,
  outputItemEventSchema,
  contentPartEventSchema,
  textDeltaEventSchema,
  refusalDeltaEventSchema,
  reasoningDeltaEventSchema,
  reasoningSummaryPartEventSchema,
  audioDeltaEventSchema,
  audioTranscriptDeltaEventSchema,
  toolPayloadDeltaEventSchema,
  annotationAddedEventSchema,
  hostedToolProgressEventSchema,
  providerReplayStateEventSchema,
  responseErrorEventSchema,
  opaqueStreamEventSchema,
]);

const responseCoordinateSchema = strictObject({
  responseIndex: index,
  inputIndex: index,
  candidateIndex: index,
});
const invocationMetadataSchema = strictObject({
  ...canonicalNodeShape,
  id: nonEmptyString,
  providerInvocationId: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  createdAt: finiteNumber.nullable().optional(),
  usage: usageSchema.nullable().optional(),
  fidelity: fidelityDecisionSchema.optional(),
});
const invocationMetadataDeltaSchema = strictObject({
  ...canonicalNodeShape,
  id: z.string().optional(),
  providerInvocationId: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  createdAt: finiteNumber.nullable().optional(),
  usage: usageSchema.nullable().optional(),
  fidelity: fidelityDecisionSchema.optional(),
});

type OptionalKeys<T extends object> = {
  [Key in keyof T]-?: Record<never, never> extends Pick<T, Key> ? Key : never;
}[keyof T];
type RequiredKeys<T extends object> = Exclude<keyof T, OptionalKeys<T>>;
type StringIndexValue<T> = T extends Readonly<Record<string, infer Value>> ? Value : never;
type ExactMatch<Left, Right> = [Left] extends [Right]
  ? [Right] extends [Left] ? true : false
  : false;
type ZodOptionalDistributed<T> =
  T extends string | number | boolean | null ? T
    : ExactMatch<T, SensitiveReference> extends true ? SensitiveReference
      : T extends readonly [infer Item] ? [ZodOptionalForm<Item>]
        : T extends readonly (infer Item)[] ? ZodOptionalForm<Item>[]
        : T extends object ? string extends keyof T
          ? Record<string, ZodOptionalForm<StringIndexValue<T>>>
          : {
              -readonly [Key in RequiredKeys<T>]: ZodOptionalForm<T[Key]>;
            } & {
              -readonly [Key in OptionalKeys<T>]?: ZodOptionalForm<Exclude<T[Key], undefined>> | undefined;
            }
          : T;
type ZodOptionalForm<T> =
  ExactMatch<T, JsonValue> extends true ? T
    : ExactMatch<T, TokenLogprob> extends true ? T
      : T extends unknown ? ZodOptionalDistributed<T> : never;
type Assert<Condition extends true> = Condition;

// These private assertions prevent an interface or structural schema edit from
// compiling unless both sides change together. Zod represents an optional key
// as `key?: T | undefined`; ZodOptionalForm normalizes only that known delta.
type _RequestSchemaParity = Assert<z.output<typeof canonicalResponseRequestStructuralSchema> extends ZodOptionalForm<CanonicalResponseRequest> ? true : false>;
type _RequestInterfaceParity = Assert<ZodOptionalForm<CanonicalResponseRequest> extends z.output<typeof canonicalResponseRequestStructuralSchema> ? true : false>;
type _ResponseSchemaParity = Assert<z.output<typeof canonicalResponseStructuralSchema> extends ZodOptionalForm<CanonicalResponse> ? true : false>;
type _ResponseInterfaceParity = Assert<ZodOptionalForm<CanonicalResponse> extends z.output<typeof canonicalResponseStructuralSchema> ? true : false>;
type _EventSchemaParity = Assert<z.output<typeof canonicalStreamEventStructuralSchema> extends ZodOptionalForm<CanonicalStreamEvent> ? true : false>;
type _EventInterfaceParity = Assert<ZodOptionalForm<CanonicalStreamEvent> extends z.output<typeof canonicalStreamEventStructuralSchema> ? true : false>;
// Invocation metadata is intentionally annotated with the public fidelity
// decision schema above; its recursive result envelope is cast below after
// refinement, so parity is covered by the runtime schema tests.

// The explicit annotations make z.infer<typeof Schema> expose the normative
// ADR interfaces. The structural schemas above remain independently inferred;
// the private assertions above verify bidirectional compatibility after
// normalizing Zod's explicit-undefined representation of optional properties.
/**
 * Zod builds one issue per failing element of a list without `.max()`, so the
 * request bounds run before it reads any element.
 */
export const CanonicalResponseRequestSchema: z.ZodType<CanonicalResponseRequest> =
  z.preprocess((value, ctx) => {
    const issue = canonicalRequestBoundsIssue(value);
    if (issue === undefined) return value;
    ctx.addIssue(issue);
    return z.NEVER;
  }, canonicalResponseRequestStructuralSchema.superRefine((value, ctx) =>
    refineCanonicalResponseRequest(value as CanonicalResponseRequest, ctx))) as z.ZodType<CanonicalResponseRequest>;
/** Validates a complete canonical response. */
export const CanonicalResponseSchema: z.ZodType<CanonicalResponse> =
  canonicalResponseValidatedStructuralSchema as z.ZodType<CanonicalResponse>;
/** Validates one canonical stream event of a single response. */
export const CanonicalStreamEventSchema: z.ZodType<CanonicalStreamEvent> =
  canonicalStreamEventStructuralSchema.superRefine((value, ctx) =>
    refineCanonicalStreamEvent(value as CanonicalStreamEvent, ctx)) as z.ZodType<CanonicalStreamEvent>;

const modelInvocationResultStructuralSchema = strictObject({
  ...canonicalNodeShape,
  invocation: invocationMetadataSchema.optional(),
  fidelity: fidelityDecisionSchema.optional(),
  responses: z.array(canonicalResponseValidatedStructuralSchema),
  coordinates: z.array(responseCoordinateSchema),
});
/** Validates the result of a model invocation: its responses and their coordinates. */
export const ModelInvocationResultSchema: z.ZodType<ModelInvocationResult> =
  modelInvocationResultStructuralSchema.superRefine((value, ctx) =>
    refineModelInvocationResult(value as ModelInvocationResult, ctx)) as z.ZodType<ModelInvocationResult>;

const modelStreamEventStructuralSchema = strictObject({
  ...canonicalNodeShape,
  responseIndex: index,
  inputIndex: index,
  candidateIndex: index,
  invocation: invocationMetadataDeltaSchema.optional(),
  fidelity: fidelityDecisionSchema.optional(),
  event: CanonicalStreamEventSchema,
});
const invocationCompletedStreamEventSchema = strictObject({
  ...canonicalNodeShape,
  fidelity: fidelityDecisionSchema.optional(),
  event: strictObject({
    type: z.literal('invocation.completed'),
    sequenceNumber: index,
    result: ModelInvocationResultSchema,
  }),
});
/** Validates one event of a model invocation stream, including the invocation terminal event. */
export const ModelStreamEventSchema: z.ZodType<ModelStreamEvent> =
  z.union([modelStreamEventStructuralSchema, invocationCompletedStreamEventSchema]).superRefine((value, ctx) =>
    refineModelStreamEvent(value as ModelStreamEvent, ctx)) as z.ZodType<ModelStreamEvent>;

/** Validates a state handle: an upstream response, a router response, or stateless replay items. */
export const StateHandleSchema: z.ZodType<StateHandle> = z.union([
  strictObject({
    type: z.literal('upstream_response'),
    dialect: z.literal('openai.responses'),
    provider: nonEmptyString,
    providerResponseId: nonEmptyString,
    ownerKey: nonEmptyString,
  }),
  strictObject({
    type: z.literal('router_response'),
    responseId: nonEmptyString,
    ownerKey: nonEmptyString,
  }),
  strictObject({
    type: z.literal('stateless'),
    replayItems: z.array(InputItemSchema),
  }),
]) as z.ZodType<StateHandle>;
