import { CanonicalInputSchema, assertCredentialAffinity, canonicalStringify, type InputItem } from '@tokedex/core/ir';
import {
  encodePublicToolTurnRecord,
  parsePublicToolTurnRecord,
  parseStoredPublicToolTurn,
  type PublicToolReplayStore,
  type PublicToolReplayWriteReservation,
  type PublicToolTurnRecord,
} from './public-tool-replay.js';

// The response continuation port: `previous_response_id` and `store: true`
// state for the public Responses dialect. A record is the caller-owned
// history (prior input plus the assistant output) keyed by the owning
// principal, so a follow-up request can be materialized and pinned to the
// deployment that served the original. Gateway variants implement it over their store
// (in-memory, D1, Postgres, Redis); the record codec and bounds live here so
// every backend enforces the same limits.

export interface StoredResponseContinuation {
  readonly schemaVersion: 1;
  readonly responseId: string;
  readonly ownerKey: string;
  readonly publicModelGroup: string;
  readonly originDeploymentId: string;
  /** Private proof of the credential that served this stored turn. */
  readonly credentialAffinity?: string;
  readonly history: readonly InputItem[];
  readonly createdAt: number;
  readonly expiresAt: number;
  /**
   * Compiled native Responses continuation is a scoped provider handle, not a
   * portable replay-state envelope.  It may be used only by the exact admitted
   * revision/content/group/deployment that issued it.
   */
  readonly compiledNativeHandle?: {
    readonly tenantId: string;
    readonly configurationRevision: string;
    readonly configurationContentDigest: string;
    readonly groupId: string;
    /** Actual sealed Group that served this handle (may be a root fallback). */
    readonly servingGroupId: string;
    readonly deploymentId: string;
    readonly nativeResponseId: string;
    /** The ModelGroup the continuation was addressed through; absent for a DeploymentGroup. */
    readonly modelGroupId?: string;
  };
  /**
   * Canonical public history retained for a compiled target that expressly
   * authorizes portable history replay.  Unlike a provider handle, this pins
   * the exact sealed continuation domain and actual serving receipt.
   */
  readonly compiledCanonicalHistory?: {
    readonly tenantId: string;
    readonly configurationRevision: string;
    readonly configurationContentDigest: string;
    readonly groupId: string;
    readonly servingGroupId: string;
    readonly deploymentId: string;
    readonly continuationDomainId: string;
    readonly continuationPolicyId: string;
    /** The ModelGroup the continuation was addressed through; absent for a DeploymentGroup. */
    readonly modelGroupId?: string;
  };
}

export interface ResponseContinuationStore {
  get(responseId: string, ownerKey: string): Promise<StoredResponseContinuation | undefined>;
  put(record: StoredResponseContinuation): Promise<void>;
}

/**
 * An opaque, owner-bound slot for one future response-continuation write.
 * Gateways that promise `store: true` before opening an upstream stream use this
 * stronger port: a readiness probe cannot safely reserve aggregate capacity.
 */
export interface ResponseContinuationWriteReservation {
  commit(record: StoredResponseContinuation): Promise<void>;
  /**
   * Gives the held capacity back. Releasing after a commit, or twice, does
   * nothing: a committed record stays, so a caller may always release in cleanup.
   */
  release(): Promise<void>;
}

export interface ReservableResponseContinuationStore extends ResponseContinuationStore {
  reserveWrite(request: ResponseContinuationWriteRequest): Promise<ResponseContinuationWriteReservation>;
}

export interface ResponseContinuationWriteRequest {
  readonly ownerKey: string;
  /** Upper bound held until the reservation is committed, released, or expires. */
  readonly maximumBytes: number;
  readonly expiresAt: number;
}

export class ResponseContinuationBoundsError extends Error {
  constructor() {
    super('Response continuation is too large.');
    this.name = 'ResponseContinuationBoundsError';
  }
}

