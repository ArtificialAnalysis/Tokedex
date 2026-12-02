// Canonical JSON for digests and equality: object keys in code-unit order,
// absent (`undefined`) fields dropped, arrays in their own order, so key order
// and absent fields never change what a value digests to.
//
// Integer-like keys keep their string order ("10" before "2"), which
// `JSON.stringify` over a re-keyed object would not: persisted digests depend
// on this exact serialiser.

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, entry]) => entry !== undefined).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}
