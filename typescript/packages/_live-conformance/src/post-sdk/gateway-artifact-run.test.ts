import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "vitest";
import { getCompiledProviderConfiguration } from "@tokedex/provider-runtime-assets/compiled-runtime-authority";
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { createPostSdkArtifactTextStreamRepresentativesV2 } from "./artifact-representatives-v2.js";
import {
  EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2,
  externalGatewayExecutorClosureDigestFromRecordsV2,
} from "./external-gateway-contract-v2.js";
import { createGatewayArtifactBinding } from "./gateway-artifact-run.js";

test("binding snapshots additive source records without contaminating public defaults", async () => {
  const records = await Promise.all(
    EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2.map(
      async (repoRelativePath) => ({
        repoRelativePath: String(repoRelativePath),
        sourceText: await readFile(
          new URL(`../../../../../${repoRelativePath}`, import.meta.url),
          "utf8",
        ),
      }),
    ),
  );
  const cell = createPostSdkArtifactTextStreamRepresentativesV2(
    COMPILED_PROVIDER_CONFIGURATION,
  )[0]!;
  const input = {
    artifact: "synthetic-binding",
    reviewId: "synthetic-review",
    caseId: "synthetic-case",
    budgetId: "synthetic-budget",
    groupId: cell.groupId,
    stream: cell.stream,
  };
  const additions = [
    ...records,
    { repoRelativePath: "synthetic/extra-source.ts", sourceText: "before" },
  ];
  const before = externalGatewayExecutorClosureDigestFromRecordsV2(additions);
  const pending = createGatewayArtifactBinding({
    ...input,
    externalGatewayImplementationSources: additions,
  });
  additions[additions.length - 1]!.sourceText = "after";
  assert.equal((await pending).portBinding.implementationClosureDigest, before);
  assert.equal(
    (await createGatewayArtifactBinding(input)).portBinding
      .implementationClosureDigest,
    externalGatewayExecutorClosureDigestFromRecordsV2(records),
  );
  const after = (
    await createGatewayArtifactBinding({
      ...input,
      externalGatewayImplementationSources: additions,
    })
  ).portBinding.implementationClosureDigest;
  assert.equal(
    after,
    externalGatewayExecutorClosureDigestFromRecordsV2(additions),
  );
  assert.notEqual(after, before);
  assert.equal(
    externalGatewayExecutorClosureDigestFromRecordsV2([...additions].reverse()),
    after,
  );
  for (const invalid of [
    records.slice(1),
    [...records, records[0]!],
    [...records, { repoRelativePath: "../unsafe.ts", sourceText: "" }],
  ]) {
    await assert.rejects(
      createGatewayArtifactBinding({
        ...input,
        externalGatewayImplementationSources: invalid,
      }),
    );
  }
});
