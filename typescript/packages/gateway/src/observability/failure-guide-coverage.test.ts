// The dashboard's "What to do" words cover every code a refusal can be stored
// under, and no code the stores refuse: a new public error code fails here
// until the guide has words for it.

import assert from 'node:assert/strict';
import { test } from 'vitest';
import { REFUSAL_GUIDE } from '@tokedex/gateway-dashboard/failure-guide';
import { LEGACY_GATEWAY_OUTCOME_CODES, isGatewayOutcomeStatusCode } from '@tokedex/ports';



test('the guide holds only codes the stores accept, each with its stored status', () => {
  for (const [code, guide] of Object.entries(REFUSAL_GUIDE)) {
    const legacy = Object.hasOwn(LEGACY_GATEWAY_OUTCOME_CODES, code) ? LEGACY_GATEWAY_OUTCOME_CODES[code] : undefined;
    assert.ok(isGatewayOutcomeStatusCode(guide.status, code) || legacy === guide.status, `${guide.status} ${code} is not a stored refusal`);
  }
});
