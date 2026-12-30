import { type CanonicalResponseRequest, type InputItem, FidelityError } from '@tokedex/core/ir';
import { type OpenAiChatHostConventions, closedSchemaRefusal } from './host-conventions.js';
import { kimiToolCallIds, toolCall, CUSTOM_TOOL_INPUT } from './tools.js';
import {
  type InstructionHoist,
  withLeadingSystem,
  leadingInstructions,
  withToolCallFormat,
  withJsonToolCallFormat,
  plainText,
  textParts,
  joinedContent,
  withoutBlankText,
} from './instructions.js';
import { isInstruction, opensConversation } from '../../shared/instruction-order.js';
import { encryptedReasoningRequested, isChatReasoningEcho, chatReasoningReplay, hasSummaryText } from './reasoning-replay.js';
import { thinkingChunkAssistantMessage, assistantContent, appendContentChunk } from './assistant-messages.js';
import { type ToolAttachments, toolAttachmentContent, toolResult } from './tool-results.js';
import { stringContentRefusal, hostContent, inputContent } from './content-parts.js';
import { withoutBreakpointParts } from '../../shared/foreign-cache-breakpoint.js';
import { holdsOnlyAName } from '../../shared/message-name.js';
import { namesCaller } from '../../shared/tool-caller.js';
import type { ConversationPlaces } from '../../shared/conversation-details.js';
import { isAnthropicCitation } from '../../shared/anthropic-document.js';

export function encodeMessages(request: CanonicalResponseRequest, conventions: OpenAiChatHostConventions = {}): readonly unknown[] {
  const messages: Record<string, unknown>[] = [];
  const callIds = conventions.kimiToolCallIds === true ? kimiToolCallIds() : (items: readonly InputItem[]) => items;
  const hoist: InstructionHoist | undefined = conventions.systemMessages === 'leading-only' ? { started: false, leftover: [] } : undefined;
  const instructionsRole = hoist === undefined ? conventions.instructionsRole ?? 'developer' : 'system';
  if (typeof request.instructions === 'string' && request.instructions !== '') messages.push({ role: instructionsRole, content: request.instructions });
  else if (Array.isArray(request.instructions)) messages.push(...encodeItems(callIds(request.instructions as readonly InputItem[]), '$.instructions', conventions, encryptedReasoningRequested(request), hoist));
  if (typeof request.input === 'string') messages.push({ role: 'user', content: request.input });
  else if (Array.isArray(request.input)) messages.push(...encodeItems(callIds(request.input as readonly InputItem[]), '$.input', conventions, encryptedReasoningRequested(request), hoist));
  else throw new FidelityError([{ path: '$.input', feature: (request.input as { readonly type: string }).type, fidelity: 'unsupported', reason: 'Chat providers do not accept completion prompt structures' }]);
  if (conventions.omitBlankToolReasoning === true) {
    for (const message of messages) {
      const reasoning = message['reasoning_content'];
      if (Array.isArray(message['tool_calls']) && typeof reasoning === 'string' && /^[ \t\n\r]*$/u.test(reasoning)) delete message['reasoning_content'];
    }
  }
  const placed = hoist !== undefined ? withLeadingSystem(messages, hoist.leftover)
    : conventions.systemMessages === 'merge-leading' && leadingInstructions(messages) > 1 ? withLeadingSystem(messages, []) : messages;
  const takesCalls = (request.tools?.length ?? 0) > 0 && request.toolChoice !== 'none';
  const restated = takesCalls && conventions.toolCallFormatInstruction === true ? withToolCallFormat(placed, instructionsRole, conventions.unfencedToolCalls === true) : placed;
  const formatted = takesCalls && conventions.jsonToolCallFormatInstruction === true ? withJsonToolCallFormat(restated) : restated;
  const turns = conventions.singleCallTurns === true ? withSingleCallTurns(formatted) : formatted;
  if (conventions.toolMessageText !== true) return turns;
  return turns.map((message) => {
    const content = message['content'];
    if (message['role'] === 'assistant' && content === null && Array.isArray(message['tool_calls'])) return { ...message, content: '' };
    if ((request.tools?.length ?? 0) > 0 && Array.isArray(content) && content.length > 1) return { ...message, content: plainText(content) };
    return message;
  });
}

