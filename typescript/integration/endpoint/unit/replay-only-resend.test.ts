import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { replayOnlySession } from "../mock/run-shared.ts";
import { startMockProxy } from "../mock/server.ts";
import {
  devWorkerOptions,
  fixtureEnvironment,
} from "../targets/replay-only-resend.ts";

test("only a mocked session on a replay proxy lets its target resend a dropped POST", async () => {
  const root = await mkdtemp(join(tmpdir(), "replay-only-"));
  const replay = await startMockProxy({ mode: "replay", fixtures: {} });
  const record = await startMockProxy({
    mode: "record",
    credentials: { OPENAI_API_KEY: "unit-test-upstream-key" },
    recordingPath: join(root, "recordings.jsonl"),
  });
  try {
    assert.equal(replay.mode, "replay");
    assert.equal(record.mode, "record");
    assert.equal(replayOnlySession("mocked", replay), true);
    assert.equal(replayOnlySession("record", record), false);
    assert.equal(replayOnlySession("record", replay), false);
    assert.throws(() => replayOnlySession("mocked", record), {
      message: "a mocked session needs a replay proxy",
    });
  } finally {
    await replay.close();
    await record.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("the continuation fixture's Worker resends a dropped POST only when replay-only", () => {
  const ambient = process.env.WRANGLER_PROXY_RESEND_DROPPED_POST;
  process.env.WRANGLER_PROXY_RESEND_DROPPED_POST = "1";
  try {
    assert.equal(
      fixtureEnvironment().WRANGLER_PROXY_RESEND_DROPPED_POST,
      undefined,
    );
    assert.equal(
      fixtureEnvironment({ replayOnly: false })
        .WRANGLER_PROXY_RESEND_DROPPED_POST,
      undefined,
    );
    assert.equal(
      fixtureEnvironment({ replayOnly: true })
        .WRANGLER_PROXY_RESEND_DROPPED_POST,
      "1",
    );
  } finally {
    if (ambient === undefined)
      delete process.env.WRANGLER_PROXY_RESEND_DROPPED_POST;
    else process.env.WRANGLER_PROXY_RESEND_DROPPED_POST = ambient;
  }
});

test("the worker target's dev Worker resends a dropped POST only when replay-only", () => {
  const base = { credentials: {}, port: 1 };
  assert.equal(devWorkerOptions(base).resendDroppedPost, false);
  assert.equal(
    devWorkerOptions({ ...base, replayOnly: false }).resendDroppedPost,
    false,
  );
  assert.equal(
    devWorkerOptions({ ...base, replayOnly: true }).resendDroppedPost,
    true,
  );
});
