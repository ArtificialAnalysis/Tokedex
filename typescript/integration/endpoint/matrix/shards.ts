/** One part of a replayed scope, as `index/total` (1-based). */
export type ReplayShard = `${number}/${number}`;

/** A shard's 1-based index and its scope's total. */
export function shardParts(shard: ReplayShard) {
  const match = /^([1-9]\d{0,2})\/([1-9]\d{0,2})$/u.exec(shard);
  const [index, total] = [Number(match?.[1]), Number(match?.[2])];
  if (match === null || index > total) {
    throw new Error("a shard must be index/total, with 1 <= index <= total");
  }
  return { index, total };
}

/**
 * One shard of a scope's inventory, in the inventory's order. Cells of one
 * bundle stay together, and the bundles are dealt to the shards in turn, in
 * the order the inventory first names them. The deal is even in bundles, to
 * within one, over the inventory and over every run of neighbouring bundles,
 * however many cells the inventory gains; a shard's share of the cells is
 * even within the tolerance unit/replay-partition.test.ts states for the
 * replayed scopes. Every cell is in exactly
 * one bundle, so the shards of one total select each cell of the inventory
 * they share exactly once.
 */
export function selectShard<Cell extends { readonly id: string }>(
  inventory: readonly Cell[],
  shard: ReplayShard,
  bundleOf: (cell: Cell) => string,
): readonly Cell[] {
  const { index, total } = shardParts(shard);
  if (new Set(inventory.map((cell) => cell.id)).size !== inventory.length) {
    throw new Error("shards require an inventory of unique cells");
  }
  const shardOfBundle = new Map<string, number>();
  for (const cell of inventory) {
    const bundle = bundleOf(cell);
    if (!shardOfBundle.has(bundle)) {
      shardOfBundle.set(bundle, shardOfBundle.size % total);
    }
  }
  if (shardOfBundle.size < total) {
    throw new Error(
      `${total} shards need as many bundles, and the inventory has ${shardOfBundle.size}`,
    );
  }
  return inventory.filter(
    (cell) => shardOfBundle.get(bundleOf(cell)) === index - 1,
  );
}
