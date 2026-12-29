import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { CanonicalResponseRequest, JsonObject } from '@tokedex/core/ir';

import { analyzeAnthropicRequest } from './provider/analyze-request.js';

const schema = { type: 'object', properties: { key: { type: 'string' } }, additionalProperties: false } as const;
const PATH = '$.providerOptions.anthropic.outputConfig';

/** The settings of Claude's own options that are refused beside the request's effort and format. */
function refused(outputConfig: JsonObject, effort: 'low' | 'minimal' | 'none'): readonly string[] {
  const request: CanonicalResponseRequest = {
    model: 'fixture-model', input: 'Hi', maxOutputTokens: 64, reasoning: { effort },
    text: { format: { type: 'json_schema', name: 'answer', schema } }, providerOptions: { anthropic: { outputConfig } },
  };
  return analyzeAnthropicRequest(request, undefined, 'best_effort').issues.filter((issue) => issue.path.startsWith(PATH)).map((issue) => issue.path);
}

describe("an effort or a format in Claude's own options", () => {
  it('is refused when the request asks for another, which would replace it', () => {
    assert.deepEqual(refused({ format: { type: 'json_schema', schema: { type: 'string' } } }, 'low'), [`${PATH}.format`]);
    for (const effort of ['low', 'minimal'] as const) assert.deepEqual(refused({ effort: 'max' }, effort), [`${PATH}.effort`]);
  });

  it('is taken when it says the same, in any order, or when the request turns thinking off', () => {
    const { type, ...rest } = schema;
    for (const effort of ['low', 'minimal'] as const) assert.deepEqual(refused({ effort: 'low', format: { schema: { ...rest, type }, type: 'json_schema' } }, effort), []);
    assert.deepEqual(refused({ effort: 'max' }, 'none'), []);
  });
});
