import { afterAll, beforeAll, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalBlobStore } from './local-blob-store.js';

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'aa-blobs-'));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('local blob store', () => {
  it('round-trips bytes and metadata under owner-only files', async () => {
    const blobs = createLocalBlobStore(join(root, 'blobs'), () => 7);
    assert.deepEqual(await blobs.list(), []);
    const meta = await blobs.put('payloads/req-1', new Uint8Array([9, 8, 7]), { contentType: 'application/json' });
    assert.deepEqual(meta, { size: 3, storedAt: 7, contentType: 'application/json' });
    const stored = await blobs.get('payloads/req-1');
    assert.deepEqual([...stored!.bytes], [9, 8, 7]);
    assert.equal(stored!.contentType, 'application/json');
    assert.deepEqual(await blobs.head('payloads/req-1'), meta);
    assert.deepEqual(await blobs.list('payloads/'), ['payloads/req-1']);
    const dirMode = (await stat(join(root, 'blobs'))).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(await blobs.delete('payloads/req-1'), true);
    assert.equal(await blobs.get('payloads/req-1'), undefined);
    await assert.rejects(() => blobs.put('../etc/passwd', new Uint8Array()), /invalid blob key/);
  });
});
