import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test } from "vitest";

import { finishAgentShard } from "../run/agent-shard.ts";
import { SpendLimit } from "../run/spend-limit.ts";

test("a failed gateway stop still saves charges from other gateways finishing later", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "agent-shard-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const report = join(root, "report", "spend.json");
  const spend = new SpendLimit(1);
  const charge = {
    requestId: "first",
    failed: false,
    hasUsage: true,
    costUsd: 0.02,
    searchUnits: 1,
    searchFeeUsd: 0.01,
  };
  spend.record(charge);
  const failure = new Error("gateway shutdown failed");
  const targets = [
    Promise.resolve({ stop: () => Promise.reject(failure) }),
    Promise.resolve({
      stop: async () => {
        await setImmediate();
        spend.record({ ...charge, requestId: "late" });
      },
    }),
  ];
  await assert.rejects(finishAgentShard(targets, spend, report), failure);
  const saved = JSON.parse(await readFile(report, "utf8"));
  assert.equal(saved.pricedCalls, 2);
  assert.equal(saved.pricedUsd, 0.04);
  assert.equal(saved.searchFeeUsd, 0.02);
  assert.deepEqual(saved, spend.summary);
});

test("a spend report write failure does not mask a gateway failure", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "agent-shard-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const failed = new Error("gateway startup failed");
  // Writing a file over the directory must fail.
  await assert.rejects(
    finishAgentShard([Promise.reject(failed)], new SpendLimit(1), root),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 2);
      assert.equal(error.errors[0], failed);
      assert.equal(error.errors[1].path, root);
      return true;
    },
  );
});
