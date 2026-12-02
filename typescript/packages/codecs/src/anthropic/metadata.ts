// CLIENT-direction capture for the outbound provider-metadata lane (Anthropic).
//
// `narrowAnthropicResponse` (parse.ts) reads `stop_reason` but NEVER reads
// `stop_sequence` — so the matched stop sequence is GONE after the narrow even
// with `keepRaw`. The verbatim body is the only place it survives.
// This reads the raw `stop_reason` + the real `stop_sequence` off the verbatim
// wire into a namespaced metadata bag.
//
// Scope: terminal fidelity only. Refusal stop_details is preserved as native
// response data; unrelated live-wire extras remain deliberately excluded.
//
// ROUTE-BLIND: the function keys the bag under whatever `namespace` string it
// is handed and decides NOTHING about routing. The provider client receives
// `metadataNamespace` from its composition caller; the codec never bakes in
// `anthropic`.

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function extractProviderMetadata(
  raw: unknown,
  namespace: string
): Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined {
  if (!isRecord(raw)) return undefined;

  const bag: Record<string, unknown> = {};

  // The raw upstream stop_reason (e.g. `stop_sequence`), surviving the narrow's
  // canonical FinishReason collapse (end_turn + stop_sequence → 'stop').
  if (typeof raw['stop_reason'] === 'string') bag['stop_reason'] = raw['stop_reason'];
  // The matched stop sequence — a STRING when a sequence triggered, `null`
  // otherwise. Only a string is meaningful; `null` is the common-path default
  // the canonical egress already emits, so it is dropped.
  if (typeof raw['stop_sequence'] === 'string') bag['stop_sequence'] = raw['stop_sequence'];
  if (isRecord(raw['stop_details'])) bag['stop_details'] = raw['stop_details'];

  // Self-gating: a body carrying neither → no lane entry.
  if (Object.keys(bag).length === 0) return undefined;
  return { [namespace]: bag };
}
