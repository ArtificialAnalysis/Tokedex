import assert from "node:assert/strict";
import { test } from "vitest";

import {
  CELL_ORDER_ENV,
  cellOrderFrom,
  orderedCells,
} from "../config/cell-order.ts";

const REPLAY = {
  AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY: "mocked-replay-v1",
};

test("the matrix order holds unless a mocked replay asks for the reverse", () => {
  for (const value of [undefined, "", " ", "matrix"]) {
    assert.equal(
      cellOrderFrom({ ...REPLAY, [CELL_ORDER_ENV]: value }),
      "matrix",
    );
  }
  assert.equal(
    cellOrderFrom({ ...REPLAY, [CELL_ORDER_ENV]: " reversed " }),
    "reversed",
  );
  // A live or recording run is never reordered.
  assert.throws(
    () => cellOrderFrom({ [CELL_ORDER_ENV]: "reversed" }),
    /applies only to an orchestrated mocked replay/u,
  );
  assert.throws(
    () => cellOrderFrom({ ...REPLAY, [CELL_ORDER_ENV]: "shuffled" }),
    /must be matrix or reversed, not shuffled/u,
  );
});

test("a reversed schedule starts the last matrix cell first and leaves the matrix alone", () => {
  const cells = Object.freeze(["a", "b", "c"]);
  assert.deepEqual(orderedCells(cells, "reversed"), ["c", "b", "a"]);
  assert.deepEqual(orderedCells(cells, "matrix"), ["a", "b", "c"]);
  assert.deepEqual(cells, ["a", "b", "c"]);
});
