import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import { testStaticAuthentication } from './compiled-authentication.fixtures.js';
import assert from 'node:assert/strict';
import { it } from 'vitest';
import { FidelityError, continuationLookupReferences, openContinuationFromOutputItem, createInMemoryContinuationLeaseStore, type CanonicalResponseRequest, type FidelityDecision, type InputItem, type OutputItem, type ToolDefinition } from '@tokedex/core/ir';
import { sealArtifact} from '@tokedex/provider-configuration';
import { testArtifact as artifact, testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { compileTestWithGroups, withXaiFileRoute, XAI_CHAT_GROUP, XAI_FILE_GROUP } from '../../../provider-configuration/src/capability-routes.fixtures.js';
import { testCatalogueModelMetadata, testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { CompiledGroupEngine, CompiledGroupError, type CompiledPublicAddress } from './compiled-groups.js';
import { TOOL_FAMILIES, assertToolFamilyReplay, inputToolFamily } from './tool-families.js';
import { compiledGroupPublicMessage, compiledRequestRefusalMessage } from './compiled-public-reasons.js';

// An OpenAI model with every tool family bound on Responses and the Chat rule that tools need effort none,
// and an Anthropic model reached over Responses.
const OPENAI_MODEL = 'fixture/fixture-openai-chat-none-tools';
const ANTHROPIC_MODEL = 'fixture/fixture-anthropic-adaptive';
const directGroup = (modelId: string, clientDialectId: string) => testCatalogue().compiled.deploymentGroups
  .find((group) => group.publicModelId === modelId && group.clientDialectId === clientDialectId)!.groupId;
const OPENAI_RESPONSES_GROUP = directGroup(OPENAI_MODEL, 'openai.responses');
const OPENAI_CHAT_GROUP = directGroup(OPENAI_MODEL, 'openai.chat-completions');

const configured = (type: string): ToolDefinition => ({ type, config: {} } as ToolDefinition);
const assistant = { id: 'call-item', assistantMessageId: 'assistant-turn', status: 'completed' as const };
const called = { ...assistant, callId: 'client-call' };

const FAMILY_CASES: readonly {
  readonly family: string;
  readonly declarations: readonly ToolDefinition[];
  readonly items: readonly InputItem[];
  readonly choices: readonly string[];
}[] = [
  { family: 'function', declarations: [{ type: 'function', name: 'test', parameters: { type: 'object' } }],
    items: [{ ...called, type: 'function_call', callIdSource: 'provider', name: 'test', arguments: '{}' }, { type: 'function_call_output', callId: 'client-call', output: 'done' }], choices: ['function'] },
  { family: 'custom', declarations: [{ type: 'custom', name: 'test' }],
    items: [{ ...called, type: 'custom_tool_call', callIdSource: 'provider', name: 'test', input: 'hello' }, { type: 'custom_tool_call_output', callId: 'client-call', output: 'done' }], choices: ['custom'] },
  { family: 'namespace', declarations: [{ type: 'namespace', config: { name: 'ns', tools: [{ type: 'function', name: 'test', parameters: { type: 'object' } }] } }], items: [], choices: ['namespace'] },
  { family: 'web_search', declarations: [{ type: 'web_search' }, { type: 'web_search_preview' }],
    items: [{ ...assistant, type: 'web_search_call', action: { type: 'search', query: 'test' } }], choices: ['web_search', 'web_search_preview'] },
  { family: 'code_interpreter', declarations: [{ type: 'code_interpreter', container: { type: 'auto' } }],
    items: [{ ...assistant, type: 'code_interpreter_call', containerId: 'container', code: 'print(1)', outputs: [] }], choices: ['code_interpreter'] },
  { family: 'image_generation', declarations: [{ type: 'image_generation' }],
    items: [{ ...assistant, type: 'image_generation_call', result: null }], choices: ['image_generation'] },
  { family: 'file_search', declarations: [{ type: 'file_search', vectorStoreIds: ['store'] }],
    items: [{ ...assistant, type: 'file_search_call', queries: ['test'] }], choices: ['file_search'] },
  { family: 'computer', declarations: [{ type: 'computer', displayWidth: 100, displayHeight: 100, environment: 'browser' }, { type: 'computer_use_preview', displayWidth: 100, displayHeight: 100, environment: 'browser' }],
    items: [{ ...called, type: 'computer_call', action: {}, pendingSafetyChecks: [] }, { type: 'computer_call_output', callId: 'client-call', output: { source: { type: 'url', url: 'https://image.test/computer.png' } } }], choices: ['computer', 'computer_use_preview'] },
  { family: 'mcp', declarations: [{ type: 'mcp', serverLabel: 'test', serverUrl: 'https://mcp.test' }],
    items: [{ ...assistant, type: 'mcp_call', serverLabel: 'test', name: 'test', arguments: '{}' }, { ...assistant, type: 'mcp_list_tools', serverLabel: 'test', tools: [] }, { ...assistant, type: 'mcp_approval_request', serverLabel: 'test', name: 'test', arguments: '{}' }, { type: 'mcp_approval_response', approvalRequestId: 'approval', approve: true }], choices: ['mcp'] },
  { family: 'local_shell', declarations: [{ type: 'local_shell' }],
    items: [{ ...called, type: 'local_shell_call', action: {} }, { type: 'local_shell_call_output', callId: 'client-call', output: 'done' }], choices: ['local_shell'] },
  { family: 'shell', declarations: [configured('function_shell')],
    items: [{ ...called, type: 'shell_call', action: {}, environment: {} }, { type: 'shell_call_output', callId: 'client-call', output: [], maxOutputLength: 100 }], choices: ['function_shell'] },
  { family: 'apply_patch', declarations: [configured('apply_patch')],
    items: [{ ...called, type: 'apply_patch_call', operation: {} }, { type: 'apply_patch_call_output', callId: 'client-call', output: 'done' }], choices: ['apply_patch'] },
  { family: 'tool_search', declarations: [configured('tool_search')],
    items: [{ ...called, type: 'tool_search_call', execution: 'client', arguments: {} }, { type: 'tool_search_output', callId: 'client-call', execution: 'client', tools: [] }], choices: [] },
  { family: 'program', declarations: [configured('programmatic')],
    items: [{ ...called, type: 'program', code: 'test', fingerprint: 'fingerprint' }, { type: 'program_output', callId: 'client-call', result: 'done' }], choices: ['programmatic'] },
  { family: 'deferred', declarations: [configured('deferred')], items: [], choices: ['deferred'] },
];


type Outcome = {
  outcome: 'served' | 'refused'; reason: string | null; message: string | null;
  tool: { index: number; type: string } | null; values: readonly string[] | null;
  paths: readonly string[]; codes: readonly string[];
};

const served: Outcome = { outcome: "served", reason: null, message: null, tool: null, values: null, paths: [], codes: [] };
const functionDeclarationFunctionSameProtocolUnboundStrict: Outcome = { outcome: "refused", reason: "capability-unadmitted", message: "function tools and tool calls are not supported by this model", tool: null, values: ["tools.function-roundtrip"], paths: [], codes: [] };
const functionDeclarationFunctionSameProtocolChatStrict: Outcome = { outcome: "refused", reason: "chat-tools-require-effort-none-or-best-effort", message: "request cannot be represented by this deployment without losing required state: $.reasoning.effort; tools on this model require reasoning_effort \"none\" on Chat Completions: send it, send x-tokedex-fidelity-policy: best_effort to have it sent for you, or use /v1/responses for reasoning with tools", tool: null, values: null, paths: ["$.reasoning.effort"], codes: ["provider.degradation.openai.chat_tools_reasoning_effort_none"] };
const functionSameProtocolChatBestEffort: Outcome = { outcome: "served", reason: null, message: null, tool: null, values: null, paths: [], codes: ["provider.degradation.openai.chat_tools_reasoning_effort_none"] };
const customDeclarationCustomSameProtocolUnboundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool", message: "tools[0] of type \"custom\" is not supported by this model", tool: {index: 0, type: "custom"}, values: null, paths: [], codes: [] };
const customDeclarationCustomCrossDialectStrict: Outcome = { outcome: "refused", reason: "tool-requires-best-effort", message: "tools[0] of type \"custom\" is served by this model only at best effort, reshaped and reported; send x-tokedex-fidelity-policy: best_effort, or leave the tool out", tool: {index: 0, type: "custom"}, values: null, paths: [], codes: [] };
const customCrossDialectBestEffort: Outcome = { outcome: "served", reason: null, message: null, tool: null, values: null, paths: [], codes: ["provider.degradation.anthropic.custom_tool_as_string_function"] };
const customHistoryCrossDialectStrict: Outcome = { outcome: "refused", reason: null, message: "request cannot be represented by this deployment without losing required state: $.input[0]", tool: null, values: null, paths: ["$.input[0]"], codes: ["provider.degradation.anthropic.custom_tool_as_string_function"] };
const customInputCustomToolCallSameProtocolUnboundStrict: Outcome = { outcome: "refused", reason: "capability-unadmitted", message: "custom tool calls are not supported by this model", tool: null, values: ["tools.custom-roundtrip"], paths: [], codes: [] };
const customInputCustomToolCallSameProtocolChatStrict: Outcome = { outcome: "refused", reason: "capability-unadmitted", message: "custom tool calls are not supported by this model", tool: null, values: ["tools.custom-roundtrip"], paths: [], codes: [] };
const namespaceDeclarationNamespaceSameProtocolUnboundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool", message: "tools[0] of type \"namespace\" is not supported by this model", tool: {index: 0, type: "namespace"}, values: null, paths: [], codes: [] };
const webSearchDeclarationWebSearchSameProtocolUnboundStrict: Outcome = { outcome: "refused", reason: "web-search-unsupported", message: "This route cannot preserve the requested web search. Choose a compatible model or turn off web search in your client if it supports that option.", tool: {index: 0, type: "web_search"}, values: null, paths: [], codes: [] };
const webSearchDeclarationWebSearchPreviewSameProtocolUnboundStrict: Outcome = { outcome: "refused", reason: "web-search-unsupported", message: "This route cannot preserve the requested web search. Choose a compatible model or turn off web search in your client if it supports that option.", tool: {index: 0, type: "web_search_preview"}, values: null, paths: [], codes: [] };
const namespaceDeclarationNamespaceCrossDialectStrict: Outcome = { outcome: "refused", reason: "tool-requires-best-effort", message: "tools[0] of type \"namespace\" is served by this model only at best effort, reshaped and reported; send x-tokedex-fidelity-policy: best_effort, or leave the tool out", tool: {index: 0, type: "namespace"}, values: null, paths: [], codes: [] };
const namespaceCrossDialectBestEffort: Outcome = { outcome: "served", reason: null, message: null, tool: null, values: null, paths: [], codes: ["provider.degradation.anthropic.tool_namespace_flattened"] };
const namespaceChoiceNamespaceSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.tool_choice of type \"namespace\" is not supported by this model; omit it", tool: null, values: ["$.tool_choice", "namespace"], paths: [], codes: [] };
const webSearchDeclarationWebSearchCrossDialectStrict: Outcome = { outcome: "refused", reason: "web-search-unsupported", message: "This route cannot preserve the requested web search. Choose a compatible model or turn off web search in your client if it supports that option.", tool: {index: 0, type: "web_search"}, values: null, paths: [], codes: [] };
const webSearchDeclarationWebSearchPreviewCrossDialectStrict: Outcome = { outcome: "refused", reason: "web-search-unsupported", message: "This route cannot preserve the requested web search. Choose a compatible model or turn off web search in your client if it supports that option.", tool: {index: 0, type: "web_search_preview"}, values: null, paths: [], codes: [] };
const webSearchInputWebSearchCallSameProtocolUnboundStrict: Outcome = { outcome: "refused", reason: "web-search-unsupported", message: "This route cannot preserve the requested web search. Choose a compatible model or turn off web search in your client if it supports that option.", tool: null, values: ["$.input[0]", "web_search_call"], paths: [], codes: [] };
const codeInterpreterDeclarationCodeInterpreterSameProtocolUnboundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool", message: "tools[0] of type \"code_interpreter\" is not supported by this model", tool: {index: 0, type: "code_interpreter"}, values: null, paths: [], codes: [] };
const codeInterpreterInputCodeInterpreterCallSameProtocolUnboundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"code_interpreter_call\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "code_interpreter_call"], paths: [], codes: [] };
const codeInterpreterChoiceCodeInterpreterSameProtocolUnboundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.tool_choice of type \"code_interpreter\" is not supported by this model; omit it", tool: null, values: ["$.tool_choice", "code_interpreter"], paths: [], codes: [] };
const imageGenerationDeclarationImageGenerationSameProtocolUnboundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool", message: "tools[0] of type \"image_generation\" is not supported by this model", tool: {index: 0, type: "image_generation"}, values: null, paths: [], codes: [] };
const imageGenerationInputImageGenerationCallSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: null, message: "request cannot be represented by this deployment without losing required state: $.input[0]; the router does not accept a replayed image_generation_call: the provider does not keep image_generation_call items when store is false, so they cannot be replayed; send the image back as an input_image instead, or drop the item", tool: null, values: null, paths: ["$.input[0]"], codes: ["image-generation-replay-unsupported"] };
const imageGenerationChoiceImageGenerationSameProtocolUnboundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.tool_choice of type \"image_generation\" is not supported by this model; omit it", tool: null, values: ["$.tool_choice", "image_generation"], paths: [], codes: [] };
const fileSearchDeclarationFileSearchSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool", message: "tools[0] of type \"file_search\" is not supported by this model", tool: {index: 0, type: "file_search"}, values: null, paths: [], codes: [] };
const fileSearchInputFileSearchCallSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"file_search_call\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "file_search_call"], paths: [], codes: [] };
const fileSearchChoiceFileSearchSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.tool_choice of type \"file_search\" is not supported by this model; omit it", tool: null, values: ["$.tool_choice", "file_search"], paths: [], codes: [] };
const computerDeclarationComputerSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool", message: "tools[0] of type \"computer\" is not supported by this model", tool: {index: 0, type: "computer"}, values: null, paths: [], codes: [] };
const computerDeclarationComputerUsePreviewSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool", message: "tools[0] of type \"computer_use_preview\" is not supported by this model", tool: {index: 0, type: "computer_use_preview"}, values: null, paths: [], codes: [] };
const computerInputComputerCallSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"computer_call\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "computer_call"], paths: [], codes: [] };
const computerInputComputerCallOutputSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"computer_call_output\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "computer_call_output"], paths: [], codes: [] };
const computerChoiceComputerSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.tool_choice of type \"computer\" is not supported by this model; omit it", tool: null, values: ["$.tool_choice", "computer"], paths: [], codes: [] };
const computerChoiceComputerUsePreviewSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.tool_choice of type \"computer_use_preview\" is not supported by this model; omit it", tool: null, values: ["$.tool_choice", "computer_use_preview"], paths: [], codes: [] };
const mcpDeclarationMcpSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool", message: "tools[0] of type \"mcp\" is not supported by this model", tool: {index: 0, type: "mcp"}, values: null, paths: [], codes: [] };
const mcpInputMcpCallSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"mcp_call\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "mcp_call"], paths: [], codes: [] };
const mcpInputMcpListToolsSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"mcp_list_tools\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "mcp_list_tools"], paths: [], codes: [] };
const mcpInputMcpApprovalRequestSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"mcp_approval_request\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "mcp_approval_request"], paths: [], codes: [] };
const mcpInputMcpApprovalResponseSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"mcp_approval_response\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "mcp_approval_response"], paths: [], codes: [] };
const mcpChoiceMcpSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.tool_choice of type \"mcp\" is not supported by this model; omit it", tool: null, values: ["$.tool_choice", "mcp"], paths: [], codes: [] };
const localShellDeclarationLocalShellSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool", message: "tools[0] of type \"local_shell\" is not supported by this model", tool: {index: 0, type: "local_shell"}, values: null, paths: [], codes: [] };
const localShellInputLocalShellCallSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"local_shell_call\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "local_shell_call"], paths: [], codes: [] };
const localShellInputLocalShellCallOutputSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"local_shell_call_output\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "local_shell_call_output"], paths: [], codes: [] };
const localShellChoiceLocalShellSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.tool_choice of type \"local_shell\" is not supported by this model; omit it", tool: null, values: ["$.tool_choice", "local_shell"], paths: [], codes: [] };
const shellDeclarationFunctionShellSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool", message: "tools[0] of type \"function_shell\" is not supported by this model", tool: {index: 0, type: "function_shell"}, values: null, paths: [], codes: [] };
const shellInputShellCallSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"shell_call\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "shell_call"], paths: [], codes: [] };
const shellInputShellCallOutputSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"shell_call_output\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "shell_call_output"], paths: [], codes: [] };
const shellChoiceFunctionShellSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.tool_choice of type \"function_shell\" is not supported by this model; omit it", tool: null, values: ["$.tool_choice", "function_shell"], paths: [], codes: [] };
const applyPatchDeclarationApplyPatchSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool", message: "tools[0] of type \"apply_patch\" is not supported by this model", tool: {index: 0, type: "apply_patch"}, values: null, paths: [], codes: [] };
const applyPatchInputApplyPatchCallSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"apply_patch_call\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "apply_patch_call"], paths: [], codes: [] };
const applyPatchInputApplyPatchCallOutputSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"apply_patch_call_output\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "apply_patch_call_output"], paths: [], codes: [] };
const applyPatchChoiceApplyPatchSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.tool_choice of type \"apply_patch\" is not supported by this model; omit it", tool: null, values: ["$.tool_choice", "apply_patch"], paths: [], codes: [] };
const toolSearchDeclarationToolSearchSameProtocolUnboundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool", message: "tools[0] of type \"tool_search\" is not supported by this model", tool: {index: 0, type: "tool_search"}, values: null, paths: [], codes: [] };
const toolSearchInputToolSearchCallSameProtocolUnboundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"tool_search_call\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "tool_search_call"], paths: [], codes: [] };
const toolSearchInputToolSearchOutputSameProtocolUnboundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"tool_search_output\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "tool_search_output"], paths: [], codes: [] };
const toolSearchChoiceToolSearchSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.tool_choice of type \"tool_search\" is not supported by this model; omit it", tool: null, values: ["$.tool_choice", "tool_search"], paths: [], codes: [] };
const programDeclarationProgrammaticSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool", message: "tools[0] of type \"programmatic\" is not supported by this model", tool: {index: 0, type: "programmatic"}, values: null, paths: [], codes: [] };
const programInputProgramSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"program\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "program"], paths: [], codes: [] };
const programInputProgramOutputSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.input[0] of type \"program_output\" is not supported by this model; omit it", tool: null, values: ["$.input[0]", "program_output"], paths: [], codes: [] };
const programChoiceProgrammaticSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.tool_choice of type \"programmatic\" is not supported by this model; omit it", tool: null, values: ["$.tool_choice", "programmatic"], paths: [], codes: [] };
const deferredDeclarationDeferredSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool", message: "tools[0] of type \"deferred\" is not supported by this model", tool: {index: 0, type: "deferred"}, values: null, paths: [], codes: [] };
const deferredChoiceDeferredSameProtocolBoundStrict: Outcome = { outcome: "refused", reason: "unadmitted-tool-control", message: "$.tool_choice of type \"deferred\" is not supported by this model; omit it", tool: null, values: ["$.tool_choice", "deferred"], paths: [], codes: [] };

