import assert from "node:assert/strict";
import { chmodSync, statSync } from "node:fs";
import { join } from "node:path";

/** Verify the production process really uses a root-owned fsGroup-style mount. */
export async function main(input: { readonly directory: string }): Promise<void> {
  assert.equal(process.geteuid?.(), 1000);
  assert.equal(process.getegid?.(), 1000);
  const directory = statSync(input.directory);
  assert.equal(directory.uid, 0);
  assert.equal(directory.gid, 1000);
  assert.equal(directory.mode & 0o7777, 0o2775);
  assert.throws(() => chmodSync(input.directory, 0o700), { code: "EPERM" });
  for (const filename of [
    "master-key",
    "auth/verifier-root.key",
    "events/fingerprint.key",
  ]) {
    const secret = statSync(join(input.directory, filename));
    assert.ok(secret.isFile(), filename);
    assert.equal(secret.uid, 1000, filename);
    assert.equal(secret.mode & 0o777, 0o600, filename);
  }
  for (const name of ["auth", "events"]) {
    const child = statSync(join(input.directory, name));
    assert.equal(child.uid, 1000, name);
    assert.equal(child.mode & 0o777, 0o700, name);
  }
}
