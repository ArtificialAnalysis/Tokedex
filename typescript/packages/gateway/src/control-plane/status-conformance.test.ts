// TypeScript compiled status DTO fixed point. Python/Rust retain the prior
// shared-port fixture until their compiled control-plane cutover.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';


// Repo root: control-plane → src → gateway → packages → typescript → <repo>.
const GOLDEN_URL = new URL('../../../../../conformance/vectors/ts-compiled/gateway-status/status.json', import.meta.url);

interface Golden {
  readonly input: {
    readonly stored: {
      readonly config: Record<string, unknown>;
      readonly sealedKeys: Record<string, unknown>;
      readonly credentialVersions: Record<string, number>;
    };
  };
  readonly expected: { readonly status: Record<string, unknown> };
}

describe('gateway-status conformance golden', () => {

  it('the golden input carries more than one sealed binding, so keyNames pins their order', async () => {
    // Guard on the GUARD: with one binding the deep-equal above would pin no order.
    const golden = JSON.parse(await readFile(GOLDEN_URL, 'utf8')) as Golden;
    assert.ok(Object.keys(golden.input.stored.sealedKeys).length > 1, 'more than one sealed binding');

    const expectedNames = golden.expected.status['keyNames'] as string[];
    assert.deepEqual(expectedNames, [...expectedNames].sort(), 'expected keyNames are sorted');
    assert.equal(new Set(expectedNames).size, expectedNames.length, 'expected keyNames are deduplicated');
  });
});
