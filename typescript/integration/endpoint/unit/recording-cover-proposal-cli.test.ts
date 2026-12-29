// The proposal CLI against a temporary stale copy of the committed baseline.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { runCoverProposal } from "../mock/propose-recording-cover.ts";
import { writeStaleBaseline } from "./recording-cover-stale-baseline.ts";

test("proposal CLI entrypoint rejects unknown flags", () => {
  const cli = fileURLToPath(
    new URL("../mock/propose-recording-cover.ts", import.meta.url),
  );
  assert.throws(
    () =>
      execFileSync(process.execPath, ["--import", "tsx", cli, "--unknown"], {
        encoding: "utf8",
        stdio: "pipe",
      }),
    { stderr: /^usage: node --import tsx mock\/propose-recording-cover\.ts/u },
  );
});

// The write path, which also makes two catalogue-wide proposals, is in
// recording-cover-proposal-cli-write.test.ts so the two run side by side.
test("proposal CLI preserves a stale baseline without a write flag", async () => {
  const root = await mkdtemp(join(tmpdir(), "cover-cli-"));
  try {
    const path = await writeStaleBaseline(root);
    const bytes = await readFile(path, "utf8");
    const proposed = await runCoverProposal(["--baseline", path]);
    assert.equal(proposed.changes, true);
    assert.equal(proposed.written, false);
    assert.equal(await readFile(path, "utf8"), bytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