/** Each turn of several calls as one assistant message a call, followed by that call's results. */
function withSingleCallTurns(messages: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const turns: Record<string, unknown>[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    const calls = (message['tool_calls'] ?? []) as readonly { readonly id: string }[];
    if (calls.length < 2) {
      turns.push(message);
      continue;
    }
    const results: Record<string, unknown>[] = [];
    while (messages[index + 1]?.['role'] === 'tool') results.push(messages[index += 1]!);
    calls.forEach((call, position) => turns.push(
      position === 0 ? { ...message, tool_calls: [call] } : { role: 'assistant', content: null, tool_calls: [call] },
      ...results.filter((result) => result['tool_call_id'] === call.id),
    ));
  }
  return turns;
}

/** What a Chat host has a place for in a conversation. A closed schema (Mistral's) has no refusal. */
export function chatPlaces(conventions: OpenAiChatHostConventions): ConversationPlaces {
  return { dialect: 'openai.chat', refusals: conventions.requestFields === undefined, customToolCalls: conventions.customToolsAsStringFunctions === true, citations: isAnthropicCitation };
}

/** A closed schema has no name field; an instruction merged into the leading system message has nowhere to keep one. */
export function omitsMessageName(item: Extract<InputItem, { readonly type: 'message' }>, conventions: OpenAiChatHostConventions): boolean {
  return conventions.requestFields !== undefined
    || (conventions.systemMessages === 'leading-only' && (item.role === 'system' || item.role === 'developer'));
}

