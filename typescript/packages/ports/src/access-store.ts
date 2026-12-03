// The access store port: the only authority store for User Management.
//
// Interfaces and error classes. The semantics every backend shares (shape
// checks, the change-log format, retention) are in access-store-support.ts,
// the reference in in-memory-access-store.ts, and the suite the embedded
// SQLite store and the Postgres adapter pass in conformance/access-store.ts.
//
// Keys are rows of their own; every other authority record is a generic
// namespaced entity, so a new kind needs no DDL. Each commit is one
// atomic, serialised batch that bumps the store revision and appends to a
// change log keyed by a caller nonce, which is how a replica follows and how a
// crashed audited mutation is reconciled. A commit can be held to land only
// on the revision it was planned on, which is how replicas that each plan on
// their own snapshot keep a rule that spans records. Operational records
// (sessions, throttles, OIDC transactions) live in the ephemeral store:
// unaudited, expiring, never in a revision. The store never interprets a
// verifier.
//
// Every string crossing this port, in a record, a JSON body or a query, is
// well-formed UTF-16 without U+0000, and a key id never contains '/'. Every
// backend refuses anything else with a TypeError before writing, because not
// every backend could return it unchanged.

/** Timestamps at this boundary are ISO-8601 UTC with milliseconds. */
export type AccessTimestamp = string;

export type AccessJson = null | boolean | number | string | readonly AccessJson[] | { readonly [key: string]: AccessJson };

export interface StoredKeySecret {
  readonly generation: number;
  readonly format: 'v2' | 'v1';
  /** `hmac1:…`, or null once retired; never restored. */
  readonly verifier: string | null;
  readonly createdAt: AccessTimestamp;
  readonly notAfter: AccessTimestamp | null;
  readonly retiredAt: AccessTimestamp | null;
}

export interface StoredKeyOwner {
  readonly kind: 'personal' | 'service' | 'none';
  readonly userId: string | null;
  readonly workspaceId: string | null;
}

/**
 * Who has seen the key's current secret: the person it was revealed to, if
 * anyone, and the management key it was revealed through, if any. A stamp
 * names both when that person held the key.
 */
export interface StoredKeyHolder {
  readonly userId: string | null;
  readonly viaKeyId: string | null;
  readonly label: string | null;
}

export interface StoredAccessKey {
  readonly keyId: string;
  readonly type: 'inference' | 'management';
  readonly name: string;
  readonly description: string | null;
  readonly status: 'active' | 'disabled' | 'revoked';
  readonly owner: StoredKeyOwner;
  readonly createdAt: AccessTimestamp;
  readonly createdBy: { readonly kind: string; readonly id: string | null };
  readonly updatedAt: AccessTimestamp;
  readonly expiresAt: AccessTimestamp | null;
  readonly disabledAt: AccessTimestamp | null;
  readonly revokedAt: AccessTimestamp | null;
  readonly revokedReason: string | null;
  readonly allowedModels: readonly string[] | null;
  /** Inference-only upstream provider ids; null imposes no additional restriction. */
  readonly allowedProviders: readonly string[] | null;
  readonly grants: AccessJson | null;
  readonly preset: string | null;
  readonly limits: { readonly [key: string]: AccessJson };
  readonly tags: readonly string[];
  readonly extensions: { readonly [namespace: string]: AccessJson };
  readonly secrets: readonly StoredKeySecret[];
  /** Null until a secret is revealed. */
  readonly heldBy: StoredKeyHolder | null;
  readonly recordRevision: number;
}

export interface StoredEntity {
  readonly namespace: string;
  readonly kind: string;
  readonly id: string;
  /** Unique among live rows of the same namespace and kind. */
  readonly uniqueKey: string | null;
  readonly parentId: string | null;
  readonly status: string | null;
  readonly body: { readonly [key: string]: AccessJson };
  readonly createdAt: AccessTimestamp;
  readonly updatedAt: AccessTimestamp;
  /** A soft-deleted row frees its unique key. */
  readonly deletedAt: AccessTimestamp | null;
  readonly recordRevision: number;
}

export interface EntityRef {
  readonly namespace: string;
  readonly kind: string;
  readonly id: string;
}

/** `expectedRevision: null` means the record must not exist yet. */
export type AccessWriteOp =
  | { readonly op: 'put_key'; readonly key: Omit<StoredAccessKey, 'recordRevision'>; readonly expectedRevision: number | null }
  | { readonly op: 'purge_key'; readonly keyId: string; readonly expectedRevision: number }
  | { readonly op: 'put_entity'; readonly entity: Omit<StoredEntity, 'recordRevision'>; readonly expectedRevision: number | null }
  | ({ readonly op: 'purge_entity'; readonly expectedRevision: number } & EntityRef);

export interface AccessStoreRevision {
  readonly storeId: string;
  readonly revision: number;
}

/** What a commit is checked against besides each op's own `expectedRevision`. */
export interface AccessCommitOptions {
  /**
   * The store revision the batch was planned on, as `revision`, `load`,
   * `changesSince` or an earlier commit reported it. When given, the commit
   * lands only while the store is still exactly there: the same store id and
   * no commit since. Otherwise it throws `AccessRecordConflictError` and
   * writes nothing. An op's `expectedRevision` guards only the record it
   * writes; this guards everything the plan read, so a rule the plan held
   * across many records (a cap on how many keys someone holds, a review of
   * what a change affects, no account existing yet) holds against the store
   * rather than only against the snapshot it was planned on.
   */
  readonly plannedOn?: AccessStoreRevision;
}

