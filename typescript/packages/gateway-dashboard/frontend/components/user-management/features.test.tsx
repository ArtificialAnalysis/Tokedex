import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { agentSetup, agentSetupModels } from '../../../src/agent-configs.js';
import { parseCatalogueModels, parseKeySetupEfforts, withKeySetupEfforts } from '../../../src/user-management/shared.js';
import { catalogueForKey, type CatalogueRead, type CatalogueState } from './features.js';

describe('a key\'s catalogue while another key\'s read is the latest', () => {
  const model = 'fixture/fixed-max';
  const dialect = 'openai.responses';
  // One member fixed at max narrows the shared efforts to max.
  const rows = parseCatalogueModels({ data: [{ object: 'catalogue_model', id: model, kind: 'group', clientDialects: [dialect], clientProfiles: { [dialect]: {
    providerDialectIds: [dialect], reasoningModes: [], fidelityModes: ['best_effort'], toolNamespaceModes: ['best_effort'],
    reasoningEfforts: ['low', 'high', 'max'], sharedReasoningEfforts: ['max'],
  } } }] });
  const keyRead = (keyId: string, setupReasoningEfforts?: readonly string[]): CatalogueRead => ({ keyId, state: { status: 'loaded', rows: withKeySetupEfforts(rows, parseKeySetupEfforts({ object: 'list',
    data: setupReasoningEfforts === undefined ? [] : [{ object: 'setup_efforts', id: model, clientDialect: dialect, setupReasoningEfforts }] })) } });
  /** The Codex config the key's Connect tab copies. */
  const copied = (state: CatalogueState) => {
    assert.equal(state.status, 'loaded');
    const catalogue = state.status === 'loaded' ? state.rows : [];
    const setup = agentSetup('codex', { origin: 'http://gateway.test', models: agentSetupModels('codex', catalogue, [model]), token: null, allowedModels: [model], catalogue });
    return /model_reasoning_effort = "([a-z]+)"/u.exec(setup.methods.find((method) => method.kind === 'config')!.text)?.[1];
  };

  it('copies the common pick for a new key until its own read settles, then its own', () => {
    const wide = keyRead('key-wide', ['low', 'high', 'max']);
    assert.equal(copied(catalogueForKey(wide, 'key-wide')), 'high');
    // The Connect tab moves to a key confined to the member fixed at max; its read is still pending.
    assert.equal(copied(catalogueForKey(wide, 'key-confined')), 'max');
    assert.equal(copied(catalogueForKey(keyRead('key-confined'), 'key-confined')), 'max');
    // And to another wide key: its own read, once settled, restores its alternative.
    assert.equal(copied(catalogueForKey(keyRead('key-confined'), 'key-other')), 'max');
    assert.equal(copied(catalogueForKey(keyRead('key-other', ['low', 'high', 'max']), 'key-other')), 'high');
    assert.deepEqual(catalogueForKey({ keyId: 'key-wide', state: { status: 'loading' } }, 'key-confined'), { status: 'loading' });
  });
});
