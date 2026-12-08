import assert from "node:assert/strict";
import { test } from "vitest";

import { attributeRecordingEvidence } from "../mock/recording-evidence.ts";
import { coordinateId } from "../mock/recording-cover-policy.ts";

const id = (provider: string, wire: string, key: string, model: string) =>
  coordinateId({ provider, wire, key, model });
const missing = (coordinate: string) =>
  `missing assigned or protected recording ${coordinate}: public basic floor g`;

test("a deployment's recordings are those naming its provider, upstream model and native wire; the rest stay visible", () => {
  const own = id("acme", "chat-completions", "one-shot", "m1");
  const tool = id("acme", "chat-completions", "agent-tool", "m1");
  const otherWire = id("acme", "responses", "one-shot", "m1");
  const otherModel = id("acme", "chat-completions", "one-shot", "m10");
  const witness =
    "missing assigned witness for cell X: run propose-recording-cover";
  const evidence = attributeRecordingEvidence(
    [
      {
        deploymentId: "acme-m1",
        providerId: "acme",
        upstreamModelId: "m1",
        operations: [
          { providerDialectId: "openai.chat-completions" },
          { providerDialectId: "unmapped.dialect" },
        ],
      },
    ],
    [own, tool, otherWire, otherModel],
    {
      diagnostics: [missing(own), missing(otherModel), witness],
      known: [`missing required reasoning recording ${tool}: reasoning`],
    },
  );
  assert.deepEqual(evidence.deployments.get("acme-m1"), {
    required: [own, tool],
    missing: [missing(own)],
    known: [`missing required reasoning recording ${tool}: reasoning`],
    unmappedDialects: ["unmapped.dialect"],
  });
  // The fixture check fails on these as well, so they are never dropped.
  assert.deepEqual(evidence.other, [missing(otherModel), witness]);
});
