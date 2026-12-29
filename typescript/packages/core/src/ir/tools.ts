import type { CanonicalNode, JsonObject, SensitiveReference } from './values.js';
import type { PromptCacheBreakpoint } from './content.js';

/** A function the model can call with JSON arguments. */
export interface FunctionTool extends CanonicalNode {
  /** Marks this tool as a function tool. */
  readonly type: 'function';
  /** Name the model uses to call the function. */
  readonly name: string;
  /** What the function does, shown to the model. */
  readonly description?: string | null;
  /** General object-form JSON Schema. Omission, null, and every object shape are distinct. */
  readonly parameters?: JsonObject | null;
  /** Whether arguments must match `parameters` exactly. Omitted or null leaves it to the provider. */
  readonly strict?: boolean | null;
  /** JSON Schema for the function's result, separate from the argument schema in `parameters`. Only the OpenAI Responses codecs carry it; the Anthropic, Google and Chat Completions encoders reject a non-null value as unsupported. */
  readonly outputSchema?: JsonObject | null;
  /** Callers allowed to invoke the function, each `direct` or `programmatic`. Written to the Responses wire as `allowed_callers`; the Anthropic, Google and Chat Completions encoders reject a non-null value as unsupported. */
  readonly allowedCallers?: readonly ('direct' | 'programmatic')[] | null;
  /** Written to the Responses wire as `defer_loading`; the Anthropic, Google and Chat Completions encoders reject a non-null value as unsupported. */
  readonly deferLoading?: boolean | null;
  /** A breakpoint after this definition, caching the tool list up to it. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}

/** A tool the model calls with free-form input rather than JSON arguments. */
export interface CustomTool extends CanonicalNode {
  /** Marks this tool as a custom tool. */
  readonly type: 'custom';
  /** Name the model uses to call the tool. */
  readonly name: string;
  /** What the tool does, shown to the model. */
  readonly description?: string | null;
  /** Native description of the input format the tool accepts. */
  readonly format?: JsonObject | null;
  /** A breakpoint after this definition, caching the tool list up to it. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}

/** A provider-run web search tool. */
export interface WebSearchTool extends CanonicalNode {
  /** Marks this tool as a web search tool, in its current or preview spelling. */
  readonly type: 'web_search' | 'web_search_preview';
  /** How much search context the provider gathers. */
  readonly searchContextSize?: 'low' | 'medium' | 'high';
  /** Approximate user location used to localize results, as native JSON. */
  readonly userLocation?: JsonObject | null;
  /** Native search filters, such as allowed domains. */
  readonly filters?: JsonObject | null;
}

/** A provider-run search over uploaded files in vector stores. */
export interface FileSearchTool extends CanonicalNode {
  /** Marks this tool as a file search tool. */
  readonly type: 'file_search';
  /** Ids of the vector stores to search. */
  readonly vectorStoreIds: readonly string[];
  /** Maximum number of results the search returns. */
  readonly maxNumResults?: number;
  /** Native options controlling how results are ranked. */
  readonly rankingOptions?: JsonObject;
  /** Native filters restricting which files are searched. */
  readonly filters?: JsonObject | null;
}

/** A tool that lets the model drive a computer through screenshots and actions. */
export interface ComputerTool extends CanonicalNode {
  /** Marks this tool as a computer tool, in its current or preview spelling. */
  readonly type: 'computer' | 'computer_use_preview';
  /** Width of the display in pixels. */
  readonly displayWidth: number;
  /** Height of the display in pixels. */
  readonly displayHeight: number;
  /** Kind of environment being controlled, as the provider names it. */
  readonly environment: string;
}

/** A provider-run sandbox where the model can write and run code. */
export interface CodeInterpreterTool extends CanonicalNode {
  /** Marks this tool as a code interpreter tool. */
  readonly type: 'code_interpreter';
  /** Id of an existing container, or an automatic container optionally seeded with file ids. */
  readonly container: string | { readonly type: 'auto'; readonly fileIds?: readonly string[] };
}

/** A provider-run image generation tool. */
export interface ImageGenerationTool extends CanonicalNode {
  /** Marks this tool as an image generation tool. */
  readonly type: 'image_generation';
  /** Image model to use, as the provider names it. */
  readonly model?: string;
  /** Requested image quality, as the provider spells it. */
  readonly quality?: string;
  /** Requested image size, as the provider spells it. */
  readonly size?: string;
  /** Requested image file format. */
  readonly outputFormat?: string;
  /** Compression level for formats that support it. */
  readonly outputCompression?: number;
  /** Requested background treatment, such as transparent or opaque. */
  readonly background?: string;
  /** How closely the output should follow the input image's details. */
  readonly inputFidelity?: string;
  /** Moderation level to apply to generated images. */
  readonly moderation?: string;
}

/** A remote MCP server whose tools the model can call. */
export interface McpTool extends CanonicalNode {
  /** Marks this tool as an MCP server tool. */
  readonly type: 'mcp';
  /** Label identifying the server in requests and in calls the model makes. */
  readonly serverLabel: string;
  /** URL of the MCP server. Absent when a connector id is used instead. */
  readonly serverUrl?: string;
  /** Id of a provider-hosted connector, used in place of a server URL. */
  readonly connectorId?: string;
  /** Credential for the server, held as a transient sensitive reference rather than cleartext. */
  readonly authorization?: SensitiveReference;
  /** Extra headers sent to the server; each value is a sensitive reference. */
  readonly headers?: Readonly<Record<string, SensitiveReference>>;
  /** Tool names the model may use, or a native filter object. Absent means all of the server's tools. */
  readonly allowedTools?: readonly string[] | JsonObject;
  /** Approval policy for the server's tool calls, as a mode string or a native per-tool object. */
  readonly requireApproval?: string | JsonObject;
}

/** A tool that lets the model run shell commands on the caller's machine. */
export interface LocalShellTool extends CanonicalNode {
  /** Marks this tool as a local shell tool. */
  readonly type: 'local_shell';
}

/** Tool types carried as a type plus a native config object. */
export type ConfiguredHostedToolType =
  | 'local_shell'
  | 'function_shell'
  | 'apply_patch'
  | 'programmatic'
  | 'namespace'
  | 'tool_search'
  | 'deferred';

/** A tool known only by its type and a native config object. */
export interface ConfiguredHostedTool<T extends Exclude<ConfiguredHostedToolType, 'local_shell'>>
  extends CanonicalNode {
  /** The tool type. */
  readonly type: T;
  /** Native configuration for this tool, as JSON. */
  readonly config: JsonObject;
}

/** A tool run or configured by the provider rather than called as a function. */
export type HostedTool =
  | WebSearchTool
  | FileSearchTool
  | ComputerTool
  | CodeInterpreterTool
  | ImageGenerationTool
  | McpTool
  | LocalShellTool
  | ConfiguredHostedTool<'function_shell'>
  | ConfiguredHostedTool<'apply_patch'>
  | ConfiguredHostedTool<'programmatic'>
  | ConfiguredHostedTool<'namespace'>
  | ConfiguredHostedTool<'tool_search'>
  | ConfiguredHostedTool<'deferred'>;

/** Any tool that can appear in a request. */
export type ToolDefinition = FunctionTool | CustomTool | HostedTool;

/** The tool, or the MCP server, that a tool choice points at. */
export type ToolChoiceTarget =
  | { readonly type: 'function' | 'custom'; readonly name: string }
  | { readonly type: 'mcp'; readonly serverLabel: string; readonly name?: string }
  | { readonly type: 'file_search' | 'web_search' | 'web_search_preview' | 'computer' |
      'computer_use_preview' | 'code_interpreter' | 'image_generation' | 'local_shell' |
      'function_shell' | 'apply_patch' | 'programmatic' | 'namespace' | 'tool_search' | 'deferred' };

/** Tool selection: a mode string, an allowed-tools restriction, or one specific target. */
export type ToolChoice =
  | 'none'
  | 'auto'
  | 'required'
  | { readonly type: 'allowed_tools'; readonly mode: 'auto' | 'required'; readonly tools: readonly ToolChoiceTarget[] }
  | ToolChoiceTarget;
