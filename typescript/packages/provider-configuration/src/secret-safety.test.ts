import assert from 'node:assert/strict';
import { test } from 'vitest';

import { assertSecretFreeArtifact, type JsonValue } from './index.js';

// Shapes a scan refuses, spelled so that no real credential matches them.
const TOKEN = `sk-${'x'.repeat(24)}`;
const OPAQUE = 'Ab1-'.repeat(10);

test('a secret is refused with its own path, however often its string or key appeared before', () => {
  const refused: readonly (readonly [value: JsonValue, message: string])[] = [
    [TOKEN, 'Secret-like value rejected at $'],
    [{ groups: [{ note: 'clean' }, { note: 'clean', list: ['clean', TOKEN] }] }, 'Secret-like value rejected at $.groups[1].list[1]'],
    [[{ name: 'clean' }, { name: 'clean' }, { name: { apiKey: 'clean' } }], 'Secret-bearing key rejected at $[2].name.apiKey'],
    [{ a: { 'Access-Token': null } }, 'Secret-bearing key rejected at $.a.Access-Token'],
    // The first in document order is the one named.
    [{ first: [TOKEN], password: 'clean', last: TOKEN }, 'Secret-like value rejected at $.first[0]'],
    [{ password: TOKEN }, 'Secret-bearing key rejected at $.password'],
  ];
  for (const [value, message] of refused) assert.throws(() => assertSecretFreeArtifact(value), { name: 'Error', message });
  assert.throws(() => assertSecretFreeArtifact({ note: TOKEN }, 'evidence.body'), { message: 'Secret-like value rejected at evidence.body.note' });
});

test('an opaque string is judged by where it stands, not by where the scan met it first', () => {
  assertSecretFreeArtifact({ sourceId: OPAQUE, modelIds: [OPAQUE, [OPAQUE]], baseUrl: OPAQUE });
  assert.throws(() => assertSecretFreeArtifact({ sourceId: OPAQUE, note: OPAQUE }), { message: 'Secret-like value rejected at $.note' });
  assert.throws(() => assertSecretFreeArtifact({ sourceId: { note: OPAQUE } }), { message: 'Secret-like value rejected at $.sourceId.note' });
  assert.throws(() => assertSecretFreeArtifact({ sourceId: TOKEN }), { message: 'Secret-like value rejected at $.sourceId' });
});

test('one scan carries nothing to the next', () => {
  assertSecretFreeArtifact({ sourceId: OPAQUE });
  assert.throws(() => assertSecretFreeArtifact([OPAQUE]), { message: 'Secret-like value rejected at $[0]' });
  assertSecretFreeArtifact({ sourceId: OPAQUE });
});
