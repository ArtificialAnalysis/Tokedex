// The proposal CLI's write path against a temporary stale copy of the
// committed baseline. Split from recording-cover-proposal-cli.test.ts, whose
// read-only case makes its own catalogue-wide proposal, so the two run on
// separate shards.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import {
  protectedRecordingRetentions,
  runCoverProposal,
} from "../mock/propose-recording-cover.ts";
import { writeStaleBaseline } from "./recording-cover-stale-baseline.ts";

test("proposal CLI explicitly repairs a stale baseline with --write", async () => {
  const root = await mkdtemp(join(tmpdir(), "cover-cli-"));
  try {
    const path = await writeStaleBaseline(root);
    // The baseline changes between calls. The retentions come from the same
    // catalogue, fixtures and scope definitions for both calls.
    let retained: ReturnType<typeof protectedRecordingRetentions> | undefined;
    const retain = () => (retained ??= protectedRecordingRetentions());
    const run = (...flags: string[]) =>
      runCoverProposal(["--baseline", path, ...flags], retain);
    const written = await run("--write");
    assert.equal(written.changes, true);
    assert.equal(written.written, true);
    assert.deepEqual(
      JSON.parse(await readFile(path, "utf8")),
      written.proposal,
    );
    assert.equal((await run()).changes, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
