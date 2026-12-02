// The blob store port: opaque bytes under a caller-chosen key. Nothing in the
// gateway consumes it yet; it exists so the self-host and Worker gateways share
// one shape for payload storage (a local directory, an object bucket) before
// a consumer lands.

export interface BlobMetadata {
  readonly contentType?: string;
  readonly size: number;
  /** Milliseconds since the epoch. */
  readonly storedAt: number;
}

export interface StoredBlob extends BlobMetadata {
  readonly bytes: Uint8Array;
}

export interface BlobPutOptions {
  readonly contentType?: string;
}

export interface BlobStore {
  put(key: string, bytes: Uint8Array, options?: BlobPutOptions): Promise<BlobMetadata>;
  get(key: string): Promise<StoredBlob | undefined>;
  head(key: string): Promise<BlobMetadata | undefined>;
  delete(key: string): Promise<boolean>;
  /** Keys under a prefix, sorted; an empty prefix lists everything. */
  list(prefix?: string): Promise<ReadonlyArray<string>>;
}

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,1023}$/;

/** A key is a bounded, slash-separated path with no traversal segments. */
export function assertBlobKey(key: string): void {
  if (!KEY_PATTERN.test(key) || key.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new TypeError(`invalid blob key "${key}"`);
  }
}

export function createInMemoryBlobStore(now: () => number = Date.now): BlobStore {
  const blobs = new Map<string, StoredBlob>();
  return {
    async put(key, bytes, options) {
      assertBlobKey(key);
      const stored: StoredBlob = {
        bytes: new Uint8Array(bytes),
        size: bytes.byteLength,
        storedAt: now(),
        ...(options?.contentType === undefined ? {} : { contentType: options.contentType }),
      };
      blobs.set(key, stored);
      const { bytes: _bytes, ...metadata } = stored;
      return metadata;
    },
    async get(key) {
      assertBlobKey(key);
      const stored = blobs.get(key);
      return stored === undefined ? undefined : { ...stored, bytes: new Uint8Array(stored.bytes) };
    },
    async head(key) {
      assertBlobKey(key);
      const stored = blobs.get(key);
      if (stored === undefined) return undefined;
      const { bytes: _bytes, ...metadata } = stored;
      return metadata;
    },
    async delete(key) {
      assertBlobKey(key);
      return blobs.delete(key);
    },
    async list(prefix = '') {
      return [...blobs.keys()].filter((key) => key.startsWith(prefix)).sort();
    },
  };
}
