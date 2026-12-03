// The provider file port: which caller owns each file a gateway uploaded to a
// provider's file store under its own provider key, and the uploads still
// open. The bytes go straight through to the provider and are never kept
// here. A row holds the provider's name for the file, the provider account
// that holds it, its size, and the provider's own file resource as last read.
//
// Every read names the owner, so another owner's file reads as missing. Each
// owner has a ceiling on how many files and bytes it holds, an open upload
// counted at the size it declared, so one key cannot fill the provider
// project every key shares. Gateway variants implement the port over their
// store (in-memory, Postgres, D1); the bounds and record checks live here so
// every backend enforces the same limits.

/** A file one owner uploaded through the gateway. */
export interface StoredProviderFile {
  readonly ownerKey: string;
  /** The provider's resource name, such as Gemini's `files/abc-123`. */
  readonly name: string;
  /** The provider account that holds the file, as file-reference binding names it. */
  readonly account: string;
  readonly sizeBytes: number;
  /** Milliseconds since the epoch. */
  readonly createdAt: number;
  /** When the provider deletes the file; the row stops resolving then. */
  readonly expiresAt: number;
  /** The provider's own file resource as last read, which reads return. */
  readonly resource: Readonly<Record<string, unknown>>;
}

/** An upload one owner has started and not finished. */
export interface ProviderFileUpload {
  readonly ownerKey: string;
  /** The gateway's own id for the upload, which the caller's upload URL carries. */
  readonly uploadId: string;
  readonly account: string;
  /** The provider's resumable session URL. Never shown to the caller. */
  readonly sessionUrl: string;
  /** The size the caller declared, which caps every byte the gateway relays for it. */
  readonly declaredBytes: number;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface ProviderFilePageRequest {
  readonly pageSize: number;
  /** Only files this provider account can still read. */
  readonly account?: string;
  /** A previous page's `nextPageToken`; absent for the first page. */
  readonly pageToken?: string;
}

/** An owner's files, newest first. */
export interface ProviderFilePage {
  readonly files: readonly StoredProviderFile[];
  readonly nextPageToken?: string;
}

export interface ProviderFileStore {
  /**
   * Reserves room at the upload's declared size. A reservation with no
   * session URL is not readable until activation. Throws
   * `ProviderFileCapacityError` when the owner's ceilings cannot hold it.
   */
  beginUpload(upload: Omit<ProviderFileUpload, 'sessionUrl'> & { readonly sessionUrl?: string }): Promise<void>;
  /** Connects the reservation to its upstream session. False if it is no longer reserved. */
  activateUpload(ownerKey: string, uploadId: string, sessionUrl: string): Promise<boolean>;
  getUpload(ownerKey: string, uploadId: string): Promise<ProviderFileUpload | undefined>;
  /**
   * Replaces an upload with the file it produced. False when the upload is no
   * longer there (expired, abandoned or already completed), in which case no
   * file is recorded.
   */
  completeUpload(ownerKey: string, uploadId: string, file: StoredProviderFile): Promise<boolean>;
  /** Drops an upload and the room it held. Dropping a missing one does nothing. */
  abandonUpload(ownerKey: string, uploadId: string): Promise<void>;
  getFile(ownerKey: string, name: string): Promise<StoredProviderFile | undefined>;
  /** Replaces a stored file's resource and expiry, as last read from the provider. Does nothing for a file the owner no longer holds. */
  refreshFile(file: StoredProviderFile): Promise<void>;
  listFiles(ownerKey: string, page: ProviderFilePageRequest): Promise<ProviderFilePage>;
  /** Forgets a file. False when the owner held no such file. */
  deleteFile(ownerKey: string, name: string, account?: string): Promise<boolean>;
}

export interface ProviderFileCapacity {
  readonly maxFilesPerOwner: number;
  readonly maxBytesPerOwner: number;
}

/** One owner's default room: a thousand files, or two gibibytes, whichever fills first. */
export const DEFAULT_PROVIDER_FILE_CAPACITY: ProviderFileCapacity = Object.freeze({
  maxFilesPerOwner: 1_000,
  maxBytesPerOwner: 2 * 1024 ** 3,
});

export const MAX_PROVIDER_FILE_PAGE_SIZE = 100;
const MAX_KEY_BYTES = 1024;
const MAX_SESSION_URL_BYTES = 8 * 1024;
const MAX_RESOURCE_BYTES = 64 * 1024;
const utf8 = new TextEncoder();

/** The owner's ceilings are full: the caller can free room by deleting files. */
export class ProviderFileCapacityError extends Error {
  constructor() {
    super('The file storage quota for this key is exhausted.');
    this.name = 'ProviderFileCapacityError';
  }
}

export class ProviderFileStoreUnavailableError extends Error {
  constructor(cause: unknown) {
    super('The provider file store is unavailable.', { cause });
    this.name = 'ProviderFileStoreUnavailableError';
  }
}

export class ProviderFileRecordError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderFileRecordError';
  }
}

