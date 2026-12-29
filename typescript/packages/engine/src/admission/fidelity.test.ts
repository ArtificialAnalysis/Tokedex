import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  FIDELITY_HEADER_REFUSAL,
  FidelityPolicyHeaderError,
  REQUEST_REPRESENTATION_REFUSAL,
  RESPONSE_REPRESENTATION_REFUSAL,
  fidelityPolicyFromHeader,
  fidelityReportWarranted,
  strictFidelityPolicyFromHeader,
  requestRepresentationRefusal,
} from './fidelity.js';

describe('fidelity policy header', () => {
  it('discloses the same native decision on omission and explicit best effort', () => {
    const decision = { policy: 'best_effort', fidelity: 'native', degradations: [], providerProfileId: 'fixture' } as const;
    for (const header of [undefined, 'best_effort']) {
      assert.equal(fidelityReportWarranted(decision, strictFidelityPolicyFromHeader(header)), true);
    }
    assert.equal(fidelityReportWarranted({ ...decision, policy: 'strict' }, strictFidelityPolicyFromHeader('strict')), false);
    assert.throws(() => strictFidelityPolicyFromHeader('lossy'), FidelityPolicyHeaderError);
  });

  it('keeps the lenient parse reading an unknown value as absent', () => {
    for (const value of ['lossy', 'STRICT', '']) assert.equal(fidelityPolicyFromHeader(value), undefined);
  });
});

describe('compiled refusal wording', () => {
  it('names the refusing phase, and the refused fields when there are any', () => {
    // Readers tell a refusal before provider dispatch from one after it by
    // this wording, so it is pinned here, at its one source.
    assert.equal(REQUEST_REPRESENTATION_REFUSAL, 'request cannot be represented by this deployment without losing required state');
    assert.equal(RESPONSE_REPRESENTATION_REFUSAL, 'response cannot be represented without losing required state');
    assert.equal(requestRepresentationRefusal([]), REQUEST_REPRESENTATION_REFUSAL);
    assert.equal(
      requestRepresentationRefusal(['$.include', '$.messages[1].content[0].signature']),
      `${REQUEST_REPRESENTATION_REFUSAL}: $.include, $.messages[1].content[0].signature`,
    );
    assert.equal(new FidelityPolicyHeaderError().message, FIDELITY_HEADER_REFUSAL);
  });
});
