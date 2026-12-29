// The recording cover the shipped catalogue derives for compaction: keys where
// a route has a context window. Split from recording-cover-shipped.test.ts so
// the two catalogue-wide proposals run side by side.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "vitest";

import { readCatalogue } from "../config/catalogue.ts";
import {
  proposeCoverData,
  recordingCoverPolicy,
} from "../mock/recording-cover-policy.ts";

test("shipped compaction keys are covered only where the route has a context window", async () => {
  const runtime = structuredClone(readCatalogue());
  const data = JSON.parse(
    await readFile(
      new URL("../mock/recording-cover-data.json", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(proposeCoverData(runtime, [], data), data);
  const covered = () =>
    Object.entries(recordingCoverPolicy(runtime, data, []).reasons)
      .filter(([, reasons]) =>
        reasons.some((reason) => reason.startsWith("cover ")),
      )
      .map(([id]) => JSON.parse(id) as [string, string, string, string]);
  const shipped = covered();
  const seeded = shipped.find((id) => id[2] === "agent-summarize");
  assert.ok(seeded);
  const [provider, wire, , model] = seeded;
  const keysFor = (ids: ReturnType<typeof covered>) =>
    ids
      .filter((id) => id[0] === provider && id[1] === wire && id[3] === model)
      .map((id) => id[2]);
  assert.ok(keysFor(shipped).includes("agent-summarize"));
  for (const deployment of runtime.compiled.deployments)
    if (
      deployment.providerId === provider &&
      deployment.upstreamModelId === model &&
      deployment.limits !== undefined
    )
      delete (deployment.limits as { contextWindowTokens?: number })
        .contextWindowTokens;
  const without = keysFor(covered());
  assert.equal(without.includes("agent-seed"), false);
  assert.equal(without.includes("agent-summarize"), false);
  assert.ok(without.includes("transcript-replay-turn1"));
});