/** A stored turn refused before any upstream work, because its input alone exceeds the record bound. */
export class ResponseContinuationInputTooLargeError extends ResponseContinuationBoundsError {
  constructor() {
    super();
    this.name = 'ResponseContinuationInputTooLargeError';
  }
}

/** A Chat or Messages tool-call turn too large for its replay record, which has no stateless switch. */
export class PublicToolTurnTooLargeError extends ResponseContinuationBoundsError {
  constructor() {
    super();
    this.name = 'PublicToolTurnTooLargeError';
  }
}

/**
 * Which ceiling is full: the caller's own retention, or the whole store.
 * A caller can act on the first and not on the second, so gateways word them
 * apart.  Uses that are not a ceiling at all (an immutable record already
 * holding the identity, a settled reservation) leave it at `store`, which
 * attributes nothing to the caller.
 */
export type ResponseContinuationCapacityScope = 'owner' | 'store';

/** Aggregate retention is full; unlike a record-size violation this is retryable. */
export class ResponseContinuationCapacityError extends Error {
  readonly scope: ResponseContinuationCapacityScope;

  constructor(scope: ResponseContinuationCapacityScope = 'store') {
    super('Response continuation store capacity is exhausted.');
    this.name = 'ResponseContinuationCapacityError';
    this.scope = scope;
  }
}

export class ResponseContinuationKeyError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = 'ResponseContinuationKeyError';
  }
}

export class ResponseContinuationCorruptError extends TypeError {
  constructor(cause: unknown) {
    super('Stored response continuation is invalid.', { cause });
    this.name = 'ResponseContinuationCorruptError';
  }
}

export class ResponseContinuationConfigurationError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = 'ResponseContinuationConfigurationError';
  }
}

export class ResponseContinuationStoreUnavailableError extends Error {
  constructor(cause: unknown) {
    super('The response continuation store is unavailable.', { cause });
    this.name = 'ResponseContinuationStoreUnavailableError';
  }
}

export const MAX_RESPONSE_CONTINUATION_RECORD_BYTES = 1_500_000;
/** The most canonical stream bytes a gateway or Engine holds in memory for one request. */
export const MAX_BUFFERED_STREAM_BYTES = 8 * MAX_RESPONSE_CONTINUATION_RECORD_BYTES;
const MAX_KEY_BYTES = 8 * 1024;
const DEFAULT_MAX_RECORDS = 65_536;
const DEFAULT_MAX_RECORDS_PER_OWNER = 4_096;
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MAX_BYTES_PER_OWNER = 64 * 1024 * 1024;
const utf8 = new TextEncoder();
const CANONICAL_HISTORY_AUTHORITY_KEYS = [
  'tenantId', 'configurationRevision', 'configurationContentDigest', 'groupId',
  'servingGroupId', 'deploymentId', 'continuationDomainId', 'continuationPolicyId',
] as const;

function byteLength(value: string): number {
  return utf8.encode(value).byteLength;
}

/**
 * Whether a turn cannot be stored, known before it is dispatched. Its input,
 * inline files and images included, is a lower bound on the record, which
 * also holds the output and metadata.
 */
export function responseContinuationInputExceedsRecord(input: readonly InputItem[]): boolean {
  return byteLength(JSON.stringify(input)) > MAX_RESPONSE_CONTINUATION_RECORD_BYTES;
}

export function assertResponseContinuationKey(value: string, name: string): void {
  if (value.length === 0 || byteLength(value) > MAX_KEY_BYTES) {
    throw new ResponseContinuationKeyError(`${name} is invalid.`);
  }
}

