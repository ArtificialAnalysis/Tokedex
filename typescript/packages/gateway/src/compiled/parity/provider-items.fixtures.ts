// Every kind of item a Responses answer may hold, each member filled in as the
// provider spells it. The canonical item schema says what the members are, so
// a member added there is sent here too.
import { OutputItemSchema } from '@tokedex/core/ir';
import { z } from 'zod';

import { isMembers, list, members, type Json, type Members } from './provider-answers.fixtures.js';

/** Members Tokedex adds to an item, which no provider sends. */
const OURS = ['argumentsMalformed', 'assistantMessageId', 'callIdSource', 'extensions', 'idSource', 'promptCacheBreakpoint', 'providerState'];
/** Items the other answers cover: text, reasoning, and items Tokedex has no type for. */
const ELSEWHERE = ['message', 'reasoning', 'opaque'];
/** Members whose canonical shape is not the provider's. */
const SENT_AS: Readonly<Record<string, Members>> = {
  computer_call_output: { output: { type: 'computer_screenshot', file_id: 'file_1' } },
};
/** What only the provider or the caller defines comes back in its own spelling, whichever that is. */
const OPAQUE: Members = { type: 'search', query: 'ready', call_id: [{ file_id: 'file_1', fileId: 'file_2' }], serverLabel: { timeout_ms: null }, extensions: { status: 'new' } };

const spelled = (name: string): string => name.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);

function filled(schema: Members, name: string, root: Members, empty: boolean): Json {
  const { const: only, enum: choices } = schema;
  const type = Array.isArray(schema['type']) ? list(schema['type']).find((kind) => kind !== 'null') : schema['type'];
  if (typeof schema['$ref'] === 'string') return filled(members(schema['$ref'].split('/').slice(1).reduce<Json>((at, key) => members(at)[key]!, root)), name, root, empty);
  if (only !== undefined) return only;
  if (choices !== undefined) return list(choices).includes('completed') ? 'completed' : list(choices)[0]!;
  const all = list(schema['anyOf'] ?? schema['oneOf']).map(members);
  const options = all.filter((option) => option['type'] !== 'null');
  if (empty && options.length < all.length) return null;
  if (options.length > 0) return filled(options[0]!, name, root, empty);
  if (type === 'array') return [filled(members(schema['items']), name, root, empty)];
  if (isMembers(schema['properties'])) return object(schema, root, empty);
  if (type === 'boolean') return true;
  if (type === 'number' || type === 'integer') return 7;
  if (type === 'string') return name === 'name' ? 'lookup' : name === 'arguments' ? '{}' : `${spelled(name)}_1`;
  return OPAQUE;
}

const object = (schema: Members, root: Members, empty: boolean): Members => Object.fromEntries(Object.entries(members(schema['properties']))
  .flatMap(([name, member]) => (OURS.includes(name) ? [] : [[spelled(name), filled(members(member), name, root, empty)]])));

const schema = JSON.parse(JSON.stringify(z.toJSONSchema(OutputItemSchema, { unrepresentable: 'any' }))) as Members;
const variants = (value: Members): readonly Members[] => (value['oneOf'] === undefined ? [value] : list(value['oneOf']).map(members).flatMap(variants));
/** Each kind of item, first with every member filled in, then with null in each member that may hold it. */
export const EVERY_ITEM: readonly Members[] = [false, true].flatMap((empty) => variants(schema).map((variant) => object(variant, schema, empty)))
  .filter((item) => !ELSEWHERE.includes(String(item['type'])))
  .map((item, position) => {
    const sent = { ...item, ...SENT_AS[String(item['type'])], id: `item_${position}` };
    return typeof item['call_id'] === 'string' ? { ...sent, call_id: `call_${position}` } : sent;
  });

/** What a hosted call says of itself before the provider has settled what it does. */
const FIRST = ['type', 'id', 'call_id', 'name', 'server_label', 'execution'];
const HOSTED = /^(?!function|custom).*_call$|^(?:program|mcp_list_tools|mcp_approval_request)$/u;
export const opening = (item: Members): Members => ({
  ...(HOSTED.test(String(item['type'])) ? Object.fromEntries(Object.entries(item).filter(([name]) => FIRST.includes(name))) : item),
  ...(item['status'] === undefined ? {} : { status: 'in_progress' }),
});
