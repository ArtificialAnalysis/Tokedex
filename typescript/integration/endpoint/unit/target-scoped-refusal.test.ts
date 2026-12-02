import assert from "node:assert/strict";
import { test } from "vitest";

import { cellParityClass } from "../mock/parity-classes.ts";
import type { Disposition } from "../mock/types.ts";

const REFUSED: Disposition = {
  classification: "sdk_ir_fidelity_failure",
  outcome: "expected_fidelity_rejection",
  green: true,
};
const SERVED: Disposition = {
  classification: "pass",
  outcome: "semantic_pass_reduced_evidence",
  green: true,
};
const RED: Disposition = {
  classification: "assertion_failure",
  outcome: "assertion_failure",
  green: false,
};
// A synthetic rule scoped to one gateway variant.
const REFUSES = new Set([
  "expected_fidelity_rejection",
  "semantic_pass",
  "semantic_pass_reduced_evidence",
]);
const SERVES = new Set(["semantic_pass", "semantic_pass_reduced_evidence"]);

function classOf(
  left: Disposition,
  right: Disposition,
  {
    targets = { left: "worker", right: "gateway" },
    families = { left: REFUSES, right: SERVES },
  }: {
    targets?: { left: string; right: string };
    families?: { left: ReadonlySet<string>; right: ReadonlySet<string> };
  } = {},
) {
  return cellParityClass({
    cellId: "probe",
    left,
    right,
    targets,
    bindings: { left: undefined, right: undefined },
    families,
    tolerateRecordFlake: false,
  });
}

test("a refusal outside its own expected outcomes, a red side, or compiled targets are never excused", () => {
  assert.equal(
    classOf(REFUSED, SERVED, { families: { left: SERVES, right: SERVES } }),
    "DIFFER",
    "no rule on the refusing target expects the refusal",
  );
  assert.equal(
    classOf(REFUSED, SERVED, { families: { left: REFUSES, right: REFUSES } }),
    "MATCH_RULE_VARIANT",
    "a rule on both targets is a variant, not a scoped refusal",
  );
  assert.equal(classOf(REFUSED, RED), "DIFFER", "the other target failed");
  assert.equal(
    classOf(REFUSED, SERVED, {
      targets: { left: "worker-compiled", right: "gateway-compiled" },
    }),
    "DIFFER",
    "compiled targets share one engine and must agree",
  );
  assert.equal(classOf(REFUSED, SERVED), "DIFFER");
  assert.equal(
    classOf(SERVED, REFUSED, {
      targets: { left: "gateway", right: "worker" },
      families: { left: SERVES, right: REFUSES },
    }),
    "DIFFER",
    "either compiled target must satisfy its own rule",
  );
});
