// How key records leave the control API: the view (never a verifier), and the
// directory's filters and keyset cursor.
//
// The directory is read from the service's in-memory model rather than the
// store: it is the model the gate authorized against, so a list can never show
// a row a GET of the same key would refuse, and a scoped reader's filter (an
// OR over its grants' scopes) applies exactly. Only the last-use times, which
// are high churn and outside the model, are read from the store.

import type { SecretState } from '@tokedex/gateway-dashboard/user-management';
import { accessTokenPreview } from '../auth/access-token.js';
import { tokenPreview } from '../auth/virtual-key-token.js';
import { filterFingerprint, opaqueCursor } from '../observability/read-api/cursor.js';
import {
  AccessApiError,
  invalid,
  iso,
  isoOrNull,
  keyEffectiveStatus,
  keyResource,
  scopeFilterAdmits,
  type AccessKeyRecord,
  type KeyEffectiveStatus,
  type KeyType,
  type ScopeFilterResult,
} from './contract/index.js';
import { PLAYGROUND_TAG } from './playground-keys.js';

export interface KeyUsageView {
  readonly generation: number;
  /** ISO-8601. */
  readonly lastUsedAt: string;
}

function secretState(record: AccessKeyRecord, generation: number, verifier: string | null, notAfter: number | null, now: number): SecretState {
  if (verifier === null) return 'retired';
  const current = Math.max(...record.secrets.filter((secret) => secret.verifier !== null).map((secret) => secret.generation));
  if (generation === current) return 'current';
  return notAfter !== null && now < notAfter ? 'grace' : 'retired';
}

function latest(values: readonly string[]): string | null {
  return values.length === 0 ? null : values.reduce((left, right) => (left > right ? left : right));
}

/**
 * The public shape of a key. The token preview names the key exactly and
 * discloses nothing; verifiers never leave the service.
 */
export function keyView(record: AccessKeyRecord, usage: readonly KeyUsageView[], now: number) {
  const used = new Map(usage.map((entry) => [entry.generation, entry.lastUsedAt]));
  const live = record.secrets.filter((secret) => secret.verifier !== null);
  const current = live[live.length - 1];
  const legacyFormat = current?.format === 'v1';
  const prefix = record.type === 'inference' ? 'ik' : 'mk';
  const common = {
    object: record.type === 'inference' ? 'inference_key' as const : 'management_key' as const,
    id: record.keyId,
    name: record.name,
    description: record.description,
    preview: legacyFormat ? tokenPreview(record.keyId) : accessTokenPreview(prefix, record.keyId),
    status: keyEffectiveStatus(record, now),
    owner: { kind: record.owner.kind, userId: record.owner.userId, workspaceId: record.owner.workspaceId },
  };
  const policy = record.type === 'inference' ? { allowedModels: record.allowedModels, allowedProviders: record.allowedProviders } : { grants: record.grants, preset: record.preset };
  return {
    ...common,
    ...policy,
    limits: { rpm: record.limits.rpm },
    tags: record.tags,
    // The workspaces record of the key (the template, policy revisions and
    // role it was minted under), declared fields only and never a grant.
    extensions: record.extensions,
    heldBy: record.heldBy,
    createdAt: iso(record.createdAt),
    createdBy: record.createdBy,
    updatedAt: iso(record.updatedAt),
    expiresAt: isoOrNull(record.expiresAt),
    disabledAt: isoOrNull(record.disabledAt),
    revokedAt: isoOrNull(record.revokedAt),
    revokedReason: record.revokedReason,
    lastUsedAt: latest([...used.values()]),
    legacyFormat,
    revision: record.recordRevision,
    secrets: record.secrets.map((secret) => ({
      generation: secret.generation,
      state: secretState(record, secret.generation, secret.verifier, secret.notAfter, now),
      format: secret.format,
      createdAt: iso(secret.createdAt),
      notAfter: isoOrNull(secret.notAfter),
      retiredAt: isoOrNull(secret.retiredAt),
      lastUsedAt: used.get(secret.generation) ?? null,
    })),
  };
}

// ── The directory ────────────────────────────────────────────────────────────

const EFFECTIVE_STATUSES: readonly KeyEffectiveStatus[] = ['active', 'disabled', 'revoked', 'expired', 'awaiting_pickup'];
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const DURATION = /^([1-9][0-9]{0,3})([hd])$/;
const HOUR_MS = 3_600_000;
const MAX_WINDOW_MS = 366 * 24 * HOUR_MS;

