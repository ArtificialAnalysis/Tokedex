import type { CanonicalNode, JsonObject, JsonValue, Dialect } from './values.js';
import type { ProviderStateForbidden } from './provider-state-forbidden.js';
import type { InputContentPart, OutputContentPart, ReasoningTextPart, SummaryTextPart, PromptCacheBreakpoint, BinarySource } from './content.js';
import type {
  ProviderStateCarrier,
  OpenAIReasoningReplayState,
  XaiReasoningReplayState,
  AnthropicThinkingReplayState,
  MiniMaxThinkingReplayState,
  AnthropicRedactedThinkingReplayState,
  BedrockReasoningReplayState,
  BedrockRedactedReasoningReplayState,
  GoogleThoughtSignatureReplayState,
} from './replay-state.js';
import type { ToolDefinition } from './tools.js';

/** Lifecycle state of an output item, including hosted tool phases such as `searching`. */
export type ItemStatus =
  | 'in_progress'
  | 'searching'
  | 'interpreting'
  | 'generating'
  | 'completed'
  | 'incomplete'
  | 'failed';

/** Lifecycle state of an item the model itself produces. */
export type ModelItemStatus =
  | 'in_progress'
  | 'completed'
  | 'incomplete'
  | 'failed';

/** Lifecycle state of a hosted tool item. */
export type HostedItemStatus = ItemStatus;

/** Fields shared by every item in a conversation. */
export interface ItemBase extends CanonicalNode {
  /** Discriminator naming the item kind. */
  readonly type: string;
  /** Item id, when one exists. */
  readonly id?: string;
  /**
   * `router` marks an id this router minted while decoding another dialect. The
   * Responses encoder omits such an id from the wire. An absent source is a
   * caller- or provider-supplied id and is sent as given.
   */
  readonly idSource?: 'provider' | 'router';
}

/** Lifecycle status carried by items the model or a hosted tool produces. */
export interface ItemLifecycle<Status extends ItemStatus> {
  /** Progress of the item, when the source reports it. */
  readonly status?: Status;
}

/** Grouping field for items that belong to an assistant message. */
export interface AssistantMessageMember {
  /** Groups this item with the other items of one assistant message. */
  readonly assistantMessageId: string;
}

/** A user, system or developer message sent to the model. */
export interface InputMessageItem extends ItemBase, ProviderStateForbidden {
  /** Marks this item as a message. */
  readonly type: 'message';
  /** Who authored the message. */
  readonly role: 'user' | 'system' | 'developer';
  /** Message text or an ordered list of content parts. */
  readonly content: string | readonly InputContentPart[];
  /** Optional participant name for the author. */
  readonly name?: string;
}

/** A message authored by the model. */
export interface AssistantMessageItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    AssistantMessageMember,
    ProviderStateForbidden {
  /** Marks this item as a message. */
  readonly type: 'message';
  /** Marks the author as the model. */
  readonly role: 'assistant';
  /** Message text or an ordered list of output parts. */
  readonly content: string | readonly OutputContentPart[];
  /** Whether the text is commentary or the final answer, or null when not set. */
  readonly phase?: 'commentary' | 'final_answer' | null;
  /** Optional participant name for the assistant. */
  readonly name?: string;
}

/** Any message item, input or assistant. */
export type MessageItem = InputMessageItem | AssistantMessageItem;

/** The model's reasoning, as raw text, a summary, or encrypted content. */
export interface ReasoningItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    AssistantMessageMember,
    ProviderStateCarrier<
      | OpenAIReasoningReplayState
      | XaiReasoningReplayState
      | AnthropicThinkingReplayState
      | MiniMaxThinkingReplayState
      | AnthropicRedactedThinkingReplayState
      | BedrockReasoningReplayState
      | BedrockRedactedReasoningReplayState
    > {
  /** Marks this item as reasoning. */
  readonly type: 'reasoning';
  /** Raw reasoning text parts. */
  readonly content: readonly ReasoningTextPart[];
  /** Summary parts of the reasoning. */
  readonly summary: readonly SummaryTextPart[];
  /** Provider-encrypted reasoning for replay, or null when absent. */
  readonly encryptedContent?: string | null;
}

/** A reference to an earlier item by id instead of repeating it. */
export interface ItemReference extends CanonicalNode, ProviderStateForbidden {
  /** Marks this item as a reference. */
  readonly type: 'item_reference';
  /** Id of the referenced item. */
  readonly id: string;
}