const ADMISSION_CASES: readonly {
  family: string; control: string;
  strict: readonly [nativeBound: Outcome, nativeUnbound: Outcome, sameProtocolChat: Outcome, crossDialect: Outcome];
  bestEffort?: Readonly<Record<number, Outcome>>;
}[] = [
  { family: "function", control: "declaration:function", strict: [served, functionDeclarationFunctionSameProtocolUnboundStrict, functionDeclarationFunctionSameProtocolChatStrict, served], bestEffort: { 2: functionSameProtocolChatBestEffort } },
  { family: "function", control: "input:function_call", strict: [served, functionDeclarationFunctionSameProtocolUnboundStrict, functionDeclarationFunctionSameProtocolChatStrict, served], bestEffort: { 2: functionSameProtocolChatBestEffort } },
  { family: "function", control: "input:function_call_output", strict: [served, functionDeclarationFunctionSameProtocolUnboundStrict, functionDeclarationFunctionSameProtocolChatStrict, served], bestEffort: { 2: functionSameProtocolChatBestEffort } },
  { family: "function", control: "choice:function", strict: [served, functionDeclarationFunctionSameProtocolUnboundStrict, functionDeclarationFunctionSameProtocolChatStrict, served], bestEffort: { 2: functionSameProtocolChatBestEffort } },
  { family: "custom", control: "declaration:custom", strict: [served, customDeclarationCustomSameProtocolUnboundStrict, customDeclarationCustomSameProtocolUnboundStrict, customDeclarationCustomCrossDialectStrict], bestEffort: { 3: customCrossDialectBestEffort } },
  { family: "custom", control: "input:custom_tool_call", strict: [served, customInputCustomToolCallSameProtocolUnboundStrict, customInputCustomToolCallSameProtocolChatStrict, customHistoryCrossDialectStrict], bestEffort: { 3: customCrossDialectBestEffort } },
  { family: "custom", control: "input:custom_tool_call_output", strict: [served, functionDeclarationFunctionSameProtocolUnboundStrict, functionDeclarationFunctionSameProtocolChatStrict, customHistoryCrossDialectStrict], bestEffort: { 2: customInputCustomToolCallSameProtocolChatStrict, 3: customCrossDialectBestEffort } },
  { family: "custom", control: "choice:custom", strict: [served, customDeclarationCustomSameProtocolUnboundStrict, customDeclarationCustomSameProtocolUnboundStrict, customDeclarationCustomCrossDialectStrict], bestEffort: { 3: customCrossDialectBestEffort } },
  { family: "namespace", control: "declaration:namespace", strict: [served, namespaceDeclarationNamespaceSameProtocolUnboundStrict, namespaceDeclarationNamespaceSameProtocolUnboundStrict, namespaceDeclarationNamespaceCrossDialectStrict], bestEffort: { 3: namespaceCrossDialectBestEffort } },
  { family: "namespace", control: "choice:namespace", strict: [namespaceChoiceNamespaceSameProtocolBoundStrict, namespaceChoiceNamespaceSameProtocolBoundStrict, namespaceChoiceNamespaceSameProtocolBoundStrict, namespaceChoiceNamespaceSameProtocolBoundStrict] },
  { family: "web_search", control: "declaration:web_search", strict: [served, webSearchDeclarationWebSearchSameProtocolUnboundStrict, webSearchDeclarationWebSearchSameProtocolUnboundStrict, webSearchDeclarationWebSearchCrossDialectStrict] },
  { family: "web_search", control: "declaration:web_search_preview", strict: [served, webSearchDeclarationWebSearchPreviewSameProtocolUnboundStrict, webSearchDeclarationWebSearchPreviewSameProtocolUnboundStrict, webSearchDeclarationWebSearchPreviewCrossDialectStrict] },
  { family: "web_search", control: "input:web_search_call", strict: [served, webSearchInputWebSearchCallSameProtocolUnboundStrict, webSearchInputWebSearchCallSameProtocolUnboundStrict, webSearchInputWebSearchCallSameProtocolUnboundStrict] },
  { family: "web_search", control: "choice:web_search", strict: [served, webSearchDeclarationWebSearchSameProtocolUnboundStrict, webSearchDeclarationWebSearchSameProtocolUnboundStrict, webSearchDeclarationWebSearchCrossDialectStrict] },
  { family: "web_search", control: "choice:web_search_preview", strict: [served, webSearchDeclarationWebSearchSameProtocolUnboundStrict, webSearchDeclarationWebSearchSameProtocolUnboundStrict, webSearchDeclarationWebSearchCrossDialectStrict] },
  { family: "code_interpreter", control: "declaration:code_interpreter", strict: [served, codeInterpreterDeclarationCodeInterpreterSameProtocolUnboundStrict, codeInterpreterDeclarationCodeInterpreterSameProtocolUnboundStrict, codeInterpreterDeclarationCodeInterpreterSameProtocolUnboundStrict] },
  { family: "code_interpreter", control: "input:code_interpreter_call", strict: [served, codeInterpreterInputCodeInterpreterCallSameProtocolUnboundStrict, codeInterpreterInputCodeInterpreterCallSameProtocolUnboundStrict, codeInterpreterInputCodeInterpreterCallSameProtocolUnboundStrict] },
  { family: "code_interpreter", control: "choice:code_interpreter", strict: [served, codeInterpreterChoiceCodeInterpreterSameProtocolUnboundStrict, codeInterpreterChoiceCodeInterpreterSameProtocolUnboundStrict, codeInterpreterChoiceCodeInterpreterSameProtocolUnboundStrict] },
  { family: "image_generation", control: "declaration:image_generation", strict: [served, imageGenerationDeclarationImageGenerationSameProtocolUnboundStrict, imageGenerationDeclarationImageGenerationSameProtocolUnboundStrict, imageGenerationDeclarationImageGenerationSameProtocolUnboundStrict] },
  { family: "image_generation", control: "input:image_generation_call", strict: [imageGenerationInputImageGenerationCallSameProtocolBoundStrict, imageGenerationInputImageGenerationCallSameProtocolBoundStrict, imageGenerationInputImageGenerationCallSameProtocolBoundStrict, imageGenerationInputImageGenerationCallSameProtocolBoundStrict] },
  { family: "image_generation", control: "choice:image_generation", strict: [served, imageGenerationChoiceImageGenerationSameProtocolUnboundStrict, imageGenerationChoiceImageGenerationSameProtocolUnboundStrict, imageGenerationChoiceImageGenerationSameProtocolUnboundStrict] },
  { family: "file_search", control: "declaration:file_search", strict: [fileSearchDeclarationFileSearchSameProtocolBoundStrict, fileSearchDeclarationFileSearchSameProtocolBoundStrict, fileSearchDeclarationFileSearchSameProtocolBoundStrict, fileSearchDeclarationFileSearchSameProtocolBoundStrict] },
  { family: "file_search", control: "input:file_search_call", strict: [fileSearchInputFileSearchCallSameProtocolBoundStrict, fileSearchInputFileSearchCallSameProtocolBoundStrict, fileSearchInputFileSearchCallSameProtocolBoundStrict, fileSearchInputFileSearchCallSameProtocolBoundStrict] },
  { family: "file_search", control: "choice:file_search", strict: [fileSearchChoiceFileSearchSameProtocolBoundStrict, fileSearchChoiceFileSearchSameProtocolBoundStrict, fileSearchChoiceFileSearchSameProtocolBoundStrict, fileSearchChoiceFileSearchSameProtocolBoundStrict] },
  { family: "computer", control: "declaration:computer", strict: [computerDeclarationComputerSameProtocolBoundStrict, computerDeclarationComputerSameProtocolBoundStrict, computerDeclarationComputerSameProtocolBoundStrict, computerDeclarationComputerSameProtocolBoundStrict] },
  { family: "computer", control: "declaration:computer_use_preview", strict: [computerDeclarationComputerUsePreviewSameProtocolBoundStrict, computerDeclarationComputerUsePreviewSameProtocolBoundStrict, computerDeclarationComputerUsePreviewSameProtocolBoundStrict, computerDeclarationComputerUsePreviewSameProtocolBoundStrict] },
  { family: "computer", control: "input:computer_call", strict: [computerInputComputerCallSameProtocolBoundStrict, computerInputComputerCallSameProtocolBoundStrict, computerInputComputerCallSameProtocolBoundStrict, computerInputComputerCallSameProtocolBoundStrict] },
  { family: "computer", control: "input:computer_call_output", strict: [computerInputComputerCallOutputSameProtocolBoundStrict, computerInputComputerCallOutputSameProtocolBoundStrict, computerInputComputerCallOutputSameProtocolBoundStrict, computerInputComputerCallOutputSameProtocolBoundStrict] },
  { family: "computer", control: "choice:computer", strict: [computerChoiceComputerSameProtocolBoundStrict, computerChoiceComputerSameProtocolBoundStrict, computerChoiceComputerSameProtocolBoundStrict, computerChoiceComputerSameProtocolBoundStrict] },
  { family: "computer", control: "choice:computer_use_preview", strict: [computerChoiceComputerUsePreviewSameProtocolBoundStrict, computerChoiceComputerUsePreviewSameProtocolBoundStrict, computerChoiceComputerUsePreviewSameProtocolBoundStrict, computerChoiceComputerUsePreviewSameProtocolBoundStrict] },
  { family: "mcp", control: "declaration:mcp", strict: [mcpDeclarationMcpSameProtocolBoundStrict, mcpDeclarationMcpSameProtocolBoundStrict, mcpDeclarationMcpSameProtocolBoundStrict, mcpDeclarationMcpSameProtocolBoundStrict] },
  { family: "mcp", control: "input:mcp_call", strict: [mcpInputMcpCallSameProtocolBoundStrict, mcpInputMcpCallSameProtocolBoundStrict, mcpInputMcpCallSameProtocolBoundStrict, mcpInputMcpCallSameProtocolBoundStrict] },
  { family: "mcp", control: "input:mcp_list_tools", strict: [mcpInputMcpListToolsSameProtocolBoundStrict, mcpInputMcpListToolsSameProtocolBoundStrict, mcpInputMcpListToolsSameProtocolBoundStrict, mcpInputMcpListToolsSameProtocolBoundStrict] },
  { family: "mcp", control: "input:mcp_approval_request", strict: [mcpInputMcpApprovalRequestSameProtocolBoundStrict, mcpInputMcpApprovalRequestSameProtocolBoundStrict, mcpInputMcpApprovalRequestSameProtocolBoundStrict, mcpInputMcpApprovalRequestSameProtocolBoundStrict] },
  { family: "mcp", control: "input:mcp_approval_response", strict: [mcpInputMcpApprovalResponseSameProtocolBoundStrict, mcpInputMcpApprovalResponseSameProtocolBoundStrict, mcpInputMcpApprovalResponseSameProtocolBoundStrict, mcpInputMcpApprovalResponseSameProtocolBoundStrict] },
  { family: "mcp", control: "choice:mcp", strict: [mcpChoiceMcpSameProtocolBoundStrict, mcpChoiceMcpSameProtocolBoundStrict, mcpChoiceMcpSameProtocolBoundStrict, mcpChoiceMcpSameProtocolBoundStrict] },
  { family: "local_shell", control: "declaration:local_shell", strict: [localShellDeclarationLocalShellSameProtocolBoundStrict, localShellDeclarationLocalShellSameProtocolBoundStrict, localShellDeclarationLocalShellSameProtocolBoundStrict, localShellDeclarationLocalShellSameProtocolBoundStrict] },
  { family: "local_shell", control: "input:local_shell_call", strict: [localShellInputLocalShellCallSameProtocolBoundStrict, localShellInputLocalShellCallSameProtocolBoundStrict, localShellInputLocalShellCallSameProtocolBoundStrict, localShellInputLocalShellCallSameProtocolBoundStrict] },
  { family: "local_shell", control: "input:local_shell_call_output", strict: [localShellInputLocalShellCallOutputSameProtocolBoundStrict, localShellInputLocalShellCallOutputSameProtocolBoundStrict, localShellInputLocalShellCallOutputSameProtocolBoundStrict, localShellInputLocalShellCallOutputSameProtocolBoundStrict] },
  { family: "local_shell", control: "choice:local_shell", strict: [localShellChoiceLocalShellSameProtocolBoundStrict, localShellChoiceLocalShellSameProtocolBoundStrict, localShellChoiceLocalShellSameProtocolBoundStrict, localShellChoiceLocalShellSameProtocolBoundStrict] },
  { family: "shell", control: "declaration:function_shell", strict: [shellDeclarationFunctionShellSameProtocolBoundStrict, shellDeclarationFunctionShellSameProtocolBoundStrict, shellDeclarationFunctionShellSameProtocolBoundStrict, shellDeclarationFunctionShellSameProtocolBoundStrict] },
  { family: "shell", control: "input:shell_call", strict: [shellInputShellCallSameProtocolBoundStrict, shellInputShellCallSameProtocolBoundStrict, shellInputShellCallSameProtocolBoundStrict, shellInputShellCallSameProtocolBoundStrict] },
  { family: "shell", control: "input:shell_call_output", strict: [shellInputShellCallOutputSameProtocolBoundStrict, shellInputShellCallOutputSameProtocolBoundStrict, shellInputShellCallOutputSameProtocolBoundStrict, shellInputShellCallOutputSameProtocolBoundStrict] },
  { family: "shell", control: "choice:function_shell", strict: [shellChoiceFunctionShellSameProtocolBoundStrict, shellChoiceFunctionShellSameProtocolBoundStrict, shellChoiceFunctionShellSameProtocolBoundStrict, shellChoiceFunctionShellSameProtocolBoundStrict] },
  { family: "apply_patch", control: "declaration:apply_patch", strict: [applyPatchDeclarationApplyPatchSameProtocolBoundStrict, applyPatchDeclarationApplyPatchSameProtocolBoundStrict, applyPatchDeclarationApplyPatchSameProtocolBoundStrict, applyPatchDeclarationApplyPatchSameProtocolBoundStrict] },
  { family: "apply_patch", control: "input:apply_patch_call", strict: [applyPatchInputApplyPatchCallSameProtocolBoundStrict, applyPatchInputApplyPatchCallSameProtocolBoundStrict, applyPatchInputApplyPatchCallSameProtocolBoundStrict, applyPatchInputApplyPatchCallSameProtocolBoundStrict] },
  { family: "apply_patch", control: "input:apply_patch_call_output", strict: [applyPatchInputApplyPatchCallOutputSameProtocolBoundStrict, applyPatchInputApplyPatchCallOutputSameProtocolBoundStrict, applyPatchInputApplyPatchCallOutputSameProtocolBoundStrict, applyPatchInputApplyPatchCallOutputSameProtocolBoundStrict] },
  { family: "apply_patch", control: "choice:apply_patch", strict: [applyPatchChoiceApplyPatchSameProtocolBoundStrict, applyPatchChoiceApplyPatchSameProtocolBoundStrict, applyPatchChoiceApplyPatchSameProtocolBoundStrict, applyPatchChoiceApplyPatchSameProtocolBoundStrict] },
  { family: "tool_search", control: "declaration:tool_search", strict: [served, toolSearchDeclarationToolSearchSameProtocolUnboundStrict, toolSearchDeclarationToolSearchSameProtocolUnboundStrict, toolSearchDeclarationToolSearchSameProtocolUnboundStrict] },
  { family: "tool_search", control: "input:tool_search_call", strict: [served, toolSearchInputToolSearchCallSameProtocolUnboundStrict, toolSearchInputToolSearchCallSameProtocolUnboundStrict, toolSearchInputToolSearchCallSameProtocolUnboundStrict] },
  { family: "tool_search", control: "input:tool_search_output", strict: [served, toolSearchInputToolSearchOutputSameProtocolUnboundStrict, toolSearchInputToolSearchOutputSameProtocolUnboundStrict, toolSearchInputToolSearchOutputSameProtocolUnboundStrict] },
  { family: "tool_search", control: "choice:tool_search", strict: [toolSearchChoiceToolSearchSameProtocolBoundStrict, toolSearchChoiceToolSearchSameProtocolBoundStrict, toolSearchChoiceToolSearchSameProtocolBoundStrict, toolSearchChoiceToolSearchSameProtocolBoundStrict] },
  { family: "program", control: "declaration:programmatic", strict: [programDeclarationProgrammaticSameProtocolBoundStrict, programDeclarationProgrammaticSameProtocolBoundStrict, programDeclarationProgrammaticSameProtocolBoundStrict, programDeclarationProgrammaticSameProtocolBoundStrict] },
  { family: "program", control: "input:program", strict: [programInputProgramSameProtocolBoundStrict, programInputProgramSameProtocolBoundStrict, programInputProgramSameProtocolBoundStrict, programInputProgramSameProtocolBoundStrict] },
  { family: "program", control: "input:program_output", strict: [programInputProgramOutputSameProtocolBoundStrict, programInputProgramOutputSameProtocolBoundStrict, programInputProgramOutputSameProtocolBoundStrict, programInputProgramOutputSameProtocolBoundStrict] },
  { family: "program", control: "choice:programmatic", strict: [programChoiceProgrammaticSameProtocolBoundStrict, programChoiceProgrammaticSameProtocolBoundStrict, programChoiceProgrammaticSameProtocolBoundStrict, programChoiceProgrammaticSameProtocolBoundStrict] },
  { family: "deferred", control: "declaration:deferred", strict: [deferredDeclarationDeferredSameProtocolBoundStrict, deferredDeclarationDeferredSameProtocolBoundStrict, deferredDeclarationDeferredSameProtocolBoundStrict, deferredDeclarationDeferredSameProtocolBoundStrict] },
  { family: "deferred", control: "choice:deferred", strict: [deferredChoiceDeferredSameProtocolBoundStrict, deferredChoiceDeferredSameProtocolBoundStrict, deferredChoiceDeferredSameProtocolBoundStrict, deferredChoiceDeferredSameProtocolBoundStrict] },

];

