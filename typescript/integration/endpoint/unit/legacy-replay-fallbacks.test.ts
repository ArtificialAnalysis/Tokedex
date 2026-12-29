import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { fixtureId, loadFixtureStore } from "../mock/fixtures.ts";
import { notReQualified } from "../mock/not-re-qualified.ts";
import { allowed, cellParityClass, pairClass } from "../mock/parity-classes.ts";
import { comparedCells } from "../mock/gate-evidence.ts";
import { scopeDispositions } from "../mock/run-shared.ts";
import {
  compiledCellFixtures,
  observedExposure,
  replayExposure,
  requiredFixtures,
  resolveScope,
  unattributedFallbacks,
} from "../mock/scope.ts";
import { markReplayFallbacks, readAttempts } from "../report/evidence-store.ts";

const SEED = "openai/responses/agent-summarize";
const LUNA = "gpt-6-luna";
const STIRRUP_SUMMARY_CELL =
  "agent-native-compaction::stirrup-agent::responses::openai/gpt-6-luna::strict";

async function compiledCompaction() {
  const resolved = await resolveScope("compaction", { targetKind: "gateway" });
  // A replay leaves out the NOT QUALIFIED cells, as checkRequalification does.
  const scope = {
    ...resolved,
    cells: resolved.cells.filter(({ id }) => !notReQualified(id)),
  };
  const fixtures = await loadFixtureStore(await requiredFixtures(scope));
  const seed = fixtures[SEED]!;
  const { [LUNA]: _luna, ...others } = seed.responses;
  const needs = compiledCellFixtures(scope);
  const seedCells = new Set(
    needs
      .filter(({ tuple, model }) => fixtureId(tuple) === SEED && model === LUNA)
      .map(({ cellId }) => cellId),
  );
  // Another cell's recording, also absent, that the double never serves.
  const unserved = needs.find(
    ({ cellId, tuple }) => fixtureId(tuple) !== SEED && !seedCells.has(cellId),
  )!;
  const unservedId = fixtureId(unserved.tuple);
  const { [unserved.model]: _unserved, ...unservedOthers } =
    fixtures[unservedId]!.responses;
  const withoutLuna = {
    ...fixtures,
    [SEED]: { ...seed, responses: others },
    [unservedId]: { ...fixtures[unservedId]!, responses: unservedOthers },
  };
  const withLuna = {
    ...fixtures,
    [SEED]: {
      ...seed,
      responses: { ...others, [LUNA]: Object.values(others)[0]! },
    },
  };
  return { scope, withoutLuna, withLuna };
}

test("a compiled replay exposure predicts each slug's members, and the double's serves narrow it", async () => {
  const { scope, withoutLuna, withLuna } = await compiledCompaction();
  const predicted = await replayExposure(scope, withoutLuna);
  const seeded = (exposure: typeof predicted) =>
    [...exposure]
      .filter(([, entries]) =>
        entries.some(
          (entry) => entry.fixture === SEED && entry.requested_model === LUNA,
        ),
      )
      .map(([cellId]) => cellId);
  assert.ok(seeded(predicted).includes(STIRRUP_SUMMARY_CELL));
  assert.deepEqual(seeded(await replayExposure(scope, withLuna)), []);

  const served = [
    { fixture: SEED, requestedModel: LUNA, servedModel: "gpt-4o-mini" },
  ];
  const marked = observedExposure(predicted, served);
  assert.deepEqual(marked.get(STIRRUP_SUMMARY_CELL), [
    {
      fixture: SEED,
      requested_model: LUNA,
      served_model: predicted
        .get(STIRRUP_SUMMARY_CELL)!
        .find((entry) => entry.fixture === SEED)!.served_model,
    },
  ]);
  // Only a predicted serve the double also made marks a cell.
  for (const entries of marked.values()) {
    assert.ok(
      entries.every(
        (entry) => entry.fixture === SEED && entry.requested_model === LUNA,
      ),
    );
  }
  assert.ok(marked.size < predicted.size);
  assert.deepEqual(unattributedFallbacks(predicted, served), []);
  assert.equal(observedExposure(predicted, []).size, 0);
});

