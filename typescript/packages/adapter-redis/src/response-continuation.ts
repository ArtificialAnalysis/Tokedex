// The response continuation store on Redis: `previous_response_id` and
// `store: true` records, plus the write reservations the compiled runtime
// takes before it promises storage and opens an upstream stream.
//
// A reservation has to hold capacity, so this store keeps its own ledger
// rather than leaning on key TTLs: Redis expiry reclaims a payload but would
// never tell us to give its budget back. Two ledgers are kept, one per owner
// and one store-wide, each a ZSET scored by expiry plus a running total, and
// each pruned by score inside the same script that reads it. Both agree
// because both score on the record's own `expiresAt`.
//
// Every mutation runs as one Lua script, which Redis executes atomically:
// reserve, commit and release are each a single critical section, so two
// replicas racing on one owner cannot both win the last slot.
//
// Like the lease store beside it, this targets a single Redis rather than
// Cluster: one call spans an owner's keys and the store-wide ledger, which
// do not share a hash slot.

import {
  ResponseContinuationBoundsError,
  ResponseContinuationCapacityError,
  ResponseContinuationCorruptError,
  assertResponseContinuationKey,
  assertResponseContinuationFits,
  assertResponseContinuationWriteRequest,
  encodeResponseContinuationRecord,
  guardResponseContinuationStore,
  parseStoredResponseContinuation,
  resolveResponseContinuationCapacity,
  responseContinuationByteLength,
  type ReservableResponseContinuationStore,
  type ResponseContinuationCapacityOptions,
  type ResponseContinuationWriteReservation,
  type StoredResponseContinuation,
} from '@tokedex/engine';
import type { RedisClient } from './client.js';

export interface RedisResponseContinuationOptions extends ResponseContinuationCapacityOptions {
  readonly now?: () => number;
}

const SEP = '\u0000';
// Shared Lua prelude. `own*` keys hold one owner's ledger, `all*` the whole
// store's; a member is `r:<responseId>` for a record and `v:<reservationId>`
// for a reservation. The store-wide ZSET carries the owner and byte cost in
// its member so a store-wide prune needs no other owner's keys.
const PRELUDE = `
local now = tonumber(ARGV[1])
local owner = ARGV[2]
local ownZ, ownB, ownT, allZ, allT = KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5]
local SEP = string.char(0)

local function num(key, field)
  return tonumber(redis.call('HGET', key, field) or '0')
end

local function chunked(cmd, key, list)
  local i = 1
  while i <= #list do
    local stop = math.min(i + 255, #list)
    local args = { key }
    for k = i, stop do args[#args + 1] = list[k] end
    redis.call(cmd, unpack(args))
    i = stop + 1
  end
end

local function globalMember(member, bytes)
  return owner .. SEP .. member .. SEP .. bytes
end

-- Give back the budget of everything already expired, in both ledgers. Each
-- prunes only its own keys, so neither can subtract an entry the other has
-- already taken off the books.
--
-- How many entries a ledger holds is never tracked: that is ZCARD, which
-- cannot drift from the ZSET it counts. Only the byte totals and the
-- reservation hold are carried, since neither is derivable in O(1).
local function pruneOwner()
  local stale = redis.call('ZRANGEBYSCORE', ownZ, '-inf', now)
  if #stale == 0 then return end
  local freed, heldBytes, held = 0, 0, 0
  for i = 1, #stale do
    local bytes = tonumber(redis.call('HGET', ownB, stale[i]) or '0')
    freed = freed + bytes
    if string.sub(stale[i], 1, 2) == 'v:' then
      held = held + 1
      heldBytes = heldBytes + bytes
    end
  end
  -- The same range that was just read: a script is one critical section, so
  -- no member can slip in between the read and the removal.
  redis.call('ZREMRANGEBYSCORE', ownZ, '-inf', now)
  chunked('HDEL', ownB, stale)
  redis.call('HINCRBY', ownT, 'bytes', -freed)
  if held > 0 then
    redis.call('HINCRBY', ownT, 'held', -held)
    redis.call('HINCRBY', ownT, 'heldBytes', -heldBytes)
  end
end

local function pruneAll()
  local stale = redis.call('ZRANGEBYSCORE', allZ, '-inf', now)
  if #stale == 0 then return end
  local freed = 0
  for i = 1, #stale do
    freed = freed + (tonumber(string.match(stale[i], '([^%z]*)$')) or 0)
  end
  redis.call('ZREMRANGEBYSCORE', allZ, '-inf', now)
  redis.call('HINCRBY', allT, 'bytes', -freed)
end

-- Drop one member from both ledgers. The caller supplies its byte cost
-- because the store-wide member encodes it.
--
-- Each ledger's counters move only if THAT ledger still held the member. The
-- two prune independently, so one can already have dropped an expired entry
-- the other still carries; decrementing both regardless would subtract it
-- twice and understate capacity for the rest of the retention window.
local function forget(member, bytes, held)
  if redis.call('ZREM', ownZ, member) == 1 then
    redis.call('HDEL', ownB, member)
    redis.call('HINCRBY', ownT, 'bytes', -bytes)
    if held then
      redis.call('HINCRBY', ownT, 'held', -1)
      redis.call('HINCRBY', ownT, 'heldBytes', -bytes)
    end
  end
  if redis.call('ZREM', allZ, globalMember(member, bytes)) == 1 then
    redis.call('HINCRBY', allT, 'bytes', -bytes)
  end
end

-- Add a member, or resize one already there. A replacement gives its old cost
-- back through forget before the new one is added, so each ledger is
-- credited exactly once whichever of the two already pruned the entry.
local function remember(member, bytes, expiresAt, held)
  local previous = redis.call('HGET', ownB, member)
  if previous then forget(member, tonumber(previous), held) end
  redis.call('ZADD', ownZ, expiresAt, member)
  redis.call('HSET', ownB, member, bytes)
  redis.call('HINCRBY', ownT, 'bytes', bytes)
  redis.call('ZADD', allZ, expiresAt, globalMember(member, bytes))
  redis.call('HINCRBY', allT, 'bytes', bytes)
  if held then
    redis.call('HINCRBY', ownT, 'held', 1)
    redis.call('HINCRBY', ownT, 'heldBytes', bytes)
  end
end
`;