function withoutToolBindings(capability?: string): unknown {
  const source = validateCompiledProviderConfiguration(artifact('compiled.v1.json'));
  const removed = new Set(source.behaviorContractDefinitions.filter((entry) => capability === undefined
    ? entry.capabilityId.startsWith('tools.') : entry.capabilityId === capability).map((entry) => entry.behaviorContractId));
  for (;;) {
    const size = removed.size;
    for (const contract of source.behaviorContractDefinitions) if (contract.requiredBehaviorContractIds.some((id) => removed.has(id))) removed.add(contract.behaviorContractId);
    if (removed.size === size) break;
  }
  const capabilities = new Set(source.behaviorContractDefinitions.filter((entry) => removed.has(entry.behaviorContractId)).map((entry) => entry.capabilityId));
  const bindings = <B extends { readonly behaviorContractId: string }>(entries: readonly B[]) => entries.filter((entry) => !removed.has(entry.behaviorContractId));
  const { contentDigest: _digest, revision: _revision, ...body } = source;
  return sealArtifact('compiled-provider-configuration.v1', { ...body,
    deployments: source.deployments.map((deployment) => ({ ...deployment, operations: deployment.operations.map((operation) => ({ ...operation, effectiveBehaviorBindings: bindings(operation.effectiveBehaviorBindings) })) })),
    deploymentGroups: source.deploymentGroups.map((group) => ({ ...group, capabilities: group.capabilities.filter((id) => !capabilities.has(id)), operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: bindings(singleWireOperation(group).effectiveBehaviorBindings) }] })),
    modelGroups: source.modelGroups?.map((group) => ({ ...group, clientDialects: group.clientDialects.map((dialect) => ({ ...dialect, capabilities: dialect.capabilities.filter((id) => !capabilities.has(id)) })) })),
  });
}

