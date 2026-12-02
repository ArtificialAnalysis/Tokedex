import assert from 'node:assert/strict';
import { test } from 'vitest';

import { assertArtifactDigest, sealArtifact } from './index.js';

test('nested optional revision selectors preserve legacy digests and validate when present', () => {
  const additions: {
    snapshotId: string;
    upstreamModelIdsByHost: Record<string, string[]>;
    sourceRecordIdsByHost?: Record<string, string[]>;
  } = { snapshotId: 'legacy', upstreamModelIdsByHost: {} };
  const legacy = sealArtifact('optional-revision.v1', { revisionInputs: { additions } });
  assert.equal(legacy.revision, 'sha256:d07b40bb30a6b4d20288987ebeb848aaf34d44a47246179c3849d94b9c0d17a3');
  assert.equal(legacy.contentDigest, 'sha256:58a6a64f26f9f7612acfc411d36b990139500b4ef523cd507985b6af439090c1');
  assertArtifactDigest('optional-revision.v1', legacy);

  const selected = sealArtifact('optional-revision.v1', {
    revisionInputs: { additions: { ...additions, sourceRecordIdsByHost: { example: ['record'] } } },
  });
  assertArtifactDigest('optional-revision.v1', selected);
  assert.notEqual(selected.revision, legacy.revision);
  assert.throws(() => assertArtifactDigest('optional-revision.v1', {
    ...legacy, revisionInputs: selected.revisionInputs,
  }), /revision does not match/);
});

test('nested explicit undefined is rejected rather than silently omitted from sealed bytes', () => {
  const revisionInputs = { additions: { sourceRecordIdsByHost: undefined } };
  assert.throws(() => sealArtifact('optional-revision.v1', { revisionInputs }), /cannot encode undefined/);
  const valid = sealArtifact('optional-revision.v1', { revisionInputs: { additions: {} } });
  assert.throws(() => assertArtifactDigest('optional-revision.v1', {
    ...valid, revisionInputs,
  }), /cannot encode undefined/);
});
