// Generated file; do not edit.
import type { AnthropicMessagesWire } from './messages-wire.js';

export const REVIEWED_ANTHROPIC_MAX_OUTPUT_TOKENS: ReadonlyMap<string, number> = new Map([
  ['claude-fable-5', 128000],
  ['claude-fable-5-1', 128000],
  ['claude-fable-5-2', 128000],
  ['claude-haiku-4-5-20251001', 64000],
  ['claude-haiku-5-5', 128000],
  ['claude-opus-4-5-20251101', 64000],
  ['claude-opus-4-6', 128000],
  ['claude-opus-4-7', 128000],
  ['claude-opus-4-8', 128000],
  ['claude-opus-5', 128000],
  ['claude-opus-5-5', 128000],
  ['claude-opus-5-6', 128000],
  ['claude-sonnet-4-6', 128000],
  ['claude-sonnet-5', 128000],
  ['claude-sonnet-5-5', 128000],
  ['claude-sonnet-5-6', 128000],
]);
export const REVIEWED_ANTHROPIC_MODEL_ALIASES: ReadonlyMap<string, string> = new Map([
  ['claude-haiku-4-5', 'claude-haiku-4-5-20251001'],
]);
export const REVIEWED_ANTHROPIC_MESSAGES_WIRE: ReadonlyMap<string, AnthropicMessagesWire> = new Map([
  ['claude-fable-5', { midConversationSystem: 'accepted', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'refused' }],
  ['claude-fable-5-1', { midConversationSystem: 'accepted', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'refused', toolChoice: 'refused' }],
  ['claude-fable-5-2', { midConversationSystem: 'accepted', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'refused', toolChoice: 'refused' }],
  ['claude-haiku-4-5-20251001', { midConversationSystem: 'absent', thinkingBlock: 'accepted', adaptiveThinking: 'absent', outputEffort: 'absent', disabledThinking: 'accepted' }],
  ['claude-haiku-5-5', { midConversationSystem: 'accepted', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'accepted' }],
  ['claude-opus-4-5-20251101', { midConversationSystem: 'absent', thinkingBlock: 'accepted', adaptiveThinking: 'absent', outputEffort: 'accepted', disabledThinking: 'accepted' }],
  ['claude-opus-4-6', { midConversationSystem: 'absent', thinkingBlock: 'accepted', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'accepted' }],
  ['claude-opus-4-7', { midConversationSystem: 'accepted', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'accepted' }],
  ['claude-opus-4-8', { midConversationSystem: 'accepted', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'refused' }],
  ['claude-opus-5', { midConversationSystem: 'accepted', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'accepted' }],
  ['claude-opus-5-5', { midConversationSystem: 'accepted', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'refused', toolChoice: 'refused' }],
  ['claude-opus-5-6', { midConversationSystem: 'accepted', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'refused', toolChoice: 'refused' }],
  ['claude-sonnet-4-6', { midConversationSystem: 'absent', thinkingBlock: 'accepted', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'accepted' }],
  ['claude-sonnet-5', { midConversationSystem: 'accepted', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'accepted' }],
  ['claude-sonnet-5-5', { midConversationSystem: 'accepted', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'refused', toolChoice: 'refused' }],
  ['claude-sonnet-5-6', { midConversationSystem: 'accepted', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'refused', toolChoice: 'refused' }],
]);