function toolFamilyEngine(source: unknown, fetchImpl: typeof fetch) {
  return new CompiledGroupEngine(validateCompiledProviderConfiguration(source), {
    ...testCatalogueRegistries(testCatalogue()),
    modelMetadata: testCatalogueModelMetadata(testCatalogue()),
    validator: { validate: validateCompiledProviderConfiguration },
  }, { authentication: testStaticAuthentication(),
    continuationStore: createInMemoryContinuationLeaseStore(), now: () => 1_000, randomUuid: () => 'admission-test',
    fetchImpl,
  });
}

function admissionHarness(source: unknown = artifact('compiled.v1.json')) {
  let dispatched = false;
  let abort: AbortController;
  const engine = toolFamilyEngine(source, async () => { dispatched = true; abort.abort(); throw new Error('offline dispatch boundary'); });
  return async (address: CompiledPublicAddress, request: CanonicalResponseRequest, fidelity: 'strict' | 'best_effort'): Promise<Outcome> => {
    dispatched = false; abort = new AbortController();
    const codes = new Set<string>();
    const finish = (outcome: Omit<Outcome, 'codes'>, issues: readonly { code?: string }[] = []): Outcome => ({ ...outcome,
      codes: [...new Set([...codes, ...issues.flatMap((issue) => issue.code === undefined ? [] : [issue.code])])].sort() });
    try {
      // The injected transport aborts at admission; it never sends a request.
      await engine.respond(address, { ...request, model: address.publicModelId, fidelity }, {
        ownerKey: 'test-owner', signal: abort.signal,
        onFidelityDecision(decision: FidelityDecision) { for (const degradation of decision.degradations) codes.add(degradation.code); },
      });
      assert.fail('request neither refused nor reached dispatch');
    } catch (error) {
      if (dispatched) return finish({ outcome: 'served', reason: null, message: null, tool: null, values: null, paths: [] });
      if (error instanceof CompiledGroupError) return finish({ outcome: 'refused', reason: error.publicReason ?? null,
        message: compiledGroupPublicMessage(error) ?? error.message, tool: error.publicTool ?? null, values: error.publicValues ?? null, paths: [] });
      if (error instanceof FidelityError) return finish({ outcome: 'refused', reason: 'publicReason' in error ? String(error.publicReason) : null,
        message: compiledRequestRefusalMessage(error), tool: null, values: null, paths: error.issues.map((issue) => issue.path) }, error.issues);
      throw error;
    }
  };
}

