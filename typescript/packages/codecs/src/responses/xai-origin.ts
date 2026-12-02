import type { InputItem } from '@tokedex/core/ir';

/**
 * The router's prefix on every reasoning item id that xAI returns. A public
 * reasoning id comes back as an OpenAI item reference whoever produced it,
 * so this prefix is the only way to tell xAI's reasoning from OpenAI's when
 * the item carries no encrypted content.
 */
export const XAI_REASONING_ID_PREFIX = 'rs_xai_';

export function xaiReasoningId(id: string): string {
  return id.startsWith(XAI_REASONING_ID_PREFIX) ? id : `${XAI_REASONING_ID_PREFIX}${id}`;
}

// xAI gives every reasoning item in a response the id it derives from the
// response's own, so a response that reasons again after a tool xAI ran itself
// holds two items with one id. A later item's id carries its ordinal.
const XAI_REASONING_SEGMENT = /_seg[0-9]+$/u;

/** The id of the `segment`th reasoning item (from 1) that xAI gave this id. */
export function xaiReasoningSegmentId(id: string, segment: number): string {
  return segment <= 1 ? xaiReasoningId(id) : `${xaiReasoningId(id)}_seg${segment}`;
}

/** xAI's own id, as xAI returned it. */
export function upstreamXaiReasoningId(id: string): string {
  return id.startsWith(XAI_REASONING_ID_PREFIX) ? id.slice(XAI_REASONING_ID_PREFIX.length).replace(XAI_REASONING_SEGMENT, '') : id;
}

function xaiId(id: string | undefined): boolean {
  return id !== undefined && id.startsWith(XAI_REASONING_ID_PREFIX);
}

/**
 * An item that names reasoning xAI returned, by its id: a reasoning item
 * (whether or not the public decoder also read the id as an OpenAI reference)
 * or a bare item reference.
 */
export function xaiReasoningOrigin(item: InputItem): boolean {
  if (item.type === 'item_reference') return xaiId(item.id);
  if (item.type !== 'reasoning') return false;
  const state = item.providerState?.[0];
  return xaiId(item.id) || (state?.type === 'openai.reasoning' && xaiId(state.itemId));
}

/** A reasoning item that names xAI's reasoning and carries no encrypted content. */
export function xaiReasoningReference(item: InputItem): boolean {
  if (item.type !== 'reasoning' || !xaiReasoningOrigin(item)) return false;
  const state = item.providerState?.[0];
  return (state === undefined || (state.type === 'openai.reasoning' && state.encryptedContent === undefined))
    && (typeof item.encryptedContent !== 'string' || item.encryptedContent.length === 0);
}