export interface KeyListFilters {
  readonly status?: readonly KeyEffectiveStatus[];
  /** The holder principal (`owner.userId`). */
  readonly ownerUserId?: string;
  readonly workspaceId?: string;
  readonly heldByUserId?: string;
  readonly tag?: string;
  readonly q?: string;
  /** `expiring=7d`: live keys that expire within the window. */
  readonly expiringWithinMs?: number;
  /** `idle=30d`: keys never used, or last used longer ago than the window. */
  readonly idleForMs?: number;
  /** `outsideLimits=true`: API keys that outlive their workspace's longest key life. */
  readonly outsideLimits?: true;
  readonly includePlayground: boolean;
}

export interface KeyListQuery {
  readonly filters: KeyListFilters;
  readonly limit: number;
  readonly cursor: string | undefined;
}

function window(raw: string, param: string): number {
  const match = DURATION.exec(raw);
  const ms = match === null ? NaN : Number(match[1]) * (match[2] === 'd' ? 24 * HOUR_MS : HOUR_MS);
  if (!Number.isFinite(ms) || ms > MAX_WINDOW_MS) throw invalid(param, `${param} is a window such as 7d or 12h, at most 366d`);
  return ms;
}

/** `self` names the calling principal; anything else is taken as an id and simply matches nothing if it is not one. */
function principalParam(raw: string, self: string | null, param: string): string {
  if (raw !== 'self') return raw;
  if (self === null) throw invalid(param, `${param}=self needs a principal that has a user id`);
  return self;
}

/** Raw first values, before empty/default handling or numeric and duration normalization. */
export function readKeyListQueryWire(query: URLSearchParams) {
  return {
    status: query.get('status'),
    limit: query.get('limit'),
    includePlayground: query.get('includePlayground'),
    outsideLimits: query.get('outsideLimits'),
    owner: query.get('owner'),
    heldBy: query.get('heldBy'),
    workspaceId: query.get('workspaceId'),
    tag: query.get('tag'),
    q: query.get('q'),
    expiring: query.get('expiring'),
    idle: query.get('idle'),
    cursor: query.get('cursor'),
  };
}

