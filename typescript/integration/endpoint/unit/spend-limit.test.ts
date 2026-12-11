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
    limit.record(0.7);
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
  assert.equal(limit.spentUsd, 0.7);
  assert.equal(await limit.run(0.2, () => Promise.resolve("ran")), "ran");
});