/** A function call requested by the model. */
export interface FunctionCallItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    AssistantMessageMember,
    ProviderStateCarrier<GoogleThoughtSignatureReplayState> {
  /** Marks this item as a function call. */
  readonly type: 'function_call';
  /** Id that links this call to its output. */
  readonly callId: string;
  /** Who minted the call id: the provider, or this router when the source gave none. */
  readonly callIdSource: 'provider' | 'router';
  /** Name of the function to call. */
  readonly name: string;
  /** Call arguments as a JSON string. */
  readonly arguments: string;
  /** True when a decoder found that `arguments` does not parse as JSON; omitted otherwise. */
  readonly argumentsMalformed?: boolean;
  /** Namespace the function belongs to, when it has one. */
  readonly namespace?: string;
  /** Opaque description of what invoked this call, as the provider sent it. */
  readonly caller?: JsonObject;
  /** A breakpoint after this call, when it is sent back as history. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}

/** The result of a function call, sent back to the model. */
export interface FunctionCallOutputItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    ProviderStateForbidden {
  /** Marks this item as a function call result. */
  readonly type: 'function_call_output';
  /** Id of the function call this output answers. */
  readonly callId: string;
  /** Result text or an ordered list of content parts. */
  readonly output: string | readonly InputContentPart[];
  /** True when the result reports a failure. Null is carried from a null `is_error` on the Responses wire; encoders treat it like absent. */
  readonly isError?: boolean | null;
  /** Name of the function that was called, when given. */
  readonly name?: string;
  /** Namespace of the function that was called, when given. */
  readonly namespace?: string;
  /** Opaque description of what invoked this call, as the provider sent it. */
  readonly caller?: JsonObject;
  /** The provider's created_by value, when it sent one. A request may carry it back, but no provider is sent it. */
  readonly createdBy?: string;
  /** A breakpoint on the whole tool result, after its last content part. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}

/** A call to a custom tool, which takes free-form text input. */
export interface CustomToolCallItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    AssistantMessageMember,
    ProviderStateForbidden {
  /** Marks this item as a custom tool call. */
  readonly type: 'custom_tool_call';
  /** Id that links this call to its output. */
  readonly callId: string;
  /** Who minted the call id: the provider, or this router when the source gave none. */
  readonly callIdSource: 'provider' | 'router';
  /** Name of the custom tool. */
  readonly name: string;
  /** Free-form text input for the tool. */
  readonly input: string;
  /** Namespace the tool belongs to, when it has one. */
  readonly namespace?: string;
  /** Opaque description of what invoked this call, as the provider sent it. */
  readonly caller?: JsonObject;
  /** A breakpoint after this call, when it is sent back as history. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}

/** The result of a custom tool call, sent back to the model. */
export interface CustomToolCallOutputItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    ProviderStateForbidden {
  /** Marks this item as a custom tool call result. */
  readonly type: 'custom_tool_call_output';
  /** Id of the custom tool call this output answers. */
  readonly callId: string;
  /** Result text or an ordered list of content parts. */
  readonly output: string | readonly InputContentPart[];
  /** Name of the tool that was called, when given. */
  readonly name?: string;
  /** Opaque description of what invoked this call, as the provider sent it. */
  readonly caller?: JsonObject;
  /** The provider's created_by value, when it sent one. A request may carry it back, but no provider is sent it. */
  readonly createdBy?: string;
  /** A breakpoint on the whole tool result, after its last content part. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}

/** The item type names used for hosted tool calls and their results. */
export type HostedCallType =
  | 'file_search_call'
  | 'web_search_call'
  | 'computer_call'
  | 'computer_call_output'
  | 'code_interpreter_call'
  | 'image_generation_call'
  | 'mcp_call'
  | 'mcp_list_tools'
  | 'mcp_approval_request'
  | 'mcp_approval_response'
  | 'local_shell_call'
  | 'local_shell_call_output'
  | 'shell_call'
  | 'shell_call_output'
  | 'apply_patch_call'
  | 'apply_patch_call_output'
  | 'tool_search_call'
  | 'tool_search_output'
  | 'program'
  | 'program_output';

/** Base for hosted tool items that sit within an assistant message. */
export interface AssistantHostedItemBase
  extends ItemBase,
    ItemLifecycle<HostedItemStatus>,
    AssistantMessageMember,
    ProviderStateForbidden {}

/** Base for hosted tool items that carry results back, outside an assistant message. */
export interface HostedResultItemBase
  extends ItemBase,
    ItemLifecycle<HostedItemStatus>,
    ProviderStateForbidden {}

/** A file search run by the provider. */
export interface FileSearchCallItem extends AssistantHostedItemBase {
  /** Marks this item as a file search call. */
  readonly type: 'file_search_call';
  /** Search queries issued. */
  readonly queries: readonly string[];
  /** Search results, or null when not returned. */
  readonly results?: readonly JsonObject[] | null;
}

/** A web search run by the provider. */
export interface WebSearchCallItem extends AssistantHostedItemBase {
  /** Marks this item as a web search call. */
  readonly type: 'web_search_call';
  /** The search action, in the provider's shape. */
  readonly action: JsonObject;
}

/** A computer-use action requested by the model. */
export interface ComputerCallItem extends AssistantHostedItemBase {
  /** Marks this item as a computer call. */
  readonly type: 'computer_call';
  /** Id that links this call to its output. */
  readonly callId: string;
  /** The single action requested, in the provider's shape. */
  readonly action?: JsonObject;
  /** A batch of actions requested, in the provider's shape. */
  readonly actions?: readonly JsonObject[];
  /** Safety checks raised for the action, which the output can acknowledge. */
  readonly pendingSafetyChecks: readonly JsonObject[];
}

/** The result of a computer call, a screenshot. */
export interface ComputerCallOutputItem extends HostedResultItemBase {
  /** Marks this item as a computer call result. */
  readonly type: 'computer_call_output';
  /** Id of the computer call this output answers. */
  readonly callId: string;
  /** The screenshot image. */
  readonly output: { readonly source: BinarySource };
  /** Safety checks the caller acknowledged. */
  readonly acknowledgedSafetyChecks?: readonly JsonObject[];
  /** The provider's created_by value, when it sent one. */
  readonly createdBy?: string;
}

/** A code interpreter run by the provider. */
export interface CodeInterpreterCallItem extends AssistantHostedItemBase {
  /** Marks this item as a code interpreter call. */
  readonly type: 'code_interpreter_call';
  /** Id of the container the code ran in. */
  readonly containerId: string;
  /** The code that ran, or null when not returned. */
  readonly code?: string | null;
  /** Run outputs in the provider's shape, or null when not returned. */
  readonly outputs?: readonly JsonObject[] | null;
}

/** An image generation run by the provider. */
export interface ImageGenerationCallItem extends AssistantHostedItemBase {
  /** Marks this item as an image generation call. */
  readonly type: 'image_generation_call';
  /** Generated image data, or null when not returned. */
  readonly result?: string | null;
}

/** A tool call made through a remote MCP server. */
export interface McpCallItem extends AssistantHostedItemBase {
  /** Marks this item as an MCP call. */
  readonly type: 'mcp_call';
  /** Label of the MCP server. */
  readonly serverLabel: string;
  /** Name of the MCP tool. */
  readonly name: string;
  /** Call arguments as a JSON string. */
  readonly arguments: string;
  /** Tool output, or null when there is none. */
  readonly output?: string | null;
  /** Error message, or null when the call did not fail. */
  readonly error?: string | null;
  /** Id of the approval request that gated this call, or null when none did. */
  readonly approvalRequestId?: string | null;
}

/** The tool list fetched from a remote MCP server. */
export interface McpListToolsItem extends AssistantHostedItemBase {
  /** Marks this item as an MCP tool listing. */
  readonly type: 'mcp_list_tools';
  /** Label of the MCP server. */
  readonly serverLabel: string;
  /** Tool definitions the server reported, in the provider's shape. */
  readonly tools: readonly JsonObject[];
  /** Error message, or null when listing did not fail. */
  readonly error?: string | null;
}

/** A request for approval to run an MCP tool. */
export interface McpApprovalRequestItem extends AssistantHostedItemBase {
  /** Marks this item as an MCP approval request. */
  readonly type: 'mcp_approval_request';
  /** Label of the MCP server. */
  readonly serverLabel: string;
  /** Name of the MCP tool awaiting approval. */
  readonly name: string;
  /** Arguments the tool would receive, as a JSON string. */
  readonly arguments: string;
}

/** The caller's answer to an MCP approval request. */
export interface McpApprovalResponseItem extends HostedResultItemBase {
  /** Marks this item as an MCP approval response. */
  readonly type: 'mcp_approval_response';
  /** Id of the approval request this answers. */
  readonly approvalRequestId: string;
  /** True to approve the call, false to deny it. */
  readonly approve: boolean;
  /** Optional reason for the decision, or null when none is given. */
  readonly reason?: string | null;
}

/** A shell command requested through the local shell tool. */
export interface LocalShellCallItem extends AssistantHostedItemBase {
  /** Marks this item as a local shell call. */
  readonly type: 'local_shell_call';
  /** Id that links this call to its output. */
  readonly callId: string;
  /** The command to run, in the provider's shape. */
  readonly action: JsonObject;
}

/** The result of a local shell call. */
export interface LocalShellCallOutputItem extends HostedResultItemBase {
  /** Marks this item as a local shell call result. */
  readonly type: 'local_shell_call_output';
  /** Id of the local shell call this output answers. */
  readonly callId: string;
  /** The command output. */
  readonly output: string;
}

/** A shell command requested through the shell tool. */
export interface ShellCallItem extends AssistantHostedItemBase {
  /** Marks this item as a shell call. */
  readonly type: 'shell_call';
  /** Id that links this call to its output. */
  readonly callId: string;
  /** The commands to run, in the provider's shape. */
  readonly action: JsonObject;
  /** Environment the commands run in, in the provider's shape. */
  readonly environment: JsonValue;
  /** Opaque description of what invoked this call, as the provider sent it. */
  readonly caller?: JsonObject;
  /** The provider's created_by value, when it sent one. */
  readonly createdBy?: string;
}

/** The result of a shell call. */
export interface ShellCallOutputItem extends HostedResultItemBase {
  /** Marks this item as a shell call result. */
  readonly type: 'shell_call_output';
  /** Id of the shell call this output answers. */
  readonly callId: string;
  /** Per-command results, in the provider's shape. */
  readonly output: readonly JsonObject[];
  /** Maximum output length for the call, or null when it has none. */
  readonly maxOutputLength: number | null;
  /** Opaque description of what invoked this call, as the provider sent it. */
  readonly caller?: JsonObject;
  /** The provider's created_by value, when it sent one. */
  readonly createdBy?: string;
}

/** A file patch requested through the apply patch tool. */
export interface ApplyPatchCallItem extends AssistantHostedItemBase {
  /** Marks this item as an apply patch call. */
  readonly type: 'apply_patch_call';
  /** Id that links this call to its output. */
  readonly callId: string;
  /** The patch operation, in the provider's shape. */
  readonly operation: JsonObject;
  /** Opaque description of what invoked this call, as the provider sent it. */
  readonly caller?: JsonObject;
  /** The provider's created_by value, when it sent one. */
  readonly createdBy?: string;
}

/** The result of an apply patch call. */
export interface ApplyPatchCallOutputItem extends HostedResultItemBase {
  /** Marks this item as an apply patch call result. */
  readonly type: 'apply_patch_call_output';
  /** Id of the apply patch call this output answers. */
  readonly callId: string;
  /** Result message, or null when there is none. */
  readonly output?: string | null;
  /** Opaque description of what invoked this call, as the provider sent it. */
  readonly caller?: JsonObject;
  /** The provider's created_by value, when it sent one. */
  readonly createdBy?: string;
}

/** A tool search requested by the model or run by the provider. */
export interface ToolSearchCallItem extends AssistantHostedItemBase {
  /** Marks this item as a tool search call. */
  readonly type: 'tool_search_call';
  /** Null when the provider executes the search itself. */
  readonly callId: string | null;
  /** Where the search runs. `server` marks a provider-executed search; any other string is passed through. */
  readonly execution: string;
  /** Search arguments, in the provider's shape. */
  readonly arguments: JsonValue;
  /** The provider's created_by value, when it sent one. */
  readonly createdBy?: string;
}

/** The tools a tool search returned. */
export interface ToolSearchOutputItem extends HostedResultItemBase {
  /** Marks this item as a tool search result. */
  readonly type: 'tool_search_output';
  /** Id of the tool search call this answers, or null when the wire `call_id` is null. */
  readonly callId: string | null;
  /** Where the search ran. `server` marks a provider-executed search; any other string is passed through. */
  readonly execution: string;
  /** Tool definitions the search found. */
  readonly tools: readonly ToolDefinition[];
  /** The provider's created_by value, when it sent one. */
  readonly createdBy?: string;
  /** Set only when the provider executes the search, which returns this output inside the assistant message. */
  readonly assistantMessageId?: string;
}

/** A program the model wrote to run its tool calls. */
export interface ProgramCallItem extends AssistantHostedItemBase {
  /** Marks this item as a program call. */
  readonly type: 'program';
  /** Id that links this call to its output. */
  readonly callId: string;
  /** The program source. */
  readonly code: string;
  /** Provider fingerprint of the program, as received. */
  readonly fingerprint: string;
}

/** The result of a program call. */
export interface ProgramOutputItem extends HostedResultItemBase {
  /** Marks this item as a program result. */
  readonly type: 'program_output';
  /** Id of the program call this output answers. */
  readonly callId: string;
  /** The program's result text. */
  readonly result: string;
}

/** Any hosted tool call or result item. */
export type HostedCallItem =
  | FileSearchCallItem
  | WebSearchCallItem
  | ComputerCallItem
  | ComputerCallOutputItem
  | CodeInterpreterCallItem
  | ImageGenerationCallItem
  | McpCallItem
  | McpListToolsItem
  | McpApprovalRequestItem
  | McpApprovalResponseItem
  | LocalShellCallItem
  | LocalShellCallOutputItem
  | ShellCallItem
  | ShellCallOutputItem
  | ApplyPatchCallItem
  | ApplyPatchCallOutputItem
  | ToolSearchCallItem
  | ToolSearchOutputItem
  | ProgramCallItem
  | ProgramOutputItem;

/** Tools made available part-way through a conversation by a non-assistant role. */
export interface NonAssistantAdditionalToolsItem extends ItemBase, ProviderStateForbidden {
  /** Marks this item as an additional tools declaration. */
  readonly type: 'additional_tools';
  /** Who declared the tools. */
  readonly role: 'user' | 'system' | 'developer';
  /** The tool definitions added. */
  readonly tools: readonly ToolDefinition[];
}

/** Tools made available part-way through a conversation by the assistant. */
export interface AssistantAdditionalToolsItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    AssistantMessageMember,
    ProviderStateForbidden {
  /** Marks this item as an additional tools declaration. */
  readonly type: 'additional_tools';
  /** Marks the declarer as the assistant. */
  readonly role: 'assistant';
  /** The tool definitions added. */
  readonly tools: readonly ToolDefinition[];
}

/** Any additional tools item, from any role. */
export type AdditionalToolsItem =
  | NonAssistantAdditionalToolsItem
  | AssistantAdditionalToolsItem;

/** An OpenAI compaction item standing in for earlier history. */
export interface CompactionItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    AssistantMessageMember,
    ProviderStateForbidden {
  /** Marks this item as a compaction. */
  readonly type: 'compaction';
  /** Encrypted compaction payload from the provider. */
  readonly encryptedContent: string;
  /** The provider's created_by value, when it sent one. */
  readonly createdBy?: string;
}

/**
 * Codex durable compaction-history marker. Newer Codex clients can persist
 * this marker without provider-encrypted state; that absence is distinct from
 * an OpenAI `compaction` item, whose encrypted payload is mandatory.
 */
export interface ContextCompactionItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    AssistantMessageMember,
    ProviderStateForbidden {
  /** Marks this item as a context compaction marker. */
  readonly type: 'context_compaction';
  /** Encrypted compaction payload, when the client persisted one. */
  readonly encryptedContent?: string;
}

/** A request to compact the conversation so far, carrying the native trigger payload. */
export interface CompactionTriggerItem extends ItemBase, ProviderStateForbidden {
  /** Marks this item as a compaction trigger. */
  readonly type: 'compaction_trigger';
  /** Native trigger fields, emitted onto the wire alongside the item type. */
  readonly payload: JsonObject;
}

/** A native provider block with no structured canonical form, kept for same-dialect replay. */
export interface OpaqueItem extends ItemBase, ProviderStateForbidden {
  /** Marks this item as an opaque native block. */
  readonly type: 'opaque';
  /** Dialect the native block came from. */
  readonly dialect: Dialect;
  /** Native type name of the block in that dialect. */
  readonly nativeType: string;
  /** The complete native block as JSON. */
  readonly data: JsonObject;
  /** Id of the assistant message this block came from, when it came from an assistant envelope. */
  readonly assistantMessageId?: string;
}

/** Items with a structured canonical form. */
export type StructuredItem =
  | MessageItem
  | ReasoningItem
  | FunctionCallItem
  | FunctionCallOutputItem
  | CustomToolCallItem
  | CustomToolCallOutputItem
  | HostedCallItem
  | AdditionalToolsItem
  | CompactionItem
  | ContextCompactionItem;

/** Any item accepted in request input. */
export type InputItem =
  | StructuredItem
  | ItemReference
  | CompactionTriggerItem
  | OpaqueItem;

/** Any item that can appear in a response's output, before an id is required. */
export type OutputCapableItem =
  | AssistantMessageItem
  | ReasoningItem
  | FunctionCallItem
  | FunctionCallOutputItem
  | CustomToolCallItem
  | CustomToolCallOutputItem
  | HostedCallItem
  | AdditionalToolsItem
  | CompactionItem
  | ContextCompactionItem
  | OpaqueItem;

/** An output item with its id assigned. */
export type OutputItem = OutputCapableItem & { readonly id: string };
