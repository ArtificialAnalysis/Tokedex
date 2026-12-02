import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { allowed, cellParityClass } from "../mock/parity-classes.ts";
import { refusedUnserved, scopeDispositions } from "../mock/run-shared.ts";

const CELL = "agent-tool-turn::claude-cli::messages::aa/fast::strict";

/** A compiled strict row the target refused with no deployment answering. */
const REFUSED = {
  cell_id: CELL,
  classification: "gateway_admission_failure",
  fidelity: "strict",
  fidelity_header: "honoured",
  http_status: 422,
  provider_dispatched: "unknown",
  proxy_error_code: "unsupported",
  proxy_error_status: 422,
  serving_deployment_answered: false,
  target_runtime: "compiled",
} as const;

test("a compiled strict refusal counts as refused and unserved only on the proxy's positive evidence", () => {
  assert.equal(refusedUnserved(REFUSED), true);
  for (const [label, row] of [
    [
      "a deployment answered",
      { ...REFUSED, serving_deployment_answered: true },
    ],
    [
      "no proxy evidence",
      { ...REFUSED, serving_deployment_answered: undefined },
    ],
    ["another status", { ...REFUSED, proxy_error_status: 400 }],
    ["another code", { ...REFUSED, proxy_error_code: "invalid_request" }],
    ["best effort", { ...REFUSED, fidelity: "best_effort" }],
    ["header not honoured", { ...REFUSED, fidelity_header: "ignored" }],
    ["a legacy row", { ...REFUSED, target_runtime: undefined }],
  ] as const) {
    assert.equal(refusedUnserved(row), false, label);
  }
});

test("compiled refusals match only on the same witnessed refusal contract", async () => {
  const root = await mkdtemp(join(tmpdir(), "refused-on-both-"));
  try {
    await writeFile(
      join(root, "attempts.jsonl"),
      `${JSON.stringify(REFUSED)}\n`,
    );
    const compiled = (
      await scopeDispositions(root, [CELL], "gateway-compiled")
    )[CELL];
    assert.equal(compiled?.refused_unserved, true);
    const classOf = (
      left: Parameters<typeof cellParityClass>[0]["left"],
      right: Parameters<typeof cellParityClass>[0]["right"] = compiled,
    ) =>
      cellParityClass({
        cellId: CELL,
        left,
        right,
        targets: { left: "gateway", right: "gateway-compiled" },
        bindings: {
          left: undefined,
          right: { slug: "aa/fast", kind: "sealed", requestModel: "aa/fast" },
        },
        families: {
          left: new Set(["expected_fidelity_rejection"]),
          right: undefined,
        },
        tolerateRecordFlake: false,
      });
    const rejected = {
      classification: "sdk_ir_fidelity_failure",
      green: true,
      outcome: "expected_fidelity_rejection",
    };
    assert.equal(classOf(rejected), "DIFFER");
    assert.equal(allowed(classOf(rejected)), false);
    const witnessed = {
      ...compiled!,
      refusal: "public reason thinking-unadmitted",
    };
    const same = { ...rejected, refusal: witnessed.refusal };
    assert.equal(classOf(same, witnessed), "MATCH_REFUSAL");
    assert.equal(allowed(classOf(same, witnessed)), true);
    assert.equal(
      allowed(
        classOf(
          { ...same, refusal: "public reason tools-unadmitted" },
          witnessed,
        ),
      ),
      false,
    );
    // Serving while the other gateway variant refuses remains a difference.
    const served = {
      classification: "pass",
      green: true,
      outcome: "semantic_pass",
    };
    assert.equal(classOf(served), "DIFFER");
    assert.equal(allowed(classOf(served)), false);
    // A compiled refusal without the proxy's evidence is not excused.
    const { refused_unserved: _flag, ...unproven } = compiled!;
    assert.equal(classOf(rejected, unproven), "DIFFER");
    assert.equal(allowed(classOf(rejected, unproven)), false);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
