import * as z from 'zod';
import { messagesWireNatives } from './anthropic-messages.js';
import { bedrockConverseNative } from './bedrock-converse.js';

export interface NativeBlockRegistration {
  readonly adapterId: string;
  readonly schema: z.ZodType;
  readonly required: boolean;
  readonly requiresMaxOutputTokens: boolean;
  readonly approximationRules: readonly {
    readonly capability: string;
    readonly clientDialectIds: readonly string[];
    readonly degradationId: string;
    readonly requiresApproval: (native: unknown) => boolean;
  }[];
}

// Native holds upstream request-encoding facts that cannot be turned off.
// Anything a tenant or Group could reasonably not want is a behaviour contract.
const registrations = [...messagesWireNatives, bedrockConverseNative] as const;
export const nativeBlockRegistry: ReadonlyMap<string, NativeBlockRegistration> = new Map(registrations.map((entry) => [entry.adapterId, entry]));
type RegisteredSchema = typeof registrations[number]['schema'];
export const NativeBlockSchema = z.discriminatedUnion('adapterId', registrations.map((entry) => entry.schema) as [RegisteredSchema, ...RegisteredSchema[]]);
