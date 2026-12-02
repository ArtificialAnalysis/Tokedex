import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { testArtifact } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { reviewedValidator } from './compiled-validator.fixtures.js';

describe('the shared test validator', () => {
  it('still refuses an edited copy, and reuses only an equal earlier result and its own frozen results', () => {
    const fresh = () => testArtifact('compiled.v1.json') as CompiledProviderConfiguration;
    const toggle = (document: CompiledProviderConfiguration) => {
      const group = document.deploymentGroups[0] as { enabled: boolean };
      group.enabled = !group.enabled;
    };
    // The caller keeps and edits its own input after validation; the cached copy does not move with it.
    const kept = fresh();
    const validated = reviewedValidator.validate(kept);
    toggle(kept);
    assert.equal(reviewedValidator.validate(fresh()), validated);
    assert.throws(() => reviewedValidator.validate(kept), /content digest does not match/u);
    assert.equal(reviewedValidator.validate(validated), validated);
    assert.ok(Object.isFrozen(validated) && Object.isFrozen(validated.deploymentGroups[0]));
    // An edit under the same digest, after the original was cached, is still validated in full.
    const edited = fresh();
    toggle(edited);
    assert.throws(() => reviewedValidator.validate(edited), /content digest does not match/u);
    assert.throws(() => reviewedValidator.validate({ ...fresh(), schemaVersion: 'other' }), /schemaVersion/u);
    assert.equal(reviewedValidator.validate(fresh()), validated);
  });
});