// Claim capacity for one record or one reservation and write its payload.
// Returns 0 on success, 1 when the owner's own retention refuses and 2 when
// the store's does — the caller turns that into a scoped capacity error.
const CLAIM = `${PRELUDE}
local kind = ARGV[3]
local id = ARGV[4]
local bytes = tonumber(ARGV[5])
local expiresAt = tonumber(ARGV[6])
local payload = ARGV[7]
local ttl = tonumber(ARGV[8])
local maxRecords = tonumber(ARGV[9])
local maxBytes = tonumber(ARGV[10])
local maxOwnerRecords = tonumber(ARGV[11])
local maxOwnerBytes = tonumber(ARGV[12])
local recordPrefix = ARGV[13]
local payloadKey = KEYS[6]
local member = kind .. ':' .. id

pruneOwner()
pruneAll()

-- A record written over itself returns its own budget before the new one is
-- weighed, so a same-size replacement always fits.
local replacedBytes = nil
if kind == 'r' then
  local existing = redis.call('HGET', ownB, member)
  if existing then replacedBytes = tonumber(existing) end
end
local replacedCount = replacedBytes and 1 or 0
local replaced = replacedBytes or 0

-- Counts come straight off the ZSETs. The entry being replaced is discounted
-- per ledger, not once for both: a prune may already have taken it out of one
-- of them, and discounting it there too would understate what is in use.
local function usage()
  local replacedGlobal = 0
  if replacedBytes and redis.call('ZSCORE', allZ, globalMember(member, replacedBytes)) then
    replacedGlobal = 1
  end
  return redis.call('ZCARD', ownZ) - replacedCount, num(ownT, 'bytes') - replaced,
         redis.call('ZCARD', allZ) - replacedGlobal,
         num(allT, 'bytes') - (replacedGlobal == 1 and replaced or 0)
end

local ownRecords, ownBytes, allRecords, allBytes = usage()

-- What eviction could ever free is this owner's committed records: a live
-- reservation is promised to someone and another owner's records are not
-- ours. If the write cannot fit even then, refuse before deleting anything.
local sparable = ownRecords - num(ownT, 'held')
local sparableBytes = ownBytes - num(ownT, 'heldBytes')
if (ownRecords - sparable + 1) > maxOwnerRecords or (ownBytes - sparableBytes + bytes) > maxOwnerBytes then
  return 1
end
if (allRecords - sparable + 1) > maxRecords or (allBytes - sparableBytes + bytes) > maxBytes then
  return 2
end

-- The owner's own records give way, soonest to expire first, exactly as the
-- engine's in-memory store does. Redis breaks a tie on equal expiry by member
-- rather than by write order.
-- Pages the whole owner ledger rather than its head: reservations sort among
-- records by expiry, so a single window can be filled by live reservations
-- while an evictable record sits just past it. The ledger is bounded by the
-- per-owner record ceiling, so this terminates.
local function evictOne()
  local PAGE = 128
  local start = 0
  while true do
    local page = redis.call('ZRANGE', ownZ, start, start + PAGE - 1)
    if #page == 0 then return false end
    for i = 1, #page do
      local candidate = page[i]
      if string.sub(candidate, 1, 2) == 'r:' and candidate ~= member then
        local bytes = tonumber(redis.call('HGET', ownB, candidate) or '0')
        forget(candidate, bytes, false)
        redis.call('DEL', recordPrefix .. string.sub(candidate, 3))
        return true
      end
    end
    start = start + PAGE
  end
end

while (ownRecords + 1) > maxOwnerRecords or (ownBytes + bytes) > maxOwnerBytes
   or (allRecords + 1) > maxRecords or (allBytes + bytes) > maxBytes do
  if not evictOne() then
    if (ownRecords + 1) > maxOwnerRecords or (ownBytes + bytes) > maxOwnerBytes then return 1 end
    return 2
  end
  ownRecords, ownBytes, allRecords, allBytes = usage()
end

remember(member, bytes, expiresAt, kind == 'v')
redis.call('SET', payloadKey, payload, 'PX', ttl)
return 0
`;