export interface AccessCommitResult extends AccessStoreRevision {
  /** New record revision per written key id or `namespace/kind/id`. */
  readonly recordRevisions: ReadonlyMap<string, number>;
}

export interface AccessChanges {
  readonly revision: number;
  /** Current state of every key and entity changed since the asked revision. */
  readonly keys: readonly StoredAccessKey[];
  readonly entities: readonly StoredEntity[];
  readonly purgedKeys: readonly string[];
  readonly purgedEntities: readonly EntityRef[];
}

export interface AccessNamespaces {
  readonly namespaces: readonly string[];
}

export interface AccessEntityQuery {
  readonly parentId?: string;
  readonly status?: string;
  readonly afterId?: string;
  readonly limit: number;
}

export interface KeyUsageEntry {
  readonly keyId: string;
  readonly generation: number;
  readonly lastUsedAt: AccessTimestamp;
}

/** Per-generation last use. High churn, so outside revisions and the change log. */
export interface KeyUsageStore {
  /** Max-merge: never moves a timestamp backwards. */
  touch(entries: readonly KeyUsageEntry[]): Promise<void>;
  read(keyIds: readonly string[]): Promise<ReadonlyMap<string, readonly Omit<KeyUsageEntry, 'keyId'>[]>>;
}

export interface EphemeralRecord {
  readonly namespace: string;
  readonly kind: string;
  readonly id: string;
  /** Groups a family (every session of a user) for listing and bulk deletion. */
  readonly parentId: string | null;
  readonly body: { readonly [key: string]: AccessJson };
  readonly expiresAt: AccessTimestamp;
  readonly version: number;
}

export type EphemeralDraft = Omit<EphemeralRecord, 'version'>;

export interface EphemeralStore {
  /** Expired records are invisible. */
  get(namespace: string, kind: string, id: string, now: AccessTimestamp): Promise<EphemeralRecord | undefined>;
  put(record: EphemeralDraft): Promise<EphemeralRecord>;
  /** Single winner: undefined when a live record already holds the id. */
  putIfAbsent(record: EphemeralDraft): Promise<EphemeralRecord | undefined>;
  /** `next: null` deletes. Match the observed expiry too when a reclaimed id may have restarted at the same version after pruning. */
  compareAndSet(namespace: string, kind: string, id: string, expectedVersion: number, next: EphemeralDraft | null, expectedExpiresAt?: AccessTimestamp): Promise<boolean>;
  /** Atomic delete-and-insert (session rotation); false when the old record is gone or moved on. */
  replace(namespace: string, kind: string, oldId: string, expectedVersion: number, next: EphemeralDraft): Promise<boolean>;
  listByParent(namespace: string, kind: string, parentId: string, now: AccessTimestamp, limit: number): Promise<readonly EphemeralRecord[]>;
  deleteByParent(namespace: string, kind: string, parentId: string): Promise<number>;
  pruneExpired(now: AccessTimestamp, limit: number): Promise<number>;
}

export interface AccessStore {
  /** For messages: a file path or a database summary. */
  readonly location: string;
  revision(): Promise<AccessStoreRevision>;
  /** Every key (under `access`) and entity of the namespaces, soft-deleted rows included, in id order. */
  load(options: AccessNamespaces): Promise<AccessStoreRevision & { readonly keys: readonly StoredAccessKey[]; readonly entities: readonly StoredEntity[] }>;
  /**
   * Every namespace an entity row is stored under, soft-deleted rows
   * included, sorted: what a reader that loads only its own namespaces would
   * otherwise never see.
   */
  entityNamespaces(): Promise<readonly string[]>;
  /** `{ reset: true }` when the revision is older than the retained change log. */
  changesSince(revision: number, options: AccessNamespaces): Promise<AccessChanges | { readonly reset: true }>;
  /** Whether a commit with this nonce landed: exact reconciliation after a crash. */
  committed(nonce: string): Promise<boolean>;
  /**
   * Atomic and serialised; the revision advances by one. Nothing changes on
   * any error. With `plannedOn`, it lands only on that revision.
   */
  commit(nonce: string, ops: readonly AccessWriteOp[], options?: AccessCommitOptions): Promise<AccessCommitResult>;
  getKey(keyId: string): Promise<StoredAccessKey | undefined>;
  getEntity(namespace: string, kind: string, id: string): Promise<StoredEntity | undefined>;
  /** Live rows only, in id order. */
  listEntities(namespace: string, kind: string, query: AccessEntityQuery): Promise<readonly StoredEntity[]>;
  readonly usage: KeyUsageStore;
  readonly ephemeral: EphemeralStore;
  close(): Promise<void>;
}

/**
 * An `expectedRevision` did not match, a must-not-exist record exists, or the
 * store is no longer at a commit's `plannedOn`. Nothing was written.
 */
export class AccessRecordConflictError extends Error {
  readonly record: string;
  constructor(record: string, message = `access record ${record} changed concurrently`) {
    super(message);
    this.name = 'AccessRecordConflictError';
    this.record = record;
  }
}

/** A live row already holds the unique key. Nothing was written. */
export class AccessUniqueConflictError extends Error {
  readonly namespace: string;
  readonly kind: string;
  readonly uniqueKey: string;
  constructor(namespace: string, kind: string, uniqueKey: string) {
    super(`${namespace}/${kind} unique key is already held`);
    this.name = 'AccessUniqueConflictError';
    this.namespace = namespace;
    this.kind = kind;
    this.uniqueKey = uniqueKey;
  }
}

/** The backend could not be reached or read; callers fail closed. */
export class AccessStoreUnavailableError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message);
    this.name = 'AccessStoreUnavailableError';
    if (options?.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }
}