function assertCanonicalHistoryAuthority(value: unknown): asserts value is NonNullable<StoredResponseContinuation['compiledCanonicalHistory']> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('Stored compiled canonical continuation is malformed.');
  const record = value as Record<string, unknown>;
  const keys = record['modelGroupId'] === undefined ? CANONICAL_HISTORY_AUTHORITY_KEYS : [...CANONICAL_HISTORY_AUTHORITY_KEYS, 'modelGroupId'];
  if (Object.keys(record).length !== keys.length || Object.keys(record).some((key) => !(keys as readonly string[]).includes(key))) {
    throw new TypeError('Stored compiled canonical continuation is malformed.');
  }
  for (const key of keys) {
    if (typeof record[key] !== 'string' || record[key].length === 0) throw new TypeError('Stored compiled canonical continuation is malformed.');
    assertResponseContinuationKey(record[key], `Compiled canonical continuation ${key}`);
  }
}

function modelGroupOf(value: unknown): { readonly modelGroupId?: string } {
  const modelGroupId = (value as Record<string, unknown>)['modelGroupId'];
  if (modelGroupId === undefined) return {};
  if (typeof modelGroupId !== 'string' || modelGroupId.length === 0) throw new TypeError('Stored compiled response continuation is malformed.');
  assertResponseContinuationKey(modelGroupId, 'Compiled response continuation ModelGroup');
  return { modelGroupId };
}

/** Parse a stored JSON record, throwing a TypeError on any malformation. */
export function parseResponseContinuationRecord(value: string): StoredResponseContinuation {
  const parsed = JSON.parse(value) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new TypeError('Stored response continuation is malformed.');
  }
  const record = parsed as Record<string, unknown>;
  const credentialAffinity = record['credentialAffinity'];
  assertCredentialAffinity(credentialAffinity);
  if (
    record['schemaVersion'] !== 1 ||
    typeof record['responseId'] !== 'string' ||
    typeof record['ownerKey'] !== 'string' ||
    typeof record['publicModelGroup'] !== 'string' ||
    typeof record['originDeploymentId'] !== 'string' ||
    typeof record['createdAt'] !== 'number' ||
    !Number.isFinite(record['createdAt']) ||
    typeof record['expiresAt'] !== 'number' ||
    !Number.isFinite(record['expiresAt'])
  ) {
    throw new TypeError('Stored response continuation is malformed.');
  }
  const history = CanonicalInputSchema.parse(record['history']);
  if (!Array.isArray(history)) {
    throw new TypeError('Stored response continuation history is malformed.');
  }
  const compiled = record['compiledNativeHandle'];
  const canonical = record['compiledCanonicalHistory'];
  if (compiled !== undefined && canonical !== undefined) {
    throw new TypeError('Stored compiled response continuation has ambiguous authority.');
  }
  if (compiled !== undefined && (
    typeof compiled !== 'object' || compiled === null || Array.isArray(compiled)
    || typeof (compiled as Record<string, unknown>)['tenantId'] !== 'string'
    || typeof (compiled as Record<string, unknown>)['configurationRevision'] !== 'string'
    || typeof (compiled as Record<string, unknown>)['configurationContentDigest'] !== 'string'
    || typeof (compiled as Record<string, unknown>)['groupId'] !== 'string'
    || typeof (compiled as Record<string, unknown>)['servingGroupId'] !== 'string'
    || typeof (compiled as Record<string, unknown>)['deploymentId'] !== 'string'
    || typeof (compiled as Record<string, unknown>)['nativeResponseId'] !== 'string'
  )) {
    throw new TypeError('Stored compiled response continuation is malformed.');
  }
  if (canonical !== undefined) assertCanonicalHistoryAuthority(canonical);
  return {
    schemaVersion: 1,
    responseId: record['responseId'],
    ownerKey: record['ownerKey'],
    publicModelGroup: record['publicModelGroup'],
    originDeploymentId: record['originDeploymentId'],
    ...(credentialAffinity === undefined ? {} : { credentialAffinity }),
    history,
    createdAt: record['createdAt'],
    expiresAt: record['expiresAt'],
    ...(compiled === undefined ? {} : { compiledNativeHandle: {
      tenantId: (compiled as Record<string, string>)['tenantId']!,
      configurationRevision: (compiled as Record<string, string>)['configurationRevision']!,
      configurationContentDigest: (compiled as Record<string, string>)['configurationContentDigest']!,
      groupId: (compiled as Record<string, string>)['groupId']!,
      servingGroupId: (compiled as Record<string, string>)['servingGroupId']!,
      deploymentId: (compiled as Record<string, string>)['deploymentId']!,
      nativeResponseId: (compiled as Record<string, string>)['nativeResponseId']!,
      ...modelGroupOf(compiled),
    } }),
    ...(canonical === undefined ? {} : { compiledCanonicalHistory: {
      tenantId: (canonical as Record<string, string>)['tenantId']!,
      configurationRevision: (canonical as Record<string, string>)['configurationRevision']!,
      configurationContentDigest: (canonical as Record<string, string>)['configurationContentDigest']!,
      groupId: (canonical as Record<string, string>)['groupId']!,
      servingGroupId: (canonical as Record<string, string>)['servingGroupId']!,
      deploymentId: (canonical as Record<string, string>)['deploymentId']!,
      continuationDomainId: (canonical as Record<string, string>)['continuationDomainId']!,
      continuationPolicyId: (canonical as Record<string, string>)['continuationPolicyId']!,
      ...modelGroupOf(canonical),
    } }),
  };
}