test("a compiled row served another model's recording records it and fails as a replay fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "aa-compiled-fallbacks-"));
  try {
    const attempts = join(root, "attempts.jsonl");
    const fallback = [
      { fixture: SEED, requested_model: LUNA, served_model: "gpt-4o-mini" },
    ];
    const rows = [
      {
        cell_id: "served",
        target_runtime: "compiled",
        attempt: 1,
        classification: "pass",
        provider_dispatched: true,
      },
      {
        cell_id: "refused",
        attempt: 1,
        classification: "gateway_admission_failure",
        provider_dispatched: false,
      },
      { cell_id: "unmarked", attempt: 1, classification: "pass" },
    ];
    await writeFile(
      attempts,
      rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
    );
    const stamped = await markReplayFallbacks(
      attempts,
      new Map([
        ["served", fallback],
        ["refused", fallback],
      ]),
    );
    assert.deepEqual([...stamped], ["served"]);
    const [served, refused, unmarked] =
      await readAttempts<Record<string, unknown>>(attempts);
    assert.deepEqual(served, { ...rows[0], replay_fallback: fallback });
    assert.deepEqual(
      refused,
      rows[1],
      "a row that reached no provider met no recording",
    );
    assert.deepEqual(unmarked, rows[2]);
    assert.match(await readFile(attempts, "utf8"), /\n$/u);

    const dispositions = await scopeDispositions(root, ["served"], "gateway");
    assert.deepEqual(dispositions["served"], {
      classification: "pass",
      green: false,
      outcome: "replay_fallback",
      replay_fallback: [JSON.stringify([SEED, LUNA, "gpt-4o-mini"])],
    });
    const compiledPass = {
      classification: "pass",
      green: true,
      outcome: "semantic_pass",
    };
    const families = { left: undefined, right: undefined };
    const options = { tolerateRecordFlake: false };
    assert.equal(
      pairClass(dispositions["served"], compiledPass, families, options),
      "REPLAY_FALLBACK",
    );
    assert.equal(
      pairClass(compiledPass, compiledPass, families, options),
      "MATCH_GREEN",
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("compiled targets never excuse matching or differing replay fallbacks", () => {
  const key = (served: string) => JSON.stringify([SEED, LUNA, served]);
  const pass = {
    classification: "pass",
    green: true,
    outcome: "semantic_pass",
  };
  const marked = (served: string) => ({
    ...pass,
    replay_fallback: [key(served)],
  });
  const classOf = (
    left: Parameters<typeof cellParityClass>[0]["left"],
    right: Parameters<typeof cellParityClass>[0]["right"],
    targets = { left: "gateway", right: "worker" },
  ) =>
    cellParityClass({
      cellId: STIRRUP_SUMMARY_CELL,
      left,
      right,
      targets,
      bindings: { left: undefined, right: undefined },
      families: { left: undefined, right: undefined },
      tolerateRecordFlake: false,
    });
  const same = classOf(marked("gpt-4o-mini"), marked("gpt-4o-mini"));
  assert.equal(same, "REPLAY_FALLBACK");
  assert.equal(allowed(same), false);
  for (const [label, parityClass] of [
    [
      "a different served model",
      classOf(marked("gpt-4o-mini"), marked("gpt-5-mini")),
    ],
    ["one side unmarked", classOf(marked("gpt-4o-mini"), pass)],
    [
      "a different outcome on the same recording",
      classOf(marked("gpt-4o-mini"), {
        ...marked("gpt-4o-mini"),
        classification: "gateway_admission_failure",
        green: false,
        outcome: "assertion_failure",
      }),
    ],
  ] as const) {
    assert.equal(parityClass, "REPLAY_FALLBACK", label);
    assert.equal(allowed(parityClass), false, label);
  }
  // The gate never counts it as a compared cell.
  assert.equal(comparedCells({ MATCH_GREEN: 2, PINNED: 6 }), 2);
});
