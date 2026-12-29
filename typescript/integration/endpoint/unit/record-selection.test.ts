import assert from "node:assert/strict";
import { onTestFinished, test } from "vitest";
import { chmod, copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { composeCatalogueFile } from "@tokedex/provider-configuration/catalogue-file";
import { compileProviderConfiguration } from "@tokedex/provider-configuration/compiler";
import { sealArtifact } from "@tokedex/provider-configuration/artifact-digests";
import { readCatalogue } from "../config/catalogue.ts";
import { TEST_CATALOGUE_PATH } from "../config/paths.ts";
import { resolveScope } from "../mock/scope.ts";
import { runApprovedRecordScope } from "../mock/run-record-scope.ts";
import { ONE_SHOT_PROMPT, REPLAY_FIRST_PROMPT } from "../config/markers.ts";
import {
  recordScopePreview,
  resolveRecordSelection,
  validateRecordSlugs,
} from "../mock/record-selection.ts";

const catalogue = readCatalogue().compiled;
const slugs = catalogue.deploymentGroups
  .filter(
    (group) =>
      group.clientDialectId === "openai.responses" &&
      group.operations.every(
        (slice) => slice.providerDialectId === group.clientDialectId,
      ) &&
      group.enabled &&
      group.addressable !== false &&
      group.discovery.listed &&
      group.deploymentIds.length === 1 &&
      group.routing.maxTotalNativeAttempts === 1 &&
      catalogue.deployments.some(
        (member) =>
          member.deploymentId === group.deploymentIds[0] &&
          member.providerId === "openai",
      ),
  )
  .slice(0, 2)
  .map((group) => group.publicModelId);
const ids = slugs.flatMap((slug) =>
  ["non-agent-one-shot", "non-agent-native-continuation"].map(
    (scenario) => `${scenario}::curl::responses::${slug}::strict`,
  ),
);

test("child selection parses without a catalogue but retains shape, uniqueness and cell membership checks", async () => {
  const root = await mkdtemp(join(tmpdir(), "record-selection-parser-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const parser = join(root, "record-selection.ts");
  // No catalogue or sibling modules exist in this isolated child contract.
  await copyFile(
    new URL("../config/record-selection.ts", import.meta.url),
    parser,
  );
  const { RECORD_SELECTION_ENV, recordSelectionFrom, selectRecordCells } =
    await import(pathToFileURL(parser).href);
  const slug = "synthetic-public-group";
  const cellId = `non-agent-one-shot::curl::responses::${slug}::strict`;
  const selection = { slugs: [slug], cellIds: [cellId] };
  const parse = (value: unknown) =>
    recordSelectionFrom({ [RECORD_SELECTION_ENV]: JSON.stringify(value) });
  assert.equal(recordSelectionFrom({}), undefined);
  assert.deepEqual(parse(selection), selection);
  assert.throws(
    () => recordSelectionFrom({ [RECORD_SELECTION_ENV]: "{" }),
    SyntaxError,
  );
  for (const value of [
    null,
    {},
    { ...selection, slugs: [] },
    { ...selection, slugs: "synthetic-public-group" },
    { ...selection, slugs: [""] },
    { ...selection, slugs: [1] },
    { ...selection, slugs: [slug, slug] },
    { ...selection, cellIds: [] },
    { ...selection, cellIds: [""] },
    { ...selection, cellIds: [1] },
    { ...selection, cellIds: [cellId, cellId] },
  ])
    assert.throws(() => parse(value), /invalid explicit record selection/u);
  for (const cellIds of [
    ["malformed-cell"],
    [cellId + "::extra"],
    [cellId.replace(slug, "outside-public-group")],
  ])
    assert.throws(
      () => parse({ ...selection, cellIds }),
      /record cell is outside explicit Groups/u,
    );
  assert.deepEqual(selectRecordCells([{ id: cellId }], selection), [
    { id: cellId },
  ]);
  assert.throws(
    () => selectRecordCells([], selection),
    /unknown explicit record cell/u,
  );
});

test("maintained selection creation and approved runner require exact enabled listed addressable Groups from the selected authority", async () => {
  const root = await mkdtemp(join(tmpdir(), "record-selection-authority-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const source = structuredClone(readCatalogue(TEST_CATALOGUE_PATH));
  const {
    revision: _revision,
    contentDigest: _digest,
    ...tenant
  } = source.tenantConfiguration;
  const original = tenant.deploymentGroups.find(
    (group) =>
      group.clientDialectId === "openai.responses" &&
      tenant.modelGroups?.some((holder) =>
        holder.models.some((model) =>
          model.deploymentGroups.some(
            (member) => member.groupId === group.groupId,
          ),
        ),
      ),
  );
  assert.ok(original);
  const variants = ["public", "private", "disabled", "nonaddressable"];
  for (const state of variants)
    tenant.deploymentGroups.push({
      ...structuredClone(original),
      groupId: `synthetic-record-${state}`,
      publicModelId: `synthetic-record-${state}`,
      enabled: state !== "disabled",
      ...(state === "nonaddressable" ? { addressable: false as const } : {}),
      discovery: { listed: state === "public" },
    });
  const holder = tenant.modelGroups?.find((group) =>
    group.models.some((model) =>
      model.deploymentGroups.some(
        (group) => group.groupId === original.groupId,
      ),
    ),
  );
  assert.ok(holder);
  const hiddenMember = structuredClone(holder);
  hiddenMember.modelGroupId = "synthetic-record-holder";
  hiddenMember.publicModelId = "synthetic-record-holder";
  hiddenMember.discovery.listed = false;
  for (const model of hiddenMember.models)
    for (const group of model.deploymentGroups)
      if (group.groupId === original.groupId)
        group.groupId = "synthetic-record-nonaddressable";
  tenant.modelGroups!.push(hiddenMember);
  const tenantConfiguration = sealArtifact("tenant-configuration.v1", tenant);
  const compiled = compileProviderConfiguration({
    catalogue: source.catalogue,
    tenantConfiguration,
    adapterRegistry: source.registries.adapter,
    behaviorContractRegistry: source.registries.behaviorContract,
    projectionContractRegistry: source.registries.projectionContract,
    routingStrategyRegistry: source.registries.routingStrategy,
    modelGroupStrategyRegistry: source.registries.modelGroupStrategy,
    modelMetadata: source.modelMetadata,
  });
  const cataloguePath = join(root, "catalogue.json");
  await writeFile(
    cataloguePath,
    JSON.stringify(
      composeCatalogueFile({
        ...source,
        compiled,
        tenantConfiguration,
      }),
    ),
  );
  const options = {
    cataloguePath,
    targetKind: "gateway-compiled",
    environment: {},
    // Production compaction pins refer to Groups outside this synthetic catalogue.
    pinnedCells: [],
    record: true,
    cellIds: [
      "non-agent-one-shot::curl::responses::synthetic-record-public::strict",
    ],
  };
  const scope = await resolveRecordSelection("cells", options, [
    "synthetic-record-public",
  ]);
  assert.deepEqual(scope.cellIds, options.cellIds);
  assert.deepEqual(
    scope.authority?.deploymentGroups,
    compiled.deploymentGroups,
  );
  for (const state of [
    "unknown",
    ...variants.filter((state) => state !== "public"),
  ]) {
    const denied = `synthetic-record-${state}`;
    await assert.rejects(
      resolveRecordSelection("cells", options, [denied]),
      /recorder slug is not an exact enabled public Group/u,
      state,
    );
    await assert.rejects(
      runApprovedRecordScope(
        scope,
        [denied],
        join(root, "absent-approval.json"),
        "",
      ),
      /recorder slug is not an exact enabled public Group/u,
      state,
    );
  }
  // The compiled file correctly forbids listed disabled/hidden Groups. At the
  // runner's in-memory boundary, isolate each refusal from the other flags.
  for (const state of ["private", "disabled", "nonaddressable"]) {
    const authority = structuredClone(scope.authority);
    const group = authority.deploymentGroups.find(
      (group) => group.publicModelId === "synthetic-record-public",
    )!;
    if (state === "private") group.discovery = { listed: false };
    if (state === "disabled") group.enabled = false;
    if (state === "nonaddressable") group.addressable = false;
    await assert.rejects(
      runApprovedRecordScope(
        { ...scope, authority },
        ["synthetic-record-public"],
        join(root, "absent-approval.json"),
        "",
      ),
      /recorder slug is not an exact enabled public Group/u,
      state,
    );
  }
  // The valid custom Group passes authority validation, without reading spend
  // settings or credentials; no approval exists to authorize execution.
  await assert.rejects(
    runApprovedRecordScope(
      scope,
      ["synthetic-record-public"],
      join(root, "absent-approval.json"),
      "",
    ),
    { code: "ENOENT" },
  );
});

test("record scope preview binds exact public Groups, prices deterministic first requests, and never invents continuation state", async () => {
  validateRecordSlugs(slugs, readCatalogue().compiled);
  const scope = await resolveRecordSelection(
    "cells",
    {
      targetKind: "gateway-compiled",
      environment: {},
      record: true,
      cellIds: ids,
    },
    slugs,
  );
  const env = process.env;
  const fetch = globalThis.fetch;
  try {
    process.env = new Proxy({} as NodeJS.ProcessEnv, {
      get(_target, name) {
        if (
          typeof name === "string" &&
          /API_KEY|SPEND_LEDGER|SPEND_STOP/u.test(name)
        )
          throw new Error("forbidden credential/ledger environment read");
        return undefined;
      },
    });
    globalThis.fetch = async (input, init) => {
      assert.equal(
        new URL(input instanceof Request ? input.url : String(input)).hostname,
        "127.0.0.1",
      );
      return fetch(input, init);
    };
    const plan = await recordScopePreview(scope);
    assert.equal(plan.cells.length, 4);
    assert.equal(plan.actualProviderForwards, 0);
    assert.equal(plan.authorizedForLive, false);
    assert.equal(plan.exact, false);
    assert.equal(plan.reservationUsd, null);
    const compiled = readCatalogue().compiled;
    for (const cell of plan.cells) {
      assert.equal(cell.publicModelId, cell.requestModel);
      assert.equal(
        compiled.deploymentGroups.find(
          (group) => group.groupId === cell.groupId,
        )?.publicModelId,
        cell.publicModelId,
      );
      assert.equal(cell.nativeAttemptCeilingPerRequest, 1);
      assert.equal(cell.deployments.length, 1);
      assert.equal(cell.deployments[0].wire, "responses");
      assert.equal(
        cell.knownNativeRequests.length,
        1,
        cell.unresolved ?? "native first request absent",
      );
      const reservation = cell.knownNativeRequests[0].reservation;
      assert.equal(reservation.body.max_output_tokens, 2048);
      assert.equal(
        reservation.bodyBytes,
        Buffer.byteLength(JSON.stringify(reservation.body)),
      );
      assert.ok(reservation.holdUsd > 0);
      if (cell.cellId.startsWith("non-agent-one-shot")) {
        assert.equal(reservation.body.input, ONE_SHOT_PROMPT);
        assert.equal(cell.exact, true);
        assert.equal(cell.plannedProviderForwards, 1);
        assert.equal(cell.reservationUsd, reservation.holdUsd);
        assert.deepEqual(
          cell.fixtureCoordinates.map((entry) => entry.key),
          ["one-shot"],
        );
      } else {
        assert.equal(reservation.body.input, REPLAY_FIRST_PROMPT);
        assert.equal(cell.exact, false);
        assert.equal(cell.plannedProviderForwards, null);
        assert.equal(cell.reservationUsd, null);
        assert.match(cell.unresolved!, /second body depends/);
        assert.deepEqual(
          cell.fixtureCoordinates.map((entry) => entry.key),
          ["transcript-replay-turn1", "transcript-replay-turn2"],
        );
      }
    }
  } finally {
    process.env = env;
    globalThis.fetch = fetch;
  }
});

test("a capture-only recorder refuses relative and shared output roots", async () => {
  const root = await mkdtemp(join(tmpdir(), "record-capture-root-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await chmod(root, 0o755);
  const cli = new URL("../mock/run-mockgen.ts", import.meta.url).pathname;
  for (const option of ["--capture-root", "--artifact-root"]) {
    for (const [path, message] of [
      ["capture", /requires an absolute directory/],
      [root, /must be a private, canonical directory/],
    ] as const) {
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", cli, "--dry-run", "--capture-only", option, path],
        { env: {}, encoding: "utf8" },
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, message);
    }
  }
});

test("maintained CLI rejects unknown, duplicate and out-of-list cells without credentials or provider work", async () => {
  const root = await mkdtemp(join(tmpdir(), "record-selection-"));
  const file = join(root, "cells.txt");
  const publicModels = join(root, "slugs.txt");
  const cli = new URL("../mock/run-mockgen.ts", import.meta.url).pathname;
  try {
    await writeFile(publicModels, slugs[0] + "\n");
    for (const [cells, extra, pattern] of [
      [[ids[0], ids[0]], ["--slugs", publicModels], /listed twice/],
      [
        [ids[0].replace("non-agent-one-shot", "unknown-scenario")],
        [],
        /not in the full matrix/,
      ],
      [[ids[2]], ["--slugs", publicModels], /outside --slugs/],
    ] as [string[], string[], RegExp][]) {
      await writeFile(file, cells.join("\n") + "\n\n");
      const run = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          cli,
          "--cells",
          file,
          "--target",
          "gateway-compiled",
          "--dry-run",
          ...extra,
        ],
        { env: {}, encoding: "utf8" },
      );
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, pattern);
    }
    await writeFile(file, ids[0] + "\n");
    const denied = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        cli,
        "--cells",
        file,
        "--slugs",
        publicModels,
        "--target",
        "gateway-compiled",
      ],
      { env: {}, encoding: "utf8" },
    );
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, /separate record scope approval/);
    const legacy = await resolveScope("non-agent", {
      targetKind: "gateway-compiled",
      environment: {},
      record: true,
    });
    await writeFile(file, legacy.cells[0].id + "\n");
    const guardOnly = spawnSync(
      process.execPath,
      ["--import", "tsx", cli, "--cells", file, "--target", "gateway-compiled"],
      { env: {}, encoding: "utf8" },
    );
    assert.notEqual(guardOnly.status, 0);
    assert.match(guardOnly.stderr, /not set|shared spend ledger/);
    assert.doesNotMatch(guardOnly.stderr, /scope approval|preview-only/);
    await writeFile(file, ids[0] + "\n");
    const preview = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        cli,
        "--cells",
        file,
        "--slugs",
        publicModels,
        "--target",
        "gateway-compiled",
        "--dry-run",
      ],
      { env: { PATH: join(root, "no-system-node") }, encoding: "utf8" },
    );
    assert.equal(preview.status, 0, preview.stderr);
    const plan = JSON.parse(preview.stdout);
    assert.equal(plan.cells.length, 1);
    assert.equal(plan.cells[0].cellId, ids[0]);
    assert.equal(
      plan.cells[0].exact,
      true,
      plan.cells[0].unresolved ?? undefined,
    );
    assert.equal(plan.cells[0].plannedProviderForwards, 1);
    assert.equal(plan.cells[0].knownNativeRequests.length, 1);
    assert.ok(plan.cells[0].knownNativeRequests[0].reservation.bodyBytes > 0);
    assert.equal(
      typeof plan.cells[0].knownNativeRequests[0].reservation.holdUsd,
      "number",
    );
    assert.equal(plan.actualProviderForwards, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