/** Parse a stored record, wrapping malformation as a corrupt-store error. */
export function parseStoredResponseContinuation(value: string): StoredResponseContinuation {
  try {
    return parseResponseContinuationRecord(value);
  } catch (error) {
    throw new ResponseContinuationCorruptError(error);
  }
}

/** Validate keys and bounds, then encode canonically for storage. */
export function encodeResponseContinuationRecord(record: StoredResponseContinuation): string {
  assertCredentialAffinity(record.credentialAffinity);
  assertResponseContinuationKey(record.responseId, 'Response continuation ID');
  assertResponseContinuationKey(record.ownerKey, 'Response continuation owner');
  assertResponseContinuationKey(record.publicModelGroup, 'Response continuation model group');
  assertResponseContinuationKey(record.originDeploymentId, 'Response continuation deployment');
  if (record.compiledNativeHandle !== undefined) {
    assertResponseContinuationKey(record.compiledNativeHandle.tenantId, 'Compiled response continuation tenant');
    assertResponseContinuationKey(record.compiledNativeHandle.configurationRevision, 'Compiled response continuation revision');
    assertResponseContinuationKey(record.compiledNativeHandle.configurationContentDigest, 'Compiled response continuation content digest');
    assertResponseContinuationKey(record.compiledNativeHandle.groupId, 'Compiled response continuation group');
    assertResponseContinuationKey(record.compiledNativeHandle.servingGroupId, 'Compiled response continuation serving group');
    assertResponseContinuationKey(record.compiledNativeHandle.deploymentId, 'Compiled response continuation deployment');
    assertResponseContinuationKey(record.compiledNativeHandle.nativeResponseId, 'Compiled response continuation native response');
    modelGroupOf(record.compiledNativeHandle);
  }
  if (record.compiledCanonicalHistory !== undefined) {
    if (record.compiledNativeHandle !== undefined) throw new TypeError('Response continuation has ambiguous compiled authority.');
    assertCanonicalHistoryAuthority(record.compiledCanonicalHistory);
  }
  const history = CanonicalInputSchema.parse(record.history);
  if (!Array.isArray(history)) {
    throw new TypeError('Response continuation history must be an item array.');
  }
  const encoded = canonicalStringify({ ...record, history });
  if (byteLength(encoded) > MAX_RESPONSE_CONTINUATION_RECORD_BYTES) {
    throw new ResponseContinuationBoundsError();
  }
  return encoded;
}

