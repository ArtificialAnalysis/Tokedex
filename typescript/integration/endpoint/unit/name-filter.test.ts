import assert from "node:assert/strict";
import { test } from "vitest";

import { nameFilterFromArgv } from "../config/name-filter.ts";

/**
 * The recorded invocation is the only evidence of which cells a run selected.
 * Vitest hands the worker no filter, so the config parses argv itself; these
 * pin the forms the README tells operators to use.
 */
test("the -t filter is recovered from the command line", () => {
  assert.equal(
    nameFilterFromArgv(["run", "-t", "::aa/openai-fast::"]),
    "::aa/openai-fast::",
  );
});

test("the long form is recovered both spaced and joined", () => {
  assert.equal(
    nameFilterFromArgv(["--testNamePattern", "aa/anthropic.*best_effort"]),
    "aa/anthropic.*best_effort",
  );
  assert.equal(
    nameFilterFromArgv(["--testNamePattern=non-agent-one-shot.*curl"]),
    "non-agent-one-shot.*curl",
  );
});