// Settle a reservation into its record. Returns 0 on success, 1 when the
// reservation is gone or elapsed, and 2 when the record outgrew it.
const COMMIT = `${PRELUDE}
local reservationId = ARGV[3]
local responseId = ARGV[4]
local encoded = ARGV[5]
local bytes = tonumber(ARGV[6])
local expiresAt = tonumber(ARGV[7])
local ttl = tonumber(ARGV[8])
local reservationKey, recordKey = KEYS[6], KEYS[7]
local held = 'v:' .. reservationId
local member = 'r:' .. responseId

local raw = redis.call('GET', reservationKey)
if not raw then return 1 end
local reservation = cjson.decode(raw)
local reservedBytes = tonumber(redis.call('HGET', ownB, held) or reservation['maximumBytes'])
if tonumber(reservation['expiresAt']) <= now then
  forget(held, reservedBytes, true)
  redis.call('DEL', reservationKey)
  return 1
end
pruneOwner()
pruneAll()

-- The record takes the reservation's place, so the budget already held pays
-- for it and no ceiling is re-tested: that capacity was claimed up front.
forget(held, reservedBytes, true)
redis.call('DEL', reservationKey)
remember(member, bytes, expiresAt, false)
redis.call('SET', recordKey, encoded, 'PX', ttl)
return 0
`;

// Hand back an unsettled reservation. Missing is success: release is
// idempotent and an elapsed reservation has already been pruned.
const RELEASE = `${PRELUDE}
local reservationId = ARGV[3]
local reservationKey = KEYS[6]
local held = 'v:' .. reservationId

local bytes = redis.call('HGET', ownB, held)
if bytes then forget(held, tonumber(bytes), true) end
redis.call('DEL', reservationKey)
return 0
`;

