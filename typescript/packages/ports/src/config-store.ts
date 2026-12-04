// The configuration store port.
//
// A gateway keeps ONE mutable document (its config plus sealed credentials)
// and replaces it whole on every write. The port is generic over the
// document's parsed shape: the gateway owns the codec (validation, legacy
// migrations, the monotonic credential-version floor) and a backend owns
// only bytes, revisions and the compare-and-swap around a write. That is what
// lets a file on disk and a Postgres row serve byte-identical documents.
import type { StoredAccessKey } from './access-store.js';

/** How a document is read from and written to its serialized form. */
export interface ParsedDocument<TState> {
  readonly state: TState;
  /**
   * True when parsing converted a legacy shape (a plaintext master key, a
   * plaintext virtual key) and the store must persist the converted document
   * so the legacy material does not survive on disk.
   */
  readonly rewrite?: boolean;
  /**
   * Replacement state for a read-side migration.  It is intentionally distinct
   * from `state`: callers that inspect the durable snapshot (including a write
   * guard) must still see its actual generation, while the read path publishes
   * this already-advanced migration candidate.
   */
  readonly rewriteState?: TState;
  /** Operator-facing notices about what the parse converted. */
  readonly notices?: ReadonlyArray<string>;
}

export interface ConfigDocumentCodec<TState> {
  parse(text: string, location: string): ParsedDocument<TState>;
  serialize(state: TState): string;
  /**
   * The document's own write precondition (the gateway's monotonic
   * credential-version floor), run against the durable document inside the
   * same critical section as the publish. Throwing aborts the write with
   * nothing changed. Required, so a codec cannot lose the floor by omission;
   * a document with no precondition says so with an empty method.
   */
  assertWrite(durable: TState | undefined, incoming: TState): void;
}

/**
 * A caller precondition checked against the DURABLE state at publish time,
 * inside the backend's critical section. `undefined` means no document
 * exists yet. Throwing aborts the write with nothing changed.
 */
export type ConfigStoreWriteGuard<TState> = (durable: TState | undefined) => void;

export interface ConfigStoreWriteOptions<TState> {
  readonly guard?: ConfigStoreWriteGuard<TState>;
}

export interface ConfigStore<TState> {
  /** Where the document lives, for messages: a file path or a database URL summary. */
  readonly location: string;
  /** The persisted state, or `undefined` when no document exists yet. */
  read(): Promise<TState | undefined>;
  write(state: TState, options?: ConfigStoreWriteOptions<TState>): Promise<void>;
  /**
   * Publish `state` only when no document exists yet. Resolves true when this
   * call created it and false when a document was already there; two racing
   * first runs cannot both win.
   */
  createIfAbsent(state: TState): Promise<boolean>;
  /**
   * An opaque token that changes whenever the durable document changes, or
   * `undefined` when none exists. A replica polls it to learn that another
   * writer published.
   */
  revision(): Promise<string | undefined>;
}

export interface ConfigDocumentPair {
  readonly operator?: string;
  readonly catalogue?: string;
}

export interface ConfigDocumentPairMutation<T> extends ConfigDocumentPair {
  /** Preserve exact predecessor bytes before publishing its replacement. */
  readonly catalogueBackup?: { readonly id: string; readonly document: string };
  readonly result: T;
}

/** The callback reads and publishes under one lock; omitted documents are untouched. */
export interface ConfigDocumentPairStore {
  readonly location: string;
  readonly catalogueLocation: string;
  catalogueBackupLocation(id: string): string;
  /** A saved catalogue backup's bytes, or undefined when there is none. Backups are written once and never change. */
  readCatalogueBackup(id: string): Promise<string | undefined>;
  /** Fetch bytes without taking the publication lock. */
  read(): Promise<ConfigDocumentPair>;
  transaction<T>(operation: (documents: ConfigDocumentPair) => ConfigDocumentPairMutation<T>, options?: ConfigDocumentPairTransactionOptions): Promise<T>;
}

/** An API key's scope as the publication reads it under its lock; never key material. */
export type LockedAccessKeyScope = Pick<StoredAccessKey, 'keyId' | 'type' | 'status' | 'allowedModels' | 'allowedProviders'>;

export interface ConfigDocumentPairTransactionOptions {
  /**
   * Runs inside the publication, before `operation`; a throw publishes nothing. Where the store holds API key
   * writes off until it commits, `lockedKeys` reads the keys through the publication's own transaction, so the
   * read needs no other connection; elsewhere it is undefined.
   */
  readonly underAccessLock?: (lockedKeys: (() => Promise<readonly LockedAccessKeyScope[]>) | undefined) => Promise<void>;
}

/** Deterministic content digest for revisions: FNV-1a over UTF-16 code units, hex. */
export function contentRevision(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${text.length.toString(16)}-${hash.toString(16).padStart(8, '0')}`;
}

export interface InMemoryConfigStoreOptions<TState> {
  readonly codec: ConfigDocumentCodec<TState>;
  readonly location?: string;
  readonly initial?: string;
  readonly warn?: (message: string) => void;
}

/**
 * The reference implementation: one document in memory, every write a whole
 * replace under the codec's floor and the caller's guard. Single-process, so
 * the critical section is the synchronous body of each method.
 */
export function createInMemoryConfigStore<TState>(options: InMemoryConfigStoreOptions<TState>): ConfigStore<TState> {
  const location = options.location ?? 'memory://config';
  const warn = options.warn ?? (() => undefined);
  let document: string | undefined = options.initial;

  function durableState(): TState | undefined {
    return document === undefined ? undefined : options.codec.parse(document, location).state;
  }

  return {
    location,
    async read() {
      if (document === undefined) return undefined;
      const parsed = options.codec.parse(document, location);
      const resolved = parsed.rewrite === true ? parsed.rewriteState ?? parsed.state : parsed.state;
      if (parsed.rewrite === true) document = options.codec.serialize(resolved);
      for (const notice of parsed.notices ?? []) warn(notice);
      return resolved;
    },
    async write(state, writeOptions) {
      const durable = durableState();
      writeOptions?.guard?.(durable);
      options.codec.assertWrite(durable, state);
      document = options.codec.serialize(state);
    },
    async createIfAbsent(state) {
      if (document !== undefined) return false;
      options.codec.assertWrite(undefined, state);
      document = options.codec.serialize(state);
      return true;
    },
    async revision() {
      return document === undefined ? undefined : contentRevision(document);
    },
  };
}
