// Which keys a person could still act through, read from the key records.
//
// A key records who created it (`createdBy`: a person, or the management key
// that minted it) and whom its current secret was revealed to (`heldBy`: a
// person, and the management key or token it was revealed through, if any).
// Those links make a graph from people to keys and from keys to the keys
// minted or re-secreted through them. Following it from a person finds the
// keys they set up, and the subset whose current secret they could hold.
//
// Whether someone could hold a key's secret is read from its stamp alone.
// The service names the person when the secret is revealed: a secret
// revealed through a management key, which only its current secret may do,
// is shown to whoever its own stamp names as holding that secret. So a key
// re-secreted through itself, two keys re-secreted through each other, and a
// key minted through one whose secret someone else was shown since all stay
// with the person who was shown them, and a stamp that names no person (the
// master key revealed the secret, or a key nobody held) names nobody.
// Following `viaKeyId` instead would hand each secret revealed through a key
// to whoever holds that key now, who may never have seen it.
//
// Revoked keys are followed but never returned: a person who revokes the key
// they minted through has not undone what it minted. Each key is visited at
// most once, so the walk is linear in the number of keys whatever the chain's
// depth, and a cycle ends it.

import type { AccessKeyRecord } from './contract/index.js';

function index(records: Iterable<AccessKeyRecord>, parentsOf: (record: AccessKeyRecord) => readonly string[]): Map<string, AccessKeyRecord[]> {
  const children = new Map<string, AccessKeyRecord[]>();
  for (const record of records) {
    for (const parent of parentsOf(record)) {
      if (parent === record.keyId) continue;
      const list = children.get(parent);
      if (list === undefined) children.set(parent, [record]);
      else list.push(record);
    }
  }
  return children;
}

function walk(seeds: ReadonlyMap<AccessKeyRecord, string | null>, children: ReadonlyMap<string, readonly AccessKeyRecord[]>): Map<string, string | null> {
  const reached = new Map<string, string | null>();
  const queue: AccessKeyRecord[] = [];
  for (const [seed, via] of seeds) {
    reached.set(seed.keyId, via);
    queue.push(seed);
  }
  for (let at = 0; at < queue.length; at += 1) {
    const next = queue[at]!;
    for (const child of children.get(next.keyId) ?? []) {
      if (reached.has(child.keyId)) continue;
      reached.set(child.keyId, next.keyId);
      queue.push(child);
    }
  }
  return reached;
}

function mintedOrRevealedThrough(record: AccessKeyRecord): readonly string[] {
  const parents = record.heldBy?.viaKeyId == null ? [] : [record.heldBy.viaKeyId];
  if (record.createdBy.kind === 'management_key' && record.createdBy.id !== null && !parents.includes(record.createdBy.id)) parents.push(record.createdBy.id);
  return parents;
}

/** The live keys whose stamp names a person `holds` matches as the holder of their current secret. */
export function keysHeldBy(records: Iterable<AccessKeyRecord>, holds: (userId: string) => boolean): ReadonlySet<string> {
  const held = new Set<string>();
  for (const record of records) {
    if (record.status !== 'revoked' && record.heldBy?.userId != null && holds(record.heldBy.userId)) held.add(record.keyId);
  }
  return held;
}

export interface PersonKeyLineage {
  /**
   * Every live key the person created, owns, was shown, or that was minted or
   * revealed through such a key, transitively, mapped to the key it was
   * reached through: the key a secret they were shown came through, or the
   * key it was minted or revealed through; null for a key they are named on
   * directly.
   */
  readonly reach: ReadonlyMap<string, string | null>;
  /** The keys in `reach` whose current secret the person could hold. */
  readonly seen: ReadonlySet<string>;
}

export function personKeyLineage(records: Iterable<AccessKeyRecord>, userId: string): PersonKeyLineage {
  const all = [...records];
  const seeds = new Map<AccessKeyRecord, string | null>();
  for (const record of all) {
    if ((record.createdBy.kind === 'user' && record.createdBy.id === userId) || (record.owner.kind === 'personal' && record.owner.userId === userId)) {
      seeds.set(record, null);
    } else if (record.heldBy?.userId === userId) {
      seeds.set(record, record.heldBy.viaKeyId === record.keyId ? null : record.heldBy.viaKeyId);
    }
  }
  const reached = walk(seeds, index(all, mintedOrRevealedThrough));
  const reach = new Map<string, string | null>();
  for (const record of all) {
    if (record.status === 'revoked' || !reached.has(record.keyId)) continue;
    reach.set(record.keyId, reached.get(record.keyId) ?? null);
  }
  return { reach, seen: keysHeldBy(all, (holder) => holder === userId) };
}
