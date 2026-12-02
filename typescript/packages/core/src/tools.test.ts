import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import * as z from 'zod';

import { tool } from './tools.js';

describe('tool()', () => {
  it('creates a ToolDef carrying name, description, and the source Zod schema', () => {
    const schema = z.object({ city: z.string() });
    const t = tool({
      name: 'get_weather',
      description: 'Get current weather for a city.',
      parameters: schema,
    });
    assert.equal(t.name, 'get_weather');
    assert.equal(t.description, 'Get current weather for a city.');
    assert.equal(t.parameters, schema);
  });

  it('reports strictCompatible: true for a closed object schema', () => {
    const t = tool({
      name: 'x',
      description: 'x',
      parameters: z.object({ a: z.string(), b: z.number() }),
    });
    assert.equal(t.strictCompatible, true);
    assert.deepEqual(t.jsonSchema, {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'number' } },
      required: ['a', 'b'],
      additionalProperties: false,
    });
  });


  it('preserves the execute callback when supplied', async () => {
    const t = tool({
      name: 'echo',
      description: 'echo input',
      parameters: z.object({ value: z.string() }),
      execute: async ({ value }) => value.toUpperCase(),
    });
    assert.ok(t.execute !== undefined);
    const result = await t.execute({ value: 'hi' });
    assert.equal(result, 'HI');
  });

});
