import { ProviderReplayStateSchema, type InputItem, type OutputItem } from '@tokedex/core/ir';
import { WireParseError } from '../shared/errors.js';
import { parseReasoningOrigin, reasoningOrigin, withoutReasoningOrigin, withReasoningOrigin, type ReasoningOrigin } from '../shared/reasoning-origin.js';

/**
 * OpenRouter's `reasoning_details` shape, with the router's own `tokedex`
 * tag naming who produced the state. The format follows the replay state's
 * protocol, never a provider name.
 */
const OPENAI_FORMAT = 'openai-responses-v1';
const ANTHROPIC_FORMAT = 'anthropic-claude-v1';
// Bedrock Converse reasoning: signed text, or redacted bytes, each bound to its own provider.
const BEDROCK_FORMAT = 'bedrock-converse-v1';
const DETAIL_KEYS = new Set(['type', 'id', 'format', 'index', 'data', 'text', 'signature', 'summary', 'tokedex']);

export interface ChatReasoningDetail {
  readonly type: 'reasoning.summary' | 'reasoning.text' | 'reasoning.encrypted';
  readonly id?: string;
  readonly format: typeof OPENAI_FORMAT | typeof ANTHROPIC_FORMAT | typeof BEDROCK_FORMAT;
  readonly index: number;
  readonly summary?: string;
  readonly text?: string;
  readonly signature?: string;
  readonly data?: string;
  readonly tokedex: { readonly provider: string; readonly continuation_domain: string; readonly model: string };
}

type ReasoningOutput = Extract<OutputItem, { readonly type: 'reasoning' }>;
type ReasoningInput = Extract<InputItem, { readonly type: 'reasoning' }>;

function tag(origin: ReasoningOrigin): ChatReasoningDetail['tokedex'] {
  return { provider: origin.provider, continuation_domain: origin.continuationDomain, model: origin.model };
}

/**
 * The carrier for one tagged reasoning item, and the item without the state it
 * carries; an untagged item is returned unchanged with no details.
 */
export function chatReasoningCarrier(item: OutputItem, nextIndex: number): { readonly item: OutputItem; readonly details: readonly ChatReasoningDetail[] } {
  const origin = reasoningOrigin(item);
  if (item.type !== 'reasoning' || origin === undefined) return { item, details: [] };
  const tokedex = tag(origin);
  const { encryptedContent, providerState, ...visible } = withoutReasoningOrigin(item);
  const state = providerState?.[0];
  const details: ChatReasoningDetail[] = [];
  const push = (detail: Omit<ChatReasoningDetail, 'index' | 'tokedex'>) => details.push({ ...detail, index: nextIndex + details.length, tokedex });
  if (typeof encryptedContent === 'string' && encryptedContent !== '' && item.id !== undefined && (state === undefined || state.type === 'openai.reasoning')) {
    for (const part of item.summary) push({ type: 'reasoning.summary', id: item.id, format: OPENAI_FORMAT, summary: part.text });
    for (const part of item.content) push({ type: 'reasoning.text', id: item.id, format: OPENAI_FORMAT, text: part.text });
    push({ type: 'reasoning.encrypted', id: item.id, format: OPENAI_FORMAT, data: encryptedContent });
    return { item: visible, details };
  }
  if (state?.type === 'anthropic.thinking' && state.signature !== '') {
    push({ type: 'reasoning.text', format: ANTHROPIC_FORMAT, text: item.content.map((part) => part.text).join(''), signature: state.signature });
    return { item: visible, details };
  }
  if (state?.type === 'anthropic.redacted_thinking') {
    push({ type: 'reasoning.encrypted', format: ANTHROPIC_FORMAT, data: state.data });
    return { item: visible, details };
  }
  if (state?.type === 'bedrock.reasoning') {
    push({ type: 'reasoning.text', format: BEDROCK_FORMAT, text: item.content.map((part) => part.text).join(''), signature: state.signature });
    return { item: visible, details };
  }
  if (state?.type === 'bedrock.redacted_reasoning') {
    push({ type: 'reasoning.encrypted', format: BEDROCK_FORMAT, data: state.data });
    return { item: visible, details };
  }
  return { item: withoutReasoningOrigin(item), details: [] };
}