export function createRedisResponseContinuationStore(
  client: RedisClient,
  options: RedisResponseContinuationOptions = {},
): ReservableResponseContinuationStore {
  const now = options.now ?? Date.now;
  const capacity = resolveResponseContinuationCapacity(options);
  const { maxRecords, maxRecordsPerOwner, maxBytes, maxBytesPerOwner } = capacity;

  const redis = client.redis;
  const prefix = client.keyPrefix;
  const recordKey = (ownerKey: string, responseId: string): string => `${prefix}resp:${ownerKey}${SEP}${responseId}`;
  const recordPrefix = (ownerKey: string): string => `${prefix}resp:${ownerKey}${SEP}`;
  const reservationKey = (ownerKey: string, reservationId: string): string => `${prefix}resv:${ownerKey}${SEP}${reservationId}`;
  const ledger = (ownerKey: string): readonly string[] => [
    `${prefix}own:${ownerKey}`,
    `${prefix}ownb:${ownerKey}`,
    `${prefix}ownt:${ownerKey}`,
    `${prefix}all`,
    `${prefix}allt`,
  ];

  // The script's KEYS are the ledger plus whatever payload it writes, and the
  // count is taken from the array rather than written out, so adding a ledger
  // key cannot leave a stale literal behind.
  //
  // Scripts are cached server-side and called by digest: the three of them are
  // ~16 KB, which would otherwise cross the wire on every `store: true`
  // request. A server that has forgotten one (restart, SCRIPT FLUSH) answers
  // NOSCRIPT, and it is loaded again.
  const digests = new Map<string, string>();
  const evaluate = async (script: string, keys: readonly string[], args: readonly string[]): Promise<number> => {
    const run = async (sha: string): Promise<unknown> => redis.evalsha(sha, keys.length, ...keys, ...args);
    let sha = digests.get(script);
    if (sha === undefined) {
      sha = (await redis.script('LOAD', script)) as string;
      digests.set(script, sha);
    }
    try {
      return Number(await run(sha));
    } catch (error) {
      if (!(error instanceof Error) || !/NOSCRIPT/.test(error.message)) throw error;
      const reloaded = (await redis.script('LOAD', script)) as string;
      digests.set(script, reloaded);
      return Number(await run(reloaded));
    }
  };

  const refusal = (code: number): ResponseContinuationCapacityError =>
    new ResponseContinuationCapacityError(code === 1 ? 'owner' : 'store');

  const claim = async (
    kind: 'r' | 'v',
    ownerKey: string,
    id: string,
    bytes: number,
    expiresAt: number,
    payload: string,
    payloadKey: string,
  ): Promise<void> => {
    const at = now();
    const code = await evaluate(CLAIM, [...ledger(ownerKey), payloadKey], [
      String(at), ownerKey, kind, id, String(bytes), String(expiresAt), payload,
      String(Math.max(1, expiresAt - at)),
      String(maxRecords), String(maxBytes), String(maxRecordsPerOwner), String(maxBytesPerOwner),
      recordPrefix(ownerKey),
    ]);
    if (code !== 0) throw refusal(code);
  };

  return {
    async get(responseId, ownerKey) {
      assertResponseContinuationKey(responseId, 'Response continuation ID');
      assertResponseContinuationKey(ownerKey, 'Response continuation owner');
      const raw = await guardResponseContinuationStore(async () => redis.get(recordKey(ownerKey, responseId)));
      if (raw === null) return undefined;
      const record = parseStoredResponseContinuation(raw);
      if (record.expiresAt <= now()) return undefined;
      if (record.ownerKey !== ownerKey || record.responseId !== responseId) {
        throw new ResponseContinuationCorruptError(new TypeError('Stored response continuation identity is invalid.'));
      }
      return record;
    },

    async put(record) {
      const encoded = encodeResponseContinuationRecord(record);
      const bytes = responseContinuationByteLength(encoded);
      assertResponseContinuationFits(bytes, capacity);
      await guardResponseContinuationStore(async () =>
        claim('r', record.ownerKey, record.responseId, bytes, record.expiresAt, encoded, recordKey(record.ownerKey, record.responseId)),
      );
    },

    async reserveWrite(request) {
      assertResponseContinuationWriteRequest(request, now);
      const { ownerKey, maximumBytes, expiresAt } = request;
      assertResponseContinuationFits(maximumBytes, capacity);
      const reservationId = crypto.randomUUID();
      const key = reservationKey(ownerKey, reservationId);
      await guardResponseContinuationStore(async () =>
        claim('v', ownerKey, reservationId, maximumBytes, expiresAt, JSON.stringify({ maximumBytes, expiresAt }), key),
      );

      let state: 'active' | 'committing' | 'committed' | 'released' = 'active';
      const release = async (): Promise<void> => {
        if (state !== 'active') return;
        state = 'released';
        await guardResponseContinuationStore(async () => {
          await evaluate(RELEASE, [...ledger(ownerKey), key], [String(now()), ownerKey, reservationId]);
        });
      };

      return Object.freeze({
        commit: async (record: StoredResponseContinuation): Promise<void> => {
          if (state !== 'active') throw new ResponseContinuationCapacityError();
          if (record.ownerKey !== ownerKey) throw new ResponseContinuationCapacityError();
          const encoded = encodeResponseContinuationRecord(record);
          const bytes = responseContinuationByteLength(encoded);
          if (bytes > maximumBytes) throw new ResponseContinuationBoundsError();
          const at = now();
          if (at >= expiresAt) {
            await release();
            throw new ResponseContinuationCapacityError();
          }
          state = 'committing';
          try {
            const code = await guardResponseContinuationStore(async () =>
              evaluate(COMMIT, [...ledger(ownerKey), key, recordKey(record.ownerKey, record.responseId)], [
                String(at), ownerKey, reservationId, record.responseId, encoded,
                String(bytes), String(record.expiresAt), String(Math.max(1, record.expiresAt - at)),
              ]),
            );
            if (code !== 0) throw new ResponseContinuationCapacityError();
            state = 'committed';
          } catch (error) {
            state = 'active';
            await release().catch(() => undefined);
            throw error;
          }
        },
        release,
      } satisfies ResponseContinuationWriteReservation);
    },
  };
}
