import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ProviderFileCapacityError,
  ProviderFileRecordError,
  type ProviderFileCapacity,
  type ProviderFileStore,
  type ProviderFileUpload,
  type StoredProviderFile,
} from '../provider-files.js';

// Every provider file backend keeps the same ownership and room rules: a read
// names its owner, so another owner's file or upload reads as missing; an
// open upload holds room at its declared size until it completes or is
// dropped; and an expired row neither resolves nor holds room.

export interface ProviderFileConformanceFactory {
  (now: () => number, capacity?: Partial<ProviderFileCapacity>): Promise<{
    readonly store: ProviderFileStore;
    close(): Promise<void>;
  }>;
}

function upload(overrides: Partial<ProviderFileUpload> = {}): ProviderFileUpload {
  return {
    ownerKey: 'owner-a',
    uploadId: 'upload-1',
    account: 'account-1',
    sessionUrl: 'https://provider.test/upload?upload_id=session-1',
    declaredBytes: 100,
    createdAt: 1_000,
    expiresAt: 5_000,
    ...overrides,
  };
}

function file(overrides: Partial<StoredProviderFile> = {}): StoredProviderFile {
  return {
    ownerKey: 'owner-a',
    name: 'files/one',
    account: 'account-1',
    sizeBytes: 100,
    createdAt: 1_000,
    expiresAt: 9_000,
    resource: { name: overrides.name ?? 'files/one', state: 'ACTIVE' },
    ...overrides,
  };
}