function bad(path: string, message: string): never {
  throw new WireParseError(`${path}: ${message}`);
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function text(entry: Record<string, unknown>, key: string, path: string, nonEmpty = false): string {
  const value = entry[key];
  if (typeof value !== 'string' || (nonEmpty && value === '')) bad(`${path}.${key}`, nonEmpty ? 'expected a non-empty string' : 'expected a string');
  return value;
}

/**
 * The reasoning items a client echoed in `reasoning_details`, each tagged with
 * its origin for the Engine to check. `undefined` means the field is not the
 * router's carrier (absent, or another gateway's details without our tag) and
 * keeps its previous handling; a carrier that claims our tag must be exact.
 */
// Bedrock's redacted data must be what the shared schema admits; Anthropic's stays opaque.
function bedrockRedacted(data: string, path: string): { readonly type: 'bedrock.redacted_reasoning'; readonly data: string } {
  const state = { type: 'bedrock.redacted_reasoning' as const, data };
  if (!ProviderReplayStateSchema.safeParse(state).success) bad(path, 'invalid Bedrock redacted reasoning data');
  return state;
}

export function chatReasoningDetailItems(value: unknown, path: string, assistantMessageId: string): readonly ReasoningInput[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (!value.some((entry) => isRecord(entry) && Object.hasOwn(entry, 'tokedex'))) return undefined;
  const items: ReasoningInput[] = [];
  let origin: ReasoningOrigin | undefined;
  let open: { id: string; summary: string[]; content: string[]; origin: ReasoningOrigin } | undefined;
  const closeOpen = () => {
    if (open !== undefined) bad(path, `reasoning ${open.id} has no encrypted entry`);
  };
  value.forEach((raw, index) => {
    const at = `${path}[${index}]`;
    if (!isRecord(raw)) bad(at, 'expected an object');
    const unknown = Object.keys(raw).find((key) => !DETAIL_KEYS.has(key));
    if (unknown !== undefined) bad(`${at}.${unknown}`, 'unsupported reasoning detail field');
    const rawTag = raw['tokedex'];
    const entryOrigin = isRecord(rawTag) ? parseReasoningOrigin({ provider: rawTag['provider'], continuationDomain: rawTag['continuation_domain'], model: rawTag['model'] }) : undefined;
    if (entryOrigin === undefined || Object.keys(rawTag as object).length !== 3) bad(`${at}.tokedex`, 'invalid router reasoning origin');
    origin ??= entryOrigin;
    if (origin.provider !== entryOrigin.provider || origin.continuationDomain !== entryOrigin.continuationDomain || origin.model !== entryOrigin.model) {
      bad(`${at}.tokedex`, 'reasoning details name more than one origin');
    }
    if (raw['index'] !== undefined && (typeof raw['index'] !== 'number' || !Number.isInteger(raw['index']) || raw['index'] < 0)) bad(`${at}.index`, 'expected a non-negative integer');
    const type = raw['type'];
    const format = raw['format'];
    if (format === OPENAI_FORMAT) {
      const id = text(raw, 'id', at, true);
      if (open !== undefined && open.id !== id) closeOpen();
      open ??= { id, summary: [], content: [], origin: entryOrigin };
      if (type === 'reasoning.summary') open.summary.push(text(raw, 'summary', at));
      else if (type === 'reasoning.text' && raw['signature'] === undefined) open.content.push(text(raw, 'text', at));
      else if (type === 'reasoning.encrypted') {
        const encryptedContent = text(raw, 'data', at, true);
        items.push(withReasoningOrigin({
          type: 'reasoning', id, assistantMessageId,
          content: open.content.map((part) => ({ type: 'reasoning_text' as const, text: part })),
          summary: open.summary.map((part) => ({ type: 'summary_text' as const, text: part })),
          encryptedContent, providerState: [{ type: 'openai.reasoning', itemId: id, encryptedContent }],
        }, open.origin));
        open = undefined;
      } else bad(`${at}.type`, 'unsupported reasoning detail type for its format');
      return;
    }
    closeOpen();
    if (format !== ANTHROPIC_FORMAT && format !== BEDROCK_FORMAT) bad(`${at}.format`, 'unsupported reasoning detail format');
    if (raw['id'] !== undefined) bad(`${at}.id`, 'unsupported reasoning detail field');
    const bedrock = format === BEDROCK_FORMAT;
    if (type === 'reasoning.text') {
      const signature = text(raw, 'signature', at, true);
      items.push(withReasoningOrigin({
        type: 'reasoning', assistantMessageId, content: [{ type: 'reasoning_text', text: text(raw, 'text', at) }], summary: [],
        providerState: [bedrock ? { type: 'bedrock.reasoning', signature } : { type: 'anthropic.thinking', signature }],
      }, entryOrigin));
    } else if (type === 'reasoning.encrypted') {
      const data = text(raw, 'data', at, true);
      items.push(withReasoningOrigin({
        type: 'reasoning', assistantMessageId, content: [], summary: [],
        providerState: [bedrock ? bedrockRedacted(data, `${at}.data`) : { type: 'anthropic.redacted_thinking', data }],
      }, entryOrigin));
    } else bad(`${at}.type`, 'unsupported reasoning detail type for its format');
  });
  closeOpen();
  return items;
}
