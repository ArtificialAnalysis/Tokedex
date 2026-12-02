import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  modelToggleChanges,
  modelToggleKey,
  modelToggleSummary,
  stageModelToggle,
  type ModelToggleDrafts,
  type ModelToggleTarget,
} from './model-toggle-drafts.js';

const reviewed: ModelToggleTarget = { kind: 'group', id: 'sample-group', enabled: true, listed: true, listedOnEnable: true };
const empty: ModelToggleDrafts = new Map();

test('checkbox changes stage instantly, count rows once, and disappear when both values return to saved settings', () => {
  const unlisted = stageModelToggle(empty, reviewed, 'listed', false);
  assert.equal(empty.size, 0, 'staging never mutates the saved draft map');
  assert.equal(unlisted.size, 1);
  assert.deepEqual(modelToggleChanges(unlisted), [{ kind: 'group', id: 'sample-group', listed: false, expected: { enabled: true, listed: true } }]);
  const disabled = stageModelToggle(unlisted, reviewed, 'enabled', false);
  assert.equal(disabled.size, 1, 'Enabled and Listed belong to the same changed row');
  assert.equal(disabled.get(modelToggleKey('group', reviewed.id))?.listed, false);
  assert.equal(stageModelToggle(disabled, reviewed, 'listed', true), disabled, 'a disabled row cannot become listed');
  const enabled = stageModelToggle(disabled, reviewed, 'enabled', true);
  assert.equal(enabled.get(modelToggleKey('group', reviewed.id))?.listed, false, 'a deliberate listing choice survives a temporary disable');
  assert.equal(stageModelToggle(enabled, reviewed, 'listed', true).size, 0);
});


test('enabling reviewed rows lists by default and sends an explicit override when the user chooses unlisted', () => {
  for (const kind of ['group', 'modelGroup'] as const) {
    const target = { ...reviewed, kind, enabled: false, listed: false };
    const enabled = stageModelToggle(empty, target, 'enabled', true);
    assert.equal(enabled.get(modelToggleKey(kind, target.id))?.listed, true);
    assert.deepEqual(modelToggleChanges(enabled), [{ kind, id: target.id, enabled: true, expected: { enabled: false, listed: false } }]);
    const unlisted = stageModelToggle(enabled, target, 'listed', false);
    assert.deepEqual(modelToggleChanges(unlisted), [{ kind, id: target.id, enabled: true, listed: false, expected: { enabled: false, listed: false } }]);
    assert.equal(stageModelToggle(unlisted, target, 'enabled', false).size, 0);
  }
});

test('operator ModelGroups preserve their saved latent listing when enabled', () => {
  for (const listedOnEnable of [true, false]) {
    const target: ModelToggleTarget = { kind: 'modelGroup', id: 'sample-operator', enabled: false, listed: false, listedOnEnable };
    const enabled = stageModelToggle(empty, target, 'enabled', true);
    assert.equal(enabled.get(modelToggleKey(target.kind, target.id))?.listed, listedOnEnable);
    assert.deepEqual(modelToggleChanges(enabled), [{ kind: 'modelGroup', id: target.id, enabled: true, expected: { enabled: false, listed: false } }]);
    const changed = stageModelToggle(enabled, target, 'listed', !listedOnEnable);
    assert.deepEqual(modelToggleChanges(changed), [{ kind: 'modelGroup', id: target.id, enabled: true, listed: !listedOnEnable, expected: { enabled: false, listed: false } }]);
  }
});



test('change summaries name every direct alias and routing dependency without promising provider health', () => {
  const dialect = 'fixture.chat';
  const drafts = stageModelToggle(empty, reviewed, 'enabled', false);
  const summary = modelToggleSummary(drafts, {
    groups: [], modelGroupInventory: [],
    addresses: {
      sources: [{ groupId: reviewed.id, publicModelId: 'source-model', clientDialectId: dialect, enabled: true, listed: true }],
      sourceEdits: {}, entries: {}, problems: [], serving: { memberOnly: [], unaddressed: [] },
      addresses: ['first-alias', 'second-alias'].map((address) => ({ address, clientDialectId: dialect,
        groupId: reviewed.id, sourceGroupId: reviewed.id, reviewedHolder: null, origin: 'added' as const })),
      modelGroups: [],
      modelGroupBodies: { 'fallback-route': { strategy: { operator: 'example-strategy' },
        members: [{ sourceGroupIds: { [dialect]: reviewed.id } }], maxRequestNativeAttempts: 1,
        fallbackEligibleFailureClasses: [], enabled: true, listed: true } },
    },
  });
  assert.equal(summary.length, 1);
  assert.match(summary[0]!, /source-model \(fixture.chat\)/);
  assert.match(summary[0]!, /Accept requests: on → off; Show in model list: on → off/);
  assert.match(summary[0]!, /Model IDs: first-alias, second-alias/);
  assert.match(summary[0]!, /Used by routing: fallback-route/);
  assert.doesNotMatch(summary[0]!, /healthy|ready|available/i);
});

test('router summaries identify aliases per API and discovery-only changes', () => {
  const target: ModelToggleTarget = { ...reviewed, kind: 'modelGroup' };
  const drafts = stageModelToggle(empty, target, 'listed', false);
  const summary = modelToggleSummary(drafts, {
    groups: [], modelGroupInventory: [],
    addresses: { sources: [], sourceEdits: {}, entries: {}, addresses: [], problems: [],
      serving: { memberOnly: [], unaddressed: [] }, modelGroupBodies: {},
      modelGroups: [{ modelGroupId: target.id, origin: 'operator', enabled: true, listed: true,
        addresses: [{ address: 'team-chat', clientDialectId: 'fixture.chat' }, { address: 'team-chat', clientDialectId: 'fixture.messages' }] }],
    },
  });
  assert.match(summary[0]!, /Router sample-group — Show in model list: on → off/);
  assert.match(summary[0]!, /team-chat \(fixture.chat\), team-chat \(fixture.messages\)/);
  assert.doesNotMatch(summary[0]!, /Accept requests/);
});

test('read-only inventory summaries distinguish a callable model from member-only sources', () => {
  const drafts = stageModelToggle(empty, reviewed, 'enabled', false);
  for (const addressable of [true, false]) {
    const summary = modelToggleSummary(drafts, { addresses: null, modelGroupInventory: [], groups: [{
      groupId: reviewed.id, publicModelId: 'sample-model', clientDialectId: 'fixture.chat',
      enabled: true, listed: true, addressable,
    }] });
    assert.match(summary[0]!, addressable ? /Model IDs: sample-model/ : /No direct public model ID/);
  }
});
