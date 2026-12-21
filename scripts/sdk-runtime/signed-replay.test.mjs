import { singleWireOperation } from '../../typescript/packages/provider-configuration/dist/group-operations.js';
// The TypeScript SDK keeps a signed tool turn only until the earlier of the
// catalogue's replay retention and the store's TTL. It needs a mocked clock and
// a store that reports what it commits, so it is a TypeScript test rather than a
// parity corpus case. Moved from catalogue-routing.test.mjs, whose other cases
// are corpus families now.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, vi } from 'vitest';
import { validateCatalogueFile } from '../../typescript/packages/provider-configuration/dist/catalogue-file.js';
import { createInMemoryContinuationLeaseStore } from '../../typescript/packages/core/dist/ir/index.js';
import { createInMemoryResponseContinuationStore } from '../../typescript/packages/engine/dist/index.js';
import { Router } from '../../typescript/packages/sdk/dist/index.js';
import { cataloguePath, retainAuthorityClosure } from './authority.mjs';

const tools = ['alpha', 'beta'].map((name) => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }));

test('signed tool replay custody expires at the earlier catalogue or store deadline', async () => {
  const { compiled } = validateCatalogueFile(JSON.parse(await readFile(cataloguePath, 'utf8')));
  const deployments = new Map(compiled.deployments.map((row) => [row.deploymentId, row]));
  const group = compiled.deploymentGroups.find((g) => g.enabled && g.addressable !== false && g.clientDialectId === 'openai.chat-completions'
    && g.deploymentIds.length === 1 && deployments.get(g.deploymentIds[0]).enabled && !Object.keys(deployments.get(g.deploymentIds[0]).slots ?? {}).length
    && singleWireOperation(g).providerDialectId === 'google.generate-content' && singleWireOperation(g).replayRetentionMs > 0);
  assert.ok(group, 'a Chat Group over Gemini with signed replay retention');
  const authority = retainAuthorityClosure(compiled, [group.groupId]);
  const now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    for (const ttlMs of [singleWireOperation(group).replayRetentionMs / 2, singleWireOperation(group).replayRetentionMs * 2]) {
      const store = createInMemoryResponseContinuationStore();
      const expirations = [];
      const toolStore = { getPublicToolTurn: (key) => store.getPublicToolTurn(key), reservePublicToolTurn: async (input) => {
        const reservation = await store.reservePublicToolTurn(input);
        return { ...reservation, commit: async (record) => {
          expirations.push(record.expiresAt);
          return reservation.commit(record);
        } };
      } };
      const router = new Router({ authority, credentials: () => 'obvious-fixture-key',
        continuation: { ownerKey: 'fixture-owner', store, toolStore, leaseStore: createInMemoryContinuationLeaseStore(), ttlMs },
        fetch: async () => Response.json({ responseId: 'fixture-response', candidates: [{ index: 0, finishReason: 'STOP',
          content: { role: 'model', parts: [{ functionCall: { name: 'beta', args: {} }, thoughtSignature: 'U0lHTkVE' }] } }],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } }),
      });
      const reply = await router.chat.completions.create({ model: group.publicModelId, messages: [{ role: 'user', content: 'Hello' }], tools });
      assert.equal(reply.choices[0].message.tool_calls[0].function.name, 'beta');
      assert.deepEqual(expirations, [now + Math.min(singleWireOperation(group).replayRetentionMs, ttlMs)]);
    }
  } finally {
    vi.restoreAllMocks();
  }
});
