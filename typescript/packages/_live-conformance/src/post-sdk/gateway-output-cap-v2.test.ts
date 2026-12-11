import assert from 'node:assert/strict';
import { test } from 'vitest';
import { POST_SDK_GATEWAY_CELLS_V2 } from './cohort-v2.js';
import { assertGatewayCellNativeOutputCapV2, publicRequestForGatewayCellV2 } from './gateway-cell-fixtures-v2.js';

test('native output caps reject absent, conflicting or changed values for each protocol', async () => {
  // Cap validation branches on the native protocol; stream mode adds no cap rule.
  for (const cell of POST_SDK_GATEWAY_CELLS_V2.filter((cell) => !cell.stream)) {
    // A request in the provider's dialect stands in for the gateway's upstream request.
    const publicRequest = publicRequestForGatewayCellV2({ model: cell.model, providerDialectId: cell.providerDialectId, stream: cell.stream }, 'synthetic-gateway-key');
    const body = JSON.parse(publicRequest.body) as Record<string, unknown>;
    const request = (value: unknown) => new Request(`https://synthetic.invalid${publicRequest.path}`, { method: 'POST', body: JSON.stringify(value) });
    await assertGatewayCellNativeOutputCapV2(cell, request(body));
    const key = cell.providerDialectId === 'google.generate-content' ? 'generationConfig' : cell.providerDialectId === 'anthropic.messages' ? 'max_tokens' : 'max_output_tokens';
    for (const value of [undefined, 0, 32, 4097, 1.5, '4096']) {
      const changed = structuredClone(body);
      const holder = key === 'generationConfig' ? changed[key] as Record<string, unknown> : changed;
      const field = key === 'generationConfig' ? 'maxOutputTokens' : key;
      if (value === undefined) delete holder[field]; else holder[field] = value;
      await assert.rejects(assertGatewayCellNativeOutputCapV2(cell, request(changed)));
    }
    const conflicting = { ...body, [key === 'max_tokens' ? 'max_output_tokens' : 'max_tokens']: 32 };
    await assert.rejects(assertGatewayCellNativeOutputCapV2(cell, request(conflicting)));
  }
});

test('native Chat output caps follow provider host conventions without model inference', async () => {
  for (const [providerId, key] of [['stepfun', 'max_tokens'], ['openai', 'max_completion_tokens']] as const) {
    for (const stream of [false, true]) {
      const cell = { model: 'synthetic-model', providerId, providerDialectId: 'openai.chat-completions' as const, stream };
      const request = (body: unknown) => new Request('https://synthetic.invalid/chat/completions', { method: 'POST', body: JSON.stringify(body) });
      await assertGatewayCellNativeOutputCapV2(cell, request({ [key]: 4096 }));
      const other = key === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens';
      for (const body of [{}, { [other]: 4096 }, { [key]: 32 }, { [key]: 4096, [other]: 4096 }]) {
        await assert.rejects(assertGatewayCellNativeOutputCapV2(cell, request(body)));
      }
    }
  }
});