export function createInMemoryResponseContinuationStore(
  options: {
    readonly now?: () => number;
    readonly maxRecords?: number;
    readonly maxRecordsPerOwner?: number;
    readonly maxBytes?: number;
    readonly maxBytesPerOwner?: number;
  } = {},
): ReservableResponseContinuationStore & PublicToolReplayStore {
  const now = options.now ?? Date.now;
  const maxRecords = options.maxRecords ?? DEFAULT_MAX_RECORDS;
  const maxRecordsPerOwner = options.maxRecordsPerOwner ?? DEFAULT_MAX_RECORDS_PER_OWNER;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxBytesPerOwner = options.maxBytesPerOwner ?? Math.min(DEFAULT_MAX_BYTES_PER_OWNER, Math.floor(maxBytes / 4));
  for (const [name, value] of Object.entries({ maxRecords, maxRecordsPerOwner, maxBytes, maxBytesPerOwner })) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new ResponseContinuationConfigurationError(`${name} must be a positive safe integer.`);
  }
  const records = new Map<string, { readonly encoded: string; readonly ownerKey: string; readonly expiresAt: number; readonly bytes: number; readonly sequence: number }>();
  let sequence = 0;
  const reservations = new Map<string, { readonly ownerKey: string; readonly maximumBytes: number; readonly expiresAt: number; readonly publicToolRecordId?: string }>();
  const key = (ownerKey: string, responseId: string) => `${ownerKey}\u0000${responseId}`;
  const ownerUsage = (ownerKey: string): { records: number; bytes: number } => {
    let count = 0;
    let bytes = 0;
    for (const entry of records.values()) if (entry.ownerKey === ownerKey) { count += 1; bytes += entry.bytes; }
    for (const entry of reservations.values()) if (entry.ownerKey === ownerKey) { count += 1; bytes += entry.maximumBytes; }
    return { records: count, bytes };
  };
  const usage = (): { records: number; bytes: number } => {
    let bytes = 0;
    for (const entry of records.values()) bytes += entry.bytes;
    for (const entry of reservations.values()) bytes += entry.maximumBytes;
    return { records: records.size + reservations.size, bytes };
  };
  const prune = (): void => {
    const at = now();
    for (const [id, entry] of records) if (entry.expiresAt <= at) records.delete(id);
    for (const [id, reservation] of reservations) if (reservation.expiresAt <= at) reservations.delete(id);
  };
  // Resolve a replacement only after pruning.  An expired entry may have
  // occupied this key before pruning, but it cannot be subtracted from the
  // already-pruned aggregate a second time.
  const exceedsCapacity = (ownerKey: string, bytes: number, replacingKey?: string): boolean => {
    const replacing = replacingKey === undefined ? undefined : records.get(replacingKey);
    const current = usage();
    const owner = ownerUsage(ownerKey);
    const replacementRecords = replacing === undefined ? 0 : 1;
    const replacementBytes = replacing === undefined ? 0 : replacing.bytes;
    const ownerReplacementRecords = replacing?.ownerKey === ownerKey ? replacementRecords : 0;
    const ownerReplacementBytes = replacing?.ownerKey === ownerKey ? replacementBytes : 0;
    return current.records - replacementRecords + 1 > maxRecords
      || current.bytes - replacementBytes + bytes > maxBytes
      || owner.records - ownerReplacementRecords + 1 > maxRecordsPerOwner
      || owner.bytes - ownerReplacementBytes + bytes > maxBytesPerOwner;
  };
  const ownerCommitted = (ownerKey: string): { records: number; bytes: number } => {
    let count = 0;
    let bytes = 0;
    for (const entry of records.values()) if (entry.ownerKey === ownerKey) { count += 1; bytes += entry.bytes; }
    return { records: count, bytes };
  };
  /** The record the owner loses first: soonest to expire, then first written. */
  const nextEviction = (ownerKey: string, exceptKey?: string): string | undefined => {
    let chosen: string | undefined;
    let expiresAt = Number.POSITIVE_INFINITY;
    let sequence = Number.POSITIVE_INFINITY;
    for (const [id, entry] of records) {
      if (entry.ownerKey !== ownerKey || id === exceptKey) continue;
      if (entry.expiresAt > expiresAt || (entry.expiresAt === expiresAt && entry.sequence >= sequence)) continue;
      chosen = id;
      expiresAt = entry.expiresAt;
      sequence = entry.sequence;
    }
    return chosen;
  };
  /**
   * Which ceiling the write cannot clear even with every one of the owner's
   * committed records gone, which is the most eviction can free.  Reservation
   * bytes and other owners' records are not the owner's to give, so a write
   * they block is refused before anything is deleted.
   */
  const unfittable = (ownerKey: string, bytes: number): ResponseContinuationCapacityScope | undefined => {
    const evictable = ownerCommitted(ownerKey);
    const owner = ownerUsage(ownerKey);
    if (owner.records - evictable.records + 1 > maxRecordsPerOwner || owner.bytes - evictable.bytes + bytes > maxBytesPerOwner) return 'owner';
    const current = usage();
    if (current.records - evictable.records + 1 > maxRecords || current.bytes - evictable.bytes + bytes > maxBytes) return 'store';
    return undefined;
  };
  // One custody record is written per tool turn, so a ceiling that refuses
  // would lock an owner out of tool use for the rest of the retention window.
  // The owner's own records give way instead, soonest-expiring first, and an
  // evicted record then replays like an expired one.  Another owner's records
  // and every live reservation are out of scope.
  const claimCapacity = (ownerKey: string, bytes: number, replacingKey?: string): void => {
    prune();
    const blocked = unfittable(ownerKey, bytes);
    if (blocked !== undefined) throw new ResponseContinuationCapacityError(blocked);
    while (exceedsCapacity(ownerKey, bytes, replacingKey)) {
      const evictable = nextEviction(ownerKey, replacingKey);
      if (evictable === undefined) throw new ResponseContinuationCapacityError();
      records.delete(evictable);
    }
  };
  const isPublicToolRecord = (encoded: string): boolean => {
    try {
      return parsePublicToolTurnRecord(encoded).kind === 'public-tool-turn';
    } catch {
      return false;
    }
  };
  return {
    async get(responseId, ownerKey) {
      prune();
      const stored = records.get(key(ownerKey, responseId));
      if (stored === undefined) return undefined;
      // Canonical bytes are retained; each caller gets a fresh immutable-safe parse.
      return parseResponseContinuationRecord(stored.encoded);
    },
    async put(record) {
      const encoded = encodeResponseContinuationRecord(record);
      const id = key(record.ownerKey, record.responseId);
      const existing = records.get(id);
      // Existing Responses semantics remain UPSERT, but a public-tool handle is
      // immutable and must never be replaced through this legacy entry point.
      if (existing !== undefined && isPublicToolRecord(existing.encoded)) throw new ResponseContinuationCapacityError();
      claimCapacity(record.ownerKey, byteLength(encoded), id);
      records.set(id, { encoded, ownerKey: record.ownerKey, expiresAt: record.expiresAt, bytes: byteLength(encoded), sequence: (sequence += 1) });
    },
    async getPublicToolTurn(recordId, ownerKey) {
      assertResponseContinuationKey(recordId, 'Public tool replay record ID');
      assertResponseContinuationKey(ownerKey, 'Public tool replay owner');
      prune();
      const stored = records.get(key(ownerKey, recordId));
      if (stored === undefined) return undefined;
      const record = parseStoredPublicToolTurn(stored.encoded);
      if (record.ownerKey !== ownerKey || record.recordId !== recordId) {
        throw new ResponseContinuationCorruptError(new TypeError('Stored public tool replay identity is invalid.'));
      }
      return record;
    },
    async reservePublicToolTurn(request) {
      assertResponseContinuationKey(request.ownerKey, 'Public tool replay owner');
      assertResponseContinuationKey(request.recordId, 'Public tool replay record ID');
      if (!Number.isSafeInteger(request.maximumBytes) || request.maximumBytes <= 0 || request.maximumBytes > MAX_RESPONSE_CONTINUATION_RECORD_BYTES) {
        throw new ResponseContinuationBoundsError();
      }
      if (!Number.isSafeInteger(request.expiresAt) || request.expiresAt <= now()) throw new ResponseContinuationCapacityError();
      const recordKey = key(request.ownerKey, request.recordId);
      if (records.has(recordKey)) throw new ResponseContinuationCapacityError();
      claimCapacity(request.ownerKey, request.maximumBytes);
      const id = crypto.randomUUID();
      reservations.set(id, {
        ownerKey: request.ownerKey,
        maximumBytes: request.maximumBytes,
        expiresAt: request.expiresAt,
        publicToolRecordId: request.recordId,
      });
      let settled = false;
      return Object.freeze({
        commit: async (record: PublicToolTurnRecord): Promise<void> => {
          if (settled) throw new ResponseContinuationCapacityError();
          prune();
          const reservation = reservations.get(id);
          if (
            reservation === undefined
            || reservation.publicToolRecordId !== record.recordId
            || reservation.ownerKey !== record.ownerKey
            || reservation.expiresAt !== record.expiresAt
          ) throw new ResponseContinuationCapacityError();
          const encoded = encodePublicToolTurnRecord(record);
          if (byteLength(encoded) > reservation.maximumBytes) throw new ResponseContinuationBoundsError();
          const target = key(record.ownerKey, record.recordId);
          // Atomic at the in-memory write boundary: a collision never replaces
          // a completed immutable record, including a concurrent reservation.
          if (records.has(target)) throw new ResponseContinuationCapacityError();
          reservations.delete(id);
          records.set(target, { encoded, ownerKey: record.ownerKey, expiresAt: record.expiresAt, bytes: byteLength(encoded), sequence: (sequence += 1) });
          settled = true;
        },
        release: async (): Promise<void> => {
          if (settled) return;
          reservations.delete(id);
          settled = true;
        },
      } satisfies PublicToolReplayWriteReservation);
    },
    async reserveWrite(request) {
      assertResponseContinuationKey(request.ownerKey, 'Response continuation owner');
      if (!Number.isSafeInteger(request.maximumBytes) || request.maximumBytes <= 0 || request.maximumBytes > MAX_RESPONSE_CONTINUATION_RECORD_BYTES) {
        throw new ResponseContinuationBoundsError();
      }
      if (!Number.isSafeInteger(request.expiresAt) || request.expiresAt <= now()) throw new ResponseContinuationCapacityError();
      claimCapacity(request.ownerKey, request.maximumBytes);
      const id = crypto.randomUUID();
      reservations.set(id, { ownerKey: request.ownerKey, maximumBytes: request.maximumBytes, expiresAt: request.expiresAt });
      let settled = false;
      return Object.freeze({
        commit: async (record: StoredResponseContinuation): Promise<void> => {
          if (settled) throw new ResponseContinuationCapacityError();
          prune();
          const reservation = reservations.get(id);
          if (reservation === undefined || reservation.ownerKey !== record.ownerKey) throw new ResponseContinuationCapacityError();
          const encoded = encodeResponseContinuationRecord(record);
          if (byteLength(encoded) > reservation.maximumBytes) throw new ResponseContinuationBoundsError();
          const recordId = key(record.ownerKey, record.responseId);
          const existing = records.get(recordId);
          // Existing Responses reservations preserve their documented UPSERT
          // behavior, except that no legacy response write may replace an
          // immutable public-tool custody record.
          if (existing !== undefined && isPublicToolRecord(existing.encoded)) throw new ResponseContinuationCapacityError();
          if (existing !== undefined) records.delete(recordId);
          reservations.delete(id);
          records.set(recordId, { encoded, ownerKey: record.ownerKey, expiresAt: record.expiresAt, bytes: byteLength(encoded), sequence: (sequence += 1) });
          settled = true;
        },
        release: async (): Promise<void> => {
          if (settled) return;
          reservations.delete(id);
          settled = true;
        },
      });
    },
  };
}
