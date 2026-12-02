import { readFileSync } from 'node:fs';

const CLAUDE_CODE = JSON.parse(
  readFileSync(new URL('../../../../../conformance/fixtures/claude_code_adaptive_request.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;

export const MESSAGES_SHAPES: Readonly<Record<string, Record<string, unknown>>> = {
  'adaptive-low': { thinking: { type: 'adaptive' }, output_config: { effort: 'low' } },
  adaptive: { thinking: { type: 'adaptive' } },
  'effort-high': { output_config: { effort: 'high' } },
  'enabled-2048': { thinking: { type: 'enabled', budget_tokens: 2048 } },
  disabled: { thinking: { type: 'disabled' } },
  plain: {},
  // Mid-conversation `system` turns, which legacy hoists.
  'trailing-system': {
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      { role: 'system', content: [{ type: 'text', text: 'Reminder.', cache_control: { type: 'ephemeral' } }] },
    ],
  },
  'system-between-turns': {
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] },
      { role: 'system', content: 'Mid.' },
      { role: 'user', content: [{ type: 'text', text: 'Again' }] },
    ],
  },
  'system-before-prefill': {
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      { role: 'system', content: [{ type: 'text', text: 'Mid.' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Pre' }] },
    ],
  },
  'system-before-tool-result': {
    tools: [{ name: 'lookup', input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} }] },
      { role: 'system', content: [{ type: 'text', text: 'Mid.' }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }, { type: 'text', text: 'Go on' }] },
    ],
  },
  'leading-system-message': {
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'Lead.' }] },
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
    ],
  },
  'consecutive-system': {
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      { role: 'system', content: [{ type: 'text', text: 'First.' }] },
      { role: 'system', content: [{ type: 'text', text: 'Second.', cache_control: { type: 'ephemeral' } }] },
    ],
  },
  'system-before-image-turn': {
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] },
      { role: 'system', content: [{ type: 'text', text: 'Mid.' }] },
      { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }, { type: 'text', text: 'Look' }] },
    ],
  },
  // Claude Code's first request to `aa/anthropic`, scrubbed.
  'claude-code': (() => {
    const { model: _model, stream: _stream, ...fields } = CLAUDE_CODE;
    return fields;
  })(),
};
