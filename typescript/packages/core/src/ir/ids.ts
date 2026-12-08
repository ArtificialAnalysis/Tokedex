/** Kind of canonical item an id is generated for; it selects the id prefix. */
export type CanonicalIdKind = 'response' | 'message' | 'reasoning' | 'call' | 'item';

/** Source of ids for canonical responses and items. */
export interface CanonicalIdGenerator {
  /** Returns a new id of the given kind, prefixed by kind and unique per call. */
  next(kind: CanonicalIdKind): string;
}

const PREFIX: Readonly<Record<CanonicalIdKind, string>> = {
  response: 'resp',
  message: 'msg',
  reasoning: 'rs_tokedex',
  call: 'call',
  item: 'item',
};

/** Identifies a router-generated reasoning item id, not provider replay state. */
export function isRouterReasoningId(id: string): boolean {
  return /^rs_tokedex_[0-9a-f]{32}$/u.test(id);
}

/**
 * Identifies a message, call or item id the router generated for a provider
 * that issued none of its own. A provider that checks the ids it is sent
 * (OpenAI Responses requires its own prefixes) must never receive one.
 */
export function isRouterItemId(id: string): boolean {
  return /^(?:msg|call|item)_[0-9a-f]{32}$/u.test(id);
}

/** Creates an id generator; `randomUuid` can be replaced to make ids deterministic. */
export function createCanonicalIdGenerator(randomUuid: () => string = () => crypto.randomUUID()): CanonicalIdGenerator {
  return {
    next(kind) {
      return `${PREFIX[kind]}_${randomUuid().replaceAll('-', '')}`;
    },
  };
}

/** Id kind to use for a canonical item of the given type. */
export function canonicalItemIdKind(type: string): CanonicalIdKind {
  if (type === 'message') return 'message';
  if (type === 'reasoning') return 'reasoning';
  if (type.endsWith('_call') || type === 'function_call' || type === 'custom_tool_call') return 'call';
  return 'item';
}