function positiveInteger(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new ProviderFileRecordError(`${name} must be a positive integer`);
  return value;
}

function boundedString(value: unknown, name: string, maxBytes: number): string {
  if (typeof value !== 'string' || value.length === 0 || utf8.encode(value).byteLength > maxBytes) throw new ProviderFileRecordError(`${name} is invalid`);
  return value;
}

/** A store's ceilings, with each one checked and any missing one at its default. */
export function resolveProviderFileCapacity(options: Partial<ProviderFileCapacity> = {}): ProviderFileCapacity {
  return Object.freeze({
    maxFilesPerOwner: positiveInteger(options.maxFilesPerOwner ?? DEFAULT_PROVIDER_FILE_CAPACITY.maxFilesPerOwner, 'maxFilesPerOwner'),
    maxBytesPerOwner: positiveInteger(options.maxBytesPerOwner ?? DEFAULT_PROVIDER_FILE_CAPACITY.maxBytesPerOwner, 'maxBytesPerOwner'),
  });
}

export function assertProviderFileKey(value: unknown, name: string): asserts value is string {
  boundedString(value, name, MAX_KEY_BYTES);
}

export function assertProviderFileSessionUrl(sessionUrl: string): void {
  boundedString(sessionUrl, 'sessionUrl', MAX_SESSION_URL_BYTES);
}

export function assertProviderFileUpload(upload: Parameters<ProviderFileStore['beginUpload']>[0]): void {
  assertProviderFileKey(upload.ownerKey, 'ownerKey');
  assertProviderFileKey(upload.uploadId, 'uploadId');
  assertProviderFileKey(upload.account, 'account');
  if (upload.sessionUrl !== undefined) assertProviderFileSessionUrl(upload.sessionUrl);
  positiveInteger(upload.declaredBytes, 'declaredBytes');
  positiveInteger(upload.createdAt, 'createdAt');
  positiveInteger(upload.expiresAt, 'expiresAt');
}

/** The resource as stored text, refused when it is not a JSON object or too large to keep. */
export function encodeProviderFileResource(resource: Readonly<Record<string, unknown>>): string {
  if (resource === null || typeof resource !== 'object' || Array.isArray(resource)) throw new ProviderFileRecordError('resource must be a JSON object');
  const text = JSON.stringify(resource);
  if (utf8.encode(text).byteLength > MAX_RESOURCE_BYTES) throw new ProviderFileRecordError('resource is too large');
  return text;
}

export function decodeProviderFileResource(text: string): Readonly<Record<string, unknown>> {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new ProviderFileRecordError('stored resource is not JSON'); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new ProviderFileRecordError('stored resource is not a JSON object');
  return value as Readonly<Record<string, unknown>>;
}

export function assertStoredProviderFile(file: StoredProviderFile): void {
  assertProviderFileKey(file.ownerKey, 'ownerKey');
  assertProviderFileKey(file.name, 'name');
  assertProviderFileKey(file.account, 'account');
  if (!Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0) throw new ProviderFileRecordError('sizeBytes must be a non-negative integer');
  positiveInteger(file.createdAt, 'createdAt');
  positiveInteger(file.expiresAt, 'expiresAt');
  encodeProviderFileResource(file.resource);
}

export function assertProviderFilePageRequest(page: ProviderFilePageRequest): void {
  if (!Number.isSafeInteger(page.pageSize) || page.pageSize < 1 || page.pageSize > MAX_PROVIDER_FILE_PAGE_SIZE) {
    throw new ProviderFileRecordError(`pageSize must be between 1 and ${MAX_PROVIDER_FILE_PAGE_SIZE}`);
  }
}

/** Where a page ends: the last file's creation time and name, newest first. */
export interface ProviderFileCursor {
  readonly createdAt: number;
  readonly name: string;
}

export function encodeProviderFileCursor(cursor: ProviderFileCursor): string {
  const text = JSON.stringify([cursor.createdAt, cursor.name]);
  return btoa(String.fromCharCode(...utf8.encode(text))).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

/** A page token back to its cursor, or undefined for one this store did not issue. */
export function decodeProviderFileCursor(token: string): ProviderFileCursor | undefined {
  try {
    const bytes = Uint8Array.from(atob(token.replace(/-/gu, '+').replace(/_/gu, '/')), (char) => char.charCodeAt(0));
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!Array.isArray(value) || value.length !== 2) return undefined;
    const [createdAt, name] = value as [unknown, unknown];
    return typeof createdAt === 'number' && Number.isSafeInteger(createdAt) && typeof name === 'string' ? { createdAt, name } : undefined;
  } catch {
    return undefined;
  }
}

/** Newest first, then by name, so a page boundary is a total order. */
export function compareProviderFiles(a: Pick<StoredProviderFile, 'createdAt' | 'name'>, b: Pick<StoredProviderFile, 'createdAt' | 'name'>): number {
  return b.createdAt - a.createdAt || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0);
}