it('advertises native and projected tool namespace modes only on admitting Responses routes', () => {
  const fetchImpl = () => assert.fail('discovery must not dispatch');
  const catalogue = toolFamilyEngine(artifact('compiled.v1.json'), fetchImpl);
  const unbound = toolFamilyEngine(withoutToolBindings('tools.namespace'), fetchImpl);
  const namespaceModes = (inventory: ReturnType<CompiledGroupEngine['all']>, model: string, dialect = 'openai.responses') => {
    const route = inventory.find(({ publicModelId, clientDialectId }) => publicModelId === model && clientDialectId === dialect);
    assert.ok(route);
    return route.clientProfile?.toolNamespaceModes;
  };
  assert.ok(namespaceModes(catalogue.all(), OPENAI_MODEL)?.includes('strict'));
  assert.deepEqual(namespaceModes(catalogue.all(), ANTHROPIC_MODEL), ['best_effort']);
  assert.equal(namespaceModes(catalogue.all(), OPENAI_MODEL, 'openai.chat-completions'), undefined);
  assert.equal(namespaceModes(unbound.all(), OPENAI_MODEL), undefined);
  assert.equal(namespaceModes(catalogue.all({ excludedProviders: ['openai'] }), OPENAI_MODEL), undefined);
});

it('reports routes that cannot carry a function call', () => {
  const fetchImpl = () => assert.fail('discovery must not dispatch');
  const route = (source: unknown) => {
    const entry = toolFamilyEngine(source, fetchImpl).all().find((row) => row.publicModelId === OPENAI_MODEL && row.clientDialectId === 'openai.responses');
    assert.ok(entry?.clientProfile);
    return entry.clientProfile;
  };
  assert.equal(route(artifact('compiled.v1.json')).functionTools, undefined);
  assert.equal(route(withoutToolBindings()).functionTools, false);
});