function encodeItems(items: readonly InputItem[], basePath: string, conventions: OpenAiChatHostConventions, includeRequested: boolean, hoist?: InstructionHoist): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];
  const closedAssistantGroups = new Set<string>();
  let activeAssistant: { id: string; message: Record<string, unknown> } | undefined;
  const thinkingChunkReplay = conventions.reasoningReplayField === 'thinking-chunk';
  const closedSchema = conventions.requestFields;
  const flushAssistant = (): void => {
    if (activeAssistant === undefined) return;
    messages.push(thinkingChunkReplay ? thinkingChunkAssistantMessage(activeAssistant.message) : activeAssistant.message);
    closedAssistantGroups.add(activeAssistant.id);
    activeAssistant = undefined;
  };
  // One user message after a run of tool messages carries every call's
  // attachments, and takes in a user message that follows the run.
  const pendingAttachments: ToolAttachments[] = [];
  const flushAttachments = (following: readonly unknown[] = []): void => {
    if (pendingAttachments.length === 0) return;
    // A tool result's attachments go as content parts, which this host can't take.
    if (conventions.stringMessageContent === true) throw stringContentRefusal(pendingAttachments[0]?.parts[0]?.path ?? basePath);
    messages.push({ role: 'user', content: [...toolAttachmentContent(pendingAttachments, conventions), ...following] });
    pendingAttachments.length = 0;
  };
  // A later instruction waits for the next user turn. An assistant turn
  // first ends the turn before it, after any tool results.
  let started = hoist?.started ?? false;
  const hoisted: unknown[] = [];
  const placeBeforeAssistant = (): void => {
    if (hoisted.length === 0) return;
    if (pendingAttachments.length > 0) return flushAttachments(textParts(joinedContent(hoisted.splice(0))));
    const last = activeAssistant === undefined ? messages.at(-1) : undefined;
    if (last?.['role'] === 'user') last['content'] = joinedContent([last['content'], ...hoisted.splice(0)]);
    else if (last?.['role'] === 'tool') messages.push({ role: 'user', content: joinedContent(hoisted.splice(0)) });
  };
  const messageContent = (item: Extract<InputItem, { readonly type: 'message'; readonly role: 'user' | 'system' | 'developer' }>, path: string): unknown => {
    // A user turn keeps its parts; an instruction is a string unless a
    // breakpoint made it an array.
    const content = item.role === 'user' ? item.content : withoutBreakpointParts(item.content);
    const encoded = hostContent(inputContent(content, `${path}.content`, conventions), `${path}.content`, conventions);
    if (closedSchema !== undefined) {
      // A closed schema's system message (Mistral's) takes text chunks only.
      if (item.role !== 'user' && Array.isArray(encoded) && encoded.some((chunk) => (chunk as { readonly type?: unknown }).type !== 'text')) throw closedSchemaRefusal(closedSchema, `${path}.content`, 'non-text system content');
    }
    return encoded;
  };
  const assistant = (assistantMessageId: string, path: string): Record<string, unknown> => {
    if (activeAssistant?.id === assistantMessageId) return activeAssistant.message;
    flushAssistant();
    if (closedAssistantGroups.has(assistantMessageId)) throw new FidelityError([{ path: `${path}.assistantMessageId`, feature: 'split assistant message group', fidelity: 'unsupported' }]);
    const message: Record<string, unknown> = { role: 'assistant', content: null };
    activeAssistant = { id: assistantMessageId, message };
    return message;
  };
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item === undefined) continue;
    if (item.type === 'message' && holdsOnlyAName(item) && omitsMessageName(item, conventions)) continue;
    const path = `${basePath}[${index}]`;
    const toolOutput = item.type === 'function_call_output' || (item.type === 'custom_tool_call_output' && conventions.customToolsAsStringFunctions === true);
    if (hoist !== undefined) {
      if (item.type === 'message' && (item.role === 'system' || item.role === 'developer')) {
        if (started) {
          const content = withoutBlankText(messageContent(item, path));
          if (content !== undefined) hoisted.push(content);
          continue;
        }
      }
      started ||= opensConversation(item);
      if (!isInstruction(item) && !(item.type === 'message' && item.role === 'user') && item.type !== 'function_call_output' && item.type !== 'custom_tool_call_output') placeBeforeAssistant();
    }
    if (!toolOutput && pendingAttachments.length > 0) {
      if (item.type === 'message' && item.role === 'user' && (item.name === undefined || omitsMessageName(item, conventions))) {
        const content = inputContent(item.content, `${path}.content`, conventions);
        flushAttachments(textParts(joinedContent([...hoisted.splice(0), content])));
        continue;
      }
      flushAttachments();
    }
    if (item.type === 'message') {
      if (item.role === 'assistant') {
        const target = assistant(item.assistantMessageId, path);
        const decoded = assistantContent(item.content, `${path}.content`, conventions);
        if (closedSchema !== undefined && decoded.refusal !== undefined) throw closedSchemaRefusal(closedSchema, `${path}.content`, 'assistant refusal');
        if (thinkingChunkReplay) {
          if (decoded.content !== null) appendContentChunk(target, { type: 'text', text: decoded.content });
        } else if (decoded.content !== null) target['content'] = `${typeof target['content'] === 'string' ? target['content'] : ''}${decoded.content}`;
        if (decoded.refusal !== undefined) target['refusal'] = `${typeof target['refusal'] === 'string' ? target['refusal'] : ''}${decoded.refusal}`;
        if (item.name !== undefined && !omitsMessageName(item, conventions)) {
          if (target['name'] !== undefined && target['name'] !== item.name) throw new FidelityError([{ path: `${path}.name`, feature: 'conflicting assistant names in one group', fidelity: 'unsupported' }]);
          target['name'] = item.name;
          // A turn with neither text nor calls was sent as empty text.
          if (holdsOnlyAName(item) && !items.some((other) => other.type !== 'message' && 'assistantMessageId' in other && other.assistantMessageId === item.assistantMessageId)) target['content'] = '';
        }
      } else {
        flushAssistant();
        const encoded = messageContent(item, path);
        const role = item.role === 'developer' ? conventions.instructionsRole ?? 'developer' : item.role;
        messages.push({ role, content: item.role === 'user' && hoisted.length > 0 ? joinedContent([...hoisted.splice(0), encoded]) : encoded, ...(item.name !== undefined && !omitsMessageName(item, conventions) ? { name: item.name } : {}) });
      }
      continue;
    }
    if (item.type === 'reasoning') {
      if (isChatReasoningEcho(item) && conventions.replayReasoningContentEcho !== true) continue;
      const replay = conventions.plainReasoningEnvelope === true ? chatReasoningReplay(item, includeRequested) : undefined;
      if (replay === 'mismatch') throw new FidelityError([{ path: `${path}.encryptedContent`, feature: 'reasoning encrypted content mismatch', fidelity: 'unsupported' }]);
      if (replay === undefined && (hasSummaryText(item) || item.encryptedContent != null)) throw new FidelityError([{ path, feature: 'reasoning summary/encrypted content', fidelity: 'unsupported' }]);
      if (replay === undefined && (item.providerState !== undefined || item.content.some((part) => part.providerState !== undefined))) throw new FidelityError([{ path: `${path}.providerState`, feature: 'signed reasoning state', fidelity: 'unsupported' }]);
      const reasoning = replay?.text ?? item.content.map((part) => part.text).join('');
      // An empty or blank thinking chunk replays nothing: Mirror echoes a lone space.
      if (thinkingChunkReplay) {
        if (!/^[ \t\n\r]*$/u.test(reasoning)) appendContentChunk(assistant(item.assistantMessageId, path), { type: 'thinking', thinking: [{ type: 'text', text: reasoning }] });
        continue;
      }
      const target = assistant(item.assistantMessageId, path);
      const field = conventions.reasoningReplayField ?? 'reasoning_content';
      target[field] = `${typeof target[field] === 'string' ? target[field] : ''}${reasoning}`;
      continue;
    }
    if (item.type === 'function_call') {
      // A closed schema's tool call (Mistral's) has no field for a Gemini thought signature.
      if (item.namespace !== undefined || namesCaller(item) || item.providerState?.some((state) => closedSchema !== undefined || state.type !== 'google.thought_signature') === true) throw new FidelityError([{ path, feature: 'function call metadata/replay state', fidelity: 'unsupported' }]);
      const target = assistant(item.assistantMessageId, path);
      target['tool_calls'] = [...(Array.isArray(target['tool_calls']) ? target['tool_calls'] : []), toolCall(item)];
      continue;
    }
    if (item.type === 'custom_tool_call' && conventions.customToolsAsStringFunctions === true) {
      if (item.namespace !== undefined || namesCaller(item)) throw new FidelityError([{ path, feature: 'custom tool call metadata', fidelity: 'unsupported' }]);
      const target = assistant(item.assistantMessageId, path);
      target['tool_calls'] = [
        ...(Array.isArray(target['tool_calls']) ? target['tool_calls'] : []),
        { id: item.callId, type: 'function', function: { name: item.name, arguments: JSON.stringify({ [CUSTOM_TOOL_INPUT]: item.input }) } },
      ];
      continue;
    }
    if (item.type === 'custom_tool_call_output' && conventions.customToolsAsStringFunctions === true) {
      flushAssistant();
      if (namesCaller(item)) throw new FidelityError([{ path, feature: 'custom tool result metadata', fidelity: 'unsupported' }]);
      const result = toolResult(item.callId, item.output, `${path}.output`, false);
      messages.push({ role: 'tool', tool_call_id: item.callId, content: result.content });
      if (result.attachments !== undefined) pendingAttachments.push(result.attachments);
      continue;
    }
    if (item.type === 'function_call_output') {
      flushAssistant();
      if (item.namespace !== undefined || namesCaller(item)) throw new FidelityError([{ path, feature: 'tool result metadata', fidelity: 'unsupported' }]);
      const result = toolResult(item.callId, item.output, `${path}.output`, item.isError === true);
      messages.push({ role: 'tool', tool_call_id: item.callId, content: result.content });
      if (result.attachments !== undefined) pendingAttachments.push(result.attachments);
      continue;
    }
    flushAssistant();
    throw new FidelityError([{ path, feature: item.type, fidelity: 'unsupported', reason: 'Chat has no exact item representation' }]);
  }
  placeBeforeAssistant();
  flushAssistant();
  flushAttachments();
  if (hoist !== undefined) {
    hoist.started = started;
    hoist.leftover.push(...hoisted);
  }
  return messages;
}
