import { fixtureValue } from "./fixture-values.ts";
import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "vitest";

import { resolveScope, scopeStamp } from "../mock/scope.ts";
import {
  NOT_RE_QUALIFIED,
  NOT_REPRESENTABLE,
  notReQualified,
} from "../mock/not-re-qualified.ts";
import { stampRunKind } from "../report/run-kind.ts";
import {
  PILOT,
  deferredRow,
  passRow,
  runComparator,
  runComparatorCommand,
  writeRun,
} from "./comparator-runs.ts";

test("the comparator passes identical green runs and fails divergence", async () => {
  const root = await mkdtemp(join(tmpdir(), "mock-compare-"));
  try {
    const record = await writeRun(root, "endpoint-a", [
      // An earlier failed attempt is superseded by the passing retry row.
      JSON.stringify({
        cell_id: PILOT.cellIds[0],
        classification: "provider_request_failure",
      }),
      ...PILOT.cellIds.map(passRow),
    ]);
    const replayGreen = await writeRun(
      root,
      "endpoint-b",
      PILOT.cellIds.map(passRow),
    );
    await stampRunKind(record, "record", scopeStamp(PILOT), "worker");
    await stampRunKind(replayGreen, "mocked", scopeStamp(PILOT), "worker");
    const matching = await runComparator(record, replayGreen);
    assert.equal(matching.code, 0, matching.output);
    assert.match(matching.output, /MATCH_GREEN=2/u);
    assert.match(matching.output, /dispositions match/u);
    // The machine-readable verdict lands beside the replay artifacts.
    await access(join(replayGreen, "parity.json"));

    const replayBroken = await writeRun(root, "endpoint-c", [
      passRow(PILOT.cellIds[0]),
      JSON.stringify({
        cell_id: PILOT.cellIds[1],
        classification: "provider_semantic_failure",
      }),
    ]);
    await stampRunKind(replayBroken, "mocked", scopeStamp(PILOT), "worker");
    const diverging = await runComparator(record, replayBroken);
    assert.equal(diverging.code, 1);
    assert.match(diverging.output, /DIFFER/u);

    const missingCell = await writeRun(root, "endpoint-d", [
      passRow(PILOT.cellIds[0]),
    ]);
    await stampRunKind(missingCell, "mocked", scopeStamp(PILOT), "worker");
    const incomplete = await runComparator(record, missingCell);
    assert.equal(incomplete.code, 1);
    assert.match(incomplete.output, /MISSING_MOCKED/u);
    assert.match(incomplete.output, /<missing>/u);

    // Both runs consistently red is not parity: nothing was proven green.
    const redRow = (cellId: string) =>
      JSON.stringify({ cell_id: cellId, classification: "harness_failure" });
    const redRecord = await writeRun(
      root,
      "endpoint-e",
      PILOT.cellIds.map(redRow),
    );
    const redReplay = await writeRun(
      root,
      "endpoint-f",
      PILOT.cellIds.map(redRow),
    );
    await stampRunKind(redRecord, "record", scopeStamp(PILOT), "worker");
    await stampRunKind(redReplay, "mocked", scopeStamp(PILOT), "worker");
    const bothRed = await runComparator(redRecord, redReplay);
    assert.equal(bothRed.code, 1);
    assert.match(bothRed.output, /MATCH_RED=2/u);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("record-side flakes pass parity only within the record scope's own budget", async () => {
  const root = await mkdtemp(join(tmpdir(), "mock-compare-flake-"));
  const agentRow = (cellId: string) =>
    JSON.stringify({
      cell_id: cellId,
      classification: "pass",
      evidence_level: "semantic_only",
    });
  const red = (cellId: string) =>
    JSON.stringify({
      cell_id: cellId,
      classification: "gateway_admission_failure",
    });
  // Stirrup agent cells whose family is a reduced-evidence pass: a red record
  // row against a green replay is a RECORD_FLAKE.
  const flakyCells = (scope: Awaited<ReturnType<typeof resolveScope>>) =>
    scope.cells
      .filter(
        (cell) =>
          cell.client === "stirrup-agent" &&
          !notReQualified(cell.id) &&
          [...fixtureValue(scope.families.get(cell.id))].join() ===
            "semantic_pass_reduced_evidence",
      )
      .map((cell) => cell.id);
  const compare = async (
    scope: Awaited<ReturnType<typeof resolveScope>>,
    flaked: readonly string[],
    name: string,
  ) => {
    const row = (cellId: string) =>
      notReQualified(cellId) ? deferredRow(cellId) : agentRow(cellId);
    const record = await writeRun(
      root,
      `${name}-record`,
      scope.cellIds.map((cellId) =>
        flaked.includes(cellId) ? red(cellId) : row(cellId),
      ),
    );
    await stampRunKind(record, "record", scopeStamp(scope));
    const replay = await writeRun(
      root,
      `${name}-replay`,
      scope.cellIds.map(row),
    );
    await stampRunKind(replay, "mocked", scopeStamp(scope));
    return runComparator(record, replay);
  };
  try {
    // A narrower scope tolerates none.
    const agentTool = await resolveScope("agent-tool");
    const narrow = await compare(
      agentTool,
      flakyCells(agentTool).slice(0, 1),
      "endpoint-a",
    );
    assert.notEqual(narrow.code, 0, narrow.output);
    assert.match(
      narrow.output,
      /1 RECORD_FLAKE cells exceed the agent-tool record flake budget \(0\)/u,
    );
    // The full matrix tolerates three, listed, and refuses a fourth.
    const all = await resolveScope("all");
    const cells = flakyCells(all);
    assert.ok(cells.length >= 4);
    const three = await compare(all, cells.slice(0, 3), "endpoint-b");
    // Same-target record/replay cannot authorize an undispatched record-side
    // cell. Its known deferrals remain non-qualified independently of flakes.
    assert.equal(three.code, 1, three.output);
    assert.match(
      three.output,
      new RegExp(
        `NOT_QUALIFIED=${NOT_RE_QUALIFIED.length + NOT_REPRESENTABLE.length}(?!\\d)`,
        "u",
      ),
    );
    assert.match(three.output, /RECORD_FLAKE=3/u);
    assert.doesNotMatch(three.output, /exceed the all record flake budget/u);
    const four = await compare(all, cells.slice(0, 4), "endpoint-c");
    assert.notEqual(four.code, 0, four.output);
    assert.match(
      four.output,
      /4 RECORD_FLAKE cells exceed the all record flake budget \(3\)/u,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("the comparator refuses mismatched scopes unless intersecting", async () => {
  const root = await mkdtemp(join(tmpdir(), "mock-compare-scope-"));
  try {
    const nonAgent = await resolveScope("non-agent");
    const record = await writeRun(
      root,
      "endpoint-a",
      PILOT.cellIds.map(passRow),
    );
    await stampRunKind(record, "record", scopeStamp(nonAgent));
    const replay = await writeRun(
      root,
      "endpoint-b",
      PILOT.cellIds.map(passRow),
    );
    await stampRunKind(replay, "mocked", scopeStamp(PILOT));

    // The command itself, whose exit code 2 says the runs cannot be compared.
    const refused = await runComparatorCommand(record, replay);
    assert.equal(refused.code, 2, refused.output);
    assert.match(refused.output, /different scopes/u);

    // The intersection of non-agent and pilot is the pilot pair; comparing it
    // deliberately is allowed and says so.
    const intersected = await runComparator("--intersect", record, replay);
    assert.equal(intersected.code, 0, intersected.output);
    assert.match(intersected.output, /INTERSECTION/u);
    assert.match(intersected.output, /2 cells/u);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
