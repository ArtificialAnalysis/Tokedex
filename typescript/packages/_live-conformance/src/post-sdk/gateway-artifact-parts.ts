// The gateway-artifact suites split each generated inventory they run (the
// rich transcripts, the Docker text matrices) across part files, because
// Vitest shards by file and each file must fit one CI job. A part file is named
// `<variant>.<inventory>-<index>.gateway-artifact.ts`: its name gives its
// index, and GATEWAY_ARTIFACT_PARTS gives its inventory's part count. A part
// takes the bundles whose offset in key order is its index - 1 modulo the
// count, so the parts are disjoint and together run the whole inventory however
// it grows. gateway-artifact-parts.test.ts checks that each declared part has
// its file and each part file is declared.
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Each split inventory's part count, by its part files' name prefix. */
export const GATEWAY_ARTIFACT_PARTS: Readonly<Record<string, number>> = Object.freeze({
  'built-node-cli.rich': 6,
  'built-node-cli.launcher': 2,
  'built-docker-image.text': 8,
  'built-docker-image.rich': 5,
});

/** A part file's name: its inventory's prefix and its 1-based index. */
export const GATEWAY_ARTIFACT_PART_FILE = /^(.+)-([1-9]\d*)\.gateway-artifact\.ts$/u;

export type GatewayArtifactPart = Readonly<{ index: number; count: number }>;

/** The part a part file runs, read from its own `import.meta.url`. */
export function gatewayArtifactPartOf(fileUrl: string): GatewayArtifactPart {
  const name = basename(fileURLToPath(fileUrl));
  const match = GATEWAY_ARTIFACT_PART_FILE.exec(name);
  if (match === null) throw new Error(`${name} is not named <variant>.<inventory>-<index>.gateway-artifact.ts`);
  const prefix = match[1]!;
  const index = Number(match[2]);
  const count = Object.hasOwn(GATEWAY_ARTIFACT_PARTS, prefix) ? GATEWAY_ARTIFACT_PARTS[prefix] : undefined;
  if (count === undefined) throw new Error(`${name}: GATEWAY_ARTIFACT_PARTS declares no ${prefix} inventory`);
  if (index > count) throw new Error(`${name}: ${prefix} has ${count} parts`);
  return { index, count };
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
