// CLIENT-direction capture for the outbound provider-metadata lane.
//
// Some Chat Completions upstreams return extra response fields
// (top-level `provider`, per-choice `native_finish_reason`, `usage.cost`/
// `cost_details`/`is_byok`). The provider decoder reads only the canonical
// fields, so the verbatim body is the only place these extras survive. This reads them off the
// verbatim wire into a namespaced metadata bag.
//
// ROUTE-BLIND: the function keys the bag under whatever `namespace` string it
// is handed and decides NOTHING about routing. The provider client receives
// `metadataNamespace` from its composition caller.

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function extractProviderMetadata(
  raw: unknown,
  namespace: string
): Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined {
  if (!isRecord(raw)) return undefined;

  // Provider response extras: top-level
  // `provider`, first-choice `native_finish_reason`, and `usage.cost`/
  // `cost_details`/`is_byok`. The bag uses the WIRE key names so the egress
  // projection back to native fields is a 1:1 mapping.
  const bag: Record<string, unknown> = {};

  if (typeof raw['provider'] === 'string') bag['provider'] = raw['provider'];

  const choices = raw['choices'];
  const first = Array.isArray(choices) ? choices[0] : undefined;
  if (isRecord(first) && typeof first['native_finish_reason'] === 'string') {
    bag['native_finish_reason'] = first['native_finish_reason'];
  }

  const usage = raw['usage'];
  if (isRecord(usage)) {
    if (typeof usage['cost'] === 'number') bag['cost'] = usage['cost'];
    if (usage['cost_details'] !== undefined) bag['cost_details'] = usage['cost_details'];
    if (typeof usage['is_byok'] === 'boolean') bag['is_byok'] = usage['is_byok'];
  }

  // Self-gating: a plain OpenAI body carries none of these → no lane entry.
  if (Object.keys(bag).length === 0) return undefined;
  return { [namespace]: bag };
}
