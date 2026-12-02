import assert from "node:assert/strict";
import { test } from "vitest";

import { artifactCellConcurrency } from "./artifact-cell-test.js";

test("artifact cells run one at a time unless AA_ARTIFACT_CELL_CONCURRENCY names a positive integer", () => {
  assert.equal(artifactCellConcurrency(undefined), 1);
  assert.equal(artifactCellConcurrency(""), 1);
  assert.equal(artifactCellConcurrency("4"), 4);
  for (const refused of ["0", "-1", "1.5", "four", "Infinity"]) {
    assert.throws(() => artifactCellConcurrency(refused), /AA_ARTIFACT_CELL_CONCURRENCY must be a positive integer/u);
  }
});
