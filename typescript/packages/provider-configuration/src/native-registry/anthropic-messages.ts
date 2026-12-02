import * as z from 'zod';
import type { NativeBlockRegistration } from './registry.js';

const WireSupportSchema = z.enum(['accepted', 'absent']);
export const MessagesWireSchema = z.strictObject({
  midConversationSystem: WireSupportSchema,
  thinkingBlock: WireSupportSchema,
  adaptiveThinking: WireSupportSchema,
  outputEffort: WireSupportSchema,
  disabledThinking: z.enum(['accepted', 'refused', 'absent']),
  // A model that does not think unless asked: what to send when the request
  // names no thinking mode. Absent leaves the provider default.
  omittedReasoning: z.literal('adaptive').optional(),
  // A control the model takes on the wire but does not honour. Absent means
  // honoured; ignored sends it unchanged and reports the loss. A tool choice
  // the model refuses outright (its API answers 400 to a forced choice, `tool`
  // or `any`) is refused before dispatch instead, so no policy approves it.
  toolChoice: z.enum(['ignored', 'refused']).optional(),
  parallelToolUse: z.literal('ignored').optional(),
  stopSequences: z.literal('ignored').optional(),
});
export type MessagesWire = z.infer<typeof MessagesWireSchema>;
/** A native block on any Messages adapter: the members of the native union that carry `messagesWire`. */
export type MessagesNativeBlock = { readonly adapterId: (typeof messagesWireNatives)[number]['adapterId']; messagesWire: MessagesWire };

const EVERY_DIALECT = ['anthropic.messages', 'openai.chat-completions', 'openai.responses'] as const;
const rules = [
  { capability: 'midConversationSystem', lacking: 'absent', clientDialectIds: ['anthropic.messages'], degradationId: 'hoist-non-leading-instruction' },
  { capability: 'adaptiveThinking', lacking: 'absent', clientDialectIds: ['anthropic.messages'], degradationId: 'approximate-adaptive-thinking-manual-budget' },
  { capability: 'outputEffort', lacking: 'absent', clientDialectIds: EVERY_DIALECT, degradationId: 'approximate-reasoning-effort-manual-budget' },
  { capability: 'toolChoice', lacking: 'ignored', clientDialectIds: EVERY_DIALECT, degradationId: 'forward-unhonoured-named-choice' },
  { capability: 'toolChoice', lacking: 'ignored', clientDialectIds: EVERY_DIALECT, degradationId: 'forward-unhonoured-required-choice' },
  { capability: 'parallelToolUse', lacking: 'ignored', clientDialectIds: EVERY_DIALECT, degradationId: 'forward-unhonoured-parallel-false' },
  { capability: 'stopSequences', lacking: 'ignored', clientDialectIds: EVERY_DIALECT, degradationId: 'forward-unhonoured-stop-sequences' },
] as const;

function messagesNative<const AdapterId extends string>(adapterId: AdapterId) {
  const schema = z.strictObject({ adapterId: z.literal(adapterId), messagesWire: MessagesWireSchema });
  return {
    adapterId,
    schema,
    required: true,
    requiresMaxOutputTokens: true,
    approximationRules: rules.map((rule) => ({
      ...rule,
      requiresApproval: (native: unknown) => (native as z.infer<typeof schema>).messagesWire[rule.capability] === rule.lacking,
    })),
  } satisfies NativeBlockRegistration;
}

export const anthropicMessagesNative = messagesNative('anthropic.messages');
// MiniMax serves the Anthropic Messages wire under its own adapter.
export const minimaxMessagesNative = messagesNative('minimax.messages');
export const azureMessagesNative = messagesNative('azure.messages');
// xAI serves grok on the Anthropic Messages wire under its own adapter.
export const xaiMessagesNative = messagesNative('xai.messages');
// Claude on Google Vertex AI: the Messages wire inside a path-addressed envelope.
export const vertexMessagesNative = messagesNative('vertex.messages');
// Claude on Amazon Bedrock InvokeModel: the same envelope, signed, with an event-stream body.
export const bedrockMessagesNative = messagesNative('amazon-bedrock.messages');
// Operator wire facts are explicit host authority, not facts inferred from an
// upstream model name. Unsupported controls are refused, never approximated.
export const operatorMessagesNative = {
  ...messagesNative('operator.messages'),
  approximationRules: [],
};
export const messagesWireNatives = [anthropicMessagesNative, minimaxMessagesNative, azureMessagesNative, xaiMessagesNative, vertexMessagesNative, bedrockMessagesNative, operatorMessagesNative] as const;

/** Reads a native block from any Messages adapter: unregistered, invalid, or its reviewed wire. */
export function readMessagesWire(native: unknown): { readonly kind: 'unregistered' } | { readonly kind: 'invalid' } | { readonly kind: 'wire'; readonly wire: MessagesWire } {
  const adapterId = (native as { adapterId?: unknown } | null | undefined)?.adapterId;
  const registration = messagesWireNatives.find((entry) => entry.adapterId === adapterId);
  if (registration === undefined) return { kind: 'unregistered' };
  const parsed = registration.schema.safeParse(native);
  return parsed.success ? { kind: 'wire', wire: parsed.data.messagesWire } : { kind: 'invalid' };
}
