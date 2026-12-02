import assert from "node:assert/strict";
import { test } from "vitest";

import { REPORT_ONLY_ENV, reportOnlyCellsFrom } from "../config/report-only.ts";
import { harnessEnvironment } from "../mock/run-shared.ts";

test("only a mocked replay runs cells report-only", () => {
  const replay = {
    AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY: "mocked-replay-v1",
  };
  assert.deepEqual([...reportOnlyCellsFrom(replay)], []);
  assert.deepEqual(
    [...reportOnlyCellsFrom({ ...replay, [REPORT_ONLY_ENV]: "a, b,," })],
    ["a", "b"],
  );
  assert.throws(
    () => reportOnlyCellsFrom({ [REPORT_ONLY_ENV]: "a" }),
    /applies only to an orchestrated mocked replay/u,
  );
  const target = {
    baseUrl: "http://127.0.0.1:8787",
    bearer: "test-key",
    kind: "gateway",
  };
  const previous = process.env[REPORT_ONLY_ENV];
  // A shell setting never makes a run report-only.
  process.env[REPORT_ONLY_ENV] = "shell-cell";
  try {
    const mocked = harnessEnvironment(target, "mocked-run", {
      mockedReplay: true,
      reportOnlyCells: ["a", "b"],
    });
    assert.deepEqual([...reportOnlyCellsFrom(mocked)], ["a", "b"]);
    const plain = harnessEnvironment(target, "mocked-run", {
      mockedReplay: true,
    });
    assert.equal(plain[REPORT_ONLY_ENV], undefined);
    const record = harnessEnvironment(target, "record-run", {
      reportOnlyCells: ["a"],
    });
    assert.equal(record[REPORT_ONLY_ENV], undefined);
  } finally {
    if (previous === undefined) {
      delete process.env[REPORT_ONLY_ENV];
    } else {
      process.env[REPORT_ONLY_ENV] = previous;
    }
  }
});