it('keeps function tools unavailable when only file inputs can use the tool-capable Group', async () => {
  const source = compileTestWithGroups((groups) => withXaiFileRoute(groups).map((group) => group.groupId === XAI_CHAT_GROUP
    ? { ...group, behaviorSelections: group.behaviorSelections.filter((binding) => binding.behaviorContractId !== 'behavior.openai.chat-completions.function-roundtrip.v1') }
    : group));
  const engine = toolFamilyEngine(source, () => assert.fail('the function call must be refused before dispatch'));
  const routes = engine.all();
  const primary = routes.find((row) => row.groupId === XAI_CHAT_GROUP)!;
  assert.equal(primary.clientProfile?.functionTools, false);
  assert.ok(source.deploymentGroups.find((group) => group.groupId === XAI_FILE_GROUP)!.capabilities.includes('tools.function-roundtrip'));
  await assert.rejects(() => engine.respond(primary, {
    model: primary.publicModelId, input: 'hello', tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
  }, { ownerKey: 'test-owner' }), (error: unknown) => error instanceof CompiledGroupError && error.publicReason === 'capability-unadmitted');
});

it('advertises tool search only on a Responses route whose every member runs it', () => {
  const fetchImpl = () => assert.fail('discovery must not dispatch');
  const toolSearch = (engine: CompiledGroupEngine, model: string) => {
    const route = engine.all().find(({ publicModelId, clientDialectId }) => publicModelId === model && clientDialectId === 'openai.responses');
    assert.ok(route);
    return route.clientProfile?.toolSearch;
  };
  const catalogue = toolFamilyEngine(artifact('compiled.v1.json'), fetchImpl);
  assert.equal(toolSearch(catalogue, OPENAI_MODEL), true);
  assert.equal(toolSearch(catalogue, ANTHROPIC_MODEL), undefined);
  assert.equal(toolSearch(toolFamilyEngine(withoutToolBindings('tools.tool-search'), fetchImpl), OPENAI_MODEL), undefined);
});

