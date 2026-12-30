import * as z from 'zod';
import { MESSAGES_HOST_IMPLEMENTATION_IDS } from '../messages-hosts.js';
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
  // Required only for hosted web search on the reviewed Messages deployment.
  webSearchClient: z.literal('cli').optional(),
  // Absent means honoured. Ignored: the model takes `tool` or `any` but does
  // not honour it. Refused records an upstream rejection of either. Unsupported
  // means the reviewed contract does not admit them. All three block forced
  // choices before dispatch under either policy: a text answer cannot stand in
  // for the tool call the caller required.
  toolChoice: z.enum(['ignored', 'refused', 'unsupported']).optional(),
  parallelToolUse: z.literal('ignored').optional(),
  stopSequences: z.literal('ignored').optional(),
  // Omitted means honoured, which the reviewed input must back with provenance. Absent means no evidence, held like ignored.
  thinkingBudget: z.enum(['ignored', 'absent']).optional(),
  // The model takes a named output effort but does not honour it.
  reasoningEffort: z.literal('ignored').optional(),
  thinkingBudgetField: z.literal('extra_params.thinking_token_budget').optional(),
  // A manual budget can have a higher minimum when sent on its own.
  minimumThinkingBudgetWithoutEffort: z.number().int().min(1024).optional(),
  // An effort accepted by itself but refused alongside enabled or adaptive thinking.
  refusedEffortWithThinking: z.literal('medium').optional(),
  // Refused: the host refuses a thinking budget beside an output effort, so
  // the pair is sent as adaptive thinking at that effort and the loss reported.
  budgetWithEffort: z.literal('refused').optional(),
});
export type MessagesWire = z.infer<typeof MessagesWireSchema>;
/** A native block on any Messages adapter: the members of the native union that carry `messagesWire`. */
export type MessagesNativeBlock = { readonly adapterId: (typeof messagesWireNatives)[number]['adapterId']; messagesWire: MessagesWire };

const EVERY_DIALECT = ['anthropic.messages', 'openai.chat-completions', 'openai.responses'] as const;
const rules = [
  { capability: 'midConversationSystem', lacking: 'absent', clientDialectIds: ['anthropic.messages'], degradationId: 'hoist-non-leading-instruction' },
  { capability: 'adaptiveThinking', lacking: 'absent', clientDialectIds: ['anthropic.messages'], degradationId: 'approximate-adaptive-thinking-manual-budget' },
  { capability: 'outputEffort', lacking: 'absent', clientDialectIds: EVERY_DIALECT, degradationId: 'approximate-reasoning-effort-manual-budget' },
  { capability: 'parallelToolUse', lacking: 'ignored', clientDialectIds: EVERY_DIALECT, degradationId: 'forward-unhonoured-parallel-false' },
  { capability: 'stopSequences', lacking: 'ignored', clientDialectIds: EVERY_DIALECT, degradationId: 'forward-unhonoured-stop-sequences' },
  { capability: 'thinkingBudget', lacking: 'ignored', clientDialectIds: EVERY_DIALECT, degradationId: 'forward-unhonoured-thinking-budget' },
  { capability: 'thinkingBudget', lacking: 'absent', clientDialectIds: EVERY_DIALECT, degradationId: 'forward-unhonoured-thinking-budget' },
  { capability: 'reasoningEffort', lacking: 'ignored', clientDialectIds: ['anthropic.messages'], degradationId: 'forward-unhonoured-reasoning-effort' },
  { capability: 'budgetWithEffort', lacking: 'refused', clientDialectIds: ['anthropic.messages'], degradationId: 'omit-thinking-budget-beside-effort' },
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
export const azureMessagesNative = messagesNative('azure.messages');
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
// Each host serving its own models on the Messages wire, under its own adapter.
const hostMessagesNatives = MESSAGES_HOST_IMPLEMENTATION_IDS.map((implementationId) => messagesNative(implementationId));
export const messagesWireNatives = [anthropicMessagesNative, ...hostMessagesNatives, azureMessagesNative, vertexMessagesNative, bedrockMessagesNative, operatorMessagesNative] as const;

/** Reads a native block from any Messages adapter: unregistered, invalid, or its reviewed wire. */
export function readMessagesWire(native: unknown): { readonly kind: 'unregistered' } | { readonly kind: 'invalid' } | { readonly kind: 'wire'; readonly wire: MessagesWire } {
  const adapterId = (native as { adapterId?: unknown } | null | undefined)?.adapterId;
  const registration = messagesWireNatives.find((entry) => entry.adapterId === adapterId);
  if (registration === undefined) return { kind: 'unregistered' };
  const parsed = registration.schema.safeParse(native);
  return parsed.success ? { kind: 'wire', wire: parsed.data.messagesWire } : { kind: 'invalid' };
}
