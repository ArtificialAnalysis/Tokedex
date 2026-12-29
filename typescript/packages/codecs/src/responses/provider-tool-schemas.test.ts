import { it } from 'vitest';
import assert from 'node:assert/strict';

import { decodeResponsesResponseObject } from './provider/decode-response.js';
import { OPENAI_RESPONSES_PROFILE } from './provider/profile.js';

it('keeps the property names of a function schema the provider returns in a tool list', () => {
  const parameters = { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false };
  const outputSchema = { type: 'object', properties: { shipped_at: { type: 'string' } } };
  const response = decodeResponsesResponseObject({
    id: 'resp_provider', object: 'response', model: 'gpt-5.6-luna', created_at: 1, status: 'completed',
    output: [{ id: 'tools_1', type: 'additional_tools', status: 'completed', tools: [{ type: 'function', name: 'get_order_status', parameters, output_schema: outputSchema }] }],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  }, { profile: OPENAI_RESPONSES_PROFILE, publicResponseIdFor: () => 'resp_public' });
  const [item] = response.output;
  assert.equal(item?.type, 'additional_tools');
  assert.deepEqual(item.tools[0], { type: 'function', name: 'get_order_status', parameters, outputSchema });
});
