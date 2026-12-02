// A control-plane body costs no more than the largest one any route accepts,
// whoever sends it and whichever route it reaches. A chunked upload has no
// Content-Length to refuse it by, so the proof is how much of it the gateway
// pulled: never more than the cap and one chunk, for a principal that may call
// nothing, for a person's own rows, and for every body-bearing row of the
// route table.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { workspacesHarness } from './workspaces/workspaces.fixtures.js';
import { CONTROL_MAX_BODY_BYTES } from './control-gate.js';
import { MASTER_AUTH, bearer, chunkedPost, accessHarness, mintManagementKey, type AccessHarness } from './control-plane.fixtures.js';

// `chunkedPost` produces 64 KiB at a time; the read stops at the first chunk past the cap.
const PULL_BOUND = CONTROL_MAX_BODY_BYTES + 128 * 1024;
const OVERSIZE = CONTROL_MAX_BODY_BYTES + 1024 * 1024;

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SAMPLE_ID = '01J9ZX0000000000000000ABCD';

async function refusedAt413(harness: AccessHarness, path: string, method: string, headers: Record<string, string>, prefix: string): Promise<number> {
  const upload = chunkedPost(headers, prefix, OVERSIZE);
  const response = await harness.request(path, { ...upload.init, method });
  const body = (await response.json()) as { error?: { code?: string } };
  assert.equal(response.status, 413, JSON.stringify(body));
  assert.equal(body.error?.code, 'payload_too_large');
  return upload.pulled();
}

describe('control plane: a body is read no further than the cap', () => {
  it('a management key that may only read status cannot make the gate buffer a body before it is refused', async () => {
    const harness = await accessHarness();
    try {
      const { token } = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
      const pulled = await refusedAt413(harness, '/control/v1/inference-keys', 'POST', bearer(token), '{"name":"');
      assert.ok(pulled <= PULL_BOUND, `pulled ${pulled} bytes`);
    } finally {
      await harness.close();
    }
  });


  it('a declared Content-Length past the cap is refused unread', async () => {
    const harness = await accessHarness();
    try {
      const upload = chunkedPost({ ...MASTER_AUTH, 'content-type': 'application/json', 'content-length': String(OVERSIZE) }, '{"name":"', OVERSIZE);
      const response = await harness.request('/control/v1/management-keys', upload.init);
      assert.equal(response.status, 413);
      assert.equal(upload.pulled(), 0);
    } finally {
      await harness.close();
    }
  });


  const harnesses: readonly (readonly [string, () => Promise<AccessHarness>])[] = [
    ['default seed', () => accessHarness()],
    ['Northwind', () => workspacesHarness()],
  ];
  for (const [seed, open] of harnesses) {
    it(`${seed}: no body-bearing row pulls more than the cap, whatever answers it`, async () => {
      const harness = await open();
      try {
        const rows = harness.plane.table.filter((row) => row.plane !== 'auth' && row.access !== 'ingest' && UNSAFE.has(row.method));
        assert.ok(rows.length > 10);
        let refused = 0;
        for (const row of rows) {
          const path = row.pattern.split('/').map((segment) => (segment.startsWith(':') ? SAMPLE_ID : segment)).join('/');
          const upload = chunkedPost({ ...MASTER_AUTH, 'content-type': 'application/json' }, '{"name":"', OVERSIZE);
          const response = await harness.request(path, { ...upload.init, method: row.method });
          await response.arrayBuffer();
          assert.ok(upload.pulled() <= PULL_BOUND, `${row.method} ${row.pattern} pulled ${upload.pulled()} bytes (${response.status})`);
          assert.ok(response.status >= 400, `${row.method} ${row.pattern} answered ${response.status}`);
          if (response.status === 413) refused += 1;
        }
        // Most rows authorize the master key and reach the measurement.
        assert.ok(refused > rows.length / 3, `${refused} of ${rows.length} rows measured the body`);
      } finally {
        await harness.close();
      }
    });
  }
});
