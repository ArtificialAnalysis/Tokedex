import assert from 'node:assert/strict';
import { test } from 'vitest';
import { groupReleaseSlugs, releaseSlug } from './model-releases.js';

test('the inventory and preview use the same AA release, never a guessed address or a reviewed-only model', () => {
  const group = { groupId: 'direct', publicModelId: 'fixture/direct', canonicalModelId: 'aa-release:fixture-public' };
  const input = { deploymentGroups: [
    group,
    { ...group, groupId: 'alias', publicModelId: 'fixture/local' },
    { ...group, groupId: 'member', addressable: false },
    { ...group, groupId: 'reviewed', canonicalModelId: 'reviewed-release:fixture-public' },
  ] };
  assert.deepEqual([...groupReleaseSlugs(input, new Set(['fixture/local']))], [['direct', 'fixture-public']]);
  assert.equal(releaseSlug(group.canonicalModelId), 'fixture-public');
  for (const unknown of ['aa-release:', 'aa-release:private/path', 'local', 'reviewed-release:fixture']) {
    assert.equal(releaseSlug(unknown), undefined);
  }
  assert.equal(groupReleaseSlugs(null).size, 0);
});
