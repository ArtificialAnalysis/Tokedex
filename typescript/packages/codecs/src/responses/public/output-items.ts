import { type OutputItem, FidelityError, isRouterReasoningId } from '@tokedex/core/ir';
import { computerScreenshot, mergeExtension } from '../wire-common.js';
import { outputPartToWire, inputPartToWire } from './content-parts.js';
import { publicOpaqueEncryptedContent, envelopedEncryptedContent, unsignedThinkingEnvelope, NO_REPLAY_STATE_MARKER } from './encrypted-content.js';
import { toolToWire } from './tools.js';
import { mapKnownKeysToWire } from './wire-values.js';
import { CANONICAL_TO_WIRE_KEYS } from './wire-keys.js';
import { callerToWire } from '../../shared/tool-caller.js';

/** Request facts the Responses egress needs beyond the canonical result. */
export interface ResponsesEgressOptions {
  /** The request's include named reasoning.encrypted_content. */
  readonly encryptedReasoningRequested?: boolean;
  readonly providerDialectId?: string;
}

export function outputItemToWire(item: OutputItem, path: string, options: ResponsesEgressOptions = {}): unknown {
  if (item.type === 'opaque') {
    if (item.dialect !== 'openai.responses') throw new FidelityError([{ path, feature: item.dialect, fidelity: 'unsupported' }]);
    const wire = item.data as Record<string, unknown>;
    return { ...wire, type: item.nativeType, id: item.id };
  }
  const status = 'status' in item && item.status !== undefined ? { status: item.status } : {};
  if (item.type === 'message') return mergeExtension({
    type: item.type,
    id: item.id,
    role: item.role,
    ...status,
    content: typeof item.content === 'string' ? item.content : item.content.map((part, index) => outputPartToWire(part, `${path}.content[${index}]`)),
    ...(item.phase !== undefined ? { phase: item.phase } : {}),
    ...(item.name !== undefined ? { name: item.name } : {}),
  }, item, path);
  if (item.type === 'reasoning') {
    const state = item.providerState?.[0];
    if (item.providerState !== undefined && item.providerState.length !== 1) throw new FidelityError([{ path: `${path}.providerState`, feature: 'provider replay state cardinality', fidelity: 'unsupported' }]);
    if (state?.type === 'xai.reasoning' && item.encryptedContent != null) throw new FidelityError([{ path: `${path}.encryptedContent`, feature: 'xAI reasoning with unenveloped encrypted content', fidelity: 'unsupported' }]);
    if (state?.type === 'openai.reasoning' && state.itemId !== item.id) throw new FidelityError([{ path: `${path}.providerState`, feature: 'reasoning item ID mismatch', fidelity: 'unsupported' }]);
    if (state?.type === 'openai.reasoning' && state.encryptedContent !== undefined && item.encryptedContent != null && state.encryptedContent !== item.encryptedContent) {
      throw new FidelityError([{ path: `${path}.providerState`, feature: 'reasoning encrypted content mismatch', fidelity: 'unsupported' }]);
    }
    const opaque = item.encryptedContent ?? (state?.type === 'openai.reasoning' ? state.encryptedContent : undefined);
    const stateless = options.encryptedReasoningRequested === true && state === undefined && item.encryptedContent == null && isRouterReasoningId(item.id);
    const unsigned = stateless && options.providerDialectId === 'anthropic.messages' && item.summary.length === 0
      && item.content.length === 1 && item.content[0]!.text !== '' && item.content[0]!.providerState === undefined;
    const encryptedContent = typeof opaque === 'string' ? publicOpaqueEncryptedContent(opaque)
      : opaque ?? (state !== undefined && state.type !== 'openai.reasoning' ? envelopedEncryptedContent(state)
        : unsigned ? unsignedThinkingEnvelope(item.id, item.content[0]!.text)
        : stateless ? NO_REPLAY_STATE_MARKER : undefined);
    const summary = item.summary.length > 0
      ? item.summary
      : state?.type === 'anthropic.thinking' || state?.type === 'minimax.thinking'
        ? item.content.map((part) => ({ type: 'summary_text' as const, text: part.text }))
        : item.summary;
    return mergeExtension({
      type: item.type,
      id: item.id,
      ...status,
      content: item.content.map((part, index) => outputPartToWire(part, `${path}.content[${index}]`)),
      summary: summary.map((part) => ({ type: 'summary_text', text: part.text })),
      ...(encryptedContent !== undefined && encryptedContent !== null ? { encrypted_content: encryptedContent } : {}),
    }, item, path);
  }
  if (item.type === 'function_call') {
    const state = item.providerState?.[0];
    if (item.providerState !== undefined && (item.providerState.length !== 1 || state?.type !== 'google.thought_signature' || state.signature.length === 0)) {
      throw new FidelityError([{ path: `${path}.providerState`, feature: state?.type ?? 'provider replay state cardinality', fidelity: 'unsupported' }]);
    }
    return mergeExtension({
      type: item.type,
      id: item.id,
      ...status,
      call_id: item.callId,
      name: item.name,
      arguments: item.arguments,
      ...(item.namespace !== undefined ? { namespace: item.namespace } : {}),
      ...callerToWire(item),
      ...(state === undefined ? {} : { extra_content: { google: { thought_signature: state.signature } } }),
    }, item, path);
  }
  if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') return mergeExtension({
    type: item.type,
    id: item.id,
    ...status,
    call_id: item.callId,
    output: typeof item.output === 'string' ? item.output : item.output.map((part, index) => inputPartToWire(part, `${path}.output[${index}]`)),
    ...('isError' in item && item.isError !== undefined ? { is_error: item.isError } : {}),
    ...('name' in item && item.name !== undefined ? { name: item.name } : {}),
    ...('namespace' in item && item.namespace !== undefined ? { namespace: item.namespace } : {}),
    ...callerToWire(item),
    ...(item.createdBy !== undefined ? { created_by: item.createdBy } : {}),
  }, item, path);
  if (item.type === 'custom_tool_call') return mergeExtension({
    type: item.type,
    id: item.id,
    ...status,
    call_id: item.callId,
    name: item.name,
    input: item.input,
    ...(item.namespace !== undefined ? { namespace: item.namespace } : {}),
    ...callerToWire(item),
  }, item, path);
  if (item.type === 'additional_tools') return mergeExtension({
    type: item.type,
    id: item.id,
    role: item.role,
    ...status,
    tools: item.tools.map((entry, index) => toolToWire(entry, `${path}.tools[${index}]`)),
  }, item, path);
  if (item.type === 'compaction') return mergeExtension({ type: item.type, id: item.id, ...status, encrypted_content: item.encryptedContent, ...(item.createdBy !== undefined ? { created_by: item.createdBy } : {}) }, item, path);
  if (item.type === 'context_compaction') return mergeExtension({ type: item.type, id: item.id, ...status, ...(item.encryptedContent !== undefined ? { encrypted_content: item.encryptedContent } : {}) }, item, path);
  const internal = item as unknown as Record<string, unknown>;
  const {
    assistantMessageId: _assistantMessageId,
    idSource: _idSource,
    extensions: _extensions,
    providerState: replayState,
    ...rest
  } = internal;
  if (replayState !== undefined) throw new FidelityError([{ path: `${path}.providerState`, feature: 'provider replay state', fidelity: 'unsupported' }]);
  if (item.type === 'tool_search_output') {
    const { tools: _tools, ...fields } = rest;
    return mergeExtension({
      ...mapKnownKeysToWire(fields, CANONICAL_TO_WIRE_KEYS),
      tools: item.tools.map((entry, index) => toolToWire(entry, `${path}.tools[${index}]`)),
    }, item, path);
  }
  return mergeExtension({
    ...mapKnownKeysToWire(rest, CANONICAL_TO_WIRE_KEYS),
    ...callerToWire(item),
    ...(item.type === 'computer_call_output' ? { output: computerScreenshot(item.output.source) } : {}),
  }, item, path);
}
