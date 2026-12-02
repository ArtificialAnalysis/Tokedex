import { cp, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { holdsSlotValue } from "@tokedex/llm-replay";

async function files(path: string): Promise<readonly string[]> {
  const info = await stat(path).catch(() => undefined);
  if (info === undefined) return [];
  if (!info.isDirectory()) return [path];
  const entries = await readdir(path, { withFileTypes: true });
  return (
    await Promise.all(entries.map((entry) => files(join(path, entry.name))))
  ).flat();
}

/**
 * Refuses a record run that left a copy of a real slot setting (an account
 * id, a resource name) in any output under `roots`, in any encoding the
 * shared decoder undoes (percent, `\u`, `\x`, HTML references, any case).
 * The message names the files, never the value.
 */
export async function assertSlotValuesAbsent(
  roots: readonly string[],
  values: readonly string[],
): Promise<void> {
  if (values.every((value) => value === "")) return;
  const hits: string[] = [];
  for (const root of roots) {
    for (const path of await files(root)) {
      if (holdsSlotValue(await readFile(path, "latin1"), values))
        hits.push(path);
    }
  }
  if (hits.length > 0) {
    throw new Error(
      `a recorder slot setting remains in ${hits.length} output file(s), so the run fails and its outputs must not be kept: ${hits.join(", ")}`,
    );
  }
}

/**
 * Generates fixtures into a private copy of the store and replaces the store
 * only once the written files pass the slot scan, so a failed scan leaves no
 * publishable fixture behind. Returns the written paths in the real store.
 */
export async function generateScannedFixtures(
  store: string,
  values: readonly string[],
  generate: (root: string) => Promise<readonly string[]>,
): Promise<readonly string[]> {
  const staging = await mkdtemp(join(tmpdir(), "fixture-staging-"));
  const root = join(staging, "fixtures");
  try {
    await cp(store, root, { recursive: true });
    const written = await generate(root);
    await assertSlotValuesAbsent(written, values);
    await rm(store, { recursive: true, force: true });
    await cp(root, store, { recursive: true });
    return written.map((path) => join(store, relative(root, path)));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
