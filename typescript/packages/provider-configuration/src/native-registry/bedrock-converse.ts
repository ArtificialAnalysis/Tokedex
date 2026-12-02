import * as z from 'zod';
import type { NativeBlockRegistration } from './registry.js';

const WireSupportSchema = z.enum(['accepted', 'absent']);
/**
 * A Converse model's reviewed wire facts. Converse is one request shape for
 * every Bedrock model, but some members are model-gated, so each is a fact
 * of the deployment's reviewed wire record, never inferred from a model id.
 */
export const ConverseWireSchema = z.strictObject({
  // `toolChoice: {tool: {name}}`.
  namedToolChoice: WireSupportSchema,
  // A tool result's `status`, so an error result can say so.
  toolResultStatus: WireSupportSchema,
});
export type ConverseWireRecord = z.infer<typeof ConverseWireSchema>;

const schema = z.strictObject({ adapterId: z.literal('amazon-bedrock.converse'), converseWire: ConverseWireSchema });

// Unsupported controls are refused, never approximated, so no rule needs approval.
export const bedrockConverseNative = {
  adapterId: 'amazon-bedrock.converse',
  schema,
  required: true,
  requiresMaxOutputTokens: false,
  approximationRules: [],
} as const satisfies NativeBlockRegistration;

/** Reads a deployment's Converse native block: unregistered, invalid, or its reviewed wire as codec flags. */
export function readConverseWire(native: unknown): { readonly kind: 'unregistered' } | { readonly kind: 'invalid' } | { readonly kind: 'wire'; readonly wire: { readonly namedToolChoice: boolean; readonly toolResultStatus: boolean } } {
  if ((native as { adapterId?: unknown } | null | undefined)?.adapterId !== bedrockConverseNative.adapterId) return { kind: 'unregistered' };
  const parsed = schema.safeParse(native);
  if (!parsed.success) return { kind: 'invalid' };
  const wire = parsed.data.converseWire;
  return { kind: 'wire', wire: Object.freeze({ namedToolChoice: wire.namedToolChoice === 'accepted', toolResultStatus: wire.toolResultStatus === 'accepted' }) };
}