/** Whether a file comes after a cursor in list order. */
export function afterProviderFileCursor(file: Pick<StoredProviderFile, 'createdAt' | 'name'>, cursor: ProviderFileCursor): boolean {
  return compareProviderFiles(file, cursor) > 0;
}

export interface InMemoryProviderFileStoreOptions extends Partial<ProviderFileCapacity> {
  readonly now?: () => number;
}

/** A single-process store, for an embedded gateway and tests. */
export function createInMemoryProviderFileStore(options: InMemoryProviderFileStoreOptions = {}): ProviderFileStore {
  const now = options.now ?? Date.now;
  const { maxFilesPerOwner, maxBytesPerOwner } = resolveProviderFileCapacity(options);
  const files = new Map<string, StoredProviderFile>();
  const uploads = new Map<string, ProviderFileUpload>();
  const id = (ownerKey: string, key: string) => JSON.stringify([ownerKey, key]);
  const sweep = () => {
    const at = now();
    for (const [key, file] of files) if (file.expiresAt <= at) files.delete(key);
    for (const [key, upload] of uploads) if (upload.expiresAt <= at) uploads.delete(key);
  };
  const copyFile = (file: StoredProviderFile): StoredProviderFile => ({ ...file, resource: decodeProviderFileResource(encodeProviderFileResource(file.resource)) });

  return {
    async beginUpload(upload) {
      assertProviderFileUpload(upload);
      sweep();
      let count = 1;
      let bytes = upload.declaredBytes;
      for (const file of files.values()) if (file.ownerKey === upload.ownerKey) { count += 1; bytes += file.sizeBytes; }
      for (const held of uploads.values()) if (held.ownerKey === upload.ownerKey) { count += 1; bytes += held.declaredBytes; }
      if (count > maxFilesPerOwner || bytes > maxBytesPerOwner) throw new ProviderFileCapacityError();
      uploads.set(id(upload.ownerKey, upload.uploadId), { ...upload, sessionUrl: upload.sessionUrl ?? '' });
    },
    async activateUpload(ownerKey, uploadId, sessionUrl) {
      assertProviderFileSessionUrl(sessionUrl);
      const key = id(ownerKey, uploadId);
      const upload = uploads.get(key);
      if (upload === undefined || upload.sessionUrl !== '' || upload.expiresAt <= now()) return false;
      uploads.set(key, { ...upload, sessionUrl });
      return true;
    },
    async getUpload(ownerKey, uploadId) {
      const upload = uploads.get(id(ownerKey, uploadId));
      return upload === undefined || upload.sessionUrl === '' || upload.expiresAt <= now() ? undefined : { ...upload };
    },
    async completeUpload(ownerKey, uploadId, file) {
      assertStoredProviderFile(file);
      if (file.ownerKey !== ownerKey) throw new ProviderFileRecordError('a completed upload must belong to its owner');
      sweep();
      const key = id(ownerKey, uploadId);
      const upload = uploads.get(key);
      if (upload === undefined || upload.sessionUrl === '' || upload.account !== file.account) return false;
      uploads.delete(key);
      const name = id(ownerKey, file.name);
      const held = files.get(name);
      if (held !== undefined && held.account !== file.account) return false;
      files.set(name, copyFile(file));
      return true;
    },
    async abandonUpload(ownerKey, uploadId) {
      uploads.delete(id(ownerKey, uploadId));
    },
    async getFile(ownerKey, name) {
      const file = files.get(id(ownerKey, name));
      return file === undefined || file.expiresAt <= now() ? undefined : copyFile(file);
    },
    async refreshFile(file) {
      assertStoredProviderFile(file);
      const key = id(file.ownerKey, file.name);
      const held = files.get(key);
      if (held === undefined || held.account !== file.account) return;
      files.set(key, { ...held, resource: copyFile(file).resource, expiresAt: file.expiresAt });
    },
    async listFiles(ownerKey, page) {
      assertProviderFilePageRequest(page);
      const cursor = page.pageToken === undefined ? undefined : decodeProviderFileCursor(page.pageToken);
      if (page.pageToken !== undefined && cursor === undefined) throw new ProviderFileRecordError('pageToken is invalid');
      const at = now();
      const owned = [...files.values()]
        .filter((file) => file.ownerKey === ownerKey && (page.account === undefined || page.account === file.account)
          && file.expiresAt > at && (cursor === undefined || afterProviderFileCursor(file, cursor)))
        .sort(compareProviderFiles);
      const listed = owned.slice(0, page.pageSize).map(copyFile);
      const last = listed.at(-1);
      return owned.length > page.pageSize && last !== undefined
        ? { files: listed, nextPageToken: encodeProviderFileCursor(last) }
        : { files: listed };
    },
    async deleteFile(ownerKey, name, account) {
      const key = id(ownerKey, name);
      const file = files.get(key);
      if (file === undefined || (account !== undefined && file.account !== account)) return false;
      files.delete(key);
      return file.expiresAt > now();
    },
  };
}