it('replays historical tool namespaces without making their tools callable in the current turn', async () => {
  const model = 'fixture/fixture-google-thinking-budget';
  const address = { publicModelId: model, tenantId: 'production', clientDialectId: 'openai.responses' } as const;
  const bodies: unknown[] = [];
  const engine = toolFamilyEngine(artifact('compiled.v1.json'), async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: 'replayed' }] }, finishReason: 'STOP' }] });
  });
  const request = {
    model,
    store: false,
    tools: [{ type: 'function', name: 'current_tool', parameters: { type: 'object' } }],
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first' }] },
      { type: 'additional_tools', role: 'developer', tools: [{ type: 'namespace', config: { name: 'previous', description: 'previous tools', tools: [
        { type: 'custom', name: 'exec', format: { type: 'grammar', syntax: 'lark', definition: 'start: WORD' } },
        { type: 'function', name: 'wait', parameters: { type: 'object' } },
      ] } }] },
      { type: 'function_call', id: 'old_call', callId: 'old_call_id', assistantMessageId: 'old_turn', callIdSource: 'provider', namespace: 'previous', name: 'wait', arguments: '{}' },
      { type: 'function_call_output', callId: 'old_call_id', output: 'done' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue' }] },
    ],
  } as const satisfies CanonicalResponseRequest;
  const reports: FidelityDecision[] = [];
  const context = { ownerKey: 'test-owner', onFidelityDecision: (report: FidelityDecision) => { reports.push(report); } };

  await assert.rejects(() => engine.respond(address, { ...request, fidelity: 'strict' }, context), /unadmitted input-contained tool family|unadmitted tool family/);
  await assert.rejects(() => engine.respond(address, {
    ...request, fidelity: 'best_effort', input: [...request.input, request.input[1]],
  }, context), /unadmitted input-contained tool family|unadmitted tool family/);
  assert.equal(bodies.length, 0);

  const { tools: currentTools, ...historyRequest } = request;
  for (const tools of [currentTools, [], undefined]) {
    await engine.respond(address, {
      ...historyRequest, ...(tools === undefined ? {} : { tools }), fidelity: 'best_effort',
    }, context);
    assert.equal(bodies.length, 1);
    const sent = bodies.shift() as {
      readonly tools?: readonly { readonly functionDeclarations: readonly { readonly name: string }[] }[];
      readonly toolConfig?: unknown;
      readonly contents: readonly { readonly parts: readonly { readonly functionCall?: { readonly name: string }; readonly functionResponse?: { readonly name: string } }[] }[];
    };
    assert.deepEqual((sent.tools ?? []).flatMap((tool) => tool.functionDeclarations.map(({ name }) => name)),
      tools === currentTools ? ['current_tool'] : []);
    if (tools !== currentTools) assert.equal(sent.toolConfig, undefined);
    const parts = sent.contents.flatMap((content) => content.parts);
    assert.equal(parts.find((part) => part.functionCall !== undefined)?.functionCall?.name, 'previous__wait');
    assert.equal(parts.find((part) => part.functionResponse !== undefined)?.functionResponse?.name, 'previous__wait');
    assert.ok(reports.splice(0).some((report) => report.degradations.some(({ path, target }) => (
      path === '$.input[1].tools' && target === 'name_prefixed_tool_history'
    ))));
  }
});