export function parseKeyListQuery(query: URLSearchParams, self: string | null): KeyListQuery {
  const wire = readKeyListQueryWire(query);
  const read = (name: keyof typeof wire): string | undefined => {
    const value = wire[name];
    return value === null || value === '' ? undefined : value;
  };
  const status = read('status')?.split(',').map((value) => value.trim());
  if (status?.some((value) => !(EFFECTIVE_STATUSES as readonly string[]).includes(value))) {
    throw invalid('status', `status is a comma-separated list of ${EFFECTIVE_STATUSES.join(', ')}`);
  }
  const rawLimit = read('limit');
  const limit = rawLimit === undefined ? DEFAULT_LIMIT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw invalid('limit', `limit is an integer from 1 to ${MAX_LIMIT}`);
  const includePlayground = read('includePlayground');
  if (includePlayground !== undefined && includePlayground !== 'true' && includePlayground !== 'false') throw invalid('includePlayground', 'includePlayground is true or false');
  const outsideLimits = read('outsideLimits');
  if (outsideLimits !== undefined && outsideLimits !== 'true' && outsideLimits !== 'false') throw invalid('outsideLimits', 'outsideLimits is true or false');
  const owner = read('owner');
  const heldBy = read('heldBy');
  const workspaceId = read('workspaceId');
  const tag = read('tag');
  const q = read('q');
  const expiring = read('expiring');
  const idle = read('idle');
  return {
    filters: {
      ...(status === undefined ? {} : { status: status as KeyEffectiveStatus[] }),
      ...(owner === undefined ? {} : { ownerUserId: principalParam(owner, self, 'owner') }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(heldBy === undefined ? {} : { heldByUserId: principalParam(heldBy, self, 'heldBy') }),
      ...(tag === undefined ? {} : { tag }),
      ...(q === undefined ? {} : { q: q.toLowerCase() }),
      ...(expiring === undefined ? {} : { expiringWithinMs: window(expiring, 'expiring') }),
      ...(idle === undefined ? {} : { idleForMs: window(idle, 'idle') }),
      ...(outsideLimits === 'true' ? { outsideLimits: true as const } : {}),
      includePlayground: includePlayground === 'true',
    },
    limit,
    cursor: read('cursor'),
  };
}

/** Whether a key outlives its workspace's policy: the workspaces model answers, so this module holds no workspace state. */
export type OutsideLimits = (record: AccessKeyRecord) => boolean;

function matches(record: AccessKeyRecord, filters: KeyListFilters, now: number, outsideLimits: OutsideLimits): boolean {
  if (filters.status !== undefined && !filters.status.includes(keyEffectiveStatus(record, now))) return false;
  if (filters.ownerUserId !== undefined && record.owner.userId !== filters.ownerUserId) return false;
  if (filters.workspaceId !== undefined && record.owner.workspaceId !== filters.workspaceId) return false;
  if (filters.heldByUserId !== undefined && record.heldBy?.userId !== filters.heldByUserId) return false;
  if (filters.tag !== undefined && !record.tags.includes(filters.tag)) return false;
  if (!filters.includePlayground && record.tags.includes(PLAYGROUND_TAG)) return false;
  if (filters.q !== undefined && !record.name.toLowerCase().includes(filters.q) && !record.keyId.toLowerCase().startsWith(filters.q)) return false;
  if (filters.expiringWithinMs !== undefined) {
    if (record.status === 'revoked' || record.expiresAt === null || record.expiresAt <= now || record.expiresAt > now + filters.expiringWithinMs) return false;
  }
  if (filters.outsideLimits === true && !outsideLimits(record)) return false;
  return true;
}

/** The cursor carries the filters' fingerprint, so a cursor replayed against other filters is refused, never misread. */
function filterHash(type: KeyType, filters: KeyListFilters): string {
  return filterFingerprint(JSON.stringify([type, filters]));
}

/** A page's cursor: the last key id it showed. */
const { encode: encodeCursor, decode: decodeCursor } = opaqueCursor<string>({
  pack: (keyId) => ({ k: keyId }),
  unpack: ({ k }) => (typeof k === 'string' ? k : undefined),
  filterField: 'f',
  refuse: (message) => new AccessApiError('invalid_cursor', message, { param: 'cursor' }),
});

export interface KeyListPage {
  readonly records: readonly AccessKeyRecord[];
  readonly next: string | null;
  /** The page's last use, when the idle filter already read it. */
  readonly usage?: ReadonlyMap<string, readonly KeyUsageView[]>;
}

export type LastUseReader = (keyIds: readonly string[]) => Promise<ReadonlyMap<string, readonly KeyUsageView[]>>;

/**
 * The `count` records with the highest key ids, highest first: a page and the
 * row that says another follows, without sorting every match to find them.
 */
function newest(records: Iterable<AccessKeyRecord>, count: number): AccessKeyRecord[] {
  const top: AccessKeyRecord[] = [];
  for (const record of records) {
    if (top.length === count && record.keyId <= top[count - 1]!.keyId) continue;
    let low = 0;
    let high = top.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (top[mid]!.keyId > record.keyId) low = mid + 1;
      else high = mid;
    }
    top.splice(low, 0, record);
    if (top.length > count) top.pop();
  }
  return top;
}

/** One page of the directory, newest key first, holding only rows the principal's filter admits. */
export async function listKeyPage(
  records: Iterable<AccessKeyRecord>,
  type: KeyType,
  scope: ScopeFilterResult,
  query: KeyListQuery,
  now: number,
  lastUse: LastUseReader,
  outsideLimits: OutsideLimits,
): Promise<KeyListPage> {
  const hash = filterHash(type, query.filters);
  const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, hash);
  let candidates = [...records]
    .filter((record) => record.type === type && scopeFilterAdmits(scope, keyResource(record.owner)) && matches(record, query.filters, now, outsideLimits))
    .filter((record) => after === undefined || record.keyId < after);
  const idleFor = query.filters.idleForMs;
  let usage: ReadonlyMap<string, readonly KeyUsageView[]> | undefined;
  if (idleFor !== undefined) {
    const read = await lastUse(candidates.map((record) => record.keyId));
    const cutoff = new Date(now - idleFor).toISOString();
    candidates = candidates.filter((record) => {
      const last = latest((read.get(record.keyId) ?? []).map((entry) => entry.lastUsedAt));
      return last === null || last < cutoff;
    });
    usage = read;
  }
  const shown = newest(candidates, query.limit + 1);
  const page = shown.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    records: page,
    next: shown.length > query.limit && last !== undefined ? encodeCursor(last.keyId, hash) : null,
    ...(usage === undefined ? {} : { usage }),
  };
}
