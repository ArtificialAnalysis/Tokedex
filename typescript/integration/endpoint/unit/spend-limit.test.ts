import assert from "node:assert/strict";
import { test } from "vitest";

import { SpendLimit } from "../run/spend-limit.ts";

test("a task the running ones leave no budget for waits for one to finish", async () => {
  const limit = new SpendLimit(1);
  const started: string[] = [];
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const run = (name: string, gate: Promise<void>) =>
    limit.run(0.4, () => {
      started.push(name);
      return gate;
    });
  const running = [
    run("first", first.promise),
    run("second", second.promise),
    run("third", Promise.resolve()),
  ];
  assert.deepEqual(started, ["first", "second"]);
  first.resolve();
  await Promise.all([running[0], running[2]]);
  assert.deepEqual(started, ["first", "second", "third"]);
  second.resolve();
  await Promise.all(running);
});

test("a task that still does not fit once the others finish is refused", async () => {
  const limit = new SpendLimit(1);
  const running = limit.run(0.8, () => {
    limit.record({
      requestId: "charge",
      costUsd: 0.7,
      hasUsage: true,
      failed: false,
      searchUnits: 0,
    });
    return Promise.reject(new Error("the task failed"));
  });
  const waiting = limit.run(0.4, () => Promise.resolve());
  await Promise.all([
    assert.rejects(running, /the task failed/u),
    assert.rejects(
      waiting,
      /not run: it could take the run past its \$1 budget/u,
    ),
  ]);
  assert.equal(limit.summary.pricedUsd, 0.7);
  assert.equal(await limit.run(0.2, () => Promise.resolve("ran")), "ran");
});

test("an unpriced search fee stops waiting and new pairs even when tokens were priced", async () => {
  const limit = new SpendLimit(1);
  const finish = Promise.withResolvers<void>();
  const running = limit.run(1, () => finish.promise);
  const remaining = /remaining budget is unknown/u;
  const next = () =>
    limit.run(0.1, async () => assert.fail("started another pair"));
  const waiting = assert.rejects(next(), remaining);
  limit.record({
    requestId: "search",
    costUsd: 0.04,
    hasUsage: true,
    failed: false,
    searchUnits: 2,
  });
  finish.resolve();
  await Promise.all([running, waiting]);
  await assert.rejects(next(), remaining);
  assert.equal(limit.summary.pricedUsd, 0.04);
  assert.equal(limit.summary.unpricedCalls, 0);
  assert.equal(limit.summary.unpricedSearchUnits, 2);
});

test("records zero, unknown spend and provider errors separately before starting another pair", async () => {
  const limit = new SpendLimit(1);
  const base = {
    requestId: "turn",
    hasUsage: true,
    failed: false,
    searchUnits: 1,
  };
  limit.record({ ...base, costUsd: 0, searchFeeUsd: 0 });
  limit.record({ ...base, searchUnits: 0, hasUsage: false, failed: true });
  await limit.run(0.1, async () => {
    limit.record({
      ...base,
      costUsd: 0.04,
      searchUnits: 2,
      searchFeeUsd: 0.02,
    });
  });
  const before = limit.summary;
  limit.record(base);
  assert.deepEqual(before, {
    pricedUsd: 0.04,
    pricedCalls: 2,
    unpricedCalls: 0,
    errorsWithoutUsage: 1,
    searchUnits: 3,
    searchFeeUsd: 0.02,
    unpricedSearchUnits: 0,
  });
  assert.deepEqual(limit.summary, {
    ...before,
    searchUnits: 4,
    unpricedCalls: 1,
    unpricedSearchUnits: 1,
  });
  await assert.rejects(
    limit.run(0.01, async () =>
      assert.fail("unpriced spend left the budget open"),
    ),
    /remaining budget is unknown/u,
  );
});