it('preserves literal tool-family admission outcomes', async (t) => {
  const bound = admissionHarness();
  const unbound = admissionHarness(withoutToolBindings());
  const isolated = {
    code_interpreter: admissionHarness(withoutToolBindings('tools.code-interpreter')),
    image_generation: admissionHarness(withoutToolBindings('tools.image-generation')),
    web_search: admissionHarness(withoutToolBindings('tools.web-search')),
    namespace: admissionHarness(withoutToolBindings('tools.namespace')),
    tool_search: admissionHarness(withoutToolBindings('tools.tool-search')),
  };
  const address = (model: string, protocol = 'openai.responses'): CompiledPublicAddress => ({
    tenantId: 'production', clientDialectId: protocol, publicModelId: model,
  });
  const addresses = [address(OPENAI_MODEL), address(OPENAI_MODEL), address(OPENAI_MODEL, 'openai.chat-completions'), address(ANTHROPIC_MODEL)];
  let cells = 0;
  for (const fixture of ADMISSION_CASES) {
    const family = FAMILY_CASES.find((entry) => entry.family === fixture.family)!;
    const [control, type] = fixture.control.split(':');
    for (const [scenario, target] of addresses.entries()) {
      const choice = control === 'choice';
      const declared = choice && (family.family === 'web_search' || scenario === 0 && ['code_interpreter', 'image_generation'].includes(family.family));
      const targetChoice = type === 'function' || type === 'custom' ? { type, name: 'test' } : type === 'mcp' ? { type, serverLabel: 'test' } : { type };
      const request = { model: target.publicModelId, input: 'hello', ...(declared ? { tools: family.declarations } : {}),
        ...(control === 'declaration' ? { tools: [family.declarations.find((tool) => tool.type === type)!] }
          : control === 'input' ? { input: [family.items.find((item) => item.type === type)!] }
            : { toolChoice: targetChoice, ...(['function', 'custom'].includes(type!) ? { tools: family.declarations } : {}) }),
      } as CanonicalResponseRequest;
      const run = scenario === 1 ? isolated[fixture.family as keyof typeof isolated] ?? unbound : bound;
      assert.deepEqual(await run(target, request, 'strict'), fixture.strict[scenario], `${fixture.family}/${fixture.control}/${scenario}/strict`);
      cells += 1;
      const bestEffort = fixture.bestEffort?.[scenario];
      if (bestEffort !== undefined) {
        assert.deepEqual(await run(target, request, 'best_effort'), bestEffort, `${fixture.family}/${fixture.control}/${scenario}/best_effort`);
        cells += 1;
      }
    }
  }
  await t.annotate(`${ADMISSION_CASES.length} literal controls, ${cells} admission cells`);
});



it('pairs every client-executed call and output type in core continuation', () => {
  for (const family of TOOL_FAMILIES) {
    for (const type of family.callItemTypes) assert.equal(openContinuationFromOutputItem({ type, callId: 'test' } as OutputItem) !== undefined, family.pairsClientCalls, type);
    for (const type of family.outputItemTypes) assert.equal(continuationLookupReferences({ model: 'test', input: [{ type, callId: 'test' } as InputItem] }).length, family.pairsClientCalls ? 1 : 0, type);
  }
});

it('uses the provider-state replay rule for typed and opaque items in both history fields', () => {
  const family = inputToolFamily('image_generation_call')!;
  assert.equal(family.replay, 'provider-state');
  for (const item of [{ type: 'image_generation_call' }, { type: 'opaque', dialect: 'openai.responses', nativeType: 'image_generation_call' }]) {
    for (const path of ['$.input', '$.instructions']) {
      assert.throws(() => assertToolFamilyReplay([{ type: 'message' }, item], path), (error: unknown) => {
        assert.ok(error instanceof FidelityError);
        assert.equal(error.issues[0]?.code, family.replayRefusal?.code);
        assert.equal(error.issues[0]?.path, `${path}[1]`);
        assert.equal(compiledRequestRefusalMessage(error), `request cannot be represented by this deployment without losing required state: ${path}[1]; ${family.replayRefusal?.message}`);
        return true;
      });
    }
  }
  assert.doesNotThrow(() => assertToolFamilyReplay([{ type: 'code_interpreter_call' }, { type: 'web_search_call' }]));
  assert.doesNotThrow(() => assertToolFamilyReplay('hello'));
  assert.doesNotThrow(() => assertToolFamilyReplay([{ type: 'opaque', dialect: 'other', nativeType: 'image_generation_call' }]));
});
