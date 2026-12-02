// StirrupJS derives its message types from Zod 3 schemas (`z.infer<...>` in
// its published declarations). The workspace overrides its Zod to 4, because
// Zod 3 has no fix for GHSA-mrhx-c7xc-m3w5, and under Zod 4 those inferred
// types collapse to `unknown`. These are the parsed shapes of the StirrupJS
// 1.0.7 schemas in `core/models`, for the fields this example reads and
// writes.

export interface MediaContentBlock {
  readonly type: 'image' | 'video' | 'audio';
  readonly data: string;
}

export type ContentBlock = string | MediaContentBlock;

export type Content = string | ContentBlock[];

export interface ToolCall {
  readonly name: string;
  readonly arguments: string;
  readonly toolCallId?: string | undefined;
}

export interface TokenUsage {
  readonly input: number;
  readonly output: number;
  readonly reasoning?: number | undefined;
}

export interface SystemMessage {
  readonly role: 'system';
  readonly content: Content;
}

export interface UserMessage {
  readonly role: 'user';
  readonly content: Content;
}

export interface AssistantMessage {
  readonly role: 'assistant';
  readonly content: Content;
  readonly toolCalls?: ToolCall[] | undefined;
  readonly tokenUsage?: TokenUsage | undefined;
}

export interface ToolMessage {
  readonly role: 'tool';
  readonly content: Content;
  readonly toolCallId: string;
  readonly name: string;
  readonly argsWasValid: boolean;
}

export type ChatMessage = SystemMessage | UserMessage | AssistantMessage | ToolMessage;
