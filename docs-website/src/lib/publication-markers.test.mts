// The check= fence attributes that classify docs samples (see
// the upstream sample tests) are for maintainers. The raw
// Markdown twins, llms.txt and llms-full.txt the build publishes must not
// carry them. The generator runs here into a scratch public/ over the real
// content, as `pnpm build` runs it into the site's own.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const MARKER = /^```[a-z]+.*\bcheck=(signature|command|skip)\b/mu;

async function files(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
}

test("the check= marker never reaches a reader", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aa-docs-markers-"));
  try {
    await symlink(path.join(root, "content"), path.join(directory, "content"), "dir");
    await mkdir(path.join(directory, "src"), { recursive: true });
    await symlink(path.join(root, "src/data"), path.join(directory, "src/data"), "dir");
    await promisify(execFile)(process.execPath, [path.join(root, "scripts/generate-raw-md.mjs")], { cwd: directory });
    const published = await files(path.join(directory, "public"));
    assert.ok(published.some((file) => file.endsWith("llms-full.txt")), "the generator wrote no llms-full.txt");
    const carrying = [];
    for (const file of published) {
      if (MARKER.test(await readFile(file, "utf8"))) carrying.push(path.relative(directory, file));
    }
    assert.deepEqual(carrying, [], "check= reached published Markdown");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