export function describeProviderFileConformance(label: string, factory: ProviderFileConformanceFactory): void {
  describe(`provider file conformance: ${label}`, () => {
    const withStore = async (body: (store: ProviderFileStore, clock: { at: number }) => Promise<void>, capacity?: Partial<ProviderFileCapacity>) => {
      const clock = { at: 1_500 };
      const backend = await factory(() => clock.at, capacity);
      try { await body(backend.store, clock); } finally { await backend.close(); }
    };

    it('turns an owner\'s upload into a file only that owner reads', async () => {
      await withStore(async (store) => {
        await store.beginUpload(upload());
        assert.deepEqual(await store.getUpload('owner-a', 'upload-1'), upload());
        assert.equal(await store.getUpload('owner-b', 'upload-1'), undefined);
        assert.equal(await store.completeUpload('owner-a', 'upload-1', file()), true);
        assert.equal(await store.getUpload('owner-a', 'upload-1'), undefined, 'a completed upload is gone');
        assert.equal(await store.completeUpload('owner-a', 'upload-1', file()), false, 'an upload completes once');
        assert.deepEqual(await store.getFile('owner-a', 'files/one'), file());
        assert.equal(await store.getFile('owner-b', 'files/one'), undefined);
      });
    });

    it('reserves quota before an upstream session is attached', async () => {
      await withStore(async (store) => {
        const { sessionUrl, ...pending } = upload();
        await store.beginUpload(pending);
        assert.equal(await store.getUpload('owner-a', 'upload-1'), undefined);
        assert.equal(await store.completeUpload('owner-a', 'upload-1', file()), false);
        await assert.rejects(store.beginUpload({ ...pending, uploadId: 'upload-2' }), ProviderFileCapacityError);
        assert.equal(await store.activateUpload('owner-a', 'upload-1', sessionUrl), true);
        assert.equal(await store.activateUpload('owner-a', 'upload-1', sessionUrl), false);
        assert.deepEqual(await store.getUpload('owner-a', 'upload-1'), upload());
        await store.abandonUpload('owner-a', 'upload-1');
        await store.beginUpload({ ...pending, uploadId: 'upload-2' });
      }, { maxFilesPerOwner: 1 });
    });

    it('a second provider account cannot overwrite, refresh or delete the original account file', async () => {
      await withStore(async (store) => {
        await store.beginUpload(upload());
        assert.equal(await store.completeUpload('owner-a', 'upload-1', file()), true);
        const other = file({ account: 'account-2', expiresAt: 10_000 });
        await store.beginUpload(upload({ uploadId: 'upload-2', account: other.account }));
        assert.equal(await store.completeUpload('owner-a', 'upload-2', other), false);
        await store.refreshFile(other);
        assert.equal(await store.deleteFile(other.ownerKey, other.name, other.account), false);
        assert.deepEqual((await store.listFiles(other.ownerKey, { pageSize: 5, account: other.account })).files, []);
        assert.deepEqual(await store.getFile('owner-a', 'files/one'), file());
      });
    });

    it('records no file for an upload that is missing or another owner\'s', async () => {
      await withStore(async (store) => {
        await store.beginUpload(upload());
        assert.equal(await store.completeUpload('owner-b', 'upload-1', file({ ownerKey: 'owner-b' })), false);
        assert.equal(await store.completeUpload('owner-a', 'upload-2', file()), false);
        assert.equal(await store.getFile('owner-a', 'files/one'), undefined);
        assert.equal(await store.getFile('owner-b', 'files/one'), undefined);
      });
    });

    it('holds an owner to its file and byte ceilings, counting open uploads at their declared size', async () => {
      await withStore(async (store) => {
        await store.beginUpload(upload({ declaredBytes: 600 }));
        await assert.rejects(store.beginUpload(upload({ uploadId: 'upload-2', declaredBytes: 500 })), ProviderFileCapacityError);
        await store.beginUpload(upload({ ownerKey: 'owner-b', uploadId: 'upload-2', declaredBytes: 1_000 }));
        // Completing at the real, smaller size frees the rest of the declared room.
        await store.completeUpload('owner-a', 'upload-1', file({ sizeBytes: 300 }));
        await store.beginUpload(upload({ uploadId: 'upload-3', declaredBytes: 700 }));
        await assert.rejects(store.beginUpload(upload({ uploadId: 'upload-4', declaredBytes: 1 })), ProviderFileCapacityError, 'the file count is full');
        await store.abandonUpload('owner-a', 'upload-3');
        await store.beginUpload(upload({ uploadId: 'upload-4', declaredBytes: 700 }));
        assert.equal(await store.deleteFile('owner-a', 'files/one'), true);
        await store.beginUpload(upload({ uploadId: 'upload-5', declaredBytes: 300 }));
      }, { maxFilesPerOwner: 2, maxBytesPerOwner: 1_000 });
    });

    it('lets expired uploads and files go, along with the room they held', async () => {
      await withStore(async (store, clock) => {
        await store.beginUpload(upload({ declaredBytes: 900, expiresAt: 2_000 }));
        await store.beginUpload(upload({ uploadId: 'upload-2', declaredBytes: 1 }));
        await store.completeUpload('owner-a', 'upload-2', file({ sizeBytes: 1, expiresAt: 3_000 }));
        clock.at = 2_000;
        assert.equal(await store.getUpload('owner-a', 'upload-1'), undefined);
        assert.equal(await store.completeUpload('owner-a', 'upload-1', file({ name: 'files/two' })), false);
        clock.at = 3_000;
        assert.equal(await store.getFile('owner-a', 'files/one'), undefined);
        assert.deepEqual((await store.listFiles('owner-a', { pageSize: 10 })).files, []);
        assert.equal(await store.deleteFile('owner-a', 'files/one'), false);
        await store.beginUpload(upload({ uploadId: 'upload-3', declaredBytes: 1_000 }));
      }, { maxBytesPerOwner: 1_000 });
    });

    it('lists an owner\'s files newest first, in pages that resume where the last ended', async () => {
      await withStore(async (store) => {
        const names = ['files/a', 'files/b', 'files/c', 'files/d', 'files/e'];
        for (const [index, name] of names.entries()) {
          await store.beginUpload(upload({ uploadId: `upload-${index}` }));
          // Two files share a creation time, so the order breaks ties by name.
          await store.completeUpload('owner-a', `upload-${index}`, file({ name, createdAt: index === 4 ? 1_003 : 1_000 + index }));
        }
        await store.beginUpload(upload({ ownerKey: 'owner-b', uploadId: 'upload-b' }));
        await store.completeUpload('owner-b', 'upload-b', file({ ownerKey: 'owner-b', name: 'files/z', createdAt: 2_000 }));
        const seen: string[] = [];
        let pageToken: string | undefined;
        do {
          const page = await store.listFiles('owner-a', { pageSize: 2, ...(pageToken === undefined ? {} : { pageToken }) });
          assert.ok(page.files.length <= 2);
          seen.push(...page.files.map((entry) => entry.name));
          pageToken = page.nextPageToken;
        } while (pageToken !== undefined);
        assert.deepEqual(seen, ['files/e', 'files/d', 'files/c', 'files/b', 'files/a']);
        await assert.rejects(store.listFiles('owner-a', { pageSize: 2, pageToken: 'not-a-token' }), ProviderFileRecordError);
        await assert.rejects(store.listFiles('owner-a', { pageSize: 0 }), ProviderFileRecordError);
      });
    });

    it('refreshes only a file its owner still holds, and deletes only the owner\'s own', async () => {
      await withStore(async (store) => {
        await store.beginUpload(upload());
        await store.completeUpload('owner-a', 'upload-1', file());
        await store.refreshFile(file({ resource: { name: 'files/one', state: 'FAILED' }, expiresAt: 8_000 }));
        assert.deepEqual(await store.getFile('owner-a', 'files/one'), file({ resource: { name: 'files/one', state: 'FAILED' }, expiresAt: 8_000 }));
        await store.refreshFile(file({ ownerKey: 'owner-b' }));
        assert.equal(await store.getFile('owner-b', 'files/one'), undefined, 'a refresh records no new file');
        assert.equal(await store.deleteFile('owner-b', 'files/one'), false);
        assert.ok(await store.getFile('owner-a', 'files/one'));
        assert.equal(await store.deleteFile('owner-a', 'files/one'), true);
        assert.equal(await store.getFile('owner-a', 'files/one'), undefined);
      });
    });

    it('refuses a malformed record before storing it', async () => {
      await withStore(async (store) => {
        await assert.rejects(store.beginUpload(upload({ declaredBytes: 0 })), ProviderFileRecordError);
        await assert.rejects(store.beginUpload(upload({ ownerKey: '' })), ProviderFileRecordError);
        await store.beginUpload(upload());
        await assert.rejects(store.completeUpload('owner-a', 'upload-1', file({ resource: [] as never })), ProviderFileRecordError);
        assert.ok(await store.getUpload('owner-a', 'upload-1'), 'a refused completion keeps the upload');
      });
    });
  });
}
