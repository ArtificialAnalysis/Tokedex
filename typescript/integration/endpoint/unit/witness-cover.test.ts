import assert from "node:assert/strict";
import { test } from "vitest";

import { proposeWitnessCover } from "../mock/witness-cover.ts";

test("equal gains reuse an already assigned witness before id ordering", () => {
  const result = proposeWitnessCover(
    ["a", "b"],
    [
      { id: "z-existing", obligationIds: ["a", "b"] },
      { id: "a-new", obligationIds: ["b"] },
    ],
    [{ obligationId: "a", witnessId: "z-existing" }],
  );
  assert.deepEqual(result.proposedAssignments, [
    { obligationId: "a", witnessId: "z-existing" },
    { obligationId: "b", witnessId: "z-existing" },
  ]);
});

test("greedy cover uses marginal gain and deterministic id ties", () => {
  const obligations = ["a", "b", "c", "d", "e", "f"];
  const candidates = [
    { id: "first", obligationIds: ["a", "b", "c", "d"] },
    { id: "overlap", obligationIds: ["a", "b", "c", "e"] },
    { id: "tail-z", obligationIds: ["e", "f"] },
    { id: "tail-a", obligationIds: ["e", "f", "f", "irrelevant"] },
  ];
  const result = proposeWitnessCover(obligations, candidates, []);
  assert.deepEqual(result, {
    proposedAssignments: obligations.map((obligationId, index) => ({
      obligationId,
      witnessId: index < 4 ? "first" : "tail-a",
    })),
    invalidAssignments: [],
    uncoveredObligationIds: [],
  });
  assert.deepEqual(
    proposeWitnessCover(
      [...obligations].reverse(),
      [...candidates].reverse(),
      [],
    ),
    result,
  );
});

test("valid assignments stay sticky even when a new witness covers everything", () => {
  const assignments = Object.freeze([
    Object.freeze({ obligationId: "a", witnessId: "sticky" }),
  ]);
  const result = proposeWitnessCover(
    ["b", "a"],
    [
      { id: "sticky", obligationIds: ["a"] },
      { id: "new", obligationIds: ["a", "b"] },
    ],
    assignments,
  );
  assert.deepEqual(result.proposedAssignments, [
    { obligationId: "a", witnessId: "sticky" },
    { obligationId: "b", witnessId: "new" },
  ]);
  assert.deepEqual(assignments, [{ obligationId: "a", witnessId: "sticky" }]);
});

test("invalid decisions and uncovered obligations are reported, not silently rebaselined", () => {
  const assignments = [
    { obligationId: "a", witnessId: "vanished" },
    { obligationId: "b", witnessId: "changed" },
    { obligationId: "retired", witnessId: "changed" },
  ];
  const before = structuredClone(assignments);
  assert.deepEqual(
    proposeWitnessCover(
      ["c", "b", "a"],
      [
        { id: "changed", obligationIds: [] },
        { id: "replacement", obligationIds: ["a"] },
      ],
      assignments,
    ),
    {
      proposedAssignments: [{ obligationId: "a", witnessId: "replacement" }],
      invalidAssignments: before,
      uncoveredObligationIds: ["b", "c"],
    },
  );
  assert.deepEqual(assignments, before);
});

test("empty coverage terminates and ambiguous witness or assignment ids fail", () => {
  assert.deepEqual(proposeWitnessCover([], [], []), {
    proposedAssignments: [],
    invalidAssignments: [],
    uncoveredObligationIds: [],
  });
  assert.deepEqual(proposeWitnessCover(["a", "a"], [], []), {
    proposedAssignments: [],
    invalidAssignments: [],
    uncoveredObligationIds: ["a"],
  });
  assert.throws(
    () =>
      proposeWitnessCover(
        [],
        [
          { id: "same", obligationIds: [] },
          { id: "same", obligationIds: [] },
        ],
        [],
      ),
    /Duplicate witness id/,
  );
  assert.throws(
    () =>
      proposeWitnessCover(
        [],
        [],
        [
          { obligationId: "a", witnessId: "one" },
          { obligationId: "a", witnessId: "two" },
        ],
      ),
    /Duplicate assignment/,
  );
});
