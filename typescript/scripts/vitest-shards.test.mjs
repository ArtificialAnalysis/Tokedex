import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { test } from "vitest";

import { DurationSequencer, dealShards, durationKey, parseDurations, readDurations, weigher } from "./vitest-shards.mjs";

const item = (key, time) => ({ key, time });
const byTime = ({ time }) => time;

test("every file lands in exactly one shard, slowest first onto the shard with the least time", () => {
  const items = [item("a", 90), item("b", 80), item("c", 50), item("d", 40), item("e", 30), item("f", 10), item("g", 10)];
  const shards = dealShards(items, 3, byTime);
  assert.deepEqual(shards.map((shard) => shard.map(({ key }) => key)), [["a", "f"], ["b", "e"], ["c", "d", "g"]]);
  assert.deepEqual(shards.flat().map(({ key }) => key).sort(), items.map(({ key }) => key));
  // The two slowest never share a shard, as a path-hash slice can make them.
  assert.ok(shards.every((shard) => shard.filter(({ time }) => time >= 80).length <= 1));
});

test("every shard's job computes the same split whatever order its files arrive in", () => {
  const items = [item("x", 5), item("y", 5), item("z", 5), item("w", 7), item("v", 1)];
  const expected = dealShards(items, 2, byTime).map((shard) => shard.map(({ key }) => key));
  for (const order of [[...items].reverse(), [items[2], items[0], items[4], items[1], items[3]]]) {
    assert.deepEqual(dealShards(order, 2, byTime).map((shard) => shard.map(({ key }) => key)), expected);
  }
  assert.deepEqual(dealShards([], 3, byTime), [[], [], []]);
});

test("a file with no recorded time counts as the median recorded time", () => {
  assert.equal(weigher({ a: 10, b: 30, c: 20 })("missing"), 20);
  assert.equal(weigher({ a: 10, b: 31 })("missing"), 21);
  assert.equal(weigher({ a: 10, b: 31 })("a"), 10);
  assert.equal(weigher({})("missing"), 1);
});

test("file times come from default-reporter lines in a job log or a terminal, the longest of repeats kept", () => {
  const log = [
    "2026-01-01T00:00:00.0000000Z  ✓  @scope/one  src/a/slow.test.ts (4 tests) 114344ms",
    "2026-01-01T00:00:00.0000000Z    ✓ a case inside the file  28246ms",
    "unit (1/2)\tvitest\t2026-01-01T00:00:01.0000000Z  \u001b[32m✓\u001b[39m \u001b[30m\u001b[45m @scope/two \u001b[49m\u001b[39m frontend/b.test.tsx (9 tests) 17ms",
    " × |@scope/one| src/c.test.ts (2 tests | 1 failed) 2500ms",
    " ↓ |@scope/one| src/d.test.mjs (1 test | 1 skipped) 0ms",
    "unit (2/2)\tUNKNOWN STEP\t2026-01-01T00:00:02.0000000Z  ^[[32m✓^[[39m ^[[30m^[[46m @scope/two ^[[49m^[[39m src/e.test.ts ^[[2m(^[[22m^[[2m19 tests^[[22m^[[2m)^[[22m^[[33m 2051^[[2mms^[[22m^[[39m",
    " ✓ |@scope/one| src/a/slow.test.ts (4 tests) 90000ms",
    " Test Files  1 passed (1)",
  ].join("\n");
  assert.deepEqual(parseDurations(log), {
    [durationKey("@scope/one", "src/a/slow.test.ts")]: 114344,
    [durationKey("@scope/one", "src/c.test.ts")]: 2500,
    [durationKey("@scope/one", "src/d.test.mjs")]: 0,
    [durationKey("@scope/two", "frontend/b.test.tsx")]: 17,
    [durationKey("@scope/two", "src/e.test.ts")]: 2051,
  });
  assert.deepEqual(parseDurations("no file lines here"), {});
});

function spec(project, path, groupOrder = 0) {
  return { project: { name: project, config: { root: "/repo/pkg", sequence: { groupOrder } } }, moduleId: join("/repo/pkg", path) };
}

function sequencer(shard) {
  const instance = new DurationSequencer({ config: { root: "/repo", shard }, cache: { getFileTestResults: () => undefined, getFileStats: () => undefined } });
  const recorded = { [durationKey("p", "slow.test.ts")]: 90, [durationKey("p", "mid.test.ts")]: 50, [durationKey("p", "fast.test.ts")]: 10, [durationKey("p", "quick.test.ts")]: 5 };
  instance.time = (s) => weigher(recorded)(durationKey(s.project.name, s.moduleId.slice("/repo/pkg/".length)));
  return instance;
}

test("the sequencer's shards cover every file once, and each runs its slowest files first", async () => {
  const files = ["quick.test.ts", "fast.test.ts", "mid.test.ts", "slow.test.ts", "unknown.test.ts"].map((path) => spec("p", path));
  const shards = await Promise.all([1, 2].map((index) => sequencer({ index, count: 2 }).shard(files)));
  assert.deepEqual(shards.flat().map(({ moduleId }) => moduleId).sort(), files.map(({ moduleId }) => moduleId).sort());
  assert.deepEqual(shards.map((shard) => shard.map(({ moduleId }) => moduleId.slice("/repo/pkg/".length)).sort()), [["quick.test.ts", "slow.test.ts"], ["fast.test.ts", "mid.test.ts", "unknown.test.ts"]]);
  const sorted = await sequencer({ index: 1, count: 1 }).sort(files);
  assert.deepEqual(sorted.map(({ moduleId }) => moduleId.slice("/repo/pkg/".length)), ["slow.test.ts", "mid.test.ts", "unknown.test.ts", "fast.test.ts", "quick.test.ts"]);
});

test("a project's group order still comes before a file's recorded time", async () => {
  const files = [spec("p", "slow.test.ts", 1), spec("p", "quick.test.ts", 0)];
  const sorted = await sequencer({ index: 1, count: 1 }).sort(files);
  assert.deepEqual(sorted.map(({ moduleId }) => moduleId.slice("/repo/pkg/".length)), ["quick.test.ts", "slow.test.ts"]);
});

test("the recorded times are a map of file keys to whole milliseconds", () => {
  const files = readDurations();
  assert.ok(Object.keys(files).length > 0);
  for (const [key, time] of Object.entries(files)) {
    assert.match(key, /^\S+ \S+\.test\.[cm]?[jt]sx?$/u);
    assert.ok(Number.isSafeInteger(time) && time >= 0, key);
  }
});

test("a workspace can record and use its own file times", () => {
  const directory = mkdtempSync(join(tmpdir(), "vitest-durations-"));
  try {
    const output = join(directory, "durations.json");
    execFileSync(process.execPath, [fileURLToPath(new URL("./vitest-shards.mjs", import.meta.url)), output], {
      input: " ✓ |private| slow.test.ts (1 test) 6543ms\n ✓ |private| fast.test.ts (1 test) 123ms\n",
    });
    const instance = new DurationSequencer({}, output);
    assert.equal(instance.time(spec("private", "slow.test.ts")), 6543);
    assert.equal(instance.time(spec("private", "fast.test.ts")), 123);
    assert.equal(instance.time(spec("private", "new.test.ts")), 3333);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
