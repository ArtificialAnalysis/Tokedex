import { canonicalJson, isSensitiveReference, type JsonValue } from '@tokedex/core/ir';

/** Only credential-free web links may become translated citations or search history. */
export function isPublicSearchUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !/^https?:\/\//iu.test(value)) return false;
  const url = URL.parse(value);
  return url !== null && !url.username && !url.password;
}

/** A projected public event before an HTTP host applies SSE framing. */
export type PublicStreamRecord =
  | { readonly kind: 'event'; readonly data: JsonValue; readonly event?: string }
  | { readonly kind: 'done' };

/** Detached JSON output, omitting optional object members as HTTP JSON does. */
export function publicJson(value: unknown): JsonValue {
  const active = new Set<object>();
  const visit = (node: unknown): JsonValue => {
    if (node === null || typeof node !== 'object') return canonicalJson(node);
    if (isSensitiveReference(node)) return canonicalJson(node);
    if (active.has(node)) throw new TypeError('public output contains a cycle');
    active.add(node);
    try {
      if (Array.isArray(node)) return Array.from(node, (entry) => entry === undefined ? null : visit(entry));
      const prototype = Object.getPrototypeOf(node) as object | null;
      if (prototype !== Object.prototype && prototype !== null) throw new TypeError('public output must contain plain JSON objects');
      return Object.fromEntries(Object.entries(node).filter(([, entry]) => entry !== undefined).map(([key, entry]) => [key, visit(entry)]));
    } finally {
      active.delete(node);
    }
  };
  return visit(value);
}

/** Admit and detach one native public event while its attempt is uncommitted. */
export function publicStreamRecord(data: unknown, event?: string): PublicStreamRecord {
  if (event !== undefined && (event === '' || /[\r\n]/u.test(event))) throw new TypeError('invalid public event name');
  return Object.freeze({ kind: 'event', data: publicJson(data), ...(event === undefined ? {} : { event }) });
}

/** Chat's terminal marker has no event object, but still commits public output. */
export const publicStreamDone: PublicStreamRecord = Object.freeze({ kind: 'done' });

function record(value: unknown): PublicStreamRecord {
  if (value === null || typeof value !== 'object') throw new TypeError('invalid public stream record');
  const entry = value as Partial<PublicStreamRecord>;
  if (entry.kind === 'done') return entry as PublicStreamRecord;
  if (entry.kind !== 'event' || !Object.hasOwn(entry, 'data')) throw new TypeError('invalid public stream record');
  if (entry.event !== undefined && (typeof entry.event !== 'string' || entry.event === '' || /[\r\n]/u.test(entry.event))) throw new TypeError('invalid public event name');
  return entry as PublicStreamRecord;
}

/** HTTP hosts frame a projected record exactly once, at the transport boundary. */
export function encodePublicStreamRecord(value: unknown): string {
  const entry = record(value);
  return entry.kind === 'done' ? 'data: [DONE]\n\n'
    : `${entry.event === undefined ? '' : `event: ${entry.event}\n`}data: ${JSON.stringify(entry.data)}\n\n`;
}

/** In-process clients expose event data directly and omit transport-only markers. */
export function publicStreamValue(value: unknown): JsonValue | undefined {
  const entry = record(value);
  return entry.kind === 'done' ? undefined : entry.data;
}
