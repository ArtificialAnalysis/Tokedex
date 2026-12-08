// The gateway-artifact suites split each generated inventory they run (the
// rich transcripts, the Docker text matrices) across part files, because
// Vitest runs a file's cases in turn and files side by side. A part file is named
// `<variant>.<inventory>-<index>.gateway-artifact.ts`: its name gives its
// index, and the part files of its inventory beside it give the part count. A
// part takes the bundles whose offset in key order is its index - 1 modulo the
// count, so the parts are disjoint and together run the whole inventory however
// it grows.
import { readdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A part file's name: its inventory's prefix and its 1-based index. */
const GATEWAY_ARTIFACT_PART_FILE = /^(.+)-([1-9]\d*)\.gateway-artifact\.ts$/u;

export type GatewayArtifactPart = Readonly<{ index: number; count: number }>;

/**
 * The part a part file runs, read from its own `import.meta.url`. Its
 * inventory's part files must be numbered 1 to their count: a gap would leave
 * the missing part's entries to no file.
 */
export function gatewayArtifactPartOf(fileUrl: string): GatewayArtifactPart {
  const path = fileURLToPath(fileUrl);
  const match = GATEWAY_ARTIFACT_PART_FILE.exec(basename(path));
  if (match === null) throw new Error(`${basename(path)} is not named <variant>.<inventory>-<index>.gateway-artifact.ts`);
  const prefix = match[1]!;
  const indexes = readdirSync(dirname(path))
    .flatMap((name) => {
      const sibling = GATEWAY_ARTIFACT_PART_FILE.exec(name);
      return sibling?.[1] === prefix ? [Number(sibling[2])] : [];
    })
    .sort((left, right) => left - right);
  const gap = indexes.findIndex((index, offset) => index !== offset + 1);
  if (gap !== -1) throw new Error(`${prefix}: part file ${prefix}-${gap + 1}.gateway-artifact.ts is missing beside parts ${indexes.join(', ')}`);
  return { index: Number(match[2]), count: indexes.length };
}

/**
 * The entries one part runs, in the inventory's order. Bundles are counted off
 * in the order of their entries' unique keys, and the entries that share a
 * bundle (by default each entry is its own) stay in one part. A part that
 * would run nothing is refused.
 */
export function gatewayArtifactPartEntries<T>(
  entries: readonly T[],
  part: GatewayArtifactPart,
  key: (entry: T) => string,
  bundle: (entry: T) => string = key,
): T[] {
  if (!Number.isSafeInteger(part.count) || part.count < 1 || !Number.isSafeInteger(part.index) || part.index < 1 || part.index > part.count)
    throw new Error(`gateway-artifact part ${part.index}/${part.count} is not a part of its inventory`);
  const keyed = entries.map((entry) => ({ entry, key: key(entry) }));
  if (new Set(keyed.map((item) => item.key)).size !== keyed.length) throw new Error('gateway-artifact inventory keys must be unique');
  keyed.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  const bundles = [...new Set(keyed.map(({ entry }) => bundle(entry)))];
  const selected = new Set(bundles.filter((_, offset) => offset % part.count === part.index - 1));
  const result = entries.filter((entry) => selected.has(bundle(entry)));
  if (result.length === 0) throw new Error(`gateway-artifact part ${part.index}/${part.count} selects no entries`);
  return result;
}
