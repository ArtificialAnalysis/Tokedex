import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'vitest';
import Ajv from '../../typescript/integration/endpoint/node_modules/ajv/dist/2020.js';

test('Responses input content defaults do not weaken generated output contracts', async () => {
  const schema = JSON.parse(await readFile(new URL('../../conformance/native-wire.v1.json', import.meta.url), 'utf8'));
  const ajv = new Ajv({ strict: false });
  ajv.addSchema(schema);
  const input = ajv.getSchema(`${schema.$id}#/$defs/ResponseRequest`);
  const output = ajv.getSchema(`${schema.$id}#/$defs/ResponseObject`);
  const message = { type: 'message', id: 'fixture-message', role: 'assistant', status: 'completed' };
  const response = { id: 'fixture-response', object: 'response', created_at: 1, model: 'fixture', status: 'completed' };
  for (const content of [undefined, null, []]) {
    const fields = content === undefined ? {} : { content };
    assert.equal(input({ model: 'fixture', input: [{ role: 'user', ...fields }] }), true);
    assert.equal(output({ ...response, output: [{ ...message, ...fields }] }), Array.isArray(content));
  }
  assert.equal(input({ model: 'fixture', input: [{ role: 'user', content: false }] }), false,
    'authoring types retain the intended wire vocabulary even where ingress has permissive defaults');
});
